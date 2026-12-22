import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTestEnv, contractFor, waitForState, waitForReview } from './helpers.mjs';

const okCheck = () => ({
  name: 'check-ok',
  executable: process.execPath,
  args: ['-e', "require('node:fs').writeFileSync('check.txt','ok')"],
  cwd: '.',
  timeoutSeconds: 15,
  inputs: ['out.txt']
});

test('successful task runs checks, receives an independent review, and can be accepted', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  const created = runtime.service.createTask(contractFor(workspace, { checks: [okCheck()] }), { operationId: 'op-success', actor: 'test' });
  let view = await waitForReview(runtime.service, created.id, { timeoutMs: 8000 });
  assert.equal(view.currentAttempt.state, 'completed');
  assert.equal(view.checks.length, 1);
  assert.equal(view.checks[0].status, 'passed');
  assert.equal(view.latestReview.verdict, 'passed');
  assert.equal(view.latestReview.independent, false, 'command checks are evidence, not an independent review');
  assert.equal(view.latestReview.attemptId, view.currentAttempt.id);
  assert.equal(view.allowedActions.includes('accept'), false);
  assert.equal(fs.readFileSync(path.join(workspace, 'check.txt'), 'utf8'), 'ok');
  assert.equal(view.artifacts.some((item) => item.path === 'out.txt'), true);
  const reviewed = runtime.service.createManualReview(created.id, {
    operationId: 'op-success-review', expectedRevision: view.revision, expectedAttemptId: view.currentAttempt.id,
    verdict: 'passed', summary: 'verified independent review', reviewer: 'other-reviewer',
    independent: true, reviewerIndependentVerified: true, actor: 'test'
  });
  view = reviewed.task;
  assert.equal(view.latestReview.independent, true);
  assert.equal(view.allowedActions.includes('accept'), true);
  const accepted = runtime.service.acceptTask(created.id, {
    operationId: 'op-accept', expectedRevision: view.revision, expectedAttemptId: view.currentAttempt.id, actor: 'test'
  });
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.acceptedReview.id, reviewed.review.id);
  assert.equal(accepted.allowedActions.length, 0);
});

test('a failing check blocks acceptance and rework creates a new attempt', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  const failing = {
    name: 'check-fail',
    executable: process.execPath,
    args: ['-e', "process.exit(3)"],
    cwd: '.',
    timeoutSeconds: 15,
    inputs: ['out.txt']
  };
  const created = runtime.service.createTask(contractFor(workspace, { checks: [failing] }), { operationId: 'op-fail-check', actor: 'test' });
  const view = await waitForReview(runtime.service, created.id, { timeoutMs: 8000 });
  assert.equal(view.checks[0].status, 'failed');
  assert.equal(view.checks[0].exitCode, 3);
  assert.equal(view.latestReview.verdict, 'failed');
  assert.equal(view.allowedActions.includes('accept'), false);
  assert.equal(view.allowedActions.includes('rework'), true);
  const reworked = runtime.service.requestRework(created.id, {
    operationId: 'op-rework', expectedRevision: view.revision, expectedAttemptId: view.currentAttempt.id, actor: 'test'
  });
  assert.equal(reworked.state, 'queued');
  const second = await waitForReview(runtime.service, created.id, { timeoutMs: 8000 });
  assert.equal(second.currentAttempt.number, 2);
  assert.equal(second.attemptCount, 2);
  assert.equal(second.checks[0].status, 'failed');
});

