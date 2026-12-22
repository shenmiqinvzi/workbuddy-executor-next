import { spawn } from 'node:child_process';
import { Executor } from './base.mjs';
import { buildSpawnSpec, killTree, sanitizedEnvironment } from '../core/checks.mjs';
import { truncate } from '../util.mjs';

export class ProcessExecutor extends Executor {
  constructor(options) {
    super(options);
    this.command = this.config.command;
    this.baseArgs = this.config.args ?? [];
  }

  buildArgs(contract, attempt, input = null, resumed = false) {
    const vars = {
      taskId: contract.taskId,
      attemptId: attempt.id,
      workspace: contract.workspace,
      modelId: contract.execution.modelId,
      reasoningEffort: contract.execution.reasoningEffort,
      sessionId: attempt.session_id ?? contract.collaboration?.sessionId ?? '',
      objective: contract.objective,
      title: contract.title
    };
    const render = (value) => value.replaceAll(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (match, key) => vars[key] ?? match);
    let args = this.baseArgs.map(render);
    if (this.config.type === 'codex') {
      const options = [];
      if (!args.includes('--model') && contract.execution.modelId) options.push('--model', contract.execution.modelId);
      if (!args.includes('model_reasoning_effort')) options.push('-c', `model_reasoning_effort="${contract.execution.reasoningEffort}"`);
      if (options.length) {
        const stdinIndex = args.lastIndexOf('-');
        if (stdinIndex >= 0) args = [...args.slice(0, stdinIndex), ...options, ...args.slice(stdinIndex)];
        else args = [...args, ...options];
      }
    }
    if (resumed && input !== null && input !== undefined && !args.some((arg) => arg.includes('{resumeInput}'))) {
      // Process adapters cannot attach to a process that already exited. A resumed
      // attempt starts a new process with the same attempt identity and the input
      // appended to the prompt; this is documented in ADAPTERS.md.
    }
    return args;
  }

  buildPrompt(contract, attempt, input = null, resumed = false) {
    const lines = [
      'You are executing a WorkBuddy Executor Next task.',
      `Task ID: ${contract.taskId}`,
      `Title: ${contract.title}`,
      `Workspace: ${contract.workspace}`,
      `Allowed scope: ${contract.scope.join(', ')}`,
      `Model: ${contract.execution.providerId}/${contract.execution.modelId}`,
      `Reasoning effort: ${contract.execution.reasoningEffort}`,
      '',
      'Objective:',
      contract.objective
    ];
    if (resumed) {
      lines.push('', 'User input for the resumed attempt:', typeof input === 'string' ? input : JSON.stringify(input ?? null));
    }
    lines.push('', 'Work only inside the declared workspace and scope. Report what you changed and what remains unverified.');
    return lines.join('\n');
  }

  stopEvidence(now, contract, attempt, source = null) {
    const at = now.toISOString();
    const identity = {
      taskId: contract.taskId,
      attemptId: attempt.id,
      ...(attempt.session_id || contract.collaboration?.sessionId ? { sessionId: attempt.session_id ?? contract.collaboration?.sessionId } : {})
    };
    if (this.config.stopSource || source) {
      return {
        confirmed: true,
        source: source ?? this.config.stopSource,
        at,
        ...identity,
        ...(this.config.terminalRawType ? { rawType: this.config.terminalRawType } : {})
      };
    }
    if (this.config.type === 'workbuddy') return { confirmed: true, source: 'native_idle', at, ...identity };
    if (this.config.type === 'dsh') return { confirmed: true, source: 'dsh_terminal_event', at, ...identity, rawType: this.config.terminalRawType ?? 'turn/end' };
    return { confirmed: true, source: 'process_exit', at, ...identity };
  }

  _notDispatched(contract, attempt) {
    return {
      confirmed: true,
      source: 'not_dispatched',
      at: new Date().toISOString(),
      taskId: contract.taskId,
      attemptId: attempt.id
    };
  }

  async execute(context) {
    return this._run(context, { resumed: false, input: null });
  }

  async resume(context) {
    return this._run(context, { resumed: true, input: context.input ?? null });
  }

  async _run(context, { resumed, input }) {
    const { contract, attempt, signal } = context;
    if (signal?.aborted) {
      return {
        status: 'cancelled',
        error: { code: signal.reason?.code ?? 'CANCELLED', message: String(signal.reason?.message ?? 'Task was aborted before dispatch') },
        stopEvidence: this._notDispatched(contract, attempt)
      };
    }
    const args = this.buildArgs(contract, attempt, input, resumed);
    const prompt = this.buildPrompt(contract, attempt, input, resumed);
    const inputMode = this.config.inputMode ?? 'prompt';
    const spec = buildSpawnSpec(this.command, args, process.platform);
    const env = sanitizedEnvironment({
      ...(this.config.env ?? {}),
      WBX_TASK_ID: contract.taskId,
      WBX_ATTEMPT_ID: attempt.id,
      WBX_WORKSPACE: contract.workspace,
      WBX_MODEL_ID: contract.execution.modelId,
      WBX_PROVIDER_ID: contract.execution.providerId,
      WBX_REASONING_EFFORT: contract.execution.reasoningEffort,
      WBX_SESSION_ID: attempt.session_id ?? contract.collaboration?.sessionId ?? ''
    });
    const outputLimit = this.config.outputLimitBytes ?? 4 * 1024 * 1024;
    const cwd = contract.workspace;

    return await new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let child;
      let settled = false;
      let aborted = false;
      let timedOut = false;
      let timer = null;
      let abortTimer = null;
      let closeSeen = false;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (abortTimer) clearTimeout(abortTimer);
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };

