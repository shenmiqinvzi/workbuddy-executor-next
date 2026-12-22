import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTestEnv, contractFor, makeTempDir, baseConfig, waitForState } from './helpers.mjs';
import { createRuntime } from '../src/runtime.mjs';
import { createNullLogger } from '../src/logger.mjs';

function model(id, pricing) {
  return { id, label: id, reasoningEfforts: ['none'], pricing };
}

function executorWithModels(models) {
  return {
    executors: {
      demo: {
        type: 'local',
        enabled: true,
        enableDemoExecutor: true,
        writeFile: 'out.txt',
        content: 'demo output\n',
        models
      }
    }
  };
}

function contractForModel(workspace, modelId, overrides = {}) {
  return contractFor(workspace, {
    scope: ['out.txt'],
    execution: {
      executorId: 'demo',
      connectionId: 'local',
      providerId: 'demo',
      modelId,
      reasoningEffort: 'none'
    },
    ...overrides
  });
}

function stopEvidence(taskId, attemptId) {
  return {
    confirmed: true,
    source: 'process_exit',
    at: new Date().toISOString(),
    taskId,
    attemptId
  };
}

async function submitUsage(runtime, taskId, attemptId, {
  status = 'completed',
  usage = undefined,
  result = { summary: 'fixture result' },
  stop = true,
  extra = {}
} = {}) {
  const payload = {
    status,
    result,
    stopEvidence: stop ? stopEvidence(taskId, attemptId) : null,
    ...extra
  };
  if (usage !== undefined) payload.usage = usage;
  return runtime.service.submitAttemptResult(taskId, attemptId, payload);
}

function closeTo(actual, expected, epsilon = 1e-12) {
  assert.equal(typeof actual, 'number');
  assert.ok(Math.abs(actual - expected) < epsilon, `${actual} should be within ${epsilon} of ${expected}`);
}

test('known-price usage is attributed to task, attempt, executor, model, and effort', async (t) => {
  const { runtime, workspace } = createTestEnv(t, executorWithModels([
    model('priced', { known: true, inputPerMillion: 2, outputPerMillion: 8, currency: 'USD' })
  ]));
  await runtime.scheduler.stop({ drain: false });
  const created = runtime.service.createTask(contractForModel(workspace, 'priced'), { operationId: 'usage-known-create' });
  const claim = runtime.service.claimNextTask('usage-known-worker');
  assert.equal(claim.task.id, created.id);

  const view = await submitUsage(runtime, created.id, claim.attempt.id, {
    usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 200, observedAt: '2026-01-02T03:04:05.000Z' }
  });

  assert.equal(view.usageAttribution.recordsCount, 1);
  assert.equal(view.usageAttribution.coverage.attemptsAttributed, 1);
  assert.equal(view.usageAttribution.coverage.attemptsMissing, 0);
  assert.equal(view.usageAttribution.tokens.status, 'known');
  assert.equal(view.usageAttribution.tokens.inputTokens, 1000);
  assert.equal(view.usageAttribution.tokens.outputTokens, 500);
  assert.equal(view.usageAttribution.tokens.cacheReadTokens, 200);
  assert.equal(view.usageAttribution.cost.status, 'known');
  assert.equal(view.usageAttribution.cost.currency, 'USD');
  closeTo(view.usageAttribution.cost.amount, 0.006);
  assert.equal(view.usageAttribution.cost.providerConfirmed, false);

  const record = view.usageAttribution.records[0];
  assert.equal(record.taskId, created.id);
  assert.equal(record.attemptId, claim.attempt.id);
  assert.equal(record.executorId, 'demo');
  assert.equal(record.modelId, 'priced');
  assert.equal(record.reasoningEffort, 'none');
  assert.equal(record.observedAt, '2026-01-02T03:04:05.000Z');
  assert.equal(record.cost.basis, 'configured_model_price_calculation');
  assert.equal(record.providerConfirmed, false);

  const resourceView = runtime.resources.getTaskUsage(created.id);
  assert.equal(resourceView.recordsCount, 1);
  assert.equal(resourceView.cost.amount, view.usageAttribution.cost.amount);
  const summary = runtime.resources.getUsageSummary();
  assert.equal(summary.recordsCount, 1);
  assert.equal(summary.byModel.length, 1);
  assert.equal(summary.byTask.length, 1);
  assert.equal(summary.byModel[0].modelId, 'priced');
  assert.equal(summary.byTask[0].taskId, created.id);
  assert.equal(runtime.service.getStats().usage.byModel.length, 1);
});

