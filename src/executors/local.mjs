import fs from 'node:fs';
import path from 'node:path';
import { Executor } from './base.mjs';
import { WbxError, sleep } from '../util.mjs';
import { scopeMatches } from '../core/contract.mjs';

/**
 * Deterministic local fixture executor. It exists for tests, demos and offline
 * UI work; every result is explicitly marked demo=true and it is disabled unless
 * the configuration sets enableDemoExecutor=true.
 */
export class LocalDemoExecutor extends Executor {
  async execute(context) {
    return this._run(context, false);
  }

  async resume(context) {
    return this._run(context, true);
  }

  async cancel(context) {
    const { contract, attempt } = context;
    return {
      confirmed: true,
      stopEvidence: {
        confirmed: true,
        source: 'not_running',
        at: new Date().toISOString(),
        note: 'Demo executor has no detached process.',
        taskId: contract.taskId,
        attemptId: attempt.id
      }
    };
  }

  async _run(context, resumed) {
    const { contract, attempt, signal, input } = context;
    const stop = {
      confirmed: true,
      source: 'local_terminal',
      at: new Date().toISOString(),
      taskId: contract.taskId,
      attemptId: attempt.id,
      ...(attempt.session_id || contract.collaboration?.sessionId ? { sessionId: attempt.session_id ?? contract.collaboration?.sessionId } : {})
    };
    if (signal?.aborted) {
      return { status: 'cancelled', error: { code: 'CANCELLED', message: 'Demo executor aborted before starting' }, stopEvidence: { confirmed: true, source: 'not_dispatched', at: new Date().toISOString(), taskId: contract.taskId, attemptId: attempt.id } };
    }
    if (this.config.waitForInput && !resumed) {
      return { status: 'waiting_input', prompt: this.config.prompt ?? 'Provide input to continue the demo task.', stopEvidence: null };
    }
    try {
      if (this.config.delayMs) await sleep(Number(this.config.delayMs), signal);
    } catch {
      return { status: 'cancelled', error: { code: 'CANCELLED', message: 'Demo executor aborted' }, stopEvidence: stop };
    }
    if (this.config.fail) {
      return { status: 'failed', error: { code: 'DEMO_FAILURE', message: this.config.failMessage ?? 'Configured demo failure' }, stopEvidence: stop };
    }
    if (this.config.unknown) {
      return { status: 'unknown', error: { code: 'OUTCOME_UNKNOWN', message: 'Configured demo unknown outcome' }, stopEvidence: null };
    }
    const written = [];
    if (this.config.writeFile) {
      const rel = String(this.config.writeFile).replaceAll('\\', '/');
      if (!contract.scope.some((pattern) => scopeMatches(pattern, rel))) {
        return {
          status: 'failed',
          error: { code: 'SCOPE_VIOLATION', message: `Demo executor refused to write outside scope: ${rel}` },
          stopEvidence: stop
        };
      }
      try {
        const full = this.guard.resolveInside(contract.workspace, rel, { name: 'writeFile', mustExist: false });
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, String(this.config.content ?? `task=${contract.taskId}\nattempt=${attempt.id}\n`), 'utf8');
        written.push(rel);
      } catch (error) {
        return {
          status: 'failed',
          error: { code: error.code ?? 'DEMO_WRITE_FAILED', message: `Demo executor write failed: ${error.message}` },
          stopEvidence: stop
        };
      }
    }
    return {
      status: 'completed',
      result: {
        demo: true,
        message: resumed ? 'Demo task resumed and completed.' : 'Demo task completed.',
        input: resumed ? input : null,
        written
      },
      stopEvidence: stop,
      artifacts: written.map((file) => ({ path: file, name: file }))
    };
  }
}

