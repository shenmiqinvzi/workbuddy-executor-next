import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestEnv, contractFor, waitFor, waitForState, waitForReview } from './helpers.mjs';

function slowExecutor() {
  return {
    type: 'process',
    enabled: true,
    command: process.execPath,
    args: ['-e', "setTimeout(() => require('node:fs').writeFileSync('out.txt','done'), 250)"],
    models: [{ id: 'slow-model', label: 'Slow fixture', reasoningEfforts: ['none'], pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' } }]
  };
}

function slowContract(workspace, overrides = {}) {
  return contractFor(workspace, {
    execution: { executorId: 'slow', connectionId: 'local', providerId: 'slow', modelId: 'slow-model', reasoningEffort: 'none' },
    ...overrides
  });
}

test('create is idempotent per operationId and rejects operation reuse with another contract', (t) => {
  const { runtime, workspace } = createTestEnv(t);
  const first = runtime.service.createTask(contractFor(workspace), { operationId: 'op-idem', actor: 'test' });
  const second = runtime.service.createTask(contractFor(workspace), { operationId: 'op-idem', actor: 'test' });
  assert.equal(second.id, first.id);
  assert.equal(second.revision, first.revision);
  assert.throws(
    () => runtime.service.createTask(contractFor(workspace, { title: 'Different' }), { operationId: 'op-idem', actor: 'test' }),
    (error) => error.code === 'OPERATION_CONFLICT'
  );
});

test('maxConcurrent bounds real workers and a queued task is not dispatched', async (t) => {
  const { runtime, workspace } = createTestEnv(t, {
    maxConcurrent: 1,
    executors: { slow: slowExecutor() }
  });
  const first = runtime.service.createTask(slowContract(workspace), { operationId: 'op-cap-1', actor: 'test' });
  const second = runtime.service.createTask(slowContract(workspace), { operationId: 'op-cap-2', actor: 'test' });
  await waitForState(runtime.service, first.id, 'running', { timeoutMs: 3000 });
  assert.equal(runtime.service.getTaskView(second.id).state, 'queued');
  assert.equal(runtime.scheduler.running.size, 1);
  await waitForReview(runtime.service, first.id, { timeoutMs: 6000 });
  await waitForReview(runtime.service, second.id, { timeoutMs: 6000 });
  assert.equal(runtime.scheduler.running.size, 0);
});

test('cancelling a queued task records not_dispatched stop evidence', (t) => {
  const { runtime, workspace } = createTestEnv(t, { startScheduler: false, executors: { slow: slowExecutor() } });
  const created = runtime.service.createTask(slowContract(workspace), { operationId: 'op-cancel-queued', actor: 'test' });
  const cancelled = runtime.service.requestCancel(created.id, {
    operationId: 'op-cancel-queued-action', expectedRevision: created.revision, actor: 'test'
  });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.stop.confirmed, true);
  assert.equal(cancelled.stop.source, 'not_dispatched');
  assert.equal(runtime.service.getStats().tasks.byState.cancelled, 1);
});

test('waitUntilIdle waits for queued work to drain', async (t) => {
  const { runtime, workspace } = createTestEnv(t, { executors: { slow: slowExecutor() } });
  runtime.service.createTask(slowContract(workspace), { operationId: 'op-idle-1', actor: 'test' });
  runtime.service.createTask(slowContract(workspace), { operationId: 'op-idle-2', actor: 'test' });
  const idle = await runtime.scheduler.waitUntilIdle({ timeoutMs: 8000 });
  assert.equal(idle, true);
  const states = runtime.service.listTasks({ limit: 10 }).tasks.map((task) => task.state);
  assert.deepEqual(states.sort(), ['needs_review', 'needs_review']);
});