test('unknown pricing and unknown usage stay unknown instead of becoming zero', async (t) => {
  const known = createTestEnv(t, executorWithModels([
    model('priced', { known: true, inputPerMillion: 2, outputPerMillion: 8, currency: 'USD' })
  ]));
  await known.runtime.scheduler.stop({ drain: false });
  const knownTask = known.runtime.service.createTask(contractForModel(known.workspace, 'priced'), { operationId: 'usage-missing-create' });
  const knownClaim = known.runtime.service.claimNextTask('usage-missing-worker');
  const missingView = await submitUsage(known.runtime, knownTask.id, knownClaim.attempt.id, { usage: undefined });

  assert.equal(missingView.usageAttribution.recordsCount, 1);
  assert.equal(missingView.usageAttribution.tokens.status, 'unknown');
  assert.equal(missingView.usageAttribution.tokens.inputTokens, null);
  assert.equal(missingView.usageAttribution.tokens.outputTokens, null);
  assert.equal(missingView.usageAttribution.cost.status, 'unknown');
  assert.equal(missingView.usageAttribution.cost.amount, null);
  assert.equal(missingView.usageAttribution.cost.currency, null);
  const missingRecord = missingView.usageAttribution.records[0];
  assert.equal(missingRecord.tokens.status, 'unknown');
  assert.equal(missingRecord.inputTokens, null);
  assert.equal(missingRecord.outputTokens, null);
  assert.equal(missingRecord.costAmount, null);

  const unknown = createTestEnv(t, executorWithModels([
    model('unpriced', { known: false })
  ]));
  await unknown.runtime.scheduler.stop({ drain: false });
  const unknownTask = unknown.runtime.service.createTask(contractForModel(unknown.workspace, 'unpriced'), { operationId: 'usage-unpriced-create' });
  const unknownClaim = unknown.runtime.service.claimNextTask('usage-unpriced-worker');
  const unknownView = await submitUsage(unknown.runtime, unknownTask.id, unknownClaim.attempt.id, {
    usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 10 }
  });

  assert.equal(unknownView.usageAttribution.tokens.status, 'known');
  assert.equal(unknownView.usageAttribution.tokens.inputTokens, 100);
  assert.equal(unknownView.usageAttribution.tokens.outputTokens, 50);
  assert.equal(unknownView.usageAttribution.tokens.cacheReadTokens, 10);
  assert.equal(unknownView.usageAttribution.cost.status, 'unknown');
  assert.equal(unknownView.usageAttribution.cost.amount, null);
  assert.equal(unknownView.usageAttribution.cost.currency, null);
  assert.equal(unknownView.usageAttribution.records[0].cost.status, 'unknown');
  assert.equal(unknownView.usageAttribution.records[0].pricing.known, false);
  assert.equal(unknownView.usageAttribution.records[0].cost.amount, null);
});

