import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime } from '../src/runtime.mjs';
import { createNullLogger } from '../src/logger.mjs';
import { RecoveryService, matchRecoveryRoute, executeRecoveryRoute } from '../src/recovery/index.mjs';
import { randomId, parseJson } from '../src/util.mjs';
import { createTestEnv, contractFor } from './helpers.mjs';

async function quietRecoveryEnv(t) {
  const env = createTestEnv(t);
  await env.runtime.scheduler.stop({ drain: false, timeoutMs: 1000 });
  const recovery = new RecoveryService({ db: env.runtime.db, taskService: env.runtime.service });
  return { ...env, recovery };
}

function createQueued(env, title) {
  const operationId = randomId('create');
  const task = env.runtime.service.createTask(
    contractFor(env.workspace, { title }),
    { operationId, actor: 'requester' }
  );
  return { operationId, task };
}

function protectedState(db, taskId) {
  return {
    task: db.get('SELECT * FROM tasks WHERE id = ?', taskId),
    attempts: db.all('SELECT * FROM attempts WHERE task_id = ? ORDER BY number ASC, id ASC', taskId),
    events: db.all('SELECT * FROM events WHERE task_id = ? ORDER BY id ASC', taskId),
    operations: db.all('SELECT * FROM operations WHERE task_id = ? ORDER BY operation_id ASC', taskId)
  };
}

function auditCount(db, taskId) {
  return Number(db.get('SELECT COUNT(*) AS count FROM audit_log WHERE task_id = ?', taskId).count);
}

function recoveryCount(db, operationId) {
  return Number(db.get(
    'SELECT COUNT(*) AS count FROM recovery_actions WHERE target_operation_id = ?',
    operationId
  ).count);
}

function lastAudit(db, taskId) {
  return db.get('SELECT * FROM audit_log WHERE task_id = ? ORDER BY id DESC LIMIT 1', taskId);
}

function expectWbxError(fn, code, status) {
  let thrown = null;
  assert.throws(fn, (error) => {
    thrown = error;
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return true;
  });
  return thrown;
}

