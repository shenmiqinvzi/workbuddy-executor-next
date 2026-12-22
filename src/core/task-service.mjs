import fs from 'node:fs';
import { WbxError, assert, assertInteger, assertPlainObject, assertString, canonicalJson, isPlainObject, parseJson, randomId, redact, sha256 } from '../util.mjs';
import { buildContract, contractHash, contractView, verifyContractIntegrity } from './contract.mjs';
import { enforceModelPolicy, effectivePolicy, resolveSelection } from '../config.mjs';
import { runCommandCheck, validateStopEvidence } from './checks.mjs';

const TERMINAL = new Set(['accepted', 'cancelled', 'failed', 'expired']);
const ACTIVE = new Set(['queued', 'running', 'waiting_input', 'waiting_stop', 'needs_review', 'unknown']);

const TRANSITIONS = {
  queued: new Set(['running', 'cancelled', 'failed', 'expired']),
  running: new Set(['waiting_input', 'waiting_stop', 'needs_review', 'failed', 'cancelled', 'unknown', 'expired']),
  waiting_input: new Set(['queued', 'waiting_stop', 'cancelled', 'failed', 'expired']),
  waiting_stop: new Set(['cancelled', 'needs_review', 'unknown', 'failed', 'expired']),
  needs_review: new Set(['accepted', 'queued', 'cancelled', 'failed', 'expired']),
  failed: new Set(['queued']),
  unknown: new Set(['queued', 'failed', 'cancelled', 'expired']),
  accepted: new Set(),
  cancelled: new Set(),
  expired: new Set()
};

export class TaskService {
  constructor({ db, config, guard, logger, now = () => new Date(), cancelHandler = null }) {
    this.db = db;
    this.config = config;
    this.guard = guard;
    this.logger = logger;
    this.now = now;
    this.cancelHandler = cancelHandler;
    this.idleWaiters = new Set();
  }

  setCancelHandler(handler) {
    this.cancelHandler = handler;
  }

  notifyIdle() {
    for (const waiter of this.idleWaiters) waiter();
    this.idleWaiters.clear();
  }

  nowIso() {
    return this.now().toISOString();
  }

  _taskRow(taskId) {
    const row = this.db.get('SELECT * FROM tasks WHERE id = ?', taskId);
    if (!row) throw new WbxError('NOT_FOUND', `Task not found: ${taskId}`, { status: 404 });
    return row;
  }

  _contract(row) {
    return verifyContractIntegrity(row.contract_json, row.contract_hash);
  }

  _attemptRow(attemptId) {
    return this.db.get('SELECT * FROM attempts WHERE id = ?', attemptId);
  }

  _currentAttempt(taskId) {
    return this.db.get('SELECT * FROM attempts WHERE task_id = ? ORDER BY number DESC LIMIT 1', taskId);
  }

  _latestReview(taskId, attemptId = null) {
    if (attemptId) {
      return this.db.get('SELECT * FROM reviews WHERE task_id = ? AND attempt_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', taskId, attemptId);
    }
    return this.db.get('SELECT * FROM reviews WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', taskId);
  }

