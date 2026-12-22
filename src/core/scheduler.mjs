import { WbxError, randomId, sleep } from '../util.mjs';

const ACTIVE_STATES = ['running', 'waiting_stop', 'waiting_input', 'unknown'];

export class Scheduler {
  constructor({ service, executors, config, guard, logger, now = () => new Date() }) {
    this.service = service;
    this.executors = executors;
    this.config = config;
    this.guard = guard;
    this.logger = logger;
    this.now = now;
    this.workerId = `worker_${process.pid}_${randomId('w')}`;
    this.running = new Map();
    this.started = false;
    this.stopping = false;
    this.loopPromise = null;
    this.lastExpiryCheck = 0;
    this.service.setCancelHandler((taskId, attemptId, reason) => {
      this.cancelTask(taskId, attemptId, reason).catch((error) => this.logger?.error?.('cancelTask failed', { taskId, error: error.message }));
    });
  }

  start() {
    if (this.started) return this;
    this.started = true;
    this.loopPromise = this._loop().catch((error) => {
      this.logger?.error?.('scheduler loop stopped', { error: error.message, stack: error.stack });
    });
    return this;
  }

  async stop({ drain = true, timeoutMs = 10000 } = {}) {
    this.stopping = true;
    if (drain) {
      const deadline = Date.now() + timeoutMs;
      while (this.running.size > 0 && Date.now() < deadline) await sleep(25);
    }
    const entries = [...this.running.values()];
    for (const entry of entries) {
      entry.shutdown = true;
      entry.controller.abort({ code: 'SHUTDOWN', message: 'Scheduler is shutting down' });
    }
    await Promise.race([
      Promise.allSettled(entries.map((entry) => entry.promise)),
      sleep(Math.min(timeoutMs, 5000))
    ]);
    if (entries.length > 0) {
      try { this.service.recoverInterrupted({ workerId: this.workerId }); } catch (error) { this.logger?.warn?.('recovery after shutdown failed', { error: error.message }); }
    }
    if (this.loopPromise) await this.loopPromise;
  }

  async _loop() {
    while (!this.started || !this.stopping) {
      try {
        this._expireDue();
        const capacity = this._capacityUsed();
        if (capacity < this.config.maxConcurrent) {
          const claim = this.service.claimNextTask(this.workerId, this.config.queue.leaseSeconds);
          if (claim && !claim.exhausted) {
            this._startClaim(claim);
            continue;
          }
        }
      } catch (error) {
        this.logger?.error?.('scheduler iteration failed', { error: error.message, code: error.code });
      }
      await sleep(this.config.queue.pollIntervalMs);
    }
  }

  _capacityUsed() {
    const placeholders = ACTIVE_STATES.map(() => '?').join(', ');
    return this.service.db.get(`SELECT COUNT(*) AS count FROM tasks WHERE state IN (${placeholders})`, ...ACTIVE_STATES).count;
  }

  _expireDue() {
    const now = this.now().toISOString();
    const rows = this.service.db.all(
      "SELECT id, state FROM tasks WHERE deadline_at <= ? AND state NOT IN ('accepted','cancelled','failed','expired')",
      now
    );
    for (const row of rows) {
      const entry = this.running.get(row.id);
      if (entry) {
        if (!entry.deadlineExceeded) {
          entry.deadlineExceeded = true;
          entry.controller.abort({ code: 'DEADLINE_EXCEEDED', message: 'Task deadline exceeded' });
        }
      } else {
        try {
          this.service.expireTask(row.id, { reason: 'deadline_exceeded' });
        } catch (error) {
          this.logger?.warn?.('expireTask failed', { taskId: row.id, error: error.message });
        }
      }
    }
  }

  _startClaim(claim) {
    const entry = {
      taskId: claim.task.id,
      attemptId: claim.attempt.id,
      controller: new AbortController(),
      cancelRequested: false,
      cancelReason: null,
      cancelResult: null,
      deadlineExceeded: false,
      shutdown: false,
      heartbeatTimer: null,
      deadlineTimer: null,
      promise: null
    };
    this.running.set(entry.taskId, entry);
    entry.promise = this._runClaim(claim, entry)
      .catch((error) => this.logger?.error?.('attempt runner crashed', { taskId: entry.taskId, error: error.message, stack: error.stack }))
      .finally(() => {
        if (entry.heartbeatTimer) clearInterval(entry.heartbeatTimer);
        if (entry.deadlineTimer) clearTimeout(entry.deadlineTimer);
        this.running.delete(entry.taskId);
        this.service.notifyIdle();
      });
  }