test('duplicate operation and attempt submissions do not double-count attributed usage', async (t) => {
  const { runtime, workspace } = createTestEnv(t, executorWithModels([
    model('priced', { known: true, inputPerMillion: 2, outputPerMillion: 8, currency: 'USD' })
  ]));
  await runtime.scheduler.stop({ drain: false });
  const input = contractForModel(workspace, 'priced');
  const first = runtime.service.createTask(input, { operationId: 'usage-idempotent-create' });
  const replay = runtime.service.createTask(input, { operationId: 'usage-idempotent-create' });
  assert.equal(replay.id, first.id);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM tasks WHERE id = ?', first.id).count, 1);
  assert.equal(
    runtime.db.get("SELECT COUNT(*) AS count FROM task_quota_admission_refs WHERE task_id = ? AND stage = 'create'", first.id).count,
    1
  );
  const claim = runtime.service.claimNextTask('usage-idempotent-worker');
  const payload = {
    status: 'completed',
    result: { summary: 'idempotent result' },
    usage: { inputTokens: 1000, outputTokens: 500 },
    stopEvidence: stopEvidence(first.id, claim.attempt.id)
  };
  await runtime.service.submitAttemptResult(first.id, claim.attempt.id, payload);
  const before = runtime.service.getTaskUsage(first.id);
  assert.equal(before.recordsCount, 1);
  assert.equal(before.tokens.inputTokens, 1000);

  await assert.rejects(
    () => runtime.service.submitAttemptResult(first.id, claim.attempt.id, payload),
    (error) => error.code === 'INVALID_TRANSITION'
  );
  const afterServiceReplay = runtime.service.getTaskUsage(first.id);
  assert.equal(afterServiceReplay.recordsCount, 1);
  assert.equal(afterServiceReplay.tokens.inputTokens, 1000);

  const replayAtStore = runtime.service.usage.recordAttemptUsage({
    taskId: first.id,
    attemptId: claim.attempt.id,
    executorId: 'demo',
    connectionId: 'local',
    providerId: 'demo',
    modelId: 'priced',
    reasoningEffort: 'none',
    usage: { inputTokens: 1000, outputTokens: 500 },
    resultStatus: 'completed',
    attemptState: 'completed',
    pricing: { known: true, inputPerMillion: 2, outputPerMillion: 8, currency: 'USD' }
  });
  assert.equal(replayAtStore.recorded, false);
  assert.equal(replayAtStore.duplicate, true);
  assert.equal(replayAtStore.conflict, false);
  const conflicting = runtime.service.usage.recordAttemptUsage({
    taskId: first.id,
    attemptId: claim.attempt.id,
    executorId: 'demo',
    connectionId: 'local',
    providerId: 'demo',
    modelId: 'priced',
    reasoningEffort: 'none',
    usage: { inputTokens: 9, outputTokens: 1 },
    resultStatus: 'completed',
    attemptState: 'completed',
    pricing: { known: true, inputPerMillion: 2, outputPerMillion: 8, currency: 'USD' }
  });
  assert.equal(conflicting.recorded, false);
  assert.equal(conflicting.conflict, true);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM task_usage_attribution WHERE task_id = ?', first.id).count, 1);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM task_quota_admission_refs WHERE task_id = ? AND stage = ?', first.id, 'result_submit').count, 1);
});

test('multiple attempts aggregate per task and group by model without summing currencies', async (t) => {
  const { runtime, workspace } = createTestEnv(t, executorWithModels([
    model('model-a', { known: true, inputPerMillion: 2, outputPerMillion: 8, currency: 'USD' }),
    model('model-b', { known: true, inputPerMillion: 10, outputPerMillion: 20, currency: 'EUR' })
  ]));
  await runtime.scheduler.stop({ drain: false });
  const first = runtime.service.createTask(contractForModel(workspace, 'model-a', { maxAttempts: 2 }), { operationId: 'usage-multi-create-a' });
  const firstClaim = runtime.service.claimNextTask('usage-multi-worker');
  const failed = await submitUsage(runtime, first.id, firstClaim.attempt.id, {
    status: 'failed',
    usage: { inputTokens: 1000, outputTokens: 100 },
    extra: { error: { code: 'FIXTURE_FAILURE', message: 'controlled failure' } }
  });
  assert.equal(failed.state, 'failed');
  const reworked = runtime.service.requestRework(first.id, {
    operationId: 'usage-multi-rework',
    expectedRevision: failed.revision,
    expectedAttemptId: failed.currentAttempt.id,
    actor: 'test'
  });
  assert.equal(reworked.state, 'queued');
  const secondClaim = runtime.service.claimNextTask('usage-multi-worker');
  assert.equal(secondClaim.task.id, first.id);
  assert.equal(secondClaim.attempt.number, 2);
  await submitUsage(runtime, first.id, secondClaim.attempt.id, {
    usage: { inputTokens: 500, outputTokens: 50 }
  });

  const secondTask = runtime.service.createTask(contractForModel(workspace, 'model-b'), { operationId: 'usage-multi-create-b' });
  const secondTaskClaim = runtime.service.claimNextTask('usage-multi-worker');
  assert.equal(secondTaskClaim.task.id, secondTask.id);
  await submitUsage(runtime, secondTask.id, secondTaskClaim.attempt.id, {
    usage: { inputTokens: 2000, outputTokens: 200 }
  });

  const summary = runtime.service.getUsageSummary();
  assert.equal(summary.recordsCount, 3);
  assert.equal(summary.coverage.attemptsAttributed, 3);
  assert.equal(summary.coverage.attemptsMissing, 0);
  assert.equal(summary.cost.status, 'multiple_currencies');
  assert.equal(summary.cost.amount, null);
  assert.equal(summary.cost.currency, null);
  closeTo(summary.cost.totalsByCurrency.USD.amount, 0.0042);
  closeTo(summary.cost.totalsByCurrency.EUR.amount, 0.024);

  const taskGroup = summary.byTask.find((group) => group.taskId === first.id);
  assert.equal(taskGroup.recordsCount, 2);
  assert.equal(taskGroup.tokens.inputTokens, 1500);
  assert.equal(taskGroup.tokens.outputTokens, 150);
  closeTo(taskGroup.cost.amount, 0.0042);
  assert.equal(taskGroup.cost.currency, 'USD');
  const secondTaskGroup = summary.byTask.find((group) => group.taskId === secondTask.id);
  assert.equal(secondTaskGroup.recordsCount, 1);
  assert.equal(secondTaskGroup.cost.currency, 'EUR');

  const modelA = summary.byModel.find((group) => group.modelId === 'model-a');
  const modelB = summary.byModel.find((group) => group.modelId === 'model-b');
  assert.equal(modelA.recordsCount, 2);
  assert.equal(modelA.tokens.inputTokens, 1500);
  assert.equal(modelA.cost.currency, 'USD');
  closeTo(modelA.cost.amount, 0.0042);
  assert.equal(modelB.recordsCount, 1);
  assert.equal(modelB.tokens.inputTokens, 2000);
  assert.equal(modelB.cost.currency, 'EUR');
  closeTo(modelB.cost.amount, 0.024);
});