test('list/get/show 暴露 operation、任务视图和 recovery 摘要', async (t) => {
  const env = await quietRecoveryEnv(t);
  const { recovery, runtime } = env;
  const first = createQueued(env, 'recovery list one');
  const second = createQueued(env, 'recovery list two');

  const listed = recovery.listOperations({ limit: 1, offset: 0 });
  assert.ok(listed.total >= 2);
  assert.equal(listed.operations.length, 1);
  assert.equal(listed.limit, 1);
  assert.equal(listed.offset, 0);

  const byTask = recovery.listOperations({ taskId: first.task.id });
  assert.equal(byTask.total, 1);
  const listedOp = byTask.operations[0];
  assert.equal(listedOp.operationId, first.operationId);
  assert.equal(listedOp.taskId, first.task.id);
  assert.equal(listedOp.kind, 'task.create');
  assert.equal(listedOp.recovery.closed, false);
  assert.equal(listedOp.recovery.latestAction, null);
  assert.equal(listedOp.recovery.actionCount, 0);
  assert.equal(typeof listedOp.requestHash, 'string');
  assert.equal(listedOp.requestHash.length, 64);

  const byKind = recovery.listOperations({ kind: 'task.create', limit: 50 });
  assert.ok(byKind.total >= 2);
  assert.ok(byKind.operations.every((operation) => operation.kind === 'task.create'));
  assert.ok(byKind.operations.some((operation) => operation.operationId === second.operationId));

  const got = recovery.getOperation(first.operationId);
  assert.equal(got.operation.operationId, first.operationId);
  assert.equal(got.task.id, first.task.id);
  assert.equal(got.task.state, 'queued');
  assert.equal(got.operation.recovery.closed, false);

  const shown = recovery.showOperation(first.operationId);
  assert.equal(shown.operation.operationId, first.operationId);
  assert.equal(shown.task.id, first.task.id);
  assert.equal(shown.attempts.length, 0);
  assert.equal(shown.recoveryActions.length, 0);
  assert.equal(shown.evidence.targetOperationId, first.operationId);
  assert.equal(shown.evidence.task.state, 'queued');
  assert.equal(shown.evidence.task.stopConfirmed, false);
  assert.match(shown.evidenceDigest, /^[0-9a-f]{64}$/);
  assert.ok(shown.audits.some((audit) => audit.action === 'task.created'));

  expectWbxError(() => recovery.getOperation('missing-operation'), 'NOT_FOUND', 404);
  expectWbxError(() => recovery.showOperation('missing-operation'), 'NOT_FOUND', 404);
  expectWbxError(() => recovery.listOperations({ limit: 0 }), 'VALIDATION_FAILED', 400);
  expectWbxError(() => recovery.listOperations({ limit: 'bad' }), 'VALIDATION_FAILED', 400);
  assert.ok(runtime.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'recovery_actions'"));
});

test('observe 只写恢复审计和恢复记录，不改变任务状态或任务证据', async (t) => {
  const env = await quietRecoveryEnv(t);
  const { recovery, runtime } = env;
  const { operationId, task } = createQueued(env, 'recovery observe');
  const before = protectedState(runtime.db, task.id);
  const auditsBefore = auditCount(runtime.db, task.id);
  const recoveriesBefore = recoveryCount(runtime.db, operationId);

  const observeOptions = {
    operationId: randomId('observe'),
    actor: 'auditor-1',
    reason: 'read-only inspection'
  };
  const observed = recovery.observe(operationId, observeOptions);
  assert.equal(observed.action, 'observe');
  assert.equal(observed.targetOperationId, operationId);
  assert.equal(observed.taskId, task.id);
  assert.equal(observed.actor, 'auditor-1');
  assert.equal(observed.reason, 'read-only inspection');
  assert.equal(observed.classification, 'awaiting_task_transition');
  assert.equal(observed.summary.taskTerminal, false);
  assert.equal(observed.summary.inFlightUnknown, false);
  assert.equal(observed.summary.readyToClose, false);
  assert.equal(observed.capacity.released, false);
  assert.equal(observed.changed.task, false);
  assert.equal(observed.changed.taskState, false);
  assert.equal(observed.changed.attempts, false);
  assert.equal(observed.changed.events, false);
  assert.equal(observed.changed.operations, false);
  assert.match(observed.recoveryId, /^rec_/);
  assert.equal(Number.isInteger(observed.auditId), true);
  assert.match(observed.evidenceDigest, /^[0-9a-f]{64}$/);
  assert.ok(observed.findings.some((finding) => finding.code === 'TASK_NOT_TERMINAL'));
  assert.equal(observed.evidence.task.state, 'queued');
  assert.equal(observed.evidence.attempts.length, 0);
  assert.equal(observed.evidence.audits.total, auditsBefore);
  assert.equal(observed.evidence.events.attemptStarted.length, 0);

  assert.deepEqual(protectedState(runtime.db, task.id), before);
  assert.equal(auditCount(runtime.db, task.id), auditsBefore + 1);
  assert.equal(recoveryCount(runtime.db, operationId), recoveriesBefore + 1);

  const auditRow = lastAudit(runtime.db, task.id);
  const auditDetail = parseJson(auditRow.detail_json, null);
  assert.equal(auditRow.action, 'recovery.observe');
  assert.equal(auditRow.actor, 'auditor-1');
  assert.equal(auditDetail.recoveryId, observed.recoveryId);
  assert.equal(auditDetail.recoveryOperationId, observeOptions.operationId);
  assert.equal(auditDetail.targetOperationId, operationId);
  assert.equal(auditDetail.taskRevision, task.revision);
  assert.equal(auditDetail.changed.task, false);
  assert.equal(auditDetail.capacity.released, false);

  const actionRow = runtime.db.get('SELECT * FROM recovery_actions WHERE recovery_id = ?', observed.recoveryId);
  assert.equal(actionRow.recovery_operation_id, observeOptions.operationId);
  assert.equal(actionRow.target_operation_id, operationId);
  assert.equal(actionRow.task_id, task.id);
  assert.equal(actionRow.action, 'observe');
  assert.equal(actionRow.actor, 'auditor-1');
  assert.equal(actionRow.expected_revision, null);
  assert.equal(actionRow.task_revision, task.revision);
  assert.equal(actionRow.audit_id, observed.auditId);
  assert.equal(actionRow.evidence_digest, observed.evidenceDigest);
  assert.equal(actionRow.confirmation_json, null);

  const loaded = recovery.getRecoveryAction(observed.recoveryId);
  assert.equal(loaded.action, 'observe');
  assert.equal(loaded.audit.id, observed.auditId);
  assert.equal(loaded.audit.action, 'recovery.observe');
  assert.equal(loaded.integrity.ok, true);
  assert.equal(loaded.result.recoveryId, observed.recoveryId);
  assert.equal(recovery.verifyRecoveryAction(observed.recoveryId).ok, true);

  const opView = recovery.getOperation(operationId);
  assert.equal(opView.operation.recovery.latestAction, 'observe');
  assert.equal(opView.operation.recovery.latestRecoveryId, observed.recoveryId);
  assert.equal(opView.operation.recovery.closed, false);

  const trajectory = recovery.listRecoveryActions(operationId);
  assert.equal(trajectory.total, 1);
  assert.equal(trajectory.actions[0].recoveryId, observed.recoveryId);
  assert.equal(trajectory.actions[0].action, 'observe');

  const replay = recovery.observe(operationId, { ...observeOptions });
  assert.deepEqual(replay, observed);
  assert.equal(auditCount(runtime.db, task.id), auditsBefore + 1);
  assert.equal(recoveryCount(runtime.db, operationId), recoveriesBefore + 1);

  expectWbxError(
    () => recovery.observe(operationId, { ...observeOptions, reason: 'different request' }),
    'OPERATION_CONFLICT',
    409
  );
  assert.equal(auditCount(runtime.db, task.id), auditsBefore + 1);
  assert.equal(recoveryCount(runtime.db, operationId), recoveriesBefore + 1);
  assert.deepEqual(protectedState(runtime.db, task.id), before);

  const generated = recovery.observe(operationId, { actor: 'auditor-2' });
  assert.match(generated.recoveryOperationId, /^recop_/);
  assert.notEqual(generated.recoveryOperationId, observeOptions.operationId);
  assert.notEqual(generated.recoveryId, observed.recoveryId);
  assert.equal(generated.actor, 'auditor-2');
  assert.equal(generated.reason, null);
  assert.equal(auditCount(runtime.db, task.id), auditsBefore + 2);
  assert.equal(recoveryCount(runtime.db, operationId), recoveriesBefore + 2);
  assert.deepEqual(protectedState(runtime.db, task.id), before);
});

test('unknown 诊断不自动完成；未确认停止时 close 冲突；显式 confirm-stop 后才可关闭', async (t) => {
  const env = await quietRecoveryEnv(t);
  const { recovery, runtime } = env;
  const { operationId, task } = createQueued(env, 'recovery unknown');
  const claimed = runtime.service.claimNextTask('worker-recovery-test');
  assert.ok(claimed);
  assert.equal(claimed.task.id, task.id);
  assert.equal(claimed.task.state, 'running');
  const recovered = runtime.service.recoverInterrupted({ all: true });
  assert.equal(recovered.recovered, 1);

  const unknown = runtime.service.getTaskView(task.id);
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.stopConfirmed, false);
  assert.equal(unknown.currentAttempt.state, 'unknown');
  const beforeDiagnosis = protectedState(runtime.db, task.id);
  const auditsBefore = auditCount(runtime.db, task.id);
  const recoveriesBefore = recoveryCount(runtime.db, operationId);

  const diagnosis = recovery.reconcile(operationId, {
    operationId: randomId('reconcile'),
    actor: 'auditor',
    reason: 'diagnose unknown outcome'
  });
  assert.equal(diagnosis.action, 'reconcile');
  assert.equal(diagnosis.classification, 'awaiting_stop');
  assert.equal(diagnosis.summary.taskTerminal, false);
  assert.equal(diagnosis.summary.stopConfirmed, false);
  assert.equal(diagnosis.summary.stopProven, false);
  assert.equal(diagnosis.summary.inFlightUnknown, true);
  assert.equal(diagnosis.summary.readyToClose, false);
  assert.equal(diagnosis.capacity.released, false);
  assert.equal(diagnosis.changed.task, false);
  assert.equal(diagnosis.changed.taskState, false);
  assert.ok(diagnosis.findings.some((finding) => finding.code === 'TASK_OUTCOME_UNKNOWN'));
  assert.deepEqual(diagnosis.differences, diagnosis.findings);
  assert.ok(diagnosis.recommendations.some((item) => item.code === 'CONFIRM_STOP_REQUIRED' && item.action === 'confirm-stop'));
  assert.ok(diagnosis.recommendations.some((item) => item.code === 'CAPACITY_REMAINS_HELD'));
  assert.equal(diagnosis.evidence.task.state, 'unknown');
  assert.equal(diagnosis.evidence.task.stopConfirmed, false);
  assert.equal(diagnosis.evidence.attempts.length, 1);
  assert.equal(diagnosis.evidence.attempts[0].state, 'unknown');
  assert.equal(diagnosis.evidence.events.attemptStarted.length, 1);
  assert.equal(diagnosis.evidence.events.attemptStarted[0].attemptId, claimed.attempt.id);

  assert.deepEqual(protectedState(runtime.db, task.id), beforeDiagnosis);
  assert.equal(auditCount(runtime.db, task.id), auditsBefore + 1);
  assert.equal(recoveryCount(runtime.db, operationId), recoveriesBefore + 1);
  assert.equal(lastAudit(runtime.db, task.id).action, 'recovery.reconcile');
  assert.equal(runtime.service.getTaskView(task.id).state, 'unknown');

  const error = expectWbxError(() => recovery.close(operationId, {
    operationId: randomId('close-unknown'),
    expectedRevision: unknown.revision,
    confirmStop: true,
    reason: 'try closing unknown',
    actor: 'operator'
  }), 'RECOVERY_TASK_NOT_TERMINAL', 409);
  assert.equal(error.details.taskState, 'unknown');
  assert.equal(runtime.service.getTaskView(task.id).state, 'unknown');
  assert.deepEqual(protectedState(runtime.db, task.id), beforeDiagnosis);
  assert.equal(auditCount(runtime.db, task.id), auditsBefore + 1);
  assert.equal(recoveryCount(runtime.db, operationId), recoveriesBefore + 1);

  const confirmed = await runtime.service.confirmStop(task.id, {
    attemptId: claimed.attempt.id,
    stopEvidence: { confirmed: true, source: 'local_terminal', at: new Date().toISOString() },
    actor: 'operator'
  });
  assert.equal(confirmed.state, 'failed');
  assert.equal(confirmed.stopConfirmed, true);
  assert.equal(confirmed.stop.source, 'local_terminal');
  const beforeClose = protectedState(runtime.db, task.id);
  const auditsBeforeClose = auditCount(runtime.db, task.id);
  const recoveriesBeforeClose = recoveryCount(runtime.db, operationId);

  const closeOptions = {
    operationId: randomId('close-confirmed'),
    expectedRevision: confirmed.revision,
    confirmStop: true,
    reason: 'executor stop confirmed explicitly',
    actor: 'operator'
  };
  const closed = recovery.close(operationId, closeOptions);
  assert.equal(closed.action, 'close');
  assert.equal(closed.classification, 'closed');
  assert.equal(closed.capacity.released, false);
  assert.equal(closed.changed.task, false);
  assert.equal(closed.changed.taskState, false);
  assert.equal(closed.changed.recoveryCloseRecorded, true);
  assert.equal(closed.confirmation.explicit, true);
  assert.equal(closed.confirmation.confirmStop, true);
  assert.equal(closed.confirmation.actor, 'operator');
  assert.equal(closed.confirmation.expectedRevision, confirmed.revision);
  assert.equal(closed.confirmation.taskState, 'failed');
  assert.equal(closed.confirmation.stopProof.kind, 'executor_stop_evidence');
  assert.equal(closed.confirmation.stopProof.source, 'local_terminal');
  assert.equal(closed.confirmation.auditId, closed.auditId);
  assert.ok(closed.findings.some((finding) => finding.code === 'RECOVERY_CLOSED'));
  assert.equal(closed.evidence.task.state, 'failed');
  assert.equal(closed.evidence.task.stopConfirmed, true);

  assert.deepEqual(protectedState(runtime.db, task.id), beforeClose);
  assert.equal(auditCount(runtime.db, task.id), auditsBeforeClose + 1);
  assert.equal(recoveryCount(runtime.db, operationId), recoveriesBeforeClose + 1);
  const closeAudit = lastAudit(runtime.db, task.id);
  const closeAuditDetail = parseJson(closeAudit.detail_json, null);
  assert.equal(closeAudit.action, 'recovery.close');
  assert.equal(closeAudit.actor, 'operator');
  assert.equal(closeAuditDetail.recoveryId, closed.recoveryId);
  assert.equal(closeAuditDetail.confirmation.reason, 'executor stop confirmed explicitly');
  assert.equal(closeAuditDetail.confirmation.stopProof.kind, 'executor_stop_evidence');

  const auditsAfterClose = auditCount(runtime.db, task.id);
  const recoveriesAfterClose = recoveryCount(runtime.db, operationId);
  assert.deepEqual(recovery.close(operationId, { ...closeOptions }), closed);
  assert.equal(auditCount(runtime.db, task.id), auditsAfterClose);
  assert.equal(recoveryCount(runtime.db, operationId), recoveriesAfterClose);
  expectWbxError(
    () => recovery.close(operationId, { ...closeOptions, reason: 'different close request' }),
    'OPERATION_CONFLICT',
    409
  );
  const alreadyClosed = expectWbxError(() => recovery.close(operationId, {
    ...closeOptions,
    operationId: randomId('close-again')
  }), 'ALREADY_CLOSED', 409);
  assert.equal(alreadyClosed.details.existingRecoveryId, closed.recoveryId);
  assert.equal(auditCount(runtime.db, task.id), auditsAfterClose);
  assert.equal(recoveryCount(runtime.db, operationId), recoveriesAfterClose);
  assert.deepEqual(protectedState(runtime.db, task.id), beforeClose);

  const opView = recovery.getOperation(operationId);
  assert.equal(opView.operation.recovery.closed, true);
  assert.equal(opView.operation.recovery.closedByRecoveryId, closed.recoveryId);
  assert.equal(opView.task.state, 'failed');
  assert.equal(opView.task.revision, confirmed.revision);
  const trajectory = recovery.listRecoveryActions({ targetOperationId: operationId });
  assert.deepEqual(trajectory.actions.map((action) => action.action), ['reconcile', 'close']);
});

