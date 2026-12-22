import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Executor } from './base.mjs';
import { buildSpawnSpec, killTree, sanitizedEnvironment, validateStopEvidence } from '../core/checks.mjs';
import { parseProcessOutput } from './process.mjs';
import { WbxError, isPlainObject, randomId, truncate } from '../util.mjs';

export const NATIVE_PROTOCOL = 'wbx-native-bridge/1';
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const NATIVE_STOP_SOURCES = {
  codex: ['process_exit', 'not_dispatched', 'not_running'],
  workbuddy: ['native_idle', 'not_dispatched', 'not_running'],
  dsh: ['dsh_terminal_event', 'not_dispatched', 'not_running']
};

export function isHttpUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function resolveExecutable(command, env = process.env) {
  if (typeof command !== 'string' || command.trim().length === 0) return null;
  const candidates = [];
  const hasSeparator = command.includes('/') || command.includes('\\');
  if (hasSeparator || path.isAbsolute(command)) {
    const absolute = path.resolve(command);
    candidates.push(absolute);
    if (process.platform === 'win32' && !path.extname(absolute)) {
      for (const ext of (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)) candidates.push(`${absolute}${ext}`);
    }
  } else {
    const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
    if (process.platform === 'win32') {
      const exts = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
      for (const dir of dirs) {
        candidates.push(path.join(dir, command));
        for (const ext of exts) candidates.push(path.join(dir, `${command}${ext}`));
      }
    } else {
      for (const dir of dirs) candidates.push(path.join(dir, command));
    }
  }
  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
      return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

export function normalizeExecutorContext(context = {}) {
  const task = context.task ?? null;
  const contract = context.contract ?? task?.contract ?? task ?? context;
  const attempt = context.attempt ?? task?.currentAttempt ?? task?.attempt ?? {
    id: context.attemptId ?? 'attempt_unknown',
    session_id: context.sessionId ?? null
  };
  return {
    contract,
    attempt,
    signal: context.signal ?? null,
    input: context.input ?? null,
    resumed: context.resumed === true,
    workspace: context.workspace ?? contract?.workspace ?? null
  };
}

export function nativeNotDispatched({ requestId, taskId, attemptId, sessionId = null, now = new Date() } = {}) {
  return {
    confirmed: true,
    source: 'not_dispatched',
    at: now.toISOString(),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(attemptId !== undefined ? { attemptId } : {}),
    ...(requestId ? { requestId } : {}),
    ...(sessionId ? { sessionId } : {})
  };
}

export function validateNativeStopEvidence(evidence, { type, requestIds = [], taskId, attemptId, sessionId = null, now = Date.now() } = {}) {
  if (!isPlainObject(evidence)) return { ok: false, reason: 'missing_stop_evidence' };
  const base = validateStopEvidence(evidence, type, { now });
  if (!base.ok) return base;
  if (evidence.taskId !== taskId) return { ok: false, reason: 'task_identity_mismatch' };
  if (evidence.attemptId !== attemptId) return { ok: false, reason: 'attempt_identity_mismatch' };
  const accepted = (Array.isArray(requestIds) ? requestIds : [requestIds]).filter(Boolean);
  if (!accepted.includes(evidence.requestId)) return { ok: false, reason: 'request_identity_mismatch' };
  if (type === 'dsh' && evidence.source === 'dsh_terminal_event') {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, reason: 'session_binding_missing' };
    if (evidence.sessionId !== sessionId) return { ok: false, reason: 'session_identity_mismatch' };
  }
  if (type === 'workbuddy' && evidence.source === 'native_idle') {
    if (typeof evidence.sessionId !== 'string' || evidence.sessionId.length === 0) return { ok: false, reason: 'session_identity_required' };
    if (sessionId && evidence.sessionId !== sessionId) return { ok: false, reason: 'session_identity_mismatch' };
  }
  if (sessionId && typeof evidence.sessionId === 'string' && evidence.sessionId !== sessionId) {
    return { ok: false, reason: 'session_identity_mismatch' };
  }
  return { ok: true, source: base.source, at: base.at };
}

function combineEvidenceEnvelope(raw, envelope) {
  if (!isPlainObject(raw)) return raw;
  const combined = { ...raw };
  for (const field of ['taskId', 'attemptId', 'requestId', 'sessionId', 'rawType', 'turnId', 'confirmed', 'source', 'at']) {
    if (combined[field] === undefined && envelope?.[field] !== undefined) combined[field] = envelope[field];
  }
  return combined;
}

export function extractStopEvidenceFromOutput(stdout, { type, requestIds, taskId, attemptId, sessionId = null, now = Date.now() } = {}) {
  let found = null;
  const visit = (value) => {
    if (!isPlainObject(value)) return;
    const raw = isPlainObject(value.stopEvidence)
      ? value.stopEvidence
      : (value.type === 'wbx.stop' && value.confirmed === true ? value : null);
    if (!raw) return;
    const combined = combineEvidenceEnvelope(raw, value);
    const check = validateNativeStopEvidence(combined, { type, requestIds, taskId, attemptId, sessionId, now });
    if (check.ok) found = combined;
  };
  const text = String(stdout ?? '').trim();
  if (!text) return null;
  try {
    visit(JSON.parse(text));
  } catch {
    // Try line-delimited JSON below.
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      visit(JSON.parse(line));
    } catch {
      // Non-JSON log output is not stop evidence.
    }
  }
  return found;
}