test('task view exposes verifiable quota admission references across lifecycle stages', async (t) => {
  const { runtime, workspace } = createTestEnv(t, executorWithModels([
    model('priced', { known: true, inputPerMillion: 2, outputPerMillion: 8, currency: 'USD' })
  ]));
  await runtime.scheduler.stop({ drain: false });
  const created = runtime.service.createTask(contractForModel(workspace, 'priced'), { operationId: 'usage-refs-create' });
  assert.ok(created.quotaAdmissionRefs.some((ref) => ref.stage === 'create'));
  const claim = runtime.service.claimNextTask('usage-refs-worker');
  assert.ok(runtime.service.getTaskView(created.id).quotaAdmissionRefs.some((ref) => ref.stage === 'dispatch'));
  const view = await submitUsage(runtime, created.id, claim.attempt.id, {
    usage: { inputTokens: 10, outputTokens: 5 }
  });

  assert.deepEqual(view.usage, view.usageAttribution);
  const stages = view.quotaAdmissionRefs.map((ref) => ref.stage);
  assert.ok(stages.includes('create'));
  assert.ok(stages.includes('dispatch'));
  assert.ok(stages.includes('result_submit'));
  for (const ref of view.quotaAdmissionRefs) {
    assert.equal(ref.taskId, created.id);
    assert.equal(typeof ref.id, 'string');
    assert.equal(typeof ref.policyDigest, 'string');
    assert.equal(typeof ref.pricePolicyDigest, 'string');
    assert.equal(typeof ref.refDigest, 'string');
    assert.equal(ref.modelId, 'priced');
    assert.equal(ref.execution.modelId, 'priced');
    assert.equal(ref.pricePolicy.currency, 'USD');
    assert.equal(ref.pricePolicy.known, true);
    assert.equal(ref.providerReceipt, null);
    assert.equal(ref.billingReceipt, null);
    assert.equal(ref.providerVerified, false);
    assert.equal(runtime.service.verifyQuotaAdmissionRef(ref).valid, true);
  }
  const verification = view.quotaAdmissionVerification;
  assert.equal(verification.every((item) => item.valid === true), true);
  const tampered = { ...view.quotaAdmissionRefs[0], policyDigest: 'tampered' };
  assert.equal(runtime.service.verifyQuotaAdmissionRef(tampered).valid, false);
  assert.equal(runtime.service.getStats().quotaAdmission.total, view.quotaAdmissionRefs.length);
});