  _checks(attemptId) {
    return this.db.all('SELECT * FROM check_runs WHERE attempt_id = ? ORDER BY created_at ASC, rowid ASC', attemptId).map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      exitCode: row.exit_code,
      durationMs: row.duration_ms,
      output: row.output,
      evidenceHash: row.evidence_hash,
      inputDigest: row.input_digest,
      createdAt: row.created_at
    }));
  }

  _artifacts(taskId, attemptId = null) {
    const rows = attemptId
      ? this.db.all('SELECT * FROM artifacts WHERE task_id = ? AND attempt_id = ? ORDER BY created_at ASC', taskId, attemptId)
      : this.db.all('SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at ASC', taskId);
    return rows.map((row) => ({ id: row.id, attemptId: row.attempt_id, name: row.name, path: row.path, sha256: row.sha256, size: row.size, createdAt: row.created_at }));
  }

  _reviews(taskId) {
    return this.db.all('SELECT * FROM reviews WHERE task_id = ? ORDER BY created_at ASC, rowid ASC', taskId).map((row) => ({
      id: row.id,
      taskId: row.task_id,
      attemptId: row.attempt_id,
      verdict: row.verdict,
      summary: row.summary,
      reviewer: row.reviewer,
      independent: Boolean(row.independent),
      checks: parseJson(row.checks_json, []),
      createdAt: row.created_at
    }));
  }

  _attemptView(row) {
    if (!row) return null;
    return {
      id: row.id,
      taskId: row.task_id,
      number: row.number,
      state: row.state,
      selection: parseJson(row.selection_json, null),
      externalId: row.external_id,
      sessionId: row.session_id,
      workspace: row.workspace_path,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      heartbeatAt: row.heartbeat_at,
      result: parseJson(row.result_json, null),
      error: parseJson(row.error_json, null),
      stop: parseJson(row.stop_json, null),
      createdAt: row.created_at
    };
  }

  getTaskView(taskId) {
    const row = this._taskRow(taskId);
    const contract = this._contract(row);
    const attempt = this._currentAttempt(taskId);
    const latestReview = this._latestReview(taskId, attempt?.id ?? null);
    const checks = attempt ? this._checks(attempt.id) : [];
    const stop = parseJson(row.stop_json, null);
    const executor = this.config.executors[contract.execution.executorId];
    const stopValidation = stop && executor ? validateStopEvidence(stop, executor.type, { now: this.now().getTime() }) : { ok: false };
    const acceptedReview = row.accepted_review_id
      ? this.db.get('SELECT * FROM reviews WHERE id = ?', row.accepted_review_id)
      : null;
    const allowedActions = this._allowedActions(row, contract, attempt, latestReview, checks, stopValidation, acceptedReview);
    const view = {
      id: row.id,
      displayState: row.state,
      state: row.state,
      revision: row.revision,
      title: contract.title,
      objective: contract.objective,
      workspace: row.workspace_path,
      scope: contract.scope,
      checkDefinitions: contract.checks,
      timeoutSeconds: contract.timeoutSeconds,
      maxAttempts: row.max_attempts,
      attemptCount: row.attempt_count,
      execution: contract.execution,
      collaboration: contract.collaboration,
      policy: contract.policy,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      deadlineAt: row.deadline_at,
      remainingSeconds: TERMINAL.has(row.state) ? 0 : Math.max(0, Math.floor((new Date(row.deadline_at).getTime() - this.now().getTime()) / 1000)),
      cancelRequested: Boolean(row.cancel_requested),
      cancelReason: row.cancel_reason,
      acceptedReviewId: row.accepted_review_id,
      contractHash: row.contract_hash,
      agreementVersion: contractView(contract, row.contract_hash).agreementVersion,
      currentAttempt: this._attemptView(attempt),
      latestReview: latestReview ? this._reviewView(latestReview) : null,
      acceptedReview: acceptedReview ? this._reviewView(acceptedReview) : null,
      checks: checks,
      artifacts: attempt ? this._artifacts(taskId, attempt.id) : [],
      stop,
      stopConfirmed: Boolean(stopValidation.ok),
      pendingStatus: row.pending_status ?? null,
      result: parseJson(row.result_json, null),
      error: parseJson(row.error_json, null),
      allowedActions,
      contract: contractView(contract, row.contract_hash)
    };
    return view;
  }

  _reviewView(row) {
    return {
      id: row.id,
      taskId: row.task_id,
      attemptId: row.attempt_id,
      verdict: row.verdict,
      summary: row.summary,
      reviewer: row.reviewer,
      independent: Boolean(row.independent),
      checks: parseJson(row.checks_json, []),
      createdAt: row.created_at
    };
  }

  _allowedActions(row, contract, attempt, review, checks, stopValidation, acceptedReview) {
    const actions = [];
    const deadlineOpen = new Date(row.deadline_at).getTime() > this.now().getTime();
    if (['queued', 'running', 'waiting_input', 'needs_review'].includes(row.state)) actions.push('cancel');
    if (['waiting_stop', 'unknown'].includes(row.state)) actions.push('confirm_stop');
    if (row.state === 'waiting_input') actions.push('resume');
    if (row.state === 'needs_review') {
      const checksPassed = checks.length > 0 && checks.every((check) => check.status === 'passed');
      const reviewPassed = review?.verdict === 'passed' && Boolean(review?.independent);
      if (reviewPassed && checksPassed && stopValidation.ok) actions.push('accept');
      if (row.attempt_count < row.max_attempts && deadlineOpen) actions.push('rework');
    }
    if (row.state === 'failed' && row.attempt_count < row.max_attempts && deadlineOpen) actions.push('rework');
    return actions;
  }

  listTasks({ state = null, executorId = null, limit = 100, offset = 0 } = {}) {
    const clauses = [];
    const params = [];
    if (state) { clauses.push('state = ?'); params.push(state); }
    if (executorId) { clauses.push("json_extract(selection_json, '$.executorId') = ?"); params.push(executorId); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.all(`SELECT id FROM tasks ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`, ...params, limit, offset);
    const total = this.db.get(`SELECT COUNT(*) AS count FROM tasks ${where}`, ...params).count;
    return { tasks: rows.map((row) => this.getTaskView(row.id)), total, limit, offset };
  }

  listEvents(taskId, { after = 0, limit = 500 } = {}) {
    this._taskRow(taskId);
    const rows = this.db.all('SELECT * FROM events WHERE task_id = ? AND id > ? ORDER BY id ASC LIMIT ?', taskId, after, limit);
    const events = rows.map((row) => ({
      id: row.id,
      taskId: row.task_id,
      seq: row.seq,
      type: row.type,
      payload: parseJson(row.payload_json, {}),
      actor: row.actor,
      attemptId: row.attempt_id,
      createdAt: row.created_at
    }));
    const nextCursor = events.length ? events[events.length - 1].id : after;
    return { events, nextCursor };
  }

  listReviews(taskId) {
    this._taskRow(taskId);
    return this._reviews(taskId);
  }

  listChecks(taskId) {
    this._taskRow(taskId);
    const attempt = this._currentAttempt(taskId);
    return attempt ? this._checks(attempt.id) : [];
  }

  listAttempts(taskId) {
    this._taskRow(taskId);
    return this.db.all('SELECT * FROM attempts WHERE task_id = ? ORDER BY number ASC', taskId).map((row) => this._attemptView(row));
  }

  listPlans() {
    return this.db.all('SELECT plan_id, revision, task_id, consumed_at FROM plans ORDER BY plan_id ASC, revision ASC').map((row) => ({
      planId: row.plan_id,
      revision: row.revision,
      taskId: row.task_id,
      consumedAt: row.consumed_at
    }));
  }

  _emit(taskId, type, payload = {}, { actor = 'system', attemptId = null } = {}) {
    const now = this.nowIso();
    const seq = (this.db.get('SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE task_id = ?', taskId)?.seq ?? 0) + 1;
    const result = this.db.run(
      'INSERT INTO events(task_id, seq, type, payload_json, actor, attempt_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      taskId, seq, type, JSON.stringify(payload ?? {}), actor, attemptId, now
    );
    return { id: Number(result.lastInsertRowid), seq, type };
  }

  _audit(action, taskId, detail = {}, actor = 'system') {
    this.db.run(
      'INSERT INTO audit_log(ts, actor, action, task_id, detail_json) VALUES (?, ?, ?, ?, ?)',
      this.nowIso(), actor, action, taskId ?? null, JSON.stringify(redact(detail))
    );
  }

  _assertRevision(row, expectedRevision) {
    if (expectedRevision === undefined || expectedRevision === null) return;
    assertInteger(expectedRevision, 'expectedRevision', { min: 1 });
    if (row.revision !== expectedRevision) {
      throw new WbxError('STALE_REVISION', `Task revision changed (expected ${expectedRevision}, actual ${row.revision})`, {
        status: 409,
        details: { expected: expectedRevision, actual: row.revision }
      });
    }
  }

  _assertAttempt(attempt, expectedAttemptId) {
    if (!expectedAttemptId) return;
    if (!attempt || attempt.id !== expectedAttemptId) {
      throw new WbxError('STALE_ATTEMPT', 'The referenced attempt is not the current attempt', {
        status: 409,
        details: { expected: expectedAttemptId, actual: attempt?.id ?? null }
      });
    }
  }

  _transition(row, to, { expectedRevision = null, eventType = null, eventPayload = {}, actor = 'system', attemptId = null, patch = {} } = {}) {
    this._assertRevision(row, expectedRevision);
    if (row.state === to) return row;
    if (!TRANSITIONS[row.state]?.has(to)) {
      throw new WbxError('INVALID_TRANSITION', `Task state cannot move from ${row.state} to ${to}`, {
        status: 409,
        details: { from: row.state, to }
      });
    }
    const now = this.nowIso();
    const columns = ['state', 'revision', 'updated_at'];
    const values = [to, row.revision + 1, now];
    for (const [key, value] of Object.entries(patch)) {
      columns.push(key);
      values.push(value === undefined ? null : value);
    }
    const assignments = columns.map((column) => `${column} = ?`).join(', ');
    const result = this.db.run(`UPDATE tasks SET ${assignments} WHERE id = ? AND revision = ?`, ...values, row.id, row.revision);
    if (result.changes !== 1) {
      throw new WbxError('STALE_REVISION', 'Task changed while applying a transition', { status: 409 });
    }
    const updated = this._taskRow(row.id);
    if (eventType) {
      this._emit(row.id, eventType, { from: row.state, to, ...eventPayload }, { actor, attemptId });
    }
    return updated;
  }

  _operation({ operationId, kind, taskId = null, request = {}, actor = 'user' }, fn) {
    assertString(operationId, 'operationId', { min: 1, max: 200 });
    const requestHash = sha256(canonicalJson({ kind, taskId, request }));
    return this.db.transaction(() => {
      const existing = this.db.get('SELECT * FROM operations WHERE operation_id = ?', operationId);
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new WbxError('OPERATION_CONFLICT', `Operation ${operationId} was already used with a different request`, {
            status: 409,
            details: { operationId }
          });
        }
        return parseJson(existing.response_json, null);
      }
      const result = fn();
      this.db.run(
        'INSERT INTO operations(operation_id, task_id, kind, request_hash, response_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        operationId, taskId, kind, requestHash, JSON.stringify(result), this.nowIso()
      );
      this._audit(kind, taskId, { operationId, actor, ...request }, actor);
      return result;
    });
  }

  registerPlan({ planId, revision, actor = 'user' }) {
    assertString(planId, 'planId', { min: 1, max: 128 });
    assertInteger(revision, 'revision', { min: 0, max: 1_000_000 });
    return this.db.transaction(() => {
      const existing = this.db.get('SELECT * FROM plans WHERE plan_id = ? AND revision = ?', planId, revision);
      if (existing) {
        return { planId, revision, taskId: existing.task_id, consumedAt: existing.consumed_at };
      }
      this.db.run('INSERT INTO plans(plan_id, revision, task_id, consumed_at) VALUES (?, ?, NULL, NULL)', planId, revision);
      this._audit('plan.registered', null, { planId, revision, actor }, actor);
      return { planId, revision, taskId: null, consumedAt: null };
    });
  }

  _consumePlan(collaboration, taskId, actor) {
    if (!collaboration?.planId) return;
    const row = this.db.get('SELECT * FROM plans WHERE plan_id = ? AND revision = ?', collaboration.planId, collaboration.expectedPlanRevision);
    if (!row) {
      throw new WbxError('PLAN_NOT_FOUND', `Plan revision is not registered: ${collaboration.planId}@${collaboration.expectedPlanRevision}`, { status: 400 });
    }
    if (row.task_id) {
      throw new WbxError('PLAN_ALREADY_CONSUMED', `Plan revision was already consumed by ${row.task_id}`, { status: 409 });
    }
    const result = this.db.run('UPDATE plans SET task_id = ?, consumed_at = ? WHERE plan_id = ? AND revision = ? AND task_id IS NULL', taskId, this.nowIso(), collaboration.planId, collaboration.expectedPlanRevision);
    if (result.changes !== 1) throw new WbxError('PLAN_ALREADY_CONSUMED', 'Plan revision was consumed concurrently', { status: 409 });
    this._audit('plan.consumed', taskId, { planId: collaboration.planId, revision: collaboration.expectedPlanRevision, actor }, actor);
  }

  createTask(input, { operationId, actor = 'user' } = {}) {
    assertPlainObject(input, 'contract');
    assertString(operationId, 'operationId', { min: 1, max: 200 });
    const workspacePath = this.guard.resolveWorkspace(input.workspace);
    const taskId = input.taskId ?? `task_${sha256(operationId).slice(0, 20)}`;
    let createdAt = input.createdAt;
    if (!createdAt) {
      const existing = this.db.get('SELECT contract_json FROM tasks WHERE id = ?', taskId);
      if (existing) {
        const existingContract = parseJson(existing.contract_json, null);
        if (existingContract?.createdAt) createdAt = existingContract.createdAt;
      }
    }
    const contract = buildContract({ ...input, taskId, ...(createdAt ? { createdAt } : {}) }, { workspacePath, now: this.nowIso() });
    const { executor, model } = resolveSelection(this.config, contract.execution);
    enforceModelPolicy(contract.execution, model, contract.policy);
    if (executor.type === 'dsh') {
      if (!contract.collaboration?.planId || !contract.collaboration?.sessionId) {
        throw new WbxError('INPUT_REQUIRED', 'DSH tasks require collaboration.planId, collaboration.expectedPlanRevision and collaboration.sessionId', { status: 428 });
      }
    }
    const hash = contractHash(contract);
    const request = { contractHash: hash, contract };
    return this._operation({ operationId, kind: 'task.create', taskId: contract.taskId, request, actor }, () => {
      const existing = this.db.get('SELECT * FROM tasks WHERE id = ?', contract.taskId);
      if (existing) {
        if (existing.contract_hash !== hash) {
          throw new WbxError('TASK_CONFLICT', `Task ${contract.taskId} already exists with a different contract`, {
            status: 409,
            details: { taskId: contract.taskId, existingHash: existing.contract_hash, requestedHash: hash }
          });
        }
        return this.getTaskView(contract.taskId);
      }
      this._consumePlan(contract.collaboration, contract.taskId, actor);
      const now = this.nowIso();
      const deadlineAt = new Date(this.now().getTime() + contract.timeoutSeconds * 1000).toISOString();
      this.db.run(
        `INSERT INTO tasks(id, contract_json, contract_hash, revision, state, attempt_count, max_attempts, selection_json, workspace_path, created_at, updated_at, deadline_at, last_operation_id)
         VALUES (?, ?, ?, 1, 'queued', 0, ?, ?, ?, ?, ?, ?, ?)`,
        contract.taskId, canonicalJson(contract), hash, contract.maxAttempts, JSON.stringify(contract.execution), workspacePath, now, now, deadlineAt, operationId
      );
      this._emit(contract.taskId, 'task.created', { state: 'queued', contractHash: hash, agreementVersion: contractView(contract, hash).agreementVersion }, { actor });
      this._audit('task.created', contract.taskId, { executorId: contract.execution.executorId, modelId: contract.execution.modelId, actor }, actor);
      return this.getTaskView(contract.taskId);
    });
  }

  claimNextTask(workerId, leaseSeconds = this.config.queue.leaseSeconds) {
    assertString(workerId, 'workerId', { min: 1, max: 128 });
    return this.db.transaction(() => {
      const now = this.nowIso();
      const row = this.db.get(
        `SELECT * FROM tasks WHERE state = 'queued' AND deadline_at > ?
           AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)
         ORDER BY created_at ASC, rowid ASC LIMIT 1`,
        now, now
      );
      if (!row) return null;
      const contract = this._contract(row);
      if (row.attempt_count >= row.max_attempts) {
        const error = { code: 'ATTEMPT_LIMIT', message: 'No attempts remain for this task' };
        const updated = this._transition(row, 'failed', {
          actor: 'system',
          eventType: 'task.failed',
          eventPayload: { error },
          patch: { error_json: JSON.stringify(error), finished_at: now, lease_owner: null, lease_expires_at: null }
        });
        return { exhausted: true, task: this.getTaskView(updated.id) };
      }
      const leaseExpires = new Date(this.now().getTime() + leaseSeconds * 1000).toISOString();
      if (row.resume_attempt_id) {
        const attempt = this._attemptRow(row.resume_attempt_id);
        if (!attempt || attempt.state !== 'waiting_input') {
          throw new WbxError('STALE_ATTEMPT', 'Queued resume does not reference a waiting_input attempt', { status: 409 });
        }
        const resumeInput = parseJson(row.resume_input_json, null);
        this.db.run('UPDATE attempts SET state = ?, heartbeat_at = ? WHERE id = ?', 'running', now, attempt.id);
        this.db.run(
          `UPDATE tasks SET state = 'running', revision = revision + 1, updated_at = ?, lease_owner = ?, lease_expires_at = ?,
             resume_attempt_id = NULL, resume_input_json = NULL, started_at = COALESCE(started_at, ?)
           WHERE id = ? AND revision = ?`,
          now, workerId, leaseExpires, now, row.id, row.revision
        );
        this._emit(row.id, 'attempt.resumed', { attemptId: attempt.id, number: attempt.number }, { actor: 'system', attemptId: attempt.id });
        return {
          task: this._taskRow(row.id),
          contract,
          selection: contract.execution,
          attempt: this._attemptRow(attempt.id),
          resumeInput,
          resumed: true,
          workerId
        };
      }
      const number = row.attempt_count + 1;
      const attemptId = randomId('att');
      this.db.run(
        `INSERT INTO attempts(id, task_id, number, state, selection_json, workspace_path, started_at, heartbeat_at, created_at)
         VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
        attemptId, row.id, number, JSON.stringify(contract.execution), row.workspace_path, now, now, now
      );
      this.db.run(
        `UPDATE tasks SET state = 'running', revision = revision + 1, updated_at = ?, lease_owner = ?, lease_expires_at = ?,
           attempt_count = ?, started_at = COALESCE(started_at, ?)
         WHERE id = ? AND revision = ?`,
        now, workerId, leaseExpires, number, now, row.id, row.revision
      );
      this._emit(row.id, 'attempt.started', { attemptId, number }, { actor: 'system', attemptId });
      return {
        task: this._taskRow(row.id),
        contract,
        selection: contract.execution,
        attempt: this._attemptRow(attemptId),
        resumeInput: null,
        resumed: false,
        workerId
      };
    });
  }

  heartbeat(taskId, attemptId, workerId, leaseSeconds = this.config.queue.leaseSeconds) {
    const now = this.nowIso();
    const leaseExpires = new Date(this.now().getTime() + leaseSeconds * 1000).toISOString();
    const result = this.db.run(
      `UPDATE tasks SET lease_expires_at = ? WHERE id = ? AND lease_owner = ? AND state IN ('running', 'waiting_input', 'waiting_stop')`,
      leaseExpires, taskId, workerId
    );
    this.db.run('UPDATE attempts SET heartbeat_at = ? WHERE id = ? AND task_id = ?', now, attemptId, taskId);
    return result.changes === 1;
  }

  _updateAttempt(attemptId, patch) {
    const columns = Object.keys(patch);
    const values = columns.map((column) => patch[column] === undefined ? null : patch[column]);
    const assignments = columns.map((column) => `${column} = ?`).join(', ');
    this.db.run(`UPDATE attempts SET ${assignments} WHERE id = ?`, ...values, attemptId);
  }

  async submitAttemptResult(taskId, attemptId, result, { actor = 'system' } = {}) {
    assertPlainObject(result, 'result');
    const status = result.status;
    assert(['completed', 'failed', 'cancelled', 'waiting_input', 'unknown'].includes(status), 'VALIDATION_FAILED', `Unsupported executor result status: ${status}`);
    const row = this._taskRow(taskId);
    const contract = this._contract(row);
    const attempt = this._attemptRow(attemptId);
    if (!attempt || attempt.task_id !== taskId) throw new WbxError('STALE_ATTEMPT', 'Attempt does not belong to the task', { status: 409 });
    const current = this._currentAttempt(taskId);
    if (!current || current.id !== attemptId) throw new WbxError('STALE_ATTEMPT', 'Attempt is no longer current', { status: 409 });
    if (!['running', 'waiting_stop'].includes(row.state)) {
      throw new WbxError('INVALID_TRANSITION', `Cannot submit a result while task is ${row.state}`, { status: 409 });
    }
    const now = this.nowIso();
    const executor = this.config.executors[contract.execution.executorId];
    const stop = result.stopEvidence ?? null;
    const stopValidation = stop ? validateStopEvidence(stop, executor?.type, { now: this.now().getTime() }) : { ok: false };
    let runChecks = false;

    if (status === 'waiting_input') {
      if (row.state !== 'running') throw new WbxError('INVALID_TRANSITION', 'Only a running task can wait for input', { status: 409 });
      const payload = { prompt: result.prompt ?? result.result ?? null, sessionId: result.sessionId ?? attempt.session_id ?? null };
      this.db.transaction(() => {
        this._updateAttempt(attemptId, {
          state: 'waiting_input',
          heartbeat_at: now,
          result_json: JSON.stringify(payload),
          session_id: result.sessionId ?? attempt.session_id,
          external_id: result.externalId ?? attempt.external_id
        });
        this._transition(row, 'waiting_input', {
          actor,
          attemptId,
          eventType: 'attempt.waiting_input',
          eventPayload: payload,
          patch: { lease_owner: null, lease_expires_at: null }
        });
      });
      return this.getTaskView(taskId);
    }

    if (status === 'completed') {
      if (!stopValidation.ok) {
        this.db.transaction(() => {
          this._updateAttempt(attemptId, {
            state: 'waiting_stop',
            heartbeat_at: now,
            result_json: JSON.stringify(result.result ?? null),
            stop_json: stop ? JSON.stringify(stop) : null,
            session_id: result.sessionId ?? attempt.session_id,
            external_id: result.externalId ?? attempt.external_id
          });
          if (row.state === 'running') {
            this._transition(row, 'waiting_stop', {
              actor,
              attemptId,
              eventType: 'report.received',
              eventPayload: { status: 'completed', stopConfirmed: false, reason: stopValidation.reason ?? 'missing_stop_evidence' },
              patch: { result_json: JSON.stringify(result.result ?? null), stop_json: stop ? JSON.stringify(stop) : null }
            });
          } else {
            this._emit(taskId, 'report.received', { status: 'completed', stopConfirmed: false }, { actor, attemptId });
          }
        });
        return this.getTaskView(taskId);
      }
      const artifacts = this._recordArtifacts(taskId, attemptId, contract, result.artifacts ?? []);
      this.db.transaction(() => {
        this._updateAttempt(attemptId, {
          state: 'completed',
          ended_at: now,
          heartbeat_at: now,
          result_json: JSON.stringify(result.result ?? null),
          stop_json: JSON.stringify(stop),
          session_id: result.sessionId ?? attempt.session_id,
          external_id: result.externalId ?? attempt.external_id
        });
        const targetState = row.state === 'waiting_stop' && row.cancel_requested ? 'cancelled' : 'needs_review';
        if (targetState === 'cancelled') {
          this._transition(row, 'cancelled', {
            actor,
            attemptId,
            eventType: 'task.cancelled',
            eventPayload: { reason: row.cancel_reason ?? 'cancelled_by_user', stopConfirmed: true },
            patch: { result_json: JSON.stringify(result.result ?? null), stop_json: JSON.stringify(stop), finished_at: now, lease_owner: null, lease_expires_at: null }
          });
        } else {
          this._transition(row, 'needs_review', {
            actor,
            attemptId,
            eventType: 'attempt.completed',
            eventPayload: { status: 'completed', stopConfirmed: true, artifacts: artifacts.length },
            patch: { result_json: JSON.stringify(result.result ?? null), stop_json: JSON.stringify(stop), lease_owner: null, lease_expires_at: null }
          });
          runChecks = true;
        }
      });
      if (runChecks) await this.runAutomatedChecks(taskId, attemptId);
      return this.getTaskView(taskId);
    }

    if (status === 'cancelled') {
      if (!stopValidation.ok) {
        this.db.transaction(() => {
          this._updateAttempt(attemptId, { state: 'waiting_stop', stop_json: stop ? JSON.stringify(stop) : null, heartbeat_at: now });
          if (row.state === 'running') {
            this._transition(row, 'waiting_stop', {
              actor,
              attemptId,
              eventType: 'task.cancel_requested',
              eventPayload: { reason: 'executor_cancel_unconfirmed', stopConfirmed: false }
            });
          }
        });
        return this.getTaskView(taskId);
      }
      this.db.transaction(() => {
        this._updateAttempt(attemptId, { state: 'cancelled', ended_at: now, stop_json: JSON.stringify(stop) });
        this._transition(row, 'cancelled', {
          actor,
          attemptId,
          eventType: 'task.cancelled',
          eventPayload: { stopConfirmed: true },
          patch: { stop_json: JSON.stringify(stop), finished_at: now, lease_owner: null, lease_expires_at: null, cancel_requested: 1 }
        });
      });
      return this.getTaskView(taskId);
    }

    if (status === 'failed') {
      const error = result.error ?? { code: 'EXECUTOR_FAILED', message: 'Executor reported failure' };
      if (!stopValidation.ok) {
        this.db.transaction(() => {
          this._updateAttempt(attemptId, {
            state: 'waiting_stop',
            error_json: JSON.stringify(error),
            stop_json: stop ? JSON.stringify(stop) : null,
            result_json: result.result === undefined ? null : JSON.stringify(result.result),
            heartbeat_at: now
          });
          if (row.state === 'running') {
            this._transition(row, 'waiting_stop', {
              actor,
              attemptId,
              eventType: 'report.received',
              eventPayload: { status: 'failed', stopConfirmed: false, reason: stopValidation.reason ?? 'missing_stop_evidence' },
              patch: {
                error_json: JSON.stringify(error),
                stop_json: stop ? JSON.stringify(stop) : null,
                pending_status: 'failed',
                pending_error_json: JSON.stringify(error)
              }
            });
          } else {
            this.db.run(
              'UPDATE tasks SET pending_status = ?, pending_error_json = ?, error_json = ?, stop_json = ?, updated_at = ? WHERE id = ?',
              'failed', JSON.stringify(error), JSON.stringify(error), stop ? JSON.stringify(stop) : null, now, taskId
            );
            this._emit(taskId, 'report.received', { status: 'failed', stopConfirmed: false }, { actor, attemptId });
          }
        });
        return this.getTaskView(taskId);
      }
      this.db.transaction(() => {
        this._updateAttempt(attemptId, {
          state: 'failed',
          ended_at: now,
          error_json: JSON.stringify(error),
          stop_json: stop ? JSON.stringify(stop) : null,
          result_json: result.result === undefined ? null : JSON.stringify(result.result)
        });
        const target = row.cancel_requested ? 'cancelled' : 'failed';
        this._transition(row, target, {
          actor,
          attemptId,
          eventType: target === 'cancelled' ? 'task.cancelled' : 'task.failed',
          eventPayload: { error, stopConfirmed: true },
          patch: {
            error_json: JSON.stringify(error),
            stop_json: JSON.stringify(stop),
            pending_status: null,
            pending_error_json: null,
            finished_at: now,
            lease_owner: null,
            lease_expires_at: null
          }
        });
      });
      return this.getTaskView(taskId);
    }

    // unknown
    this.db.transaction(() => {
      this._updateAttempt(attemptId, { state: 'unknown', error_json: JSON.stringify(result.error ?? { code: 'OUTCOME_UNKNOWN', message: 'Executor outcome is unknown' }) });
      this._transition(row, 'unknown', {
        actor,
        attemptId,
        eventType: 'task.unknown',
        eventPayload: { reason: result.error?.message ?? 'executor_outcome_unknown' },
        patch: { error_json: JSON.stringify(result.error ?? { code: 'OUTCOME_UNKNOWN', message: 'Executor outcome is unknown' }), lease_owner: null, lease_expires_at: null }
      });
    });
    return this.getTaskView(taskId);
  }

  _recordArtifacts(taskId, attemptId, contract, artifacts) {
    const recorded = [];
    if (!Array.isArray(artifacts)) return recorded;
    for (const artifact of artifacts.slice(0, 100)) {
      if (!isPlainObject(artifact) || typeof artifact.path !== 'string') continue;
      try {
        const full = this.guard.resolveInside(contract.workspace, artifact.path, { name: 'artifact.path', mustExist: true });
        const info = fs.statSync(full);
        if (!info.isFile()) continue;
        const hash = sha256(fs.readFileSync(full));
        const id = randomId('art');
        this.db.run(
          'INSERT INTO artifacts(id, task_id, attempt_id, name, path, sha256, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          id, taskId, attemptId, artifact.name ?? artifact.path, artifact.path, hash, info.size, this.nowIso()
        );
        recorded.push(id);
      } catch (error) {
        this._emit(taskId, 'artifact.rejected', { path: artifact.path, reason: error.message }, { actor: 'system', attemptId });
      }
    }
    return recorded;
  }

  async runAutomatedChecks(taskId, attemptId) {
    const row = this._taskRow(taskId);
    const contract = this._contract(row);
    const attempt = this._attemptRow(attemptId);
    if (!attempt) throw new WbxError('STALE_ATTEMPT', 'Attempt not found', { status: 409 });
    if (row.state !== 'needs_review') return this.getTaskView(taskId);
    const current = this._currentAttempt(taskId);
    if (!current || current.id !== attemptId) return this.getTaskView(taskId);
    const existing = this.db.get("SELECT * FROM reviews WHERE task_id = ? AND attempt_id = ? AND reviewer = 'system:command-checks' ORDER BY created_at DESC LIMIT 1", taskId, attemptId);
    if (existing) return this.getTaskView(taskId);
    const checkResults = [];
    for (const check of contract.checks) {
      const result = await runCommandCheck(check, {
        workspace: contract.workspace,
        guard: this.guard,
        timeoutMs: check.timeoutSeconds * 1000,
        logger: this.logger,
        extraEnv: { WBX_TASK_ID: taskId, WBX_ATTEMPT_ID: attemptId }
      });
      let inputDigest = result.inputDigest;
      try {
        inputDigest = this.guard.snapshot(contract.workspace, check.inputs?.length ? check.inputs : ['**']).digest;
      } catch {
        // Preserve the pre-check digest when the post-check snapshot cannot be taken.
      }
      const id = randomId('chk');
      this.db.run(
        `INSERT INTO check_runs(id, task_id, attempt_id, name, status, exit_code, duration_ms, output, created_at, evidence_hash, input_digest)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, taskId, attemptId, result.name, result.status, result.exitCode, result.durationMs, result.output, this.nowIso(), result.evidenceHash, inputDigest
      );
      checkResults.push({ ...result, id });
      this._emit(taskId, 'check.completed', { checkId: id, name: result.name, status: result.status, exitCode: result.exitCode, durationMs: result.durationMs }, { actor: 'system', attemptId });
    }
    let verdict = 'passed';
    if (checkResults.length === 0) verdict = 'manual_required';
    else if (checkResults.some((item) => item.status === 'failed')) verdict = 'failed';
    else if (checkResults.some((item) => item.status === 'checker_error' || item.status === 'unknown')) verdict = 'manual_required';
    else if (!checkResults.every((item) => item.status === 'passed')) verdict = 'manual_required';
    const summary = checkResults.length === 0
      ? 'No command checks were defined; independent manual review is required.'
      : `${checkResults.filter((item) => item.status === 'passed').length}/${checkResults.length} checks passed; verdict=${verdict}.`;
    const reviewId = randomId('rev');
    this.db.transaction(() => {
      const latest = this._taskRow(taskId);
      if (latest.state !== 'needs_review' || latest.revision !== row.revision) {
        throw new WbxError('EVIDENCE_STALE', 'Task changed while checks were running', { status: 409 });
      }
      this.db.run(
        `INSERT INTO reviews(id, task_id, attempt_id, verdict, summary, reviewer, independent, checks_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        reviewId, taskId, attemptId, verdict, summary, 'system:command-checks', JSON.stringify(checkResults.map((item) => ({
          name: item.name, status: item.status, exitCode: item.exitCode, durationMs: item.durationMs, evidenceHash: item.evidenceHash
        }))), this.nowIso()
      );
      this.db.run('UPDATE tasks SET revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?', this.nowIso(), taskId, latest.revision);
      this._emit(taskId, 'checks.completed', { reviewId, verdict, count: checkResults.length }, { actor: 'system', attemptId });
      this._emit(taskId, 'review.created', { reviewId, verdict, reviewer: 'system:command-checks' }, { actor: 'system', attemptId });
    });
    return this.getTaskView(taskId);
  }

  createManualReview(taskId, { operationId, expectedRevision, expectedAttemptId = null, verdict = 'passed', summary = '', reviewer = 'user', independent = true, actor = 'user' } = {}) {
    assert(['passed', 'failed'].includes(verdict), 'VALIDATION_FAILED', 'Manual review verdict must be passed or failed');
    assertString(summary, 'summary', { min: 1, max: 4000 });
    assertString(reviewer, 'reviewer', { min: 1, max: 120 });
    return this._operation({ operationId, kind: 'review.create', taskId, request: { expectedRevision, expectedAttemptId, verdict, summary, reviewer, independent }, actor }, () => {
      const row = this._taskRow(taskId);
      this._assertRevision(row, expectedRevision);
      if (row.state !== 'needs_review') throw new WbxError('INVALID_TRANSITION', `Reviews require needs_review state, current=${row.state}`, { status: 409 });
      const attempt = this._currentAttempt(taskId);
      this._assertAttempt(attempt, expectedAttemptId);
      const id = randomId('rev');
      this.db.run(
        `INSERT INTO reviews(id, task_id, attempt_id, verdict, summary, reviewer, independent, checks_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?)`,
        id, taskId, attempt.id, verdict, summary, reviewer, independent ? 1 : 0, this.nowIso()
      );
      this.db.run('UPDATE tasks SET revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?', this.nowIso(), taskId, row.revision);
      this._emit(taskId, 'review.created', { reviewId: id, verdict, reviewer }, { actor, attemptId: attempt.id });
      return { review: this._reviewView(this.db.get('SELECT * FROM reviews WHERE id = ?', id)), task: this.getTaskView(taskId) };
    });
  }

  acceptTask(taskId, { operationId, expectedRevision, expectedAttemptId = null, reviewId = null, actor = 'user' } = {}) {
    return this._operation({ operationId, kind: 'task.accept', taskId, request: { expectedRevision, expectedAttemptId, reviewId }, actor }, () => {
      const row = this._taskRow(taskId);
      this._assertRevision(row, expectedRevision);
      if (row.state !== 'needs_review') throw new WbxError('INVALID_TRANSITION', `Task is not ready for acceptance (state=${row.state})`, { status: 409 });
      const contract = this._contract(row);
      const attempt = this._currentAttempt(taskId);
      this._assertAttempt(attempt, expectedAttemptId);
      const reviewRow = reviewId
        ? this.db.get('SELECT * FROM reviews WHERE id = ? AND task_id = ?', reviewId, taskId)
        : this._latestReview(taskId, attempt?.id ?? null);
      if (!reviewRow) throw new WbxError('EVIDENCE_STALE', 'No review exists for the current attempt', { status: 409 });
      if (reviewRow.attempt_id !== attempt.id) throw new WbxError('STALE_ATTEMPT', 'Review belongs to a different attempt', { status: 409 });
      const latestReview = this._latestReview(taskId, attempt.id);
      if (!latestReview || latestReview.id !== reviewRow.id) {
        throw new WbxError('EVIDENCE_STALE', 'The selected review is no longer the latest review for the current attempt', { status: 409 });
      }
      if (!reviewRow.independent) throw new WbxError('CHECKS_INCOMPLETE', 'Acceptance requires an independent review', { status: 409 });
      if (reviewRow.verdict !== 'passed') throw new WbxError('CHECKS_INCOMPLETE', `Review verdict is ${reviewRow.verdict}, not passed`, { status: 409 });
      const checks = this.db.all('SELECT * FROM check_runs WHERE task_id = ? AND attempt_id = ? ORDER BY created_at ASC', taskId, attempt.id);
      if (checks.length === 0) throw new WbxError('CHECKS_INCOMPLETE', 'At least one command check is required before acceptance', { status: 409 });
      const failed = checks.filter((check) => check.status !== 'passed');
      if (failed.length > 0) throw new WbxError('CHECKS_INCOMPLETE', 'Not all command checks passed', { status: 409, details: { checks: failed.map((c) => ({ name: c.name, status: c.status })) } });
      for (const checkRow of checks) {
        const definition = contract.checks.find((item) => item.name === checkRow.name);
        if (!definition) continue;
        const snapshot = this.guard.snapshot(contract.workspace, definition.inputs?.length ? definition.inputs : ['**']);
        if (checkRow.input_digest && snapshot.digest !== checkRow.input_digest) {
          throw new WbxError('EVIDENCE_STALE', `Inputs for check ${checkRow.name} changed after the check ran`, {
            status: 409,
            details: { check: checkRow.name, expected: checkRow.input_digest, actual: snapshot.digest }
          });
        }
      }
      const stop = parseJson(row.stop_json, null);
      const executor = this.config.executors[contract.execution.executorId];
      const stopValidation = validateStopEvidence(stop, executor?.type, { now: this.now().getTime() });
      if (!stopValidation.ok) throw new WbxError('STOP_UNCONFIRMED', `Stop is not confirmed (${stopValidation.reason})`, { status: 409 });
      const updated = this._transition(row, 'accepted', {
        actor,
        attemptId: attempt.id,
        eventType: 'task.accepted',
        eventPayload: { reviewId: reviewRow.id, reviewer: reviewRow.reviewer },
        patch: { accepted_review_id: reviewRow.id, finished_at: this.nowIso(), lease_owner: null, lease_expires_at: null }
      });
      return this.getTaskView(updated.id);
    });
  }

  requestCancel(taskId, { operationId, expectedRevision, expectedAttemptId = null, reason = 'cancelled_by_user', actor = 'user' } = {}) {
    const result = this._operation({ operationId, kind: 'task.cancel', taskId, request: { expectedRevision, expectedAttemptId, reason }, actor }, () => {
      const row = this._taskRow(taskId);
      this._assertRevision(row, expectedRevision);
      const contract = this._contract(row);
      const attempt = this._currentAttempt(taskId);
      this._assertAttempt(attempt, expectedAttemptId);
      if (TERMINAL.has(row.state)) throw new WbxError('CANCELLED_TERMINAL', `Task is already terminal (${row.state})`, { status: 409 });
      const now = this.nowIso();
      if (row.state === 'queued') {
        const stop = { confirmed: true, source: 'not_dispatched', at: now };
        const updated = this._transition(row, 'cancelled', {
          actor,
          eventType: 'task.cancelled',
          eventPayload: { reason, stopConfirmed: true, stopSource: 'not_dispatched' },
          patch: { cancel_requested: 1, cancel_reason: reason, stop_json: JSON.stringify(stop), finished_at: now }
        });
        return this.getTaskView(updated.id);
      }
      if (row.state === 'needs_review') {
        const stop = parseJson(row.stop_json, null);
        const executor = this.config.executors[contract.execution.executorId];
        const validation = validateStopEvidence(stop, executor?.type, { now: this.now().getTime() });
        if (!validation.ok) throw new WbxError('STOP_UNCONFIRMED', `Stop is not confirmed (${validation.reason})`, { status: 409 });
        const updated = this._transition(row, 'cancelled', {
          actor,
          eventType: 'task.cancelled',
          eventPayload: { reason, stopConfirmed: true },
          patch: { cancel_requested: 1, cancel_reason: reason, finished_at: now }
        });
        return this.getTaskView(updated.id);
      }
      if (row.state === 'waiting_stop') return this.getTaskView(row.id);
      if (row.state === 'waiting_input') {
        const stop = { confirmed: true, source: 'not_running', at: now };
        if (attempt) this._updateAttempt(attempt.id, { state: 'cancelled', ended_at: now, stop_json: JSON.stringify(stop) });
        const updated = this._transition(row, 'cancelled', {
          actor,
          attemptId: attempt?.id ?? null,
          eventType: 'task.cancelled',
          eventPayload: { reason, stopConfirmed: true, stopSource: 'not_running' },
          patch: {
            cancel_requested: 1,
            cancel_reason: reason,
            stop_json: JSON.stringify(stop),
            finished_at: now,
            lease_owner: null,
            lease_expires_at: null
          }
        });
        return this.getTaskView(updated.id);
      }
      const updated = this._transition(row, 'waiting_stop', {
        actor,
        eventType: 'task.cancel_requested',
        eventPayload: { reason, attemptId: attempt?.id ?? null },
        patch: { cancel_requested: 1, cancel_reason: reason }
      });
      return this.getTaskView(updated.id);
    });
    if (result?.state === 'waiting_stop' && this.cancelHandler) {
      try {
        this.cancelHandler(taskId, result.currentAttempt?.id ?? null, reason);
      } catch (error) {
        this.logger?.warn?.('cancel handler failed', { taskId, error: error.message });
      }
    }
    return result;
  }

  async confirmStop(taskId, { attemptId = null, stopEvidence, result = undefined, actor = 'system' } = {}) {
    const row = this._taskRow(taskId);
    const contract = this._contract(row);
    const attempt = this._currentAttempt(taskId);
    if (attemptId) this._assertAttempt(attempt, attemptId);
    if (!attempt) throw new WbxError('STALE_ATTEMPT', 'No current attempt to confirm', { status: 409 });
    const executor = this.config.executors[contract.execution.executorId];
    const validation = validateStopEvidence(stopEvidence, executor?.type, { now: this.now().getTime() });
    if (!validation.ok) throw new WbxError('STOP_UNCONFIRMED', `Stop is not confirmed (${validation.reason})`, { status: 409 });
    const now = this.nowIso();
    let runChecks = false;
    let target = null;
    this.db.transaction(() => {
      const fresh = this._taskRow(taskId);
      if (!['waiting_stop', 'running', 'unknown'].includes(fresh.state)) return;
      this._updateAttempt(attempt.id, { stop_json: JSON.stringify(stopEvidence), heartbeat_at: now });
      if (fresh.cancel_requested) {
        this._updateAttempt(attempt.id, { state: 'cancelled', ended_at: now });
        this._transition(fresh, 'cancelled', {
          actor,
          attemptId: attempt.id,
          eventType: 'task.cancelled',
          eventPayload: { reason: fresh.cancel_reason ?? 'cancelled_by_user', stopConfirmed: true },
          patch: { stop_json: JSON.stringify(stopEvidence), finished_at: now, lease_owner: null, lease_expires_at: null }
        });
        target = 'cancelled';
        return;
      }
      if (fresh.result_json !== null || result !== undefined) {
        const resultJson = result === undefined ? fresh.result_json : JSON.stringify(result);
        this._updateAttempt(attempt.id, { state: 'completed', ended_at: now, result_json: resultJson });
        this._transition(fresh, 'needs_review', {
          actor,
          attemptId: attempt.id,
          eventType: 'attempt.completed',
          eventPayload: { status: 'completed', stopConfirmed: true },
          patch: { result_json: resultJson, stop_json: JSON.stringify(stopEvidence), lease_owner: null, lease_expires_at: null }
        });
        target = 'needs_review';
        runChecks = true;
        return;
      }
      if (fresh.pending_status === 'failed') {
        const errorJson = fresh.pending_error_json ?? JSON.stringify({ code: 'EXECUTOR_FAILED', message: 'Executor reported failure' });
        const error = parseJson(errorJson, { code: 'EXECUTOR_FAILED', message: 'Executor reported failure' });
        this._updateAttempt(attempt.id, { state: 'failed', ended_at: now, error_json: errorJson });
        this._transition(fresh, 'failed', {
          actor,
          attemptId: attempt.id,
          eventType: 'task.failed',
          eventPayload: { error, stopConfirmed: true },
          patch: {
            error_json: errorJson,
            stop_json: JSON.stringify(stopEvidence),
            pending_status: null,
            pending_error_json: null,
            finished_at: now,
            lease_owner: null,
            lease_expires_at: null
          }
        });
        target = 'failed';
        return;
      }
      if (fresh.state === 'unknown') {
        const errorJson = fresh.error_json ?? JSON.stringify({
          code: 'OUTCOME_UNKNOWN',
          message: 'Executor stop was confirmed, but the task outcome could not be determined'
        });
        const error = parseJson(errorJson, { code: 'OUTCOME_UNKNOWN', message: 'Task outcome could not be determined' });
        this._updateAttempt(attempt.id, { state: 'failed', ended_at: now, error_json: errorJson });
        this._transition(fresh, 'failed', {
          actor,
          attemptId: attempt.id,
          eventType: 'task.failed',
          eventPayload: { error, stopConfirmed: true, reason: 'outcome_unknown' },
          patch: {
            error_json: errorJson,
            stop_json: JSON.stringify(stopEvidence),
            finished_at: now,
            lease_owner: null,
            lease_expires_at: null
          }
        });
        target = 'failed';
        return;
      }
      this._updateAttempt(attempt.id, { state: 'unknown' });
      this._transition(fresh, 'unknown', {
        actor,
        attemptId: attempt.id,
        eventType: 'task.unknown',
        eventPayload: { reason: 'stop_confirmed_without_result' },
        patch: { stop_json: JSON.stringify(stopEvidence), lease_owner: null, lease_expires_at: null }
      });
      target = 'unknown';
    });
    if (runChecks) await this.runAutomatedChecks(taskId, attempt.id);
    return this.getTaskView(taskId);
  }

  requestRework(taskId, { operationId, expectedRevision, expectedAttemptId = null, reason = 'rework_requested', actor = 'user' } = {}) {
    return this._operation({ operationId, kind: 'task.rework', taskId, request: { expectedRevision, expectedAttemptId, reason }, actor }, () => {
      const row = this._taskRow(taskId);
      this._assertRevision(row, expectedRevision);
      const attempt = this._currentAttempt(taskId);
      this._assertAttempt(attempt, expectedAttemptId);
      if (!['needs_review', 'failed'].includes(row.state)) {
        throw new WbxError('INVALID_TRANSITION', `Task cannot be reworked from ${row.state}`, { status: 409 });
      }
      if (row.attempt_count >= row.max_attempts) {
        throw new WbxError('ATTEMPT_LIMIT', `No attempts remain (${row.attempt_count}/${row.max_attempts})`, { status: 409 });
      }
      if (new Date(row.deadline_at).getTime() <= this.now().getTime()) {
        throw new WbxError('DEADLINE_EXCEEDED', 'Task deadline has passed; rework does not extend the original deadline', { status: 409 });
      }
      if (row.state === 'needs_review') {
        const contract = this._contract(row);
        const executor = this.config.executors[contract.execution.executorId];
        const validation = validateStopEvidence(parseJson(row.stop_json, null), executor?.type, { now: this.now().getTime() });
        if (!validation.ok) throw new WbxError('STOP_UNCONFIRMED', `Stop is not confirmed (${validation.reason})`, { status: 409 });
      }
      const updated = this._transition(row, 'queued', {
        actor,
        attemptId: attempt?.id ?? null,
        eventType: 'task.rework_requested',
        eventPayload: { reason, attemptCount: row.attempt_count, maxAttempts: row.max_attempts },
        patch: {
          accepted_review_id: null,
          result_json: null,
          error_json: null,
          stop_json: null,
          pending_status: null,
          pending_error_json: null,
          cancel_requested: 0,
          cancel_reason: null,
          lease_owner: null,
          lease_expires_at: null,
          resume_attempt_id: null,
          resume_input_json: null,
          finished_at: null
        }
      });
      return this.getTaskView(updated.id);
    });
  }

  resumeTask(taskId, { operationId, expectedRevision, expectedAttemptId = null, input = null, actor = 'user' } = {}) {
    return this._operation({ operationId, kind: 'task.resume', taskId, request: { expectedRevision, expectedAttemptId, input }, actor }, () => {
      const row = this._taskRow(taskId);
      this._assertRevision(row, expectedRevision);
      if (row.state !== 'waiting_input') throw new WbxError('INPUT_REQUIRED', `Task is not waiting for input (state=${row.state})`, { status: 428 });
      const attempt = this._currentAttempt(taskId);
      this._assertAttempt(attempt, expectedAttemptId);
      if (!attempt || attempt.state !== 'waiting_input') throw new WbxError('STALE_ATTEMPT', 'Waiting attempt is unavailable', { status: 409 });
      if (new Date(row.deadline_at).getTime() <= this.now().getTime()) throw new WbxError('DEADLINE_EXCEEDED', 'Task deadline has passed', { status: 409 });
      const updated = this._transition(row, 'queued', {
        actor,
        attemptId: attempt.id,
        eventType: 'task.resume_queued',
        eventPayload: { attemptId: attempt.id, hasInput: input !== null && input !== undefined },
        patch: { resume_attempt_id: attempt.id, resume_input_json: JSON.stringify(input ?? null), lease_owner: null, lease_expires_at: null }
      });
      this.notifyIdle();
      return this.getTaskView(updated.id);
    });
  }

  expireTask(taskId, { actor = 'system', reason = 'deadline_exceeded' } = {}) {
    const row = this._taskRow(taskId);
    if (TERMINAL.has(row.state)) return this.getTaskView(taskId);
    const attempt = this._currentAttempt(taskId);
    const updated = this.db.transaction(() => {
      if (attempt && ['running', 'waiting_input', 'waiting_stop'].includes(attempt.state)) {
        this._updateAttempt(attempt.id, { state: 'expired', ended_at: this.nowIso(), heartbeat_at: this.nowIso() });
      }
      return this._transition(row, 'expired', {
        actor,
        attemptId: attempt?.id ?? null,
        eventType: 'task.expired',
        eventPayload: { reason, deadlineAt: row.deadline_at },
        patch: { finished_at: this.nowIso(), lease_owner: null, lease_expires_at: null, pending_status: null, pending_error_json: null }
      });
    });
    return this.getTaskView(updated.id);
  }

  recoverInterrupted({ workerId = null, all = false } = {}) {
    const now = this.nowIso();
    const rows = all
      ? this.db.all("SELECT * FROM tasks WHERE state IN ('running', 'waiting_stop')")
      : this.db.all(
        `SELECT * FROM tasks WHERE state IN ('running', 'waiting_stop')
           AND (lease_expires_at IS NULL OR lease_expires_at <= ? OR (? IS NOT NULL AND lease_owner = ?))`,
        now, workerId, workerId
      );
    let recovered = 0;
    this.db.transaction(() => {
      for (const row of rows) {
        const attempt = this._currentAttempt(row.id);
        if (attempt) this._updateAttempt(attempt.id, { state: 'unknown', error_json: JSON.stringify({ code: 'OUTCOME_UNKNOWN', message: 'Process interrupted before a terminal stop was observed' }) });
        const updated = this._transition(row, 'unknown', {
          actor: 'system',
          attemptId: attempt?.id ?? null,
          eventType: 'task.recovered_unknown',
          eventPayload: { reason: 'lease_expired_or_process_restart', observedAt: now },
          patch: { lease_owner: null, lease_expires_at: null, pending_status: null, pending_error_json: null, error_json: JSON.stringify({ code: 'OUTCOME_UNKNOWN', message: 'Process interrupted before a terminal stop was observed' }) }
        });
        if (updated) recovered += 1;
      }
    });
    return { recovered };
  }

  getStats() {
    const taskRows = this.db.all('SELECT state, COUNT(*) AS count FROM tasks GROUP BY state');
    const byState = Object.fromEntries(taskRows.map((row) => [row.state, row.count]));
    const attemptRows = this.db.all('SELECT state, COUNT(*) AS count FROM attempts GROUP BY state');
    const attemptsByState = Object.fromEntries(attemptRows.map((row) => [row.state, row.count]));
    const checkRows = this.db.all('SELECT status, COUNT(*) AS count FROM check_runs GROUP BY status');
    const checksByStatus = Object.fromEntries(checkRows.map((row) => [row.status, row.count]));
    const total = Object.values(byState).reduce((sum, count) => sum + count, 0);
    const accepted = byState.accepted ?? 0;
    const terminal = accepted + (byState.failed ?? 0) + (byState.cancelled ?? 0) + (byState.expired ?? 0);
    const attemptTotal = Object.values(attemptsByState).reduce((sum, count) => sum + count, 0);
    return {
      generatedAt: this.nowIso(),
      tasks: { total, byState },
      attempts: { total: attemptTotal, byState: attemptsByState },
      checks: { byStatus: checksByStatus },
      acceptance: {
        accepted,
        terminal,
        rate: terminal > 0 ? accepted / terminal : null,
        sampleSize: terminal
      }
    };
  }

  getQuota() {
    return {
      generatedAt: this.nowIso(),
      known: false,
      remaining: null,
      unit: null,
      source: null,
      note: 'No quota adapter is configured. Unknown values are kept null and are never reported as zero.'
    };
  }

  exportTask(taskId) {
    const view = this.getTaskView(taskId);
    const attempts = this.db.all('SELECT * FROM attempts WHERE task_id = ? ORDER BY number ASC', taskId).map((row) => this._attemptView(row));
    const events = this.listEvents(taskId, { limit: 5000 }).events;
    return {
      exportedAt: this.nowIso(),
      schemaVersion: 1,
      task: redact(view),
      attempts: redact(attempts),
      events: redact(events),
      reviews: redact(this._reviews(taskId)),
      audit: redact(this.db.all('SELECT ts, actor, action, task_id, detail_json FROM audit_log WHERE task_id = ? ORDER BY id ASC', taskId).map((row) => ({
        ts: row.ts, actor: row.actor, action: row.action, taskId: row.task_id, detail: parseJson(row.detail_json, {})
      }))),
      note: 'Secrets and secret-like fields are redacted. Export is a record of this instance only.'
    };
  }
}