function createInflightEntry(fields) {
  let resolveClosed;
  const closedPromise = new Promise((resolve) => { resolveClosed = resolve; });
  return {
    ...fields,
    child: null,
    pid: null,
    closed: false,
    closeInfo: null,
    cancelRequested: false,
    cancelEvidence: null,
    closedPromise,
    resolveClosed
  };
}

function waitForEntryClose(entry, timeoutMs) {
  if (entry.closed) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
    entry.closedPromise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function inflightKey(taskId, attemptId) {
  return `${taskId ?? 'unknown'}:${attemptId ?? 'unknown'}`;
}

function normalizeError(value, fallbackCode, fallbackMessage, details = null) {
  if (isPlainObject(value) && typeof value.code === 'string' && typeof value.message === 'string') return value;
  return { code: fallbackCode, message: fallbackMessage, ...(details ? { details } : {}) };
}

export class NativeAdapter extends Executor {
  constructor(options) {
    super(options);
    this.transport = this.config.transport ?? (this.config.endpoint ? 'endpoint' : 'command');
    if (!['command', 'endpoint'].includes(this.transport)) {
      throw new WbxError('CONFIG_INVALID', `Native adapter transport must be command or endpoint: ${this.transport}`, { status: 400 });
    }
    this.command = typeof this.config.command === 'string' && this.config.command.length > 0 ? this.config.command : null;
    this.baseArgs = Array.isArray(this.config.args) ? [...this.config.args] : [];
    this.endpoint = this.config.endpoint ?? null;
    this.cancelEndpoint = this.config.cancelEndpoint ?? null;
    this.probeEndpoint = this.config.probeEndpoint ?? null;
    this.quotaEndpoint = this.config.quotaEndpoint ?? null;
    this.timeoutSeconds = Number.isFinite(this.config.timeoutSeconds) && this.config.timeoutSeconds > 0 ? this.config.timeoutSeconds : 3600;
    if (this.transport === 'command') {
      if (!this.command) throw new WbxError('CONFIG_INVALID', `Native adapter ${this.type} requires a command for command transport`, { status: 400 });
    } else {
      if (!isHttpUrl(this.endpoint)) throw new WbxError('CONFIG_INVALID', `Native adapter ${this.type} requires an http(s) endpoint`, { status: 400 });
      for (const [name, value] of Object.entries({ cancelEndpoint: this.cancelEndpoint, probeEndpoint: this.probeEndpoint, quotaEndpoint: this.quotaEndpoint })) {
        if (value !== null && !isHttpUrl(value)) throw new WbxError('CONFIG_INVALID', `Native adapter ${this.type} ${name} must be an http(s) URL`, { status: 400 });
      }
    }
    this._lastProbe = null;
    this._inflight = new Map();
  }

  async execute(context) {
    return this._run(context, { resumed: false, input: null });
  }

  async resume(context) {
    return this._run(context, { resumed: true, input: context?.input ?? null });
  }

  async _run(context, options) {
    return this.transport === 'endpoint'
      ? this._runEndpoint(context, options)
      : this._runCommand(context, options);
  }

  _headers() {
    return {
      'content-type': 'application/json',
      accept: 'application/json',
      ...(isPlainObject(this.config.headers) ? this.config.headers : {})
    };
  }

  _prepareBinding(contract, attempt) {
    const collaboration = isPlainObject(contract?.collaboration) ? contract.collaboration : {};
    const contractSession = typeof collaboration.sessionId === 'string' && collaboration.sessionId.length > 0 ? collaboration.sessionId : null;
    const attemptSession = typeof attempt?.session_id === 'string' && attempt.session_id.length > 0
      ? attempt.session_id
      : (typeof attempt?.sessionId === 'string' && attempt.sessionId.length > 0 ? attempt.sessionId : null);
    if (attemptSession && contractSession && attemptSession !== contractSession) {
      return { error: { code: 'SESSION_BINDING_MISMATCH', message: `Attempt session ${attemptSession} does not match contract session ${contractSession}` }, sessionId: null, planId: null };
    }
    const sessionId = attemptSession ?? contractSession;
    const planId = typeof collaboration.planId === 'string' && collaboration.planId.length > 0 ? collaboration.planId : null;
    const execution = contract?.execution;
    if (!isPlainObject(execution) || typeof execution.executorId !== 'string' || typeof execution.providerId !== 'string' || typeof execution.modelId !== 'string'
      || !execution.executorId || !execution.providerId || !execution.modelId) {
      return { error: { code: 'MODEL_SELECTION_REQUIRED', message: 'Adapter requires an explicit execution.executorId, providerId and modelId; no default model or provider fallback is permitted' }, sessionId, planId };
    }
    if (this.config.executorId && execution.executorId !== this.config.executorId) {
      return {
        error: {
          code: 'EXECUTOR_IDENTITY_MISMATCH',
          message: `Execution executorId ${execution.executorId} does not match adapter executorId ${this.config.executorId}`
        },
        sessionId,
        planId
      };
    }
    if (this.config.providerId && execution.providerId !== this.config.providerId) {
      return {
        error: {
          code: 'PROVIDER_IDENTITY_MISMATCH',
          message: `Execution providerId ${execution.providerId} does not match adapter providerId ${this.config.providerId}`
        },
        sessionId,
        planId
      };
    }
    if (this.config.connectionId && typeof execution.connectionId === 'string' && execution.connectionId !== this.config.connectionId) {
      return {
        error: {
          code: 'CONNECTION_IDENTITY_MISMATCH',
          message: `Execution connectionId ${execution.connectionId} does not match adapter connectionId ${this.config.connectionId}`
        },
        sessionId,
        planId
      };
    }
    if (Array.isArray(this.config.models) && this.config.models.length > 0) {
      const selectedModel = this.config.models.find((model) => model?.id === execution.modelId && (!model.providerId || model.providerId === execution.providerId));
      if (!selectedModel) {
        return {
          error: {
            code: 'MODEL_NOT_CONFIGURED',
            message: `Model ${execution.providerId}/${execution.modelId} is not configured for adapter ${this.type}; no model fallback is permitted`
          },
          sessionId,
          planId
        };
      }
    }
    if (this.type === 'dsh' && (!planId || !sessionId)) {
      return {
        error: {
          code: 'SESSION_BINDING_REQUIRED',
          message: 'DSH requires collaboration.planId and an existing bound sessionId; selecting a default/latest session is not supported',
          details: { hasPlanId: Boolean(planId), hasSessionId: Boolean(sessionId) }
        },
        sessionId,
        planId
      };
    }
    return { sessionId, planId };
  }

  _vars(contract, attempt, extra = {}) {
    return {
      taskId: contract?.taskId ?? '',
      attemptId: attempt?.id ?? '',
      workspace: contract?.workspace ?? '',
      modelId: contract?.execution?.modelId ?? '',
      providerId: contract?.execution?.providerId ?? '',
      reasoningEffort: contract?.execution?.reasoningEffort ?? '',
      sessionId: extra.sessionId ?? contract?.collaboration?.sessionId ?? '',
      planId: extra.planId ?? contract?.collaboration?.planId ?? '',
      objective: contract?.objective ?? '',
      title: contract?.title ?? '',
      requestId: extra.requestId ?? ''
    };
  }

  _render(value, vars) {
    return String(value).replaceAll(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (match, key) => vars[key] ?? match);
  }

  buildArgs(contract, attempt, extra = {}) {
    const vars = this._vars(contract, attempt, extra);
    return this.baseArgs.map((arg) => this._render(arg, vars));
  }

  buildPrompt(contract, attempt, extra = {}) {
    const { resumed = false, input = null, sessionId = null, planId = null, requestId = '' } = extra;
    const lines = [
      `You are executing a WorkBuddy Executor Next task through the ${this.type} native adapter (${this.transport} transport).`,
      `Adapter: ${this.type}`,
      `Request ID: ${requestId}`,
      `Task ID: ${contract?.taskId ?? ''}`,
      `Title: ${contract?.title ?? ''}`,
      `Workspace: ${contract?.workspace ?? ''}`,
      `Allowed scope: ${(contract?.scope ?? []).join(', ')}`,
      `Model: ${contract?.execution?.providerId ?? ''}/${contract?.execution?.modelId ?? ''}`,
      `Reasoning effort: ${contract?.execution?.reasoningEffort ?? ''}`,
      `Bound session: ${sessionId ?? 'none'}`,
      `Plan: ${planId ?? 'none'}`,
      '',
      'Objective:',
      contract?.objective ?? ''
    ];
    if (resumed) {
      lines.push('', 'User input for the resumed attempt:', typeof input === 'string' ? input : JSON.stringify(input ?? null));
    }
    lines.push('', 'Work only inside the declared workspace and scope. Report changes and what remains unverified.');
    return lines.join('\n');
  }

  async _runCommand(context, { resumed, input }) {
    const { contract, attempt, signal } = normalizeExecutorContext(context);
    const requestId = randomId('nreq');
    const binding = this._prepareBinding(contract, attempt);
    if (binding.error) {
      return {
        status: 'failed',
        error: binding.error,
        stopEvidence: nativeNotDispatched({ requestId, taskId: contract?.taskId, attemptId: attempt?.id, sessionId: binding.sessionId })
      };
    }
    if (signal?.aborted) {
      const reasonCode = signal.reason?.code ?? 'CANCELLED';
      return {
        status: reasonCode === 'DEADLINE_EXCEEDED' ? 'unknown' : 'cancelled',
        error: { code: reasonCode, message: String(signal.reason?.message ?? 'Task was aborted before dispatch') },
        stopEvidence: nativeNotDispatched({ requestId, taskId: contract.taskId, attemptId: attempt.id, sessionId: binding.sessionId })
      };
    }

    const key = inflightKey(contract.taskId, attempt.id);
    const entry = createInflightEntry({
      transport: 'command',
      requestId,
      taskId: contract.taskId,
      attemptId: attempt.id,
      sessionId: binding.sessionId
    });
    this._inflight.set(key, entry);

    let stdout = '';
    let stderr = '';
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let deadlineExceeded = false;
    let timer = null;
    let abortStopped = false;
    const outputLimit = Number.isFinite(this.config.outputLimitBytes) && this.config.outputLimitBytes > 0 ? this.config.outputLimitBytes : 4 * 1024 * 1024;

    try {
      const args = this.buildArgs(contract, attempt, {
        resumed,
        input,
        sessionId: binding.sessionId,
        planId: binding.planId,
        requestId
      });
      const prompt = this.buildPrompt(contract, attempt, {
        resumed,
        input,
        sessionId: binding.sessionId,
        planId: binding.planId,
        requestId
      });
      const spec = buildSpawnSpec(this.command, args, process.platform);
      const env = sanitizedEnvironment({
        ...(isPlainObject(this.config.env) ? this.config.env : {}),
        WBX_ADAPTER: this.type,
        WBX_TRANSPORT: 'command',
        WBX_REQUEST_ID: requestId,
        WBX_TASK_ID: contract.taskId,
        WBX_ATTEMPT_ID: attempt.id,
        WBX_WORKSPACE: contract.workspace,
        WBX_MODEL_ID: contract.execution.modelId,
        WBX_PROVIDER_ID: contract.execution.providerId,
        WBX_REASONING_EFFORT: contract.execution.reasoningEffort ?? '',
        WBX_SESSION_ID: binding.sessionId ?? '',
        WBX_PLAN_ID: binding.planId ?? ''
      });
      const inputMode = ['prompt', 'json', 'none'].includes(this.config.inputMode) ? this.config.inputMode : 'prompt';

      return await new Promise((resolve) => {
        let child = null;
        let forceTimer = null;

        const finish = (result) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (forceTimer) clearTimeout(forceTimer);
          signal?.removeEventListener('abort', onAbort);
          resolve(result);
        };

        const markClosed = (code, exitSignal) => {
          if (entry.closed) return;
          entry.closed = true;
          entry.closeInfo = { code: code ?? null, signal: exitSignal ?? null, at: new Date().toISOString() };
          entry.resolveClosed();
        };

        const resultForStopped = (kind) => {
          const evidence = this._commandStopEvidence(entry, { stdout, code: entry.closeInfo?.code, exitSignal: entry.closeInfo?.signal });
          if (kind === 'timeout') {
            return {
              status: 'failed',
              error: { code: 'EXECUTOR_TIMEOUT', message: `Native command exceeded ${this.timeoutSeconds}s and was terminated` },
              stopEvidence: evidence
            };
          }
          if (kind === 'deadline') {
            return {
              status: 'unknown',
              error: { code: 'DEADLINE_EXCEEDED', message: 'Task deadline exceeded' },
              stopEvidence: evidence
            };
          }
          return {
            status: 'cancelled',
            error: { code: 'CANCELLED', message: 'Native command was cancelled' },
            stopEvidence: evidence
          };
        };

        const onAbort = () => {
          if (settled) return;
          aborted = true;
          const reasonCode = signal?.reason?.code ?? 'CANCELLED';
          if (reasonCode === 'DEADLINE_EXCEEDED') deadlineExceeded = true;
          else if (reasonCode === 'EXECUTOR_TIMEOUT') timedOut = true;
          killTree(child).catch(() => {}).finally(() => {
            if (abortStopped || entry.closed) return;
            abortStopped = true;
            forceTimer = setTimeout(() => {
              if (settled || entry.closed) return;
              finish({
                status: timedOut || deadlineExceeded ? 'unknown' : 'cancelled',
                error: {
                  code: timedOut ? 'EXECUTOR_TIMEOUT' : (deadlineExceeded ? 'DEADLINE_EXCEEDED' : 'CANCELLED'),
                  message: 'Native process exit was not observed; native stop is unconfirmed'
                },
                stopEvidence: null
              });
            }, 2000);
            forceTimer.unref?.();
          });
        };

        try {
          child = spawn(spec.executable, spec.args, {
            cwd: contract.workspace,
            env,
            shell: false,
            windowsHide: true,
            windowsVerbatimArguments: spec.windowsVerbatimArguments,
            stdio: ['pipe', 'pipe', 'pipe']
          });
        } catch (error) {
          entry.closed = true;
          entry.resolveClosed();
          finish({
            status: 'failed',
            error: { code: 'EXECUTOR_UNAVAILABLE', message: `Could not start ${this.type} command: ${error.message}` },
            stopEvidence: nativeNotDispatched({ requestId, taskId: contract.taskId, attemptId: attempt.id, sessionId: binding.sessionId })
          });
          return;
        }

        entry.child = child;
        entry.pid = child.pid ?? null;
        if (entry.cancelRequested) killTree(child).catch(() => {});

        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (chunk) => { if (stdout.length < outputLimit) stdout += chunk.slice(0, Math.max(0, outputLimit - stdout.length)); });
        child.stderr?.on('data', (chunk) => { if (stderr.length < outputLimit) stderr += chunk.slice(0, Math.max(0, outputLimit - stderr.length)); });
        child.stdin?.on('error', () => { /* child may exit before consuming stdin */ });

        child.on('error', (error) => {
          if (settled) return;
          if (child.pid == null) {
            entry.closed = true;
            entry.closeInfo = { code: null, signal: null, at: new Date().toISOString() };
            entry.resolveClosed();
            finish({
              status: 'failed',
              error: { code: 'EXECUTOR_UNAVAILABLE', message: `Native command could not start: ${error.message}` },
              stopEvidence: nativeNotDispatched({ requestId, taskId: contract.taskId, attemptId: attempt.id, sessionId: binding.sessionId })
            });
          } else {
            forceTimer = setTimeout(() => {
              if (settled) return;
              finish({
                status: 'unknown',
                error: { code: 'EXECUTOR_UNAVAILABLE', message: `Native command process error: ${error.message}` },
                stopEvidence: null
              });
            }, 1500);
            forceTimer.unref?.();
          }
        });

        child.on('close', (code, exitSignal) => {
          markClosed(code, exitSignal);
          if (settled) return;
          if (aborted || timedOut || deadlineExceeded || signal?.aborted || entry.cancelRequested) {
            const kind = timedOut ? 'timeout' : (deadlineExceeded || signal?.reason?.code === 'DEADLINE_EXCEEDED' ? 'deadline' : 'cancel');
            finish(resultForStopped(kind));
            return;
          }
          const parsed = parseProcessOutput(stdout, { jsonLines: this.config.jsonLines ?? this.type === 'codex' });
          const returnedSession = parsed.sessionId ?? null;
          if (binding.sessionId && returnedSession && returnedSession !== binding.sessionId) {
            finish({
              status: 'failed',
              error: { code: 'SESSION_MISMATCH', message: `Native command reported session ${returnedSession}, expected ${binding.sessionId}` },
              stopEvidence: null,
              result: parsed.result ?? null,
              sessionId: returnedSession,
              externalId: parsed.externalId ?? null
            });
            return;
          }
          const evidence = this._commandStopEvidence(entry, {
            stdout,
            code,
            exitSignal,
            parsed
          });
          const base = {
            result: parsed.result ?? null,
            usage: parsed.usage ?? null,
            sessionId: returnedSession ?? binding.sessionId ?? null,
            externalId: parsed.externalId ?? null,
            stopEvidence: evidence,
            artifacts: []
          };
          if (code === 0) finish({ status: 'completed', ...base });
          else {
            finish({
              status: 'failed',
              ...base,
              error: {
                code: 'EXECUTOR_FAILED',
                message: `Executor exited with code ${code ?? 'null'}${exitSignal ? ` (signal ${exitSignal})` : ''}`,
                details: { exitCode: code ?? null, signal: exitSignal ?? null, stderr: truncate(stderr, 4000) }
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
        timer = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          aborted = true;
          killTree(child).catch(() => {}).finally(() => {
            if (abortStopped) return;
            abortStopped = true;
            forceTimer = setTimeout(() => {
              if (settled || entry.closed) return;
              finish({
                status: 'unknown',
                error: { code: 'EXECUTOR_TIMEOUT', message: `Native command exceeded ${this.timeoutSeconds}s and process exit was not observed` },
                stopEvidence: null
              });
            }, 2000);
            forceTimer.unref?.();
          });
        }, Math.max(1, this.timeoutSeconds * 1000));
        timer.unref?.();

        try {
          if (inputMode === 'json') {
            child.stdin?.end(`${JSON.stringify({
              protocol: 'wbx-native-command/1',
              adapter: this.type,
              requestId,
              taskId: contract.taskId,
              attemptId: attempt.id,
              title: contract.title,
              objective: contract.objective,
              workspace: contract.workspace,
              scope: contract.scope,
              execution: contract.execution,
              collaboration: contract.collaboration,
              planId: binding.planId,
              sessionId: binding.sessionId,
              resumed,
              input
            })}\n`);
          } else if (inputMode === 'none') child.stdin?.end();
          else child.stdin?.end(prompt);
        } catch {
          // stdin may already be closed by a short-lived child.
        }
      });
    } finally {
      if (this._inflight.get(key) === entry) this._inflight.delete(key);
    }
  }

  _commandStopEvidence(_entry, _details) {
    return null;
  }

  async _runEndpoint(context, { resumed, input }) {
    const { contract, attempt, signal } = normalizeExecutorContext(context);
    const requestId = randomId('nreq');
    const binding = this._prepareBinding(contract, attempt);
    if (binding.error) {
      return {
        status: 'failed',
        error: binding.error,
        stopEvidence: nativeNotDispatched({ requestId, taskId: contract?.taskId, attemptId: attempt?.id, sessionId: binding.sessionId })
      };
    }
    if (signal?.aborted) {
      const reasonCode = signal.reason?.code ?? 'CANCELLED';
      return {
        status: reasonCode === 'DEADLINE_EXCEEDED' ? 'unknown' : 'cancelled',
        error: { code: reasonCode, message: String(signal.reason?.message ?? 'Task was aborted before dispatch') },
        stopEvidence: nativeNotDispatched({ requestId, taskId: contract.taskId, attemptId: attempt.id, sessionId: binding.sessionId })
      };
    }

    const key = inflightKey(contract.taskId, attempt.id);
    const entry = createInflightEntry({
      transport: 'endpoint',
      requestId,
      taskId: contract.taskId,
      attemptId: attempt.id,
      sessionId: binding.sessionId,
      planId: binding.planId
    });
    this._inflight.set(key, entry);
    const timeoutSignal = AbortSignal.timeout(Math.max(1, this.timeoutSeconds * 1000));
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const body = {
      protocol: NATIVE_PROTOCOL,
      adapter: this.type,
      requestId,
      taskId: contract.taskId,
      attemptId: attempt.id,
      title: contract.title,
      objective: contract.objective,
      workspace: contract.workspace,
      scope: contract.scope,
      execution: contract.execution,
      collaboration: contract.collaboration,
      planId: binding.planId,
      sessionId: binding.sessionId,
      policy: contract.policy,
      metadata: contract.metadata,
      resumed,
      input
    };

    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify(body),
        signal: combinedSignal
      });
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
        return {
          status: 'unknown',
          error: { code: 'NATIVE_RESPONSE_TOO_LARGE', message: 'Native bridge response exceeded the allowed size' },
          stopEvidence: null
        };
      }
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }

      if (!response.ok) {
        if (isPlainObject(json) && json.dispatched === false) {
          return {
            status: 'failed',
            error: normalizeError(json.error, `NATIVE_BRIDGE_HTTP_${response.status}`, `Native bridge rejected the request with HTTP ${response.status}`, { httpStatus: response.status }),
            stopEvidence: nativeNotDispatched({ requestId, taskId: contract.taskId, attemptId: attempt.id, sessionId: binding.sessionId })
          };
        }
        return {
          status: 'unknown',
          error: {
            code: 'OUTCOME_UNKNOWN',
            message: `Native bridge returned HTTP ${response.status}; remote side effects are unknown`,
            details: { httpStatus: response.status, body: truncate(text, 1000) }
          },
          stopEvidence: null
        };
      }
      if (!isPlainObject(json)) {
        return {
          status: 'unknown',
          error: { code: 'NATIVE_PROTOCOL_ERROR', message: 'Native bridge returned invalid or non-object JSON' },
          stopEvidence: null
        };
      }
      if (json.requestId !== undefined && json.requestId !== requestId) {
        return {
          status: 'unknown',
          error: { code: 'NATIVE_REQUEST_ID_MISMATCH', message: 'Native bridge response requestId did not match the dispatched request' },
          stopEvidence: null
        };
      }
      if (json.taskId !== undefined && json.taskId !== contract.taskId) {
        return {
          status: 'unknown',
          error: { code: 'NATIVE_TASK_ID_MISMATCH', message: 'Native bridge response taskId did not match the dispatched task' },
          stopEvidence: null
        };
      }
      if (json.attemptId !== undefined && json.attemptId !== attempt.id) {
        return {
          status: 'unknown',
          error: { code: 'NATIVE_ATTEMPT_ID_MISMATCH', message: 'Native bridge response attemptId did not match the dispatched attempt' },
          stopEvidence: null
        };
      }
      const allowedStatus = ['completed', 'failed', 'cancelled', 'waiting_input', 'unknown'];
      if (!allowedStatus.includes(json.status)) {
        return {
          status: 'unknown',
          error: { code: 'NATIVE_PROTOCOL_ERROR', message: `Native bridge returned an invalid status: ${String(json.status)}` },
          stopEvidence: null
        };
      }
      const rawStop = isPlainObject(json.stopEvidence) ? combineEvidenceEnvelope(json.stopEvidence, json) : null;
      const returnedSession = json.sessionId ?? rawStop?.sessionId ?? null;
      if (binding.sessionId && returnedSession !== null && returnedSession !== binding.sessionId) {
        return {
          status: 'unknown',
          error: { code: 'SESSION_MISMATCH', message: `Native bridge reported session ${returnedSession}, expected ${binding.sessionId}` },
          stopEvidence: null
        };
      }
      if (this.type === 'dsh' && ['completed', 'failed', 'cancelled', 'waiting_input'].includes(json.status) && returnedSession !== binding.sessionId) {
        return {
          status: 'unknown',
          error: { code: 'SESSION_UNVERIFIED', message: 'DSH response did not confirm the bound sessionId' },
          stopEvidence: null
        };
      }
      let stopEvidence = null;
      if (rawStop !== null) {
        const check = validateNativeStopEvidence(rawStop, {
          type: this.type,
          requestIds: [requestId],
          taskId: contract.taskId,
          attemptId: attempt.id,
          sessionId: binding.sessionId,
          now: Date.now()
        });
        if (!check.ok) {
          return {
            status: 'unknown',
            error: {
              code: 'NATIVE_STOP_EVIDENCE_INVALID',
              message: `Native bridge returned stop evidence that did not validate: ${check.reason}`,
              details: { reason: check.reason }
            },
            stopEvidence: null
          };
        }
        stopEvidence = rawStop;
      }
      const artifacts = Array.isArray(json.artifacts)
        ? json.artifacts.filter((item) => isPlainObject(item) && typeof item.path === 'string').slice(0, 100)
        : [];
      const error = json.status === 'completed'
        ? null
        : (isPlainObject(json.error)
          ? json.error
          : (json.status === 'waiting_input' ? null : { code: `EXECUTOR_${String(json.status).toUpperCase()}`, message: `Native bridge reported ${json.status}` }));
      return {
        status: json.status,
        result: json.result ?? null,
        error,
        stopEvidence,
        artifacts,
        sessionId: returnedSession ?? binding.sessionId ?? null,
        externalId: typeof json.externalId === 'string' ? json.externalId : null,
        usage: isPlainObject(json.usage) ? json.usage : null,
        prompt: json.prompt ?? null
      };
    } catch (error) {
      if (signal?.aborted) {
        const reasonCode = signal.reason?.code ?? 'CANCELLED';
        if (reasonCode === 'DEADLINE_EXCEEDED') {
          return {
            status: 'unknown',
            error: { code: 'DEADLINE_EXCEEDED', message: 'Task deadline exceeded; remote stop is unconfirmed' },
            stopEvidence: entry.cancelEvidence ?? null
          };
        }
        const evidence = entry.cancelEvidence ?? null;
        return {
          status: 'cancelled',
          error: { code: reasonCode, message: String(signal.reason?.message ?? 'Native bridge request was cancelled') },
          stopEvidence: evidence
        };
      }
      if (timeoutSignal.aborted || error?.name === 'TimeoutError') {
        return {
          status: 'unknown',
          error: { code: 'EXECUTOR_TIMEOUT', message: `Native bridge request exceeded ${this.timeoutSeconds}s; remote outcome is unknown` },
          stopEvidence: null
        };
      }
      return {
        status: 'unknown',
        error: { code: 'EXECUTOR_UNAVAILABLE', message: `Native bridge request failed: ${error.message}` },
        stopEvidence: null
      };
    } finally {
      if (this._inflight.get(key) === entry) this._inflight.delete(key);
    }
  }

  async cancel(context = {}) {
    const { contract, attempt } = normalizeExecutorContext(context);
    const key = inflightKey(contract?.taskId ?? context.taskId, attempt?.id ?? context.attemptId);
    const entry = this._inflight.get(key);
    if (!entry) return { confirmed: false, stopEvidence: null, reason: 'no_inflight_dispatch' };
    entry.cancelRequested = true;

    if (this.transport === 'command') {
      if (entry.child) await killTree(entry.child).catch(() => {});
      const closed = await waitForEntryClose(entry, 3000);
      if (!closed) return { confirmed: false, stopEvidence: null, reason: 'process_exit_not_observed' };
      if (this.type === 'codex') {
        const evidence = this._commandStopEvidence(entry, { stdout: '', code: entry.closeInfo?.code, exitSignal: entry.closeInfo?.signal });
        if (evidence) {
          entry.cancelEvidence = evidence;
          return { confirmed: true, stopEvidence: evidence };
        }
      }
      return { confirmed: false, stopEvidence: null, reason: 'local_process_exit_does_not_confirm_native_stop' };
    }

    if (!this.cancelEndpoint) return { confirmed: false, stopEvidence: null, reason: 'cancel_endpoint_not_configured' };
    const cancelRequestId = randomId('cancel');
    const cancelBody = {
      protocol: NATIVE_PROTOCOL,
      adapter: this.type,
      action: 'cancel',
      requestId: cancelRequestId,
      targetRequestId: entry.requestId,
      taskId: entry.taskId,
      attemptId: entry.attemptId,
      sessionId: entry.sessionId,
      planId: entry.planId,
      contract: context.contract ?? null,
      reason: context.reason ?? 'cancelled_by_user'
    };
    try {
      const response = await fetch(this.cancelEndpoint, {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify(cancelBody),
        signal: AbortSignal.timeout(Math.min(10000, Math.max(1000, this.timeoutSeconds * 1000)))
      });
      const text = await response.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      if (!response.ok || !isPlainObject(json) || !isPlainObject(json.stopEvidence)) {
        return { confirmed: false, stopEvidence: null, reason: `cancel_endpoint_unconfirmed_http_${response.status}` };
      }
      if (json.requestId !== undefined && json.requestId !== cancelRequestId) {
        return { confirmed: false, stopEvidence: null, reason: 'cancel_response_request_id_mismatch' };
      }
      const raw = combineEvidenceEnvelope(json.stopEvidence, json);
      const check = validateNativeStopEvidence(raw, {
        type: this.type,
        requestIds: [cancelRequestId, entry.requestId],
        taskId: entry.taskId,
        attemptId: entry.attemptId,
        sessionId: entry.sessionId,
        now: Date.now()
      });
      if (!check.ok) return { confirmed: false, stopEvidence: null, reason: `cancel_stop_evidence_invalid:${check.reason}` };
      entry.cancelEvidence = raw;
      return { confirmed: true, stopEvidence: raw };
    } catch (error) {
      return { confirmed: false, stopEvidence: null, reason: `cancel_request_failed:${error.message}` };
    }
  }

  getCapabilities() {
    const nativeUiReason = this.type === 'workbuddy'
      ? (process.platform === 'darwin' ? 'native_ui_automation_not_implemented' : 'native_workbuddy_macos_ui_automation_unavailable_on_host')
      : null;
    return {
      protocol: 'wbx-native-adapter/1',
      adapter: this.type,
      transport: this.transport,
      modelSelection: {
        explicitContractOnly: true,
        fallbackAllowed: false,
        executorId: this.config.executorId ?? null,
        providerId: this.config.providerId ?? null,
        modelId: this.config.modelId ?? null
      },
      supports: {
        execute: true,
        resume: true,
        cancel: this.transport === 'endpoint' ? Boolean(this.cancelEndpoint) : true,
        probe: true,
        quota: this.transport === 'endpoint' && Boolean(this.quotaEndpoint)
      },
      session: {
        binding: this.type === 'dsh' ? 'required_plan_and_session' : 'optional',
        noDefaultSelection: true,
        resume: this.transport === 'endpoint' ? 'same_bound_session_required' : 'new_process_with_bound_session_identity'
      },
      evidence: {
        identityBound: true,
        acceptedSources: [...NATIVE_STOP_SOURCES[this.type]],
        commandTransport: this.type === 'codex' ? 'confirmed_child_process_exit' : 'structured_output_only'
      },
      nativeUiAutomation: false,
      nativeUiAutomationReason: nativeUiReason,
      hostVerified: false
    };
  }

  async probe({ signal = null, timeoutMs = 5000 } = {}) {
    const checkedAt = new Date().toISOString();
    const extra = this.type === 'workbuddy'
      ? { nativeUiAutomation: { available: false, reason: process.platform === 'darwin' ? 'native_ui_automation_not_implemented' : 'native_workbuddy_macos_ui_automation_unavailable_on_host' } }
      : {};
    let result;
    if (this.transport === 'command') {
      const executable = resolveExecutable(this.command);
      result = {
        configured: true,
        transport: 'command',
        command: this.command,
        executable,
        available: Boolean(executable),
        verified: false,
        hostVerified: false,
        reason: executable ? 'executable_found_not_executed' : 'executable_not_found',
        checkedAt,
        ...extra
      };
    } else if (!this.probeEndpoint) {
      result = {
        configured: true,
        transport: 'endpoint',
        endpoint: this.endpoint,
        available: null,
        reachable: null,
        verified: false,
        hostVerified: false,
        reason: 'probe_endpoint_not_configured',
        checkedAt,
        ...extra
      };
    } else {
      try {
        const timeout = AbortSignal.timeout(timeoutMs);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const response = await fetch(this.probeEndpoint, { method: 'GET', headers: this._headers(), signal: combined });
        result = {
          configured: true,
          transport: 'endpoint',
          endpoint: this.endpoint,
          probeEndpoint: this.probeEndpoint,
          httpStatus: response.status,
          reachable: response.ok,
          available: response.ok,
          verified: false,
          hostVerified: false,
          reason: response.ok ? 'probe_endpoint_reachable_identity_unverified' : `probe_endpoint_http_${response.status}`,
          checkedAt,
          ...extra
        };
      } catch (error) {
        result = {
          configured: true,
          transport: 'endpoint',
          endpoint: this.endpoint,
          probeEndpoint: this.probeEndpoint,
          reachable: false,
          available: false,
          verified: false,
          hostVerified: false,
          reason: error?.name === 'TimeoutError' ? 'probe_timeout' : 'probe_request_failed',
          error: truncate(error?.message ?? String(error), 500),
          checkedAt,
          ...extra
        };
      }
    }
    this._lastProbe = result;
    return result;
  }

  availability() {
    if (!this._lastProbe) {
      return {
        probed: false,
        configured: true,
        transport: this.transport,
        available: null,
        verified: false,
        hostVerified: false,
        reason: 'not_probed',
        checkedAt: null
      };
    }
    return { probed: true, ...this._lastProbe };
  }

  async quota() {
    if (this.transport !== 'endpoint' || !this.quotaEndpoint) {
      return { known: false, remaining: null, unit: null, source: null, note: 'No quota endpoint is configured for this native adapter.' };
    }
    try {
      const response = await fetch(this.quotaEndpoint, { headers: this._headers(), signal: AbortSignal.timeout(8000) });
      if (!response.ok) return { known: false, remaining: null, unit: null, source: this.quotaEndpoint, note: `Quota endpoint returned HTTP ${response.status}.` };
      const json = await response.json();
      if (json?.known === true && Number.isFinite(json.remaining)) {
        return {
          known: true,
          remaining: json.remaining,
          unit: json.unit ?? null,
          source: json.source ?? this.quotaEndpoint,
          note: json.note ?? null,
          observedAt: new Date().toISOString()
        };
      }
      return { known: false, remaining: null, unit: json?.unit ?? null, source: this.quotaEndpoint, note: json?.note ?? 'Quota endpoint did not return a known numeric value.' };
    } catch (error) {
      return { known: false, remaining: null, unit: null, source: this.quotaEndpoint, note: `Quota query failed: ${error.message}` };
    }
  }
}