test('dispatch-time policy blocking preserves a verifiable denied admission reference', async (t) => {
  const { runtime, workspace } = createTestEnv(t, executorWithModels([
    model('free-model', { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' })
  ]));
  await runtime.scheduler.stop({ drain: false });
  const task = runtime.service.createTask(contractForModel(workspace, 'free-model', {
    policy: { selectionMode: 'user_choice', requireFree: true, allowedModels: [] }
  }), { operationId: 'usage-dispatch-blocked-create' });
  const configured = runtime.config.executors.demo.models[0];
  configured.pricing = { known: false };
  configured.free = false;

  const claim = runtime.service.claimNextTask('usage-dispatch-blocked-worker');
  assert.equal(claim?.exhausted, true);
  const view = runtime.service.getTaskView(task.id);
  assert.equal(view.state, 'failed');
  assert.equal(view.error.code, 'MODEL_POLICY_BLOCKED');
  const blocked = view.quotaAdmissionRefs.find((ref) => ref.stage === 'dispatch_blocked');
  assert.ok(blocked);
  assert.equal(blocked.admission.allowed, false);
  assert.equal(blocked.admission.blockedCode, 'MODEL_POLICY_BLOCKED');
  assert.equal(blocked.providerReceipt, null);
  assert.equal(blocked.billingReceipt, null);
  assert.equal(runtime.service.verifyQuotaAdmissionRef(blocked).valid, true);
});

test('quota admission references keep their original snapshot verifiable after newer observations', async (t) => {
  const { runtime, workspace } = createTestEnv(t, executorWithModels([
    model('priced', { known: true, inputPerMillion: 2, outputPerMillion: 8, currency: 'USD' })
  ]));
  await runtime.scheduler.stop({ drain: false });
  const executor = runtime.executors.get('demo');
  let remaining = 1000;
  executor.quota = async () => ({ known: true, remaining, unit: 'tokens', valueKind: 'reported' });
  const firstCollection = await runtime.resources.monitor.collectOnce();
  assert.equal(firstCollection.ok, true);

  const created = runtime.service.createTask(contractForModel(workspace, 'priced'), {
    operationId: 'usage-snapshot-history-create'
  });
  const createRef = created.quotaAdmissionRefs.find((ref) => ref.stage === 'create');
  assert.ok(createRef.snapshotId);
  assert.equal(createRef.snapshot.remaining, 1000);
  assert.equal(runtime.service.verifyQuotaAdmissionRef(createRef).valid, true);

  remaining = 250;
  const secondCollection = await runtime.resources.monitor.collectOnce();
  assert.equal(secondCollection.ok, true);
  const latestSnapshotId = runtime.db.get(
    "SELECT id FROM resource_snapshots WHERE kind = 'quota' AND source_key = 'quota:demo' ORDER BY id DESC LIMIT 1"
  ).id;
  assert.ok(latestSnapshotId > createRef.snapshotId);

  const view = runtime.service.getTaskView(created.id);
  const immutable = view.quotaAdmissionRefs.find((ref) => ref.stage === 'create');
  assert.equal(immutable.id, createRef.id);
  assert.equal(immutable.snapshotId, createRef.snapshotId);
  assert.equal(immutable.snapshot.remaining, 1000);
  assert.equal(runtime.service.verifyQuotaAdmissionRef(immutable).valid, true);
  assert.equal(runtime.resources.verifyQuotaAdmissionRef(immutable.id).valid, true);
});

test('failed and unknown attempts retain attributable usage while unknown values stay unconfirmed', async (t) => {
  const { runtime, workspace } = createTestEnv(t, executorWithModels([
    model('priced', { known: true, inputPerMillion: 2, outputPerMillion: 8, currency: 'USD' })
  ]));
  await runtime.scheduler.stop({ drain: false });
  const failedTask = runtime.service.createTask(contractForModel(workspace, 'priced'), { operationId: 'usage-failed-create' });
  const failedClaim = runtime.service.claimNextTask('usage-failed-worker');
  const failed = await submitUsage(runtime, failedTask.id, failedClaim.attempt.id, {
    status: 'failed',
    usage: { inputTokens: 100, outputTokens: 10 },
    extra: { error: { code: 'FIXTURE_FAILURE', message: 'controlled failure' } }
  });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.usageAttribution.recordsCount, 1);
  assert.equal(failed.usageAttribution.records[0].resultStatus, 'failed');
  assert.equal(failed.usageAttribution.records[0].attemptState, 'failed');
  assert.equal(failed.usageAttribution.tokens.status, 'known');
  assert.equal(failed.usageAttribution.cost.status, 'known');
  closeTo(failed.usageAttribution.cost.amount, 0.00028);

  const unknownTask = runtime.service.createTask(contractForModel(workspace, 'priced'), { operationId: 'usage-unknown-create' });
  const unknownClaim = runtime.service.claimNextTask('usage-unknown-worker');
  const unknown = await submitUsage(runtime, unknownTask.id, unknownClaim.attempt.id, {
    status: 'unknown',
    usage: { known: false },
    extra: { error: { code: 'OUTCOME_UNKNOWN', message: 'fixture outcome unknown' } }
  });
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.usageAttribution.recordsCount, 1);
  const unknownRecord = unknown.usageAttribution.records[0];
  assert.equal(unknownRecord.resultStatus, 'unknown');
  assert.equal(unknownRecord.attemptState, 'unknown');
  assert.equal(unknownRecord.tokens.status, 'unknown');
  assert.equal(unknownRecord.inputTokens, null);
  assert.equal(unknownRecord.cost.status, 'unknown');
  assert.equal(unknownRecord.cost.amount, null);
  assert.equal(unknown.usageAttribution.cost.status, 'unknown');
  assert.equal(unknown.usageAttribution.cost.amount, null);
  const missing = runtime.service.listMissingUsageItems();
  assert.equal(missing.missingAttempts.some((item) => item.attemptId === unknownClaim.attempt.id), false);
});