test('未派工终态 close 需显式确认和最新版本；陈旧版本及缺失确认被拒且无写入', async (t) => {
  const env = await quietRecoveryEnv(t);
  const { recovery, runtime } = env;
  const { operationId, task } = createQueued(env, 'recovery zero attempt');
  const cancelled = runtime.service.requestCancel(task.id, {
    operationId: randomId('cancel'),
    expectedRevision: task.revision,
    reason: 'cancel before dispatch',
    actor: 'operator'
  });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.attemptCount, 0);
  assert.equal(cancelled.currentAttempt, null);
  // A queued task cancelled before any attempt was created has a task-bound
  // not_dispatched proof; no attempt identity exists to bind. Recovery still
  // verifies the same zero-attempt/no-dispatch facts independently.
  assert.equal(cancelled.stopConfirmed, true);
  assert.equal(cancelled.stop.source, 'not_dispatched');
  assert.notEqual(cancelled.revision, task.revision);

  const before = protectedState(runtime.db, task.id);
  const auditsBefore = auditCount(runtime.db, task.id);
  const recoveriesBefore = recoveryCount(runtime.db, operationId);

  const stale = expectWbxError(() => recovery.close(operationId, {
    operationId: randomId('close-stale'),
    expectedRevision: task.revision,
    confirmStop: true,
    reason: 'stale revision',
    actor: 'operator'
  }), 'STALE_REVISION', 409);
  assert.equal(stale.details.expectedRevision, task.revision);
  assert.equal(stale.details.currentRevision, cancelled.revision);

  expectWbxError(() => recovery.close(operationId, {
    operationId: randomId('close-unconfirmed'),
    expectedRevision: cancelled.revision,
    confirmStop: false,
    reason: 'missing confirmation',
    actor: 'operator'
  }), 'CONFIRMATION_REQUIRED', 409);

  expectWbxError(() => recovery.close(operationId, {
    operationId: randomId('close-no-reason'),
    expectedRevision: cancelled.revision,
    confirmStop: true,
    actor: 'operator'
  }), 'VALIDATION_FAILED', 400);

  assert.deepEqual(protectedState(runtime.db, task.id), before);
  assert.equal(auditCount(runtime.db, task.id), auditsBefore);
  assert.equal(recoveryCount(runtime.db, operationId), recoveriesBefore);

  const closed = recovery.close(operationId, {
    operationId: randomId('close-zero'),
    expectedRevision: cancelled.revision,
    confirmStop: true,
    reason: 'queued task was never dispatched',
    actor: 'operator-7'
  });
  assert.equal(closed.classification, 'closed');
  assert.equal(closed.summary.zeroAttemptNotDispatched, true);
  assert.equal(closed.summary.stopProven, true);
  assert.equal(closed.summary.taskState, 'cancelled');
  assert.equal(closed.confirmation.stopProof.kind, 'never_dispatched');
  assert.equal(closed.confirmation.stopProof.stopSource, 'not_dispatched');
  assert.equal(closed.evidence.task.attemptCount, 0);
  assert.equal(closed.evidence.attempts.length, 0);
  assert.equal(closed.evidence.events.attemptStarted.length, 0);
  assert.equal(closed.evidence.task.terminal, true);
  assert.equal(closed.capacity.released, false);
  assert.equal(closed.changed.task, false);

  assert.deepEqual(protectedState(runtime.db, task.id), before);
  assert.equal(auditCount(runtime.db, task.id), auditsBefore + 1);
  assert.equal(recoveryCount(runtime.db, operationId), recoveriesBefore + 1);
  const audit = lastAudit(runtime.db, task.id);
  const detail = parseJson(audit.detail_json, null);
  assert.equal(audit.action, 'recovery.close');
  assert.equal(audit.actor, 'operator-7');
  assert.equal(detail.confirmation.reason, 'queued task was never dispatched');
  assert.equal(detail.confirmation.stopProof.kind, 'never_dispatched');
  assert.equal(runtime.service.getTaskView(task.id).state, 'cancelled');
  assert.equal(runtime.service.getTaskView(task.id).revision, cancelled.revision);
});