  async _runClaim(claim, entry) {
    const { contract, attempt } = claim;
    const executor = this.executors.get(contract.execution.executorId);
    if (!executor) {
      await this.service.submitAttemptResult(claim.task.id, attempt.id, {
        status: 'failed',
        error: { code: 'EXECUTOR_UNAVAILABLE', message: `No enabled executor for ${contract.execution.executorId}` },
        stopEvidence: { confirmed: true, source: 'not_dispatched', at: this.now().toISOString() }
      });
      return;
    }
    const deadlineMs = new Date(claim.task.deadline_at).getTime() - this.now().getTime();
    entry.deadlineTimer = setTimeout(() => {
      entry.deadlineExceeded = true;
      entry.controller.abort({ code: 'DEADLINE_EXCEEDED', message: 'Task deadline exceeded' });
    }, Math.max(0, deadlineMs));
    entry.deadlineTimer.unref?.();
    const heartbeatMs = Math.max(1000, Math.floor((this.config.queue.leaseSeconds * 1000) / 3));
    entry.heartbeatTimer = setInterval(() => {
      try {
        const ok = this.service.heartbeat(claim.task.id, attempt.id, this.workerId, this.config.queue.leaseSeconds);
        if (!ok && !entry.shutdown) {
          entry.controller.abort({ code: 'LEASE_LOST', message: 'Scheduler lease was lost' });
        }
      } catch (error) {
        this.logger?.warn?.('heartbeat failed', { taskId: claim.task.id, error: error.message });
      }
    }, heartbeatMs);
    entry.heartbeatTimer.unref?.();

    let before = null;
    if (this.config.verifyScope !== false) {
      try {
        before = this.guard.snapshot(contract.workspace, ['**']);
      } catch (error) {
        this.logger?.warn?.('pre-run workspace snapshot failed', { taskId: claim.task.id, error: error.message });
        before = null;
      }
    }

    const context = {
      task: claim.task,
      contract,
      attempt,
      workspace: contract.workspace,
      signal: entry.controller.signal,
      input: claim.resumeInput ?? null,
      resumed: claim.resumed === true,
      workerId: this.workerId
    };
    let result;
    try {
      result = claim.resumed ? await executor.resume(context) : await executor.execute(context);
    } catch (error) {
      result = {
        status: entry.controller.signal.aborted ? 'unknown' : 'failed',
        error: { code: error.code ?? 'EXECUTOR_ERROR', message: error.message },
        stopEvidence: null
      };
    }
    if (entry.shutdown) return;

    if (before && this.config.verifyScope !== false) {
      try {
        const after = this.guard.snapshot(contract.workspace, ['**']);
        const diff = this.guard.diffSnapshots(before, after);
        const violations = this.guard.changesOutsideScope(diff, contract.scope);
        if (violations.length > 0) {
          result = {
            status: 'failed',
            error: {
              code: 'SCOPE_VIOLATION',
              message: 'Executor modified files outside the declared scope',
              details: { paths: violations }
            },
            stopEvidence: result?.stopEvidence ?? null,
            result: result?.result ?? null
          };
        }
      } catch (error) {
        this.logger?.warn?.('post-run workspace snapshot failed', { taskId: claim.task.id, error: error.message });
      }
    }

    if (entry.deadlineExceeded) {
      try {
        const current = this.service.getTaskView(claim.task.id);
        if (!['accepted', 'cancelled', 'failed', 'expired'].includes(current.state)) {
          this.service.expireTask(claim.task.id, { reason: 'deadline_exceeded' });
        }
      } catch (error) {
        this.logger?.warn?.('deadline finalization failed', { taskId: claim.task.id, error: error.message });
      }
      return;
    }

    if (!result || typeof result !== 'object') {
      result = { status: 'unknown', error: { code: 'EXECUTOR_PROTOCOL_ERROR', message: 'Executor returned no result object' }, stopEvidence: null };
    }

    try {
      const current = this.service.getTaskView(claim.task.id);
      if (current.state === 'waiting_stop' && entry.cancelRequested) {
        const evidence = result.stopEvidence?.confirmed ? result.stopEvidence : entry.cancelResult?.stopEvidence;
        if (evidence?.confirmed) {
          await this.service.confirmStop(claim.task.id, { attemptId: attempt.id, stopEvidence: evidence, result: result.status === 'completed' ? result.result : undefined });
        } else {
          await this.service.submitAttemptResult(claim.task.id, attempt.id, { ...result, status: 'unknown', error: { code: 'OUTCOME_UNKNOWN', message: 'Cancellation did not produce confirmed stop evidence' } });
        }
        return;
      }
      if (result.status === 'completed' && !result.stopEvidence?.confirmed) {
        const cancelResult = await executor.cancel?.(context);
        if (cancelResult?.stopEvidence?.confirmed) {
          await this.service.confirmStop(claim.task.id, { attemptId: attempt.id, stopEvidence: cancelResult.stopEvidence, result: result.result });
          return;
        }
      }
      await this.service.submitAttemptResult(claim.task.id, attempt.id, result);
    } catch (error) {
      if (error?.code === 'INVALID_TRANSITION' || error?.code === 'STALE_ATTEMPT') {
        this.logger?.warn?.('late attempt result ignored', { taskId: claim.task.id, attemptId: attempt.id, error: error.message });
      } else {
        this.logger?.error?.('submitting attempt result failed', { taskId: claim.task.id, attemptId: attempt.id, error: error.message });
      }
    }
  }

  async cancelTask(taskId, attemptId, reason = 'cancelled_by_user') {
    const entry = this.running.get(taskId);
    if (!entry) return false;
    if (entry.cancelRequested) return true;
    entry.cancelRequested = true;
    entry.cancelReason = reason;
    const claim = { task: { id: taskId }, attempt: { id: attemptId ?? entry.attemptId } };
    const executor = this._executorForTask(taskId);
    if (executor) {
      try {
        const view = this.service.getTaskView(taskId);
        entry.cancelResult = await executor.cancel({ task: view, contract: view.contract, attempt: view.currentAttempt, workspace: view.workspace, reason });
      } catch (error) {
        this.logger?.warn?.('executor cancel request failed', { taskId, error: error.message });
      }
    }
    entry.controller.abort({ code: 'CANCELLED', message: reason });
    return true;
  }

  _executorForTask(taskId) {
    try {
      const view = this.service.getTaskView(taskId);
      return this.executors.get(view.execution.executorId);
    } catch {
      return null;
    }
  }

  async waitUntilIdle({ timeoutMs = 30000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.running.size === 0) {
        const queued = this.service.db.get("SELECT COUNT(*) AS count FROM tasks WHERE state = 'queued'").count;
        if (queued === 0) return true;
      }
      await sleep(25);
    }
    return false;
  }
}