test('usage attribution and admission references survive a runtime restart', async (t) => {
  const root = makeTempDir('wbx-usage-restart-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const config = baseConfig(root, executorWithModels([
    model('priced', { known: true, inputPerMillion: 2, outputPerMillion: 8, currency: 'USD' })
  ]));
  const configPath = path.join(root, 'wbx.config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  let runtime = createRuntime({ configPath, startScheduler: false, acquireLock: true, logger: createNullLogger() });
  t.after(async () => {
    await runtime.close({ drain: false, timeoutMs: 2000 });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const created = runtime.service.createTask(contractForModel(workspace, 'priced'), { operationId: 'usage-restart-create' });
  const claim = runtime.service.claimNextTask('usage-restart-worker');
  await submitUsage(runtime, created.id, claim.attempt.id, {
    usage: { inputTokens: 1000, outputTokens: 500 }
  });
  await runtime.close({ drain: false, timeoutMs: 2000 });

  runtime = createRuntime({ configPath, startScheduler: false, acquireLock: true, logger: createNullLogger() });
  const view = runtime.service.getTaskView(created.id);
  assert.equal(view.usageAttribution.recordsCount, 1);
  assert.equal(view.usageAttribution.tokens.inputTokens, 1000);
  assert.equal(view.usageAttribution.tokens.outputTokens, 500);
  closeTo(view.usageAttribution.cost.amount, 0.006);
  assert.ok(view.quotaAdmissionRefs.length >= 3);
  assert.equal(view.quotaAdmissionRefs.every((ref) => runtime.service.verifyQuotaAdmissionRef(ref).valid === true), true);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM task_usage_attribution WHERE task_id = ?', created.id).count, 1);
});

test('a controlled executor run through the scheduler records usage before review', async (t) => {
  const { runtime, workspace } = createTestEnv(t, executorWithModels([
    model('priced', { known: true, inputPerMillion: 2, outputPerMillion: 8, currency: 'USD' })
  ]));
  const executor = runtime.executors.get('demo');
  executor.execute = async (context) => ({
    status: 'completed',
    result: { summary: 'controlled executor result' },
    usage: { inputTokens: 1200, outputTokens: 300 },
    stopEvidence: stopEvidence(context.task.id, context.attempt.id),
    artifacts: []
  });

  const task = runtime.service.createTask(contractForModel(workspace, 'priced'), {
    operationId: 'usage-controlled-executor-create'
  });
  const view = await waitForState(runtime.service, task.id, 'needs_review', { timeoutMs: 8000 });
  assert.equal(view.usageAttribution.recordsCount, 1);
  assert.equal(view.usageAttribution.records[0].attemptId, view.currentAttempt.id);
  assert.equal(view.usageAttribution.records[0].executorId, 'demo');
  assert.equal(view.usageAttribution.tokens.inputTokens, 1200);
  assert.equal(view.usageAttribution.tokens.outputTokens, 300);
  assert.equal(view.usageAttribution.cost.status, 'known');
  assert.equal(view.usageAttribution.cost.amount, 0.0048);
  assert.equal(view.usageAttribution.cost.currency, 'USD');
  assert.equal(view.usageAttribution.cost.providerConfirmed, false);
  assert.deepEqual(
    new Set(view.quotaAdmissionRefs.map((ref) => ref.stage)),
    new Set(['create', 'dispatch', 'result_submit'])
  );
  assert.equal(view.quotaAdmissionVerification.every((item) => item.valid), true);
});

test('invalid usage fields and currency mismatches fail closed without partial attribution', async (t) => {
  const { runtime, workspace } = createTestEnv(t, executorWithModels([
    model('priced', { known: true, inputPerMillion: 2, outputPerMillion: 8, currency: 'USD' })
  ]));
  await runtime.scheduler.stop({ drain: false });
  const task = runtime.service.createTask(contractForModel(workspace, 'priced'), { operationId: 'usage-invalid-create' });
  const claim = runtime.service.claimNextTask('usage-invalid-worker');
  const submit = (payload) => runtime.service.submitAttemptResult(task.id, claim.attempt.id, {
    status: 'completed',
    result: { summary: 'invalid fixture' },
    stopEvidence: stopEvidence(task.id, claim.attempt.id),
    ...payload
  });

  await assert.rejects(() => submit({ usage: { inputTokens: -1, outputTokens: 10 } }), (error) => error.code === 'USAGE_INVALID');
  await assert.rejects(() => submit({ usage: { inputTokens: 1.5, outputTokens: 10 } }), (error) => error.code === 'USAGE_INVALID');
  await assert.rejects(
    () => submit({ usage: { inputTokens: 10, outputTokens: 10, currency: 'US' } }),
    (error) => error.code === 'USAGE_INVALID'
  );
  await assert.rejects(
    () => submit({ usage: { inputTokens: 10, outputTokens: 10, cost: { amount: 1, currency: 'EUR' } } }),
    (error) => error.code === 'USAGE_CURRENCY_MISMATCH'
  );
  await assert.rejects(
    () => submit({ usage: { inputTokens: 10, input_tokens: 11, outputTokens: 10 } }),
    (error) => error.code === 'USAGE_INVALID'
  );
  const unchanged = runtime.service.getTaskView(task.id);
  assert.equal(unchanged.state, 'running');
  assert.equal(unchanged.currentAttempt.state, 'running');
  assert.equal(unchanged.usageAttribution.recordsCount, 0);
  assert.equal(unchanged.usageAttribution.coverage.attemptsMissing, 1);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM task_usage_attribution WHERE task_id = ?', task.id).count, 0);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM task_quota_admission_refs WHERE task_id = ? AND stage = ?', task.id, 'result_submit').count, 0);
});