test('仅有终态标签但缺少停止证据的损坏历史拒绝 close', async (t) => {
  const env = await quietRecoveryEnv(t);
  const { recovery, runtime } = env;
  const { operationId, task } = createQueued(env, 'recovery unproven terminal');
  runtime.service.claimNextTask('worker-unproven');
  runtime.service.recoverInterrupted({ all: true });
  // Deliberately construct a corrupt historical fixture: terminal labels with
  // no verified stop evidence and no events documenting a stop transition.
  const now = new Date().toISOString();
  runtime.db.run("UPDATE attempts SET state = 'failed', ended_at = ? WHERE task_id = ?", now, task.id);
  runtime.db.run(
    "UPDATE tasks SET state = 'failed', lease_owner = NULL, lease_expires_at = NULL, stop_json = NULL, finished_at = ? WHERE id = ?",
    now, task.id
  );
  const view = runtime.service.getTaskView(task.id);
  assert.equal(view.state, 'failed');
  assert.equal(view.stopConfirmed, false);
  assert.equal(view.currentAttempt.state, 'failed');

  const before = protectedState(runtime.db, task.id);
  const auditsBefore = auditCount(runtime.db, task.id);
  const recoveriesBefore = recoveryCount(runtime.db, operationId);
  const diagnosis = recovery.reconcile(operationId, {
    operationId: randomId('reconcile-unproven'),
    actor: 'auditor',
    reason: 'check unproven terminal'
  });
  assert.equal(diagnosis.classification, 'inconsistent');
  assert.equal(diagnosis.summary.taskTerminal, true);
  assert.equal(diagnosis.summary.stopProven, false);
  assert.equal(diagnosis.summary.inFlightUnknown, false);
  assert.equal(diagnosis.summary.readyToClose, false);
  assert.ok(diagnosis.findings.some((finding) => finding.code === 'STOP_EVIDENCE_UNPROVEN'));
  assert.ok(diagnosis.recommendations.some((item) => item.code === 'STOP_PROOF_REQUIRED'));
  assert.deepEqual(protectedState(runtime.db, task.id), before);
  assert.equal(auditCount(runtime.db, task.id), auditsBefore + 1);
  assert.equal(recoveryCount(runtime.db, operationId), recoveriesBefore + 1);

  const afterDiagnosisAudits = auditCount(runtime.db, task.id);
  expectWbxError(() => recovery.close(operationId, {
    operationId: randomId('close-unproven'),
    expectedRevision: view.revision,
    confirmStop: true,
    reason: 'label only',
    actor: 'operator'
  }), 'RECOVERY_STOP_UNPROVEN', 409);
  assert.deepEqual(protectedState(runtime.db, task.id), before);
  assert.equal(auditCount(runtime.db, task.id), afterDiagnosisAudits);
  assert.equal(recoveryCount(runtime.db, operationId), recoveriesBefore + 1);
  assert.equal(runtime.service.getTaskView(task.id).revision, view.revision);
});

