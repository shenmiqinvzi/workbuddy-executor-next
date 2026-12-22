import { WbxError, assertInteger, canonicalJson, isPlainObject, parseJson, randomId, sha256 } from '../util.mjs';

const TERMINAL_TASK_STATES = new Set(['accepted', 'cancelled', 'failed', 'expired']);
const TERMINAL_ATTEMPT_STATES = new Set(['completed', 'failed', 'cancelled', 'expired']);
const IN_FLIGHT_TASK_STATES = new Set(['running', 'waiting_input', 'waiting_stop', 'unknown']);
const ACTIONS = new Set(['observe', 'reconcile', 'close']);
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const AUDIT_LIMIT = 500;
const RECOVERY_HISTORY_LIMIT = 1000;

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS recovery_actions (
    recovery_id TEXT PRIMARY KEY,
    recovery_operation_id TEXT NOT NULL UNIQUE,
    target_operation_id TEXT NOT NULL,
    task_id TEXT,
    action TEXT NOT NULL CHECK (action IN ('observe', 'reconcile', 'close')),
    actor TEXT NOT NULL,
    reason TEXT,
    expected_revision INTEGER,
    task_revision INTEGER,
    request_hash TEXT NOT NULL,
    evidence_digest TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    result_json TEXT NOT NULL,
    confirmation_json TEXT,
    audit_id INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_recovery_actions_target
    ON recovery_actions(target_operation_id, created_at, recovery_id);
  CREATE INDEX IF NOT EXISTS idx_recovery_actions_task
    ON recovery_actions(task_id, created_at, recovery_id);
  CREATE INDEX IF NOT EXISTS idx_recovery_actions_audit
    ON recovery_actions(audit_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_recovery_actions_one_close
    ON recovery_actions(target_operation_id) WHERE action = 'close';
`;

function validation(message, details = null) {
  return new WbxError('VALIDATION_FAILED', message, { status: 400, details });
}

function requireString(value, name, max = 200) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max || value.includes('\0')) {
    throw validation(`${name} must be a non-empty string of at most ${max} characters`, { field: name });
  }
  return value;
}

function normalizeActor(actor) {
  requireString(actor, 'actor', 200);
  return actor.trim();
}

function normalizeReason(reason, { required = false } = {}) {
  if (reason === undefined || reason === null) {
    if (required) throw validation('reason is required', { field: 'reason' });
    return null;
  }
  if (typeof reason !== 'string' || reason.length > 4000) {
    throw validation('reason must be a string of at most 4000 characters', { field: 'reason' });
  }
  const trimmed = reason.trim();
  if (required && trimmed.length === 0) throw validation('reason is required', { field: 'reason' });
  return trimmed.length === 0 ? null : trimmed;
}

function normalizeOperationId(operationId) {
  return requireString(operationId, 'operationId', 200);
}

function normalizeOptions(options) {
  if (options === undefined || options === null) return {};
  if (!isPlainObject(options)) throw validation('options must be an object');
  return options;
}

function normalizeLimit(value, name, fallback, { min = 0, max = MAX_LIMIT } = {}) {
  if (value === undefined || value === null) return fallback;
  try {
    return assertInteger(value, name, { min, max });
  } catch (error) {
    if (error instanceof WbxError) throw validation(error.message, { field: name, min, max });
    throw error;
  }
}

function hashRequest(payload) {
  return sha256(canonicalJson(payload));
}

function parseAttempt(row) {
  return {
    id: row.id,
    taskId: row.task_id,
    number: row.number,
    state: row.state,
    selection: parseJson(row.selection_json, null),
    externalId: row.external_id ?? null,
    sessionId: row.session_id ?? null,
    workspace: row.workspace_path,
    startedAt: row.started_at,
    endedAt: row.ended_at ?? null,
    heartbeatAt: row.heartbeat_at ?? null,
    result: parseJson(row.result_json, null),
    error: parseJson(row.error_json, null),
    stop: parseJson(row.stop_json, null),
    createdAt: row.created_at
  };
}

function parseOperation(row) {
  return {
    operationId: row.operation_id,
    taskId: row.task_id ?? null,
    kind: row.kind,
    requestHash: row.request_hash,
    response: parseJson(row.response_json, null),
    createdAt: row.created_at
  };
}

function parseAudit(row) {
  return {
    id: Number(row.id),
    taskId: row.task_id ?? null,
    actor: row.actor,
    action: row.action,
    detail: parseJson(row.detail_json, null),
    createdAt: row.ts
  };
}

function parseRecoverySummaryRow(row) {
  return {
    recoveryId: row.recovery_id,
    recoveryOperationId: row.recovery_operation_id,
    action: row.action,
    actor: row.actor,
    reason: row.reason ?? null,
    createdAt: row.created_at
  };
}

/**
 * Operation-level recovery evidence and explicit close records.
 *
 * RecoveryService never changes tasks, attempts, events, operations, scheduler
 * entries or capacity. Task-stop confirmation remains a TaskService workflow
 * transition which an operator performs before calling close().
 */
export class RecoveryService {
  constructor({ db, taskService, now = () => new Date() } = {}) {
    if (!db || typeof db.exec !== 'function' || typeof db.get !== 'function' || typeof db.all !== 'function' ||
        typeof db.run !== 'function' || typeof db.transaction !== 'function') {
      throw new TypeError('RecoveryService requires a WbxDatabase-compatible db');
    }
    if (!taskService || typeof taskService.getTaskView !== 'function') {
      throw new TypeError('RecoveryService requires a taskService with getTaskView(taskId)');
    }
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    this.db = db;
    this.taskService = taskService;
    this.now = now;
    this.db.exec(SCHEMA_SQL);
  }

  nowIso() {
    return new Date(this.now()).toISOString();
  }

  // ---------------------------------------------------------------------------
  // Read-only operation views
  // ---------------------------------------------------------------------------

  listOperations(options = {}) {
    const opts = normalizeOptions(options);
    const limit = normalizeLimit(opts.limit, 'limit', DEFAULT_LIMIT, { min: 1, max: MAX_LIMIT });
    const offset = normalizeLimit(opts.offset, 'offset', 0, { min: 0, max: 1000000 });
    const clauses = [];
    const params = [];
    if (opts.taskId !== undefined && opts.taskId !== null) {
      clauses.push('o.task_id = ?');
      params.push(requireString(opts.taskId, 'taskId', 200));
    }
    if (opts.kind !== undefined && opts.kind !== null) {
      clauses.push('o.kind = ?');
      params.push(requireString(opts.kind, 'kind', 100));
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = Number(this.db.get(`SELECT COUNT(*) AS count FROM operations o ${where}`, ...params).count);
    const rows = this.db.all(
      `SELECT o.* FROM operations o ${where}
       ORDER BY o.created_at DESC, o.operation_id ASC LIMIT ? OFFSET ?`,
      ...params, limit, offset
    );
    return {
      operations: rows.map((row) => this._operationWithSummary(row)),
      total,
      limit,
      offset
    };
  }

  getOperation(targetOperationId) {
    const operationId = requireString(targetOperationId, 'operationId', 200);
    const row = this._requireOperation(operationId);
    return {
      operation: this._operationWithSummary(row),
      task: row.task_id ? this._safeTaskView(row.task_id) : null
    };
  }

  showOperation(targetOperationId) {
    const operationId = requireString(targetOperationId, 'operationId', 200);
    const row = this._requireOperation(operationId);
    const operation = this._operationWithSummary(row);
    const task = row.task_id ? this._safeTaskView(row.task_id) : null;
    const attempts = row.task_id ? this._attempts(row.task_id) : [];
    const auditWindow = row.task_id
      ? this._auditWindow(row.task_id, AUDIT_LIMIT)
      : { audits: [], total: 0, truncated: false };
    const recoveryActions = this.listRecoveryActions({ targetOperationId: operationId, limit: RECOVERY_HISTORY_LIMIT }).actions;
    const snapshot = this._buildEvidence(row, { taskView: task, attempts });
    return {
      operation,
      task,
      attempts,
      audits: auditWindow.audits,
      auditCount: auditWindow.total,
      auditTruncated: auditWindow.truncated,
      recoveryActions,
      evidence: snapshot.evidence,
      evidenceDigest: snapshot.evidenceDigest
    };
  }

  // ---------------------------------------------------------------------------
  // Explicit recovery actions
  // ---------------------------------------------------------------------------

  observe(targetOperationId, options = {}) {
    const opId = normalizeOperationId(targetOperationId);
    const opts = normalizeOptions(options);
    const actor = normalizeActor(opts.actor);
    const reason = normalizeReason(opts.reason, { required: false });
    const recoveryOperationId = opts.operationId === undefined || opts.operationId === null
      ? randomId('recop')
      : normalizeOperationId(opts.operationId);
    const requestHash = hashRequest({
      action: 'observe', targetOperationId: opId, recoveryOperationId, actor, reason
    });

    return this.db.transaction(() => {
      const target = this._requireOperation(opId);
      const replay = this._replayOrConflict(recoveryOperationId, 'observe', opId, requestHash);
      if (replay) return replay;

      const snapshot = this._snapshot(target);
      const assessment = this._assess(snapshot, null);
      const result = {
        recoveryId: randomId('rec'),
        recoveryOperationId,
        targetOperationId: opId,
        taskId: target.task_id ?? null,
        action: 'observe',
        actor,
        reason,
        expectedRevision: null,
        taskRevision: snapshot.taskRow?.revision ?? null,
        requestHash,
        evidenceDigest: snapshot.evidenceDigest,
        observedAt: this.nowIso(),
        classification: assessment.classification,
        summary: assessment.summary,
        findings: assessment.findings,
        evidence: snapshot.evidence,
        confirmation: null,
        capacity: { released: false, note: 'Observe changes no task or scheduler state.' },
        changed: { task: false, attempts: false, events: false, operations: false, taskState: false }
      };
      return this._persistAction(target, result, actor, reason, requestHash, null);
    });
  }

  reconcile(targetOperationId, options = {}) {
    const opId = normalizeOperationId(targetOperationId);
    const opts = normalizeOptions(options);
    const actor = normalizeActor(opts.actor);
    const reason = normalizeReason(opts.reason, { required: false });
    const recoveryOperationId = opts.operationId === undefined || opts.operationId === null
      ? randomId('recop')
      : normalizeOperationId(opts.operationId);
    const requestHash = hashRequest({
      action: 'reconcile', targetOperationId: opId, recoveryOperationId, actor, reason
    });

    return this.db.transaction(() => {
      const target = this._requireOperation(opId);
      const replay = this._replayOrConflict(recoveryOperationId, 'reconcile', opId, requestHash);
      if (replay) return replay;

      const snapshot = this._snapshot(target);
      const existingClose = this._existingClose(opId);
      const assessment = this._assess(snapshot, existingClose);
      const result = {
        recoveryId: randomId('rec'),
        recoveryOperationId,
        targetOperationId: opId,
        taskId: target.task_id ?? null,
        action: 'reconcile',
        actor,
        reason,
        expectedRevision: null,
        taskRevision: snapshot.taskRow?.revision ?? null,
        requestHash,
        evidenceDigest: snapshot.evidenceDigest,
        observedAt: this.nowIso(),
        classification: assessment.classification,
        summary: assessment.summary,
        findings: assessment.findings,
        differences: assessment.findings,
        recommendations: this._recommendations(snapshot, assessment.summary, existingClose),
        evidence: snapshot.evidence,
        confirmation: null,
        capacity: {
          released: false,
          note: 'Reconcile is diagnostic only. Unknown and in-flight capacity stays held.'
        },
        changed: { task: false, attempts: false, events: false, operations: false, taskState: false }
      };
      return this._persistAction(target, result, actor, reason, requestHash, null);
    });
  }

  close(targetOperationId, options = {}) {
    const opId = normalizeOperationId(targetOperationId);
    const opts = normalizeOptions(options);
    const actor = normalizeActor(opts.actor);
    const reason = normalizeReason(opts.reason, { required: true });
    const recoveryOperationId = normalizeOperationId(opts.operationId);
    let expectedRevision;
    try {
      expectedRevision = assertInteger(opts.expectedRevision, 'expectedRevision', { min: 0 });
    } catch (error) {
      if (error instanceof WbxError) throw validation(error.message, { field: 'expectedRevision' });
      throw error;
    }
    const confirmStop = opts.confirmStop === true;
    const requestHash = hashRequest({
      action: 'close', targetOperationId: opId, recoveryOperationId, actor, reason, expectedRevision, confirmStop
    });

    return this.db.transaction(() => {
      const target = this._requireOperation(opId);
      const replay = this._replayOrConflict(recoveryOperationId, 'close', opId, requestHash);
      if (replay) return replay;

      if (!confirmStop) {
        throw new WbxError('CONFIRMATION_REQUIRED', 'Manual close requires confirmStop: true and explicit actor/reason', {
          status: 409,
          details: { targetOperationId: opId, required: { confirmStop: true, expectedRevision: true, reason: true } }
        });
      }

      const priorClose = this._existingClose(opId);
      if (priorClose) {
        throw new WbxError('ALREADY_CLOSED', 'This operation already has a recovery close record', {
          status: 409,
          details: {
            targetOperationId: opId,
            existingRecoveryId: priorClose.recovery_id,
            existingRecoveryOperationId: priorClose.recovery_operation_id
          }
        });
      }

      const snapshot = this._snapshot(target);
      if (!snapshot.taskRow) {
        throw new WbxError('RECOVERY_TASK_MISSING', 'The operation has no task record to assess; close is refused', {
          status: 409,
          details: { targetOperationId: opId, taskId: target.task_id ?? null }
        });
      }
      if (snapshot.taskRow.revision !== expectedRevision) {
        throw new WbxError('STALE_REVISION', 'Task revision changed before recovery close', {
          status: 409,
          details: { expectedRevision, currentRevision: snapshot.taskRow.revision, targetOperationId: opId }
        });
      }

      const assessment = this._assess(snapshot, null);
      if (!assessment.summary.taskTerminal) {
        throw new WbxError('RECOVERY_TASK_NOT_TERMINAL', 'Task must be terminal before an operation can be closed', {
          status: 409,
          details: {
            targetOperationId: opId,
            taskId: snapshot.taskRow.id,
            taskState: snapshot.taskRow.state,
            taskRevision: snapshot.taskRow.revision,
            recommendation: snapshot.taskRow.state === 'unknown'
              ? 'Confirm executor stop through TaskService.confirmStop with verified stop evidence first'
              : 'Complete an explicit task transition through TaskService before close'
          }
        });
      }
      if (assessment.summary.inFlightUnknown) {
        throw new WbxError('RECOVERY_INFLIGHT_EVIDENCE', 'Stop is not proven while a lease or non-terminal attempt remains', {
          status: 409,
          details: {
            targetOperationId: opId,
            taskId: snapshot.taskRow.id,
            leaseOwner: snapshot.taskRow.lease_owner ?? null,
            nonTerminalAttempts: snapshot.attempts.filter((attempt) => !TERMINAL_ATTEMPT_STATES.has(attempt.state)).map((attempt) => ({
              id: attempt.id, state: attempt.state
            }))
          }
        });
      }
      if (assessment.summary.attemptHistoryMissing) {
        throw new WbxError('RECOVERY_HISTORY_INCOMPLETE', 'Task claims attempts but no attempt evidence is available', {
          status: 409,
          details: { targetOperationId: opId, taskId: snapshot.taskRow.id, attemptCount: snapshot.taskRow.attempt_count }
        });
      }
      if (!assessment.summary.stopProven) {
        throw new WbxError('RECOVERY_STOP_UNPROVEN', 'A terminal task without a verified stop or never-dispatched proof cannot be closed', {
          status: 409,
          details: {
            targetOperationId: opId,
            taskId: snapshot.taskRow.id,
            taskState: snapshot.taskRow.state,
            stopConfirmed: assessment.summary.stopConfirmed,
            zeroAttemptNotDispatched: assessment.summary.zeroAttemptNotDispatched,
            recommendation: 'Obtain executor-verified stop evidence through TaskService.confirmStop, then retry close'
          }
        });
      }

      const closeProof = assessment.summary.zeroAttemptNotDispatched
        ? {
            kind: 'never_dispatched',
            source: 'zero_attempt_zero_dispatch_no_lease',
            stopSource: snapshot.taskView?.stop?.source ?? null
          }
        : { kind: 'executor_stop_evidence', source: snapshot.taskView?.stop?.source ?? null };
      const createdAt = this.nowIso();
      const recoveryId = randomId('rec');
      const confirmation = {
        explicit: true,
        confirmStop: true,
        actor,
        reason,
        expectedRevision,
        taskRevision: snapshot.taskRow.revision,
        taskState: snapshot.taskRow.state,
        stopProven: true,
        stopProof: closeProof,
        recoveryOperationId,
        attestation: 'The caller confirmed that the task is terminal and no longer running.'
      };
      const baseAssessment = this._assess(snapshot, null);
      const findings = [
        ...baseAssessment.findings,
        {
          code: 'RECOVERY_CLOSED',
          severity: 'info',
          message: 'The operation was explicitly closed by a manual recovery action. No task state was changed.',
          details: { recoveryId, targetOperationId: opId }
        }
      ];
      const result = {
        recoveryId,
        recoveryOperationId,
        targetOperationId: opId,
        taskId: snapshot.taskRow.id,
        action: 'close',
        actor,
        reason,
        expectedRevision,
        taskRevision: snapshot.taskRow.revision,
        requestHash,
        evidenceDigest: snapshot.evidenceDigest,
        observedAt: createdAt,
        classification: 'closed',
        summary: {
          ...baseAssessment.summary,
          closed: true,
          readyToClose: false,
          closedByRecoveryId: recoveryId
        },
        findings,
        evidence: snapshot.evidence,
        confirmation,
        capacity: { released: false, note: 'Close records an audit decision only; capacity was not released.' },
        changed: {
          task: false,
          attempts: false,
          events: false,
          operations: false,
          taskState: false,
          recoveryCloseRecorded: true
        }
      };
      return this._persistAction(target, result, actor, reason, requestHash, confirmation);
    });
  }

  // ---------------------------------------------------------------------------
  // Recovery action query and integrity
  // ---------------------------------------------------------------------------

  listRecoveryActions(targetOperationIdOrFilter = {}, options = {}) {
    let filter;
    if (typeof targetOperationIdOrFilter === 'string') {
      const opts = normalizeOptions(options);
      filter = { ...opts, targetOperationId: targetOperationIdOrFilter };
    } else {
      filter = normalizeOptions(targetOperationIdOrFilter);
    }
    const limit = normalizeLimit(filter.limit, 'limit', DEFAULT_LIMIT, { min: 1, max: RECOVERY_HISTORY_LIMIT });
    const offset = normalizeLimit(filter.offset, 'offset', 0, { min: 0, max: 1000000 });
    const clauses = [];
    const params = [];
    if (filter.targetOperationId !== undefined && filter.targetOperationId !== null) {
      clauses.push('target_operation_id = ?');
      params.push(requireString(filter.targetOperationId, 'targetOperationId', 200));
    }
    if (filter.taskId !== undefined && filter.taskId !== null) {
      clauses.push('task_id = ?');
      params.push(requireString(filter.taskId, 'taskId', 200));
    }
    if (filter.action !== undefined && filter.action !== null) {
      const action = requireString(filter.action, 'action', 20);
      if (!ACTIONS.has(action)) throw validation(`action must be one of ${[...ACTIONS].join(', ')}`, { field: 'action' });
      clauses.push('action = ?');
      params.push(action);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = Number(this.db.get(`SELECT COUNT(*) AS count FROM recovery_actions ${where}`, ...params).count);
    const rows = this.db.all(
      `SELECT * FROM recovery_actions ${where}
       ORDER BY created_at ASC, rowid ASC LIMIT ? OFFSET ?`,
      ...params, limit, offset
    );
    return {
      actions: rows.map((row) => this._actionSummary(row)),
      total,
      limit,
      offset
    };
  }

  getRecoveryAction(recoveryId) {
    const id = requireString(recoveryId, 'recoveryId', 200);
    const row = this.db.get('SELECT * FROM recovery_actions WHERE recovery_id = ?', id);
    if (!row) throw new WbxError('NOT_FOUND', `Recovery action not found: ${id}`, { status: 404, details: { recoveryId: id } });
    const evidence = parseJson(row.evidence_json, null);
    const computedDigest = sha256(canonicalJson(evidence));
    const auditRow = this.db.get('SELECT * FROM audit_log WHERE id = ?', row.audit_id);
    return {
      ...this._actionSummary(row),
      evidence,
      result: parseJson(row.result_json, null),
      audit: auditRow ? parseAudit(auditRow) : null,
      integrity: {
        algorithm: 'sha256',
        canonicalization: 'canonicalJson',
        storedDigest: row.evidence_digest,
        computedDigest,
        ok: computedDigest === row.evidence_digest
      }
    };
  }

  verifyRecoveryAction(recoveryId) {
    const id = requireString(recoveryId, 'recoveryId', 200);
    const row = this.db.get('SELECT recovery_id, evidence_digest, evidence_json FROM recovery_actions WHERE recovery_id = ?', id);
    if (!row) throw new WbxError('NOT_FOUND', `Recovery action not found: ${id}`, { status: 404, details: { recoveryId: id } });
    const computedDigest = sha256(canonicalJson(parseJson(row.evidence_json, null)));
    return {
      recoveryId: row.recovery_id,
      ok: computedDigest === row.evidence_digest,
      storedDigest: row.evidence_digest,
      computedDigest
    };
  }

  // ---------------------------------------------------------------------------
  // Internal evidence collection and assessment
  // ---------------------------------------------------------------------------

  _requireOperation(operationId) {
    const row = this.db.get('SELECT * FROM operations WHERE operation_id = ?', operationId);
    if (!row) throw new WbxError('NOT_FOUND', `Operation not found: ${operationId}`, { status: 404, details: { operationId } });
    return row;
  }

  _safeTaskView(taskId) {
    try {
      return this.taskService.getTaskView(taskId);
    } catch (error) {
      if (error instanceof WbxError && error.code === 'NOT_FOUND') return null;
      throw error;
    }
  }

  _attempts(taskId) {
    return this.db.all('SELECT * FROM attempts WHERE task_id = ? ORDER BY number ASC, id ASC', taskId).map(parseAttempt);
  }

  _taskRow(taskId) {
    if (!taskId) return null;
    return this.db.get('SELECT * FROM tasks WHERE id = ?', taskId);
  }

  _recoverySummaryForTarget(targetOperationId) {
    const all = this.db.all(
      `SELECT recovery_id, recovery_operation_id, action, actor, reason, created_at
       FROM recovery_actions WHERE target_operation_id = ?
       ORDER BY created_at ASC, rowid ASC`,
      targetOperationId
    );
    const close = all.filter((row) => row.action === 'close').at(-1) ?? null;
    const latest = all.at(-1) ?? null;
    return {
      closed: Boolean(close),
      closeCount: all.filter((row) => row.action === 'close').length,
      actionCount: all.length,
      latestRecoveryId: latest?.recovery_id ?? null,
      latestAction: latest?.action ?? null,
      closedByRecoveryId: close?.recovery_id ?? null,
      closedByRecoveryOperationId: close?.recovery_operation_id ?? null,
      closedAt: close?.created_at ?? null,
      closedByActor: close?.actor ?? null,
      latestActionRecord: latest ? parseRecoverySummaryRow(latest) : null
    };
  }

  _operationWithSummary(row) {
    return {
      ...parseOperation(row),
      recovery: this._recoverySummaryForTarget(row.operation_id)
    };
  }

  _existingClose(targetOperationId) {
    return this.db.get(
      `SELECT * FROM recovery_actions WHERE target_operation_id = ? AND action = 'close'
       ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      targetOperationId
    );
  }

  _auditWindow(taskId, limit = AUDIT_LIMIT) {
    if (!taskId) return { audits: [], total: 0, truncated: false };
    const total = Number(this.db.get('SELECT COUNT(*) AS count FROM audit_log WHERE task_id = ?', taskId).count);
    const rows = this.db.all(
      `SELECT * FROM (
         SELECT id, task_id, actor, action, detail_json, ts
         FROM audit_log WHERE task_id = ? ORDER BY id DESC LIMIT ?
       ) ORDER BY id ASC`,
      taskId, limit
    );
    return { audits: rows.map(parseAudit), total, truncated: total > rows.length };
  }

  _buildEvidence(targetOperation, { taskView = undefined, attempts = undefined } = {}) {
    const taskId = targetOperation.task_id ?? null;
    const taskRow = this._taskRow(taskId);
    const resolvedAttempts = attempts === undefined ? (taskId ? this._attempts(taskId) : []) : attempts;
    const resolvedTaskView = taskView === undefined ? (taskId ? this._safeTaskView(taskId) : null) : taskView;
    const operationRows = taskId
      ? this.db.all('SELECT * FROM operations WHERE task_id = ? ORDER BY created_at ASC, operation_id ASC', taskId)
      : [];
    const auditWindow = this._auditWindow(taskId, AUDIT_LIMIT);
    const dispatchRows = taskId
      ? this.db.all(
        `SELECT id, seq, attempt_id, created_at FROM events
         WHERE task_id = ? AND type = 'attempt.started' ORDER BY seq ASC, id ASC`,
        taskId
      )
      : [];
    const eventCounts = taskId
      ? this.db.all('SELECT type, COUNT(*) AS count FROM events WHERE task_id = ? GROUP BY type ORDER BY type ASC', taskId)
        .map((row) => ({ type: row.type, count: Number(row.count) }))
      : [];
    const zeroAttemptNotDispatched = Boolean(taskRow) &&
      resolvedAttempts.length === 0 &&
      Number(taskRow.attempt_count) === 0 &&
      dispatchRows.length === 0 &&
      !taskRow.started_at &&
      !taskRow.lease_owner;
    const nonTerminalAttemptStates = resolvedAttempts
      .filter((attempt) => !TERMINAL_ATTEMPT_STATES.has(attempt.state))
      .map((attempt) => ({ id: attempt.id, state: attempt.state }));
    const evidence = {
      targetOperationId: targetOperation.operation_id,
      task: taskRow ? {
        id: taskRow.id,
        state: taskRow.state,
        revision: taskRow.revision,
        terminal: TERMINAL_TASK_STATES.has(taskRow.state),
        attemptCount: taskRow.attempt_count,
        recordsAttemptCount: resolvedAttempts.length,
        currentAttemptId: resolvedTaskView?.currentAttempt?.id ?? null,
        stopConfirmed: Boolean(resolvedTaskView?.stopConfirmed),
        stop: resolvedTaskView?.stop ?? null,
        pendingStatus: taskRow.pending_status ?? null,
        cancelRequested: Boolean(taskRow.cancel_requested),
        cancelReason: taskRow.cancel_reason ?? null,
        leaseOwner: taskRow.lease_owner ?? null,
        leaseExpiresAt: taskRow.lease_expires_at ?? null,
        startedAt: taskRow.started_at ?? null,
        finishedAt: taskRow.finished_at ?? null,
        updatedAt: taskRow.updated_at ?? null,
        zeroAttemptNotDispatched,
        nonTerminalAttempts: nonTerminalAttemptStates
      } : null,
      attempts: resolvedAttempts,
      operations: operationRows.map(parseOperation),
      events: {
        total: eventCounts.reduce((sum, item) => sum + item.count, 0),
        counts: eventCounts,
        attemptStarted: dispatchRows.map((row) => ({
          id: Number(row.id),
          seq: row.seq,
          attemptId: row.attempt_id ?? null,
          createdAt: row.created_at
        }))
      },
      audits: {
        total: auditWindow.total,
        window: auditWindow.audits,
        truncated: auditWindow.truncated
      },
      recovery: this._recoverySummaryForTarget(targetOperation.operation_id)
    };
    return { evidence, evidenceDigest: sha256(canonicalJson(evidence)) };
  }

  _snapshot(targetOperation) {
    const taskId = targetOperation.task_id ?? null;
    const taskRow = this._taskRow(taskId);
    const taskView = taskId ? this._safeTaskView(taskId) : null;
    const attempts = taskId ? this._attempts(taskId) : [];
    const { evidence, evidenceDigest } = this._buildEvidence(targetOperation, { taskView, attempts });
    return { targetOperation, taskRow, taskView, attempts, evidence, evidenceDigest };
  }

  _assess(snapshot, existingClose) {
    const { taskRow, taskView, attempts, evidence } = snapshot;
    const findings = [];
    const add = (code, severity, message, details = null) => {
      findings.push({ code, severity, message, details });
    };
    if (!taskRow) {
      add('TASK_RECORD_MISSING', 'critical', 'The target operation has no associated task record.', {
        targetOperationId: snapshot.targetOperation.operation_id
      });
      return {
        classification: 'inconsistent',
        findings,
        summary: {
          classification: 'inconsistent',
          taskState: null,
          taskRevision: null,
          taskTerminal: false,
          stopConfirmed: false,
          stopProven: false,
          zeroAttemptNotDispatched: false,
          inFlightUnknown: false,
          attemptHistoryMissing: false,
          closed: Boolean(existingClose),
          readyToClose: false,
          closedByRecoveryId: existingClose?.recovery_id ?? null
        }
      };
    }

    const state = taskRow.state;
    const taskTerminal = TERMINAL_TASK_STATES.has(state);
    const taskInfo = evidence.task;
    const zeroAttemptNotDispatched = Boolean(taskInfo?.zeroAttemptNotDispatched);
    const stopConfirmed = Boolean(taskView?.stopConfirmed);
    const stopProven = stopConfirmed || zeroAttemptNotDispatched;
    const nonTerminalAttempts = attempts.filter((attempt) => !TERMINAL_ATTEMPT_STATES.has(attempt.state));
    const hasLease = Boolean(taskRow.lease_owner);
    const inFlightUnknown = IN_FLIGHT_TASK_STATES.has(state) || hasLease || nonTerminalAttempts.length > 0;
    const attemptHistoryMissing = Number(taskRow.attempt_count) > 0 && attempts.length === 0;

    if (!taskTerminal) {
      if (state === 'unknown') {
        add('TASK_OUTCOME_UNKNOWN', 'critical',
          'The task outcome is unknown; execution may still be running and capacity remains held.', {
            state, revision: taskRow.revision, leaseOwner: taskRow.lease_owner ?? null
          });
      } else if (state === 'running' || state === 'waiting_input' || state === 'waiting_stop') {
        add('TASK_IN_FLIGHT', 'critical', `The task is still ${state}; it is not confirmed stopped.`, {
          state, revision: taskRow.revision, leaseOwner: taskRow.lease_owner ?? null
        });
      } else {
        add('TASK_NOT_TERMINAL', 'warning', `The task is ${state} and needs an explicit workflow transition.`, {
          state, revision: taskRow.revision
        });
      }
    }
    if (attemptHistoryMissing) {
      add('ATTEMPT_HISTORY_MISSING', 'critical', 'The task records attempts but no attempt rows are available.', {
        attemptCount: taskRow.attempt_count
      });
    } else if (Number(taskRow.attempt_count) !== attempts.length) {
      add('ATTEMPT_COUNT_MISMATCH', 'warning', 'Task attempt_count differs from the recorded attempt rows.', {
        attemptCount: taskRow.attempt_count, recordedAttempts: attempts.length
      });
    }
    if (nonTerminalAttempts.length > 0) {
      add('ATTEMPT_NOT_TERMINAL', 'critical', 'One or more attempts are not terminal and may still be running.', {
        attempts: nonTerminalAttempts.map((attempt) => ({ id: attempt.id, state: attempt.state }))
      });
    }
    if (hasLease) {
      add('LEASE_STILL_HELD', 'critical', 'The task still has a scheduler lease; an executor may still own it.', {
        leaseOwner: taskRow.lease_owner, leaseExpiresAt: taskRow.lease_expires_at ?? null
      });
    }
    if (!taskView) {
      add('TASK_VIEW_UNAVAILABLE', 'critical', 'The task view could not be loaded to verify stop evidence.');
    } else if (taskTerminal && !stopProven) {
      add('STOP_EVIDENCE_UNPROVEN', 'critical',
        'The task is terminal but no verified stop evidence or never-dispatched proof exists.', {
          stopConfirmed, zeroAttemptNotDispatched, state
        });
    }
    if (taskRow.pending_status) {
      add('PENDING_STATUS_PRESENT', 'warning', 'A pending completion status remains recorded for this task.', {
        pendingStatus: taskRow.pending_status
      });
    }
    if (taskTerminal && !inFlightUnknown && !attemptHistoryMissing && stopProven) {
      add('CLOSING_CONDITIONS_MET', 'info', 'Terminal state and stop proof are present; explicit close may be requested.', {
        stopProvenBy: stopConfirmed ? 'executor_stop_evidence' : 'never_dispatched'
      });
    }
    if (Number(evidence.audits.total) === 0) {
      add('AUDIT_HISTORY_EMPTY', 'warning', 'No audit_log records exist for this task.');
    }
    if (existingClose) {
      add('ALREADY_CLOSED_BY_RECOVERY', 'info', 'This operation already has a manual recovery close record.', {
        existingRecoveryId: existingClose.recovery_id,
        existingRecoveryOperationId: existingClose.recovery_operation_id
      });
    }

    let classification;
    if (existingClose) classification = 'closed';
    else if (!taskTerminal && !inFlightUnknown && ['queued', 'needs_review'].includes(state)) classification = 'awaiting_task_transition';
    else if (!taskTerminal || inFlightUnknown) classification = 'awaiting_stop';
    else if (attemptHistoryMissing || !stopProven || !taskView) classification = 'inconsistent';
    else classification = 'ready_to_close';
    if (attemptHistoryMissing || (taskTerminal && !stopProven)) classification = existingClose ? 'closed' : 'inconsistent';

    const readyToClose = !existingClose && taskTerminal && !inFlightUnknown && !attemptHistoryMissing && stopProven && Boolean(taskView);
    const summary = {
      classification,
      taskState: state,
      taskRevision: taskRow.revision,
      taskTerminal,
      stopConfirmed,
      stopProven,
      zeroAttemptNotDispatched,
      inFlightUnknown,
      attemptHistoryMissing,
      attemptCount: attempts.length,
      closed: Boolean(existingClose),
      closedByRecoveryId: existingClose?.recovery_id ?? null,
      readyToClose
    };
    return { classification, findings, summary };
  }

  _recommendations(snapshot, summary, existingClose) {
    const items = [];
    if (existingClose) return items;
    const state = snapshot.taskRow?.state ?? null;
    const add = (code, action, message, details = null) => items.push({ code, action, message, details });
    if (!snapshot.taskRow) {
      add('RESTORE_OR_INSPECT_TASK_LINK', 'inspect', 'Restore or inspect the task/operation linkage before closing this operation.');
      return items;
    }
    if (state === 'unknown') {
      add('CONFIRM_STOP_REQUIRED', 'confirm-stop',
        'Use TaskService.confirmStop with executor-verified stopEvidence to resolve the unknown outcome; reconcile will not do it automatically.', {
          taskId: snapshot.taskRow.id, taskRevision: snapshot.taskRow.revision
        });
      add('CAPACITY_REMAINS_HELD', 'none',
        'Unknown execution retains scheduler capacity until an explicit terminal transition.');
    } else if (state === 'running' || state === 'waiting_input') {
      add('REQUEST_CANCEL_OR_COMPLETE', 'explicit-task-transition',
        'Let the task finish or request cancellation through the task workflow, then obtain verified stop evidence.', {
          taskId: snapshot.taskRow.id
        });
    } else if (state === 'waiting_stop' || summary.inFlightUnknown) {
      add('VERIFY_EXECUTOR_STOP', 'confirm-stop',
        'Obtain executor-verified stop evidence through TaskService.confirmStop before close.', {
          taskId: snapshot.taskRow.id, leaseOwner: snapshot.taskRow.lease_owner ?? null
        });
    } else if (state === 'needs_review') {
      add('COMPLETE_REVIEW_OR_CANCEL', 'explicit-task-transition',
        'Complete the manual review/acceptance or cancellation workflow so the task becomes terminal.', {
          taskId: snapshot.taskRow.id
        });
    } else if (state === 'queued') {
      add('CANCEL_OR_DISPATCH', 'explicit-task-transition',
        'Cancel the queued task or let it run; recovery close never transitions queued work by itself.', {
          taskId: snapshot.taskRow.id
        });
    }
    if (summary.taskTerminal && !summary.stopProven) {
      add('STOP_PROOF_REQUIRED', 'confirm-stop',
        'Obtain executor-verified stop evidence before closing; terminal labels alone are not proof of stop.');
    }
    if (summary.attemptHistoryMissing) {
      add('INVESTIGATE_ATTEMPT_HISTORY', 'inspect',
        'Inspect missing attempt rows before attesting that no execution is in flight.');
    }
    if (summary.readyToClose) {
      add('CLOSE_REQUIRES_EXPLICIT_REQUEST', 'close',
        'Submit close with a new operationId, expectedRevision, confirmStop:true, a reason, and an actor supplied by the host.', {
          expectedRevision: snapshot.taskRow.revision
        });
    }
    if (items.length === 0) {
      add('NO_AUTOMATIC_ACTION', 'none', 'No automatic reconciliation is proposed. Review the recorded evidence and task workflow explicitly.');
    }
    return items;
  }

  // ---------------------------------------------------------------------------
  // Idempotency and persistence
  // ---------------------------------------------------------------------------

  _replayOrConflict(recoveryOperationId, action, targetOperationId, requestHash) {
    const row = this.db.get('SELECT * FROM recovery_actions WHERE recovery_operation_id = ?', recoveryOperationId);
    if (!row) return null;
    if (row.action !== action || row.target_operation_id !== targetOperationId || row.request_hash !== requestHash) {
      throw new WbxError('OPERATION_CONFLICT', 'This recovery operationId was already used with a different request', {
        status: 409,
        details: {
          recoveryOperationId,
          existingRecoveryId: row.recovery_id,
          existingAction: row.action,
          existingTargetOperationId: row.target_operation_id,
          requestedAction: action,
          requestedTargetOperationId: targetOperationId
        }
      });
    }
    return parseJson(row.result_json, null);
  }

  _persistAction(target, result, actor, reason, requestHash, confirmation) {
    const createdAt = this.nowIso();
    const taskId = target.task_id ?? null;
    const detail = {
      recoveryId: result.recoveryId,
      recoveryOperationId: result.recoveryOperationId,
      targetOperationId: result.targetOperationId,
      recoveryAction: result.action,
      taskId,
      taskRevision: result.taskRevision,
      expectedRevision: result.expectedRevision,
      evidenceDigest: result.evidenceDigest,
      changed: result.changed,
      capacity: result.capacity,
      confirmation: confirmation ? { ...confirmation } : null
    };
    const auditRun = this.db.run(
      'INSERT INTO audit_log(ts, actor, action, task_id, detail_json) VALUES (?, ?, ?, ?, ?)',
      createdAt, actor, `recovery.${result.action}`, taskId, JSON.stringify(detail)
    );
    const auditId = Number(auditRun.lastInsertRowid);
    result.auditId = auditId;
    result.confirmation = confirmation ? { ...confirmation, auditId } : null;
    const persistedConfirmation = result.confirmation;
    this.db.run(
      `INSERT INTO recovery_actions(
         recovery_id, recovery_operation_id, target_operation_id, task_id, action, actor, reason,
         expected_revision, task_revision, request_hash, evidence_digest, evidence_json,
         result_json, confirmation_json, audit_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      result.recoveryId,
      result.recoveryOperationId,
      result.targetOperationId,
      taskId,
      result.action,
      actor,
      reason,
      result.expectedRevision,
      result.taskRevision,
      requestHash,
      result.evidenceDigest,
      JSON.stringify(result.evidence),
      JSON.stringify(result),
      persistedConfirmation ? JSON.stringify(persistedConfirmation) : null,
      auditId,
      createdAt
    );
    return result;
  }

  _actionSummary(row) {
    return {
      recoveryId: row.recovery_id,
      recoveryOperationId: row.recovery_operation_id,
      targetOperationId: row.target_operation_id,
      taskId: row.task_id ?? null,
      action: row.action,
      actor: row.actor,
      reason: row.reason ?? null,
      expectedRevision: row.expected_revision ?? null,
      taskRevision: row.task_revision ?? null,
      requestHash: row.request_hash,
      evidenceDigest: row.evidence_digest,
      auditId: Number(row.audit_id),
      confirmation: parseJson(row.confirmation_json, null),
      createdAt: row.created_at
    };
  }
}