test('billing reconciliation validates caller-supplied lines and never claims provider verification', async (t) => {
  const { runtime, workspace } = createTestEnv(t, executorWithModels([
    model('priced', { known: true, inputPerMillion: 2, outputPerMillion: 8, currency: 'USD' })
  ]));
  await runtime.scheduler.stop({ drain: false });
  const task = runtime.service.createTask(contractForModel(workspace, 'priced'), { operationId: 'usage-reconcile-create' });
  const claim = runtime.service.claimNextTask('usage-reconcile-worker');
  const view = await submitUsage(runtime, task.id, claim.attempt.id, {
    usage: { inputTokens: 1000, outputTokens: 500 }
  });
  const record = view.usageAttribution.records[0];
  const input = {
    schemaVersion: 1,
    currency: 'USD',
    source: 'unit-test-fixture',
    lines: [{
      key: record.idempotencyKey,
      inputTokens: 1000,
      outputTokens: 500,
      cost: 0.006,
      currency: 'USD'
    }]
  };
  const valid = runtime.service.validateBillingReconciliation(input);
  assert.equal(valid.valid, true);
  assert.equal(valid.providerVerified, false);
  const invalid = runtime.service.validateBillingReconciliation({ ...input, lines: [{ inputTokens: -3, cost: 0.1, currency: 'USD' }] });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.length > 0);
  const reconciled = runtime.service.reconcileUsageWithBill(input, { taskId: task.id });
  assert.equal(reconciled.valid, true);
  assert.equal(reconciled.providerVerified, false);
  assert.equal(reconciled.verifiedAgainstInvoice, false);
  assert.equal(reconciled.summary.matched, 1);
  const mismatch = runtime.service.reconcileUsageWithBill({
    ...input,
    lines: [{ key: record.idempotencyKey, inputTokens: 1000, outputTokens: 499, cost: 0.006 }]
  }, { taskId: task.id });
  assert.equal(mismatch.summary.mismatch, 1);
  assert.equal(mismatch.items[0].status, 'mismatch');
});