test('recoveryId、关闭状态、动作轨迹和幂等重放在 SQLite 重启后保留', async (t) => {
  const env = await quietRecoveryEnv(t);
  const { recovery, runtime } = env;
  const { operationId, task } = createQueued(env, 'recovery restart');
  const cancelled = runtime.service.requestCancel(task.id, {
    operationId: randomId('cancel'),
    expectedRevision: task.revision,
    reason: 'cancel before restart',
    actor: 'operator'
  });

  const observed = recovery.observe(operationId, {
    operationId: randomId('persist-observe'),
    actor: 'auditor',
    reason: 'persist observe'
  });
  const diagnosed = recovery.reconcile(operationId, {
    operationId: randomId('persist-reconcile'),
    actor: 'auditor',
    reason: 'persist reconcile'
  });
  const closeOptions = {
    operationId: randomId('persist-close'),
    expectedRevision: cancelled.revision,
    confirmStop: true,
    reason: 'persist close',
    actor: 'operator'
  };
  const closed = recovery.close(operationId, closeOptions);
  assert.equal(closed.classification, 'closed');
  const operationBeforeRestart = recovery.getOperation(operationId);
  const beforeRestart = {
    observation: recovery.getRecoveryAction(observed.recoveryId),
    diagnosis: recovery.getRecoveryAction(diagnosed.recoveryId),
    closeAction: recovery.getRecoveryAction(closed.recoveryId),
    operation: {
      operationId: operationBeforeRestart.operation.operationId,
      taskId: operationBeforeRestart.operation.taskId,
      kind: operationBeforeRestart.operation.kind,
      requestHash: operationBeforeRestart.operation.requestHash,
      createdAt: operationBeforeRestart.operation.createdAt,
      recovery: operationBeforeRestart.operation.recovery,
      taskIdFromView: operationBeforeRestart.task.id,
      taskState: operationBeforeRestart.task.state,
      taskRevision: operationBeforeRestart.task.revision,
      taskStopSource: operationBeforeRestart.task.stop?.source ?? null
    },
    trajectory: recovery.listRecoveryActions({ targetOperationId: operationId }),
    state: protectedState(runtime.db, task.id),
    audits: auditCount(runtime.db, task.id),
    recoveries: recoveryCount(runtime.db, operationId)
  };
  assert.deepEqual(beforeRestart.trajectory.actions.map((action) => action.action), ['observe', 'reconcile', 'close']);
  assert.equal(beforeRestart.operation.recovery.closed, true);
  assert.equal(beforeRestart.operation.recovery.closedByRecoveryId, closed.recoveryId);

  await runtime.close({ drain: false, timeoutMs: 1000 });
  let reopened = null;
  try {
    reopened = createRuntime({
      configPath: env.configPath,
      startScheduler: false,
      acquireLock: true,
      logger: createNullLogger()
    });
    const recoveryAfter = new RecoveryService({ db: reopened.db, taskService: reopened.service });

    const loadedClose = recoveryAfter.getRecoveryAction(closed.recoveryId);
    assert.deepEqual(loadedClose, beforeRestart.closeAction);
    assert.equal(loadedClose.integrity.ok, true);
    assert.equal(loadedClose.audit.action, 'recovery.close');
    assert.equal(loadedClose.audit.actor, 'operator');
    assert.deepEqual(recoveryAfter.getRecoveryAction(observed.recoveryId), beforeRestart.observation);
    assert.deepEqual(recoveryAfter.getRecoveryAction(diagnosed.recoveryId), beforeRestart.diagnosis);
    assert.equal(recoveryAfter.verifyRecoveryAction(closed.recoveryId).ok, true);

    const operationAfter = recoveryAfter.getOperation(operationId);
    assert.equal(operationAfter.operation.operationId, beforeRestart.operation.operationId);
    assert.equal(operationAfter.operation.taskId, beforeRestart.operation.taskId);
    assert.equal(operationAfter.operation.kind, beforeRestart.operation.kind);
    assert.equal(operationAfter.operation.requestHash, beforeRestart.operation.requestHash);
    assert.equal(operationAfter.operation.createdAt, beforeRestart.operation.createdAt);
    assert.deepEqual(operationAfter.operation.recovery, beforeRestart.operation.recovery);
    assert.equal(operationAfter.task.id, beforeRestart.operation.taskIdFromView);
    assert.equal(operationAfter.task.state, beforeRestart.operation.taskState);
    assert.equal(operationAfter.task.revision, beforeRestart.operation.taskRevision);
    assert.equal(operationAfter.task.stop?.source ?? null, beforeRestart.operation.taskStopSource);
    assert.equal(operationAfter.operation.recovery.closed, true);
    assert.equal(operationAfter.operation.recovery.closedByRecoveryId, closed.recoveryId);
    assert.equal(operationAfter.task.state, 'cancelled');
    assert.equal(operationAfter.task.revision, cancelled.revision);

    const trajectoryAfter = recoveryAfter.listRecoveryActions({ targetOperationId: operationId });
    assert.deepEqual(trajectoryAfter, beforeRestart.trajectory);
    assert.equal(trajectoryAfter.total, 3);
    assert.equal(auditCount(reopened.db, task.id), beforeRestart.audits);
    assert.equal(recoveryCount(reopened.db, operationId), beforeRestart.recoveries);
    assert.deepEqual(protectedState(reopened.db, task.id), beforeRestart.state);

    const replay = recoveryAfter.close(operationId, closeOptions);
    assert.deepEqual(replay, closed);
    assert.equal(auditCount(reopened.db, task.id), beforeRestart.audits);
    assert.equal(recoveryCount(reopened.db, operationId), beforeRestart.recoveries);
  } finally {
    if (reopened) await reopened.close({ drain: false, timeoutMs: 1000 });
  }
});

