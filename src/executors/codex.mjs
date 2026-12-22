import { NativeAdapter, validateNativeStopEvidence } from './native-common.mjs';

export class CodexExecutor extends NativeAdapter {
  constructor(options) {
    const config = { ...(options?.config ?? {}), type: 'codex' };
    const transport = config.transport ?? (config.endpoint ? 'endpoint' : 'command');
    if (transport === 'command') {
      if (!Array.isArray(config.args) || config.args.length === 0) config.args = ['exec'];
    }
    super({ ...options, config });
  }

  buildArgs(contract, attempt, extra = {}) {
    const args = super.buildArgs(contract, attempt, extra);
    const execution = contract?.execution ?? {};
    if (!args.includes('-')) args.push('-');
    const dashIndex = args.indexOf('-');
    const prefix = args.slice(0, dashIndex);
    const suffix = args.slice(dashIndex);
    const injected = [];
    if (typeof execution.modelId === 'string' && execution.modelId && !prefix.includes('--model')) {
      injected.push('--model', execution.modelId);
    }
    if (typeof execution.reasoningEffort === 'string' && execution.reasoningEffort && !prefix.includes('-c')) {
      injected.push('-c', `model_reasoning_effort="${execution.reasoningEffort.replaceAll('"', '\\"')}"`);
    }
    if (!prefix.includes('--json')) injected.push('--json');
    return [...prefix, ...injected, ...suffix];
  }

  _commandStopEvidence(entry, { code, exitSignal } = {}) {
    if (!entry?.closed) return null;
    const evidence = {
      confirmed: true,
      source: 'process_exit',
      at: entry.closeInfo?.at ?? new Date().toISOString(),
      taskId: entry.taskId,
      attemptId: entry.attemptId,
      requestId: entry.requestId,
      pid: entry.pid ?? null,
      exitCode: code ?? entry.closeInfo?.code ?? null,
      signal: exitSignal ?? entry.closeInfo?.signal ?? null,
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {})
    };
    const check = validateNativeStopEvidence(evidence, {
      type: 'codex',
      requestIds: [entry.requestId],
      taskId: entry.taskId,
      attemptId: entry.attemptId,
      sessionId: entry.sessionId,
      now: Date.now()
    });
    return check.ok ? evidence : null;
  }

  getCapabilities() {
    return {
      ...super.getCapabilities(),
      codex: {
        invocation: 'exec --json with explicit --model and model_reasoning_effort',
        resume: 'new process with same bound contract execution/session identity; no default/latest session selection',
        hostVerified: false
      }
    };
  }
}