test('failed executor result becomes terminal and respects maxAttempts', async (t) => {
  const { runtime, workspace } = createTestEnv(t, {
    executors: {
      demo: {
        type: 'local', enabled: true, enableDemoExecutor: true, fail: true, failMessage: 'configured failure',
        models: [{ id: 'demo-model', label: 'Demo', reasoningEfforts: ['none'], pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' } }]
      }
    }
  });
  const created = runtime.service.createTask(contractFor(workspace, { maxAttempts: 1 }), { operationId: 'op-fail-exec', actor: 'test' });
  const view = await waitForState(runtime.service, created.id, 'failed', { timeoutMs: 8000 });
  assert.equal(view.currentAttempt.state, 'failed');
  assert.equal(view.currentAttempt.error.code, 'DEMO_FAILURE');
  assert.equal(view.allowedActions.includes('rework'), false);
  assert.throws(
    () => runtime.service.requestRework(created.id, { operationId: 'op-rework-limit', expectedRevision: view.revision, actor: 'test' }),
    (error) => error.code === 'ATTEMPT_LIMIT'
  );
});

test('manual review without independence cannot authorize acceptance', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  const failing = {
    name: 'check-fail', executable: process.execPath, args: ['-e', 'process.exit(0)'], cwd: '.', timeoutSeconds: 15, inputs: ['out.txt']
  };
  const created = runtime.service.createTask(contractFor(workspace, { checks: [failing] }), { operationId: 'op-independent', actor: 'test' });
  let view = await waitForReview(runtime.service, created.id, { timeoutMs: 8000 });
  const dependent = runtime.service.createManualReview(created.id, {
    operationId: 'op-review-dependent', expectedRevision: view.revision, expectedAttemptId: view.currentAttempt.id,
    verdict: 'passed', summary: 'dependent review', reviewer: 'same-agent', independent: false, actor: 'test'
  });
  assert.equal(dependent.review.independent, false);
  view = dependent.task;
  assert.equal(view.allowedActions.includes('accept'), false);
  assert.throws(
    () => runtime.service.acceptTask(created.id, { operationId: 'op-accept-dependent', expectedRevision: view.revision, actor: 'test' }),
    (error) => error.code === 'CHECKS_INCOMPLETE'
  );
  const independent = runtime.service.createManualReview(created.id, {
    operationId: 'op-review-independent', expectedRevision: view.revision, expectedAttemptId: view.currentAttempt.id,
    verdict: 'passed', summary: 'independent review', reviewer: 'other-agent', independent: true, reviewerIndependentVerified: true, actor: 'test'
  });
  assert.equal(independent.review.independent, true);
  view = independent.task;
  assert.equal(view.allowedActions.includes('accept'), true);
  const accepted = runtime.service.acceptTask(created.id, {
    operationId: 'op-accept-independent', expectedRevision: view.revision, expectedAttemptId: view.currentAttempt.id, actor: 'test'
  });
  assert.equal(accepted.state, 'accepted');
});

test('waiting_input can be resumed and cancelled without a stop handshake', async (t) => {
  const { runtime, workspace } = createTestEnv(t, {
    executors: {
      demo: {
        type: 'local', enabled: true, enableDemoExecutor: true, waitForInput: true, writeFile: 'out.txt',
        models: [{ id: 'demo-model', label: 'Demo', reasoningEfforts: ['none'], pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' } }]
      }
    }
  });
  const first = runtime.service.createTask(contractFor(workspace), { operationId: 'op-wait-resume', actor: 'test' });
  let view = await waitForState(runtime.service, first.id, 'waiting_input', { timeoutMs: 8000 });
  assert.equal(view.allowedActions.includes('resume'), true);
  const queued = runtime.service.resumeTask(first.id, {
    operationId: 'op-resume', expectedRevision: view.revision, expectedAttemptId: view.currentAttempt.id, input: { answer: 42 }, actor: 'test'
  });
  assert.equal(queued.state, 'queued');
  view = await waitForReview(runtime.service, first.id, { timeoutMs: 8000 });
  assert.equal(view.currentAttempt.number, 1);
  assert.equal(view.currentAttempt.result.input.answer, 42);

  const second = runtime.service.createTask(contractFor(workspace), { operationId: 'op-wait-cancel', actor: 'test' });
  view = await waitForState(runtime.service, second.id, 'waiting_input', { timeoutMs: 8000 });
  const requested = runtime.service.requestCancel(second.id, {
    operationId: 'op-cancel-waiting', expectedRevision: view.revision, expectedAttemptId: view.currentAttempt.id, actor: 'test'
  });
  assert.ok(['waiting_stop', 'cancelled'].includes(requested.state));
  const cancelled = await waitForState(runtime.service, second.id, 'cancelled', { timeoutMs: 8000 });
  assert.equal(cancelled.currentAttempt.state, 'cancelled');
  assert.equal(cancelled.currentAttempt.stop.source, 'not_running');
});

test('queued and running tasks can be cancelled with confirmed stop', async (t) => {
  const { runtime, workspace } = createTestEnv(t, {
    maxConcurrent: 1,
    executors: {
      demo: {
        type: 'local', enabled: true, enableDemoExecutor: true, delayMs: 1500, writeFile: 'out.txt',
        models: [{ id: 'demo-model', label: 'Demo', reasoningEfforts: ['none'], pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' } }]
      }
    }
  });
  const first = runtime.service.createTask(contractFor(workspace), { operationId: 'op-cancel-running', actor: 'test' });
  const second = runtime.service.createTask(contractFor(workspace), { operationId: 'op-cancel-queued', actor: 'test' });
  await waitForState(runtime.service, first.id, 'running', { timeoutMs: 8000 });
  const secondView = runtime.service.getTaskView(second.id);
  assert.equal(secondView.state, 'queued');
  const cancelledQueued = runtime.service.requestCancel(second.id, {
    operationId: 'op-cancel-queued-action', expectedRevision: secondView.revision, actor: 'test'
  });
  assert.equal(cancelledQueued.state, 'cancelled');
  const runningView = runtime.service.getTaskView(first.id);
  const requested = runtime.service.requestCancel(first.id, {
    operationId: 'op-cancel-running-action', expectedRevision: runningView.revision, expectedAttemptId: runningView.currentAttempt.id, actor: 'test'
  });
  assert.equal(requested.state, 'waiting_stop');
  const cancelled = await waitForState(runtime.service, first.id, 'cancelled', { timeoutMs: 8000 });
  assert.equal(cancelled.currentAttempt.state, 'cancelled');
  assert.equal(cancelled.currentAttempt.stop.confirmed, true);
});

test('task deadline expires a running task and releases the slot', async (t) => {
  const { runtime, workspace } = createTestEnv(t, {
    maxConcurrent: 1,
    executors: {
      demo: {
        type: 'local', enabled: true, enableDemoExecutor: true, delayMs: 4000, writeFile: 'out.txt',
        models: [{ id: 'demo-model', label: 'Demo', reasoningEfforts: ['none'], pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' } }]
      }
    }
  });
  const created = runtime.service.createTask(contractFor(workspace, { timeoutSeconds: 1 }), { operationId: 'op-deadline', actor: 'test' });
  await waitForState(runtime.service, created.id, 'running', { timeoutMs: 2000 });
  const view = await waitForState(runtime.service, created.id, 'expired', { timeoutMs: 5000 });
  assert.equal(view.state, 'expired');
  assert.equal(view.currentAttempt.state, 'expired');
  assert.equal(view.allowedActions.includes('rework'), false);
});