test('recovery 纯路由匹配与执行；body.actor 被忽略，actor 只取宿主参数', async (t) => {
  assert.deepEqual(matchRecoveryRoute('GET', '/workbench/v1/recovery/operations'), { action: 'list_operations' });
  assert.deepEqual(matchRecoveryRoute('GET', '/v1/recovery/operations/op one/show'), { action: 'show_operation', operationId: 'op one' });
  assert.deepEqual(matchRecoveryRoute('GET', '/v1/recovery/operations/op%20one'), { action: 'get_operation', operationId: 'op one' });
  assert.deepEqual(matchRecoveryRoute('GET', '/v1/recovery/operations/op one/history'), { action: 'list_recovery_actions', operationId: 'op one' });
  assert.deepEqual(matchRecoveryRoute('POST', '/v1/recovery/operations/op%20one/observe'), { action: 'observe', operationId: 'op one' });
  assert.deepEqual(matchRecoveryRoute('POST', '/v1/recovery/operations/op%20one/reconcile'), { action: 'reconcile', operationId: 'op one' });
  assert.deepEqual(matchRecoveryRoute('POST', '/v1/recovery/operations/op%20one/close'), { action: 'close', operationId: 'op one' });
  assert.deepEqual(matchRecoveryRoute('GET', '/v1/recovery/actions/rec_123'), { action: 'get_recovery_action', recoveryId: 'rec_123' });
  assert.deepEqual(matchRecoveryRoute('GET', '/v1/recovery/actions/rec_123/verify'), { action: 'verify_recovery_action', recoveryId: 'rec_123' });
  assert.equal(matchRecoveryRoute('GET', '/v1/recovery/operations/op one/close'), null);
  assert.equal(matchRecoveryRoute('POST', '/v1/recovery/operations/op one/show'), null);
  assert.deepEqual(matchRecoveryRoute('GET', '/v1/recovery/operations'), { action: 'list_operations' });
  assert.equal(matchRecoveryRoute('POST', '/workbench/v1/recovery/operations'), null);
  assert.equal(matchRecoveryRoute('GET', '/workbench/v1/recovery'), null);
  assert.equal(matchRecoveryRoute('GET', '/workbench/v1/recovery/unknown'), null);
  assert.equal(matchRecoveryRoute('GET', '/workbench/v1/recovery/operations/a/b/c/d'), null);
  assert.equal(matchRecoveryRoute('GET', '/v2/recovery/operations'), null);
  assert.equal(matchRecoveryRoute('GET', '/workbench/v1/recoveryx/operations'), null);
  expectWbxError(
    () => matchRecoveryRoute('GET', '/v1/recovery/operations/%E0%A4%A'),
    'INVALID_REQUEST',
    400
  );

  const env = await quietRecoveryEnv(t);
  const { recovery, runtime } = env;
  const { operationId, task } = createQueued(env, 'recovery route');
  const cancelled = runtime.service.requestCancel(task.id, {
    operationId: randomId('cancel'),
    expectedRevision: task.revision,
    reason: 'cancel before route actions',
    actor: 'operator'
  });
  const observeRoute = matchRecoveryRoute('POST', `/workbench/v1/recovery/operations/${encodeURIComponent(operationId)}/observe`);
  const observeResponse = executeRecoveryRoute(recovery, observeRoute, {
    operationId: randomId('route-observe'),
    reason: 'route observe',
    actor: 'spoofed-body-actor'
  }, { actor: 'host:alice' });
  assert.equal(observeResponse.status, 200);
  assert.equal(observeResponse.body.action, 'observe');
  assert.equal(observeResponse.body.actor, 'host:alice');
  assert.equal(observeResponse.body.targetOperationId, operationId);
  const observeAudit = runtime.db.get('SELECT * FROM audit_log WHERE id = ?', observeResponse.body.auditId);
  assert.equal(observeAudit.actor, 'host:alice');
  assert.equal(runtime.db.get("SELECT COUNT(*) AS count FROM audit_log WHERE actor = 'spoofed-body-actor'").count, 0);

  const closeRoute = matchRecoveryRoute('POST', `/v1/recovery/operations/${encodeURIComponent(operationId)}/close`);
  const closeResponse = executeRecoveryRoute(recovery, closeRoute, {
    operationId: randomId('route-close'),
    expectedRevision: cancelled.revision,
    confirmStop: true,
    reason: 'route close',
    actor: 'spoofed-close-actor'
  }, { actor: 'host:bob' });
  assert.equal(closeResponse.status, 200);
  assert.equal(closeResponse.body.classification, 'closed');
  assert.equal(closeResponse.body.actor, 'host:bob');
  assert.equal(closeResponse.body.confirmation.actor, 'host:bob');
  const closeAudit = runtime.db.get('SELECT * FROM audit_log WHERE id = ?', closeResponse.body.auditId);
  assert.equal(closeAudit.actor, 'host:bob');
  assert.equal(runtime.db.get("SELECT COUNT(*) AS count FROM audit_log WHERE actor = 'spoofed-close-actor'").count, 0);
  assert.equal(runtime.service.getTaskView(task.id).state, 'cancelled');
  assert.equal(runtime.service.getTaskView(task.id).revision, cancelled.revision);

  const historyRoute = matchRecoveryRoute('GET', `/v1/recovery/operations/${encodeURIComponent(operationId)}/history`);
  const historyResponse = executeRecoveryRoute(recovery, historyRoute, undefined, { actor: 'host:alice' });
  assert.equal(historyResponse.status, 200);
  assert.equal(historyResponse.body.total, 2);
  assert.deepEqual(historyResponse.body.actions.map((action) => action.action), ['observe', 'close']);

  const showResponse = executeRecoveryRoute(
    recovery,
    matchRecoveryRoute('GET', `/workbench/v1/recovery/operations/${encodeURIComponent(operationId)}/show`),
    undefined,
    { actor: 'host:alice' }
  );
  assert.equal(showResponse.status, 200);
  assert.equal(showResponse.body.operation.operationId, operationId);
  assert.equal(showResponse.body.recoveryActions.length, 2);
  assert.equal(showResponse.body.operation.recovery.closed, true);

  const getResponse = executeRecoveryRoute(
    recovery,
    matchRecoveryRoute('GET', `/v1/recovery/operations/${encodeURIComponent(operationId)}`),
    undefined,
    { actor: 'host:alice' }
  );
  assert.equal(getResponse.status, 200);
  assert.equal(getResponse.body.operation.operationId, operationId);

  const actionResponse = executeRecoveryRoute(
    recovery,
    matchRecoveryRoute('GET', `/v1/recovery/actions/${closeResponse.body.recoveryId}`),
    undefined,
    { actor: 'host:alice' }
  );
  assert.equal(actionResponse.status, 200);
  assert.equal(actionResponse.body.recoveryId, closeResponse.body.recoveryId);
  assert.equal(actionResponse.body.integrity.ok, true);

  const verifyResponse = executeRecoveryRoute(
    recovery,
    matchRecoveryRoute('GET', `/v1/recovery/actions/${closeResponse.body.recoveryId}/verify`),
    undefined,
    { actor: 'host:alice' }
  );
  assert.equal(verifyResponse.status, 200);
  assert.equal(verifyResponse.body.ok, true);

  const listResponse = executeRecoveryRoute(
    recovery,
    matchRecoveryRoute('GET', '/workbench/v1/recovery/operations'),
    undefined,
    { actor: 'host:alice' }
  );
  assert.equal(listResponse.status, 200);
  assert.ok(listResponse.body.total >= 1);

  expectWbxError(
    () => executeRecoveryRoute(recovery, observeRoute, [], { actor: 'host:alice' }),
    'INVALID_REQUEST',
    400
  );
});