      const abortProcess = (code, message) => {
        aborted = true;
        timedOut = code === 'DEADLINE_EXCEEDED';
        killTree(child).catch(() => {});
        // If the child never emits close after a kill, do not claim that the
        // native process stopped. The task service will move it to waiting_stop
        // (or retain it as unknown) until an operator confirms the observation.
        abortTimer = setTimeout(() => {
          if (!settled && !closeSeen) {
            finish({
              status: 'cancelled',
              error: { code, message },
              stopEvidence: { confirmed: false, reason: 'process_exit_not_observed', at: new Date().toISOString() }
            });
          }
        }, 1500);
        abortTimer.unref?.();
      };

      const onAbort = () => {
        if (settled) return;
        const code = signal.reason?.code === 'DEADLINE_EXCEEDED' ? 'DEADLINE_EXCEEDED' : (signal.reason?.code ?? 'CANCELLED');
        abortProcess(code, code === 'DEADLINE_EXCEEDED' ? 'Task deadline exceeded' : String(signal.reason?.message ?? 'Task was cancelled'));
      };

      try {
        child = spawn(spec.executable, spec.args, {
          cwd,
          env,
          shell: false,
          windowsHide: true,
          windowsVerbatimArguments: spec.windowsVerbatimArguments,
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (error) {
        finish({
          status: 'failed',
          error: { code: 'EXECUTOR_UNAVAILABLE', message: `Could not start executor: ${error.message}` },
          stopEvidence: this._notDispatched(contract, attempt)
        });
        return;
      }

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => { if (stdout.length < outputLimit) stdout += chunk; });
      child.stderr?.on('data', (chunk) => { if (stderr.length < outputLimit) stderr += chunk; });
      child.stdin?.on('error', () => { /* child may exit before consuming stdin */ });

      child.on('error', (error) => {
        finish({
          status: 'failed',
          error: { code: 'EXECUTOR_UNAVAILABLE', message: `Executor process error: ${error.message}` },
          stopEvidence: this._notDispatched(contract, attempt)
        });
      });

      child.on('close', (code, exitSignal) => {
        closeSeen = true;
        if (settled) return;
        const evidence = this.stopEvidence(new Date(), contract, attempt);
        if (aborted) {
          finish({
            status: 'cancelled',
            error: { code: timedOut ? 'DEADLINE_EXCEEDED' : 'CANCELLED', message: timedOut ? 'Task deadline exceeded' : 'Task was cancelled' },
            stopEvidence: evidence
          });
          return;
        }
        const parsed = parseProcessOutput(stdout, { jsonLines: this.config.jsonLines ?? this.config.type === 'codex' });
        const base = {
          result: parsed.result,
          usage: parsed.usage,
          sessionId: parsed.sessionId ?? attempt.session_id ?? null,
          externalId: parsed.externalId ?? null,
          stopEvidence: evidence,
          artifacts: []
        };
        if (code === 0) {
          finish({ status: 'completed', ...base });
        } else {
          finish({
            status: 'failed',
            ...base,
            error: {
              code: 'EXECUTOR_FAILED',
              message: `Executor exited with code ${code ?? 'null'}${exitSignal ? ` (signal ${exitSignal})` : ''}`,
              details: { exitCode: code, signal: exitSignal, stderr: truncate(stderr, 4000) }
            }
          });
        }
      });

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (this.config.timeoutSeconds) {
        timer = setTimeout(() => {
          if (!settled) abortProcess('EXECUTOR_TIMEOUT', `Executor exceeded its configured timeout of ${this.config.timeoutSeconds} seconds`);
        }, this.config.timeoutSeconds * 1000);
        timer.unref?.();
      }
      try {
        if (inputMode === 'prompt') child.stdin?.end(prompt);
        else if (inputMode === 'json') child.stdin?.end(`${JSON.stringify({
          protocol: 'wbx-process/1',
          taskId: contract.taskId,
          attemptId: attempt.id,
          title: contract.title,
          objective: contract.objective,
          workspace: contract.workspace,
          scope: contract.scope,
          execution: contract.execution,
          collaboration: contract.collaboration,
          metadata: contract.metadata,
          resumed,
          input
        })}\n`);
        else child.stdin?.end();
      } catch {
        // Ignore stdin failures; the process may close immediately.
      }
    });
  }
}

export function parseProcessOutput(stdout, { jsonLines = false } = {}) {
  const text = stdout.trim();
  if (!jsonLines) {
    return { result: text.length ? { text } : null, usage: null, sessionId: null, externalId: null };
  }
  let result = null;
  let usage = null;
  let sessionId = null;
  let externalId = null;
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      events.push(item);
      sessionId = sessionId ?? item.thread_id ?? item.session_id ?? item.conversation_id ?? null;
      externalId = externalId ?? item.id ?? null;
      if (item.usage && typeof item.usage === 'object') usage = item.usage;
      if (item.type === 'item.completed' && item.item?.type === 'agent_message') result = { text: item.item.text ?? '' };
      else if (item.type === 'agent_message' || item.type === 'result') result = { text: item.text ?? item.result ?? item.message ?? '' };
      else if (typeof item.result === 'string') result = { text: item.result };
      else if (typeof item.message === 'string' && item.type === 'assistant') result = { text: item.message };
    } catch {
      // Non-JSON lines are retained as raw output below.
    }
  }
  if (!result) result = { text, events: events.length ? events.slice(-10) : undefined };
  return { result, usage, sessionId, externalId, events };
}
