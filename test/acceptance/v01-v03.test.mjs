import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createFixture,
  createBridge,
  demoExecutor,
  passingCheck,
  fileContainsCheck,
  bridgeExecutor,
  contractFor,
  waitForReview,
  waitForState,
  countEvents,
  sleep
} from './helpers.mjs';

function approveIndependently(service, taskId, view, operationId) {
  return service.createManualReview(taskId, {
    operationId,
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    verdict: 'passed',
    summary: 'Independent QA review confirmed the changed file and check evidence.',
    reviewer: 'qa-independent-reviewer',
    independent: true,
    reviewerIndependentVerified: true,
    actor: 'qa-reviewer'
  });
}

test('V01: normal repair, command check, independent review, and acceptance', async (t) => {
  const { runtime, workspace } = createFixture(t, { overrides: { executors: { demo: demoExecutor() } } });
  const service = runtime.service;
  const contract = contractFor(workspace, {
    title: 'V01 repair',
    objective: 'Write the repair and verify it with a real command.',
    checks: [fileContainsCheck('demo output')]
  });
  const created = service.createTask(contract, { operationId: 'v01-create', actor: 'qa' });
  let view = await waitForReview(service, created.id);

  assert.equal(view.state, 'needs_review');
  assert.equal(view.currentAttempt.state, 'completed');
  assert.equal(view.currentAttempt.stop.confirmed, true);
  assert.equal(fs.readFileSync(path.join(workspace, 'out.txt'), 'utf8'), 'demo output\n');
  assert.equal(view.checks.length, 1);
  assert.equal(view.checks[0].status, 'passed');
  assert.equal(view.checks[0].exitCode, 0);
  assert.equal(view.latestReview.verdict, 'passed');
  assert.equal(view.latestReview.reviewer, 'system:command-checks');
  assert.equal(view.latestReview.independent, false);
  assert.equal(view.latestReview.attemptId, view.currentAttempt.id);
  assert.equal(view.allowedActions.includes('accept'), false, 'command checks alone are not an independent review');

  const review = approveIndependently(service, created.id, view, 'v01-independent-review');
  view = review.task;
  assert.equal(view.latestReview.id, review.review.id);
  assert.equal(view.latestReview.verdict, 'passed');
  assert.equal(view.latestReview.independent, true);
  assert.equal(view.allowedActions.includes('accept'), true);

  const accepted = service.acceptTask(created.id, {
    operationId: 'v01-accept',
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    actor: 'qa'
  });
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.currentAttempt.state, 'completed');
  assert.equal(accepted.acceptedReviewId, review.review.id);
  assert.equal(countEvents(service.listEvents(created.id).events, 'task.accepted'), 1);
  assert.equal(accepted.checks.every((check) => check.status === 'passed'), true);
});

test('V02: waiting_input resume keeps the same attempt, then cancel closes without a stop handshake', async (t) => {
  const { runtime, workspace } = createFixture(t, {
    overrides: { executors: { demo: demoExecutor({ waitForInput: true }) } }
  });
  const service = runtime.service;
  const contract = contractFor(workspace, { checks: [passingCheck()] });

  const first = service.createTask(contract, { operationId: 'v02-wait-create', actor: 'qa' });
  let view = await waitForState(service, first.id, 'waiting_input');
  const firstAttemptId = view.currentAttempt.id;
  assert.equal(view.currentAttempt.state, 'waiting_input');
  assert.equal(view.allowedActions.includes('resume'), true);
  assert.equal(view.allowedActions.includes('cancel'), true);

  const resumed = service.resumeTask(first.id, {
    operationId: 'v02-resume',
    expectedRevision: view.revision,
    expectedAttemptId: firstAttemptId,
    input: { answer: '继续验证' },
    actor: 'qa'
  });
  assert.equal(resumed.state, 'queued');
  const done = await waitForReview(service, first.id);
  assert.equal(done.currentAttempt.id, firstAttemptId, 'resume must not create a new attempt');
  assert.equal(done.currentAttempt.number, 1);
  assert.deepEqual(done.currentAttempt.result.input, { answer: '继续验证' });
  assert.equal(done.currentAttempt.stop.confirmed, true);

  const second = service.createTask(contract, { operationId: 'v02-wait-cancel-create', actor: 'qa' });
  view = await waitForState(service, second.id, 'waiting_input');
  assert.equal(view.currentAttempt.state, 'waiting_input');
  const cancelRequested = service.requestCancel(second.id, {
    operationId: 'v02-cancel',
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    actor: 'qa'
  });
  assert.ok(['waiting_stop', 'cancelled'].includes(cancelRequested.state));
  const cancelled = await waitForState(service, second.id, 'cancelled', { timeoutMs: 5000 });
  assert.equal(cancelled.currentAttempt.state, 'cancelled');
  assert.equal(cancelled.currentAttempt.stop.confirmed, true);
  assert.equal(cancelled.currentAttempt.stop.source, 'not_running');
});

test('V03: a report before confirmed stop stays waiting_stop, blocks acceptance and capacity, then accepts after confirmation', async (t) => {
  const bridge = await createBridge(t, (body) => {
    if (body.protocol === 'wbx-bridge/1' && body.objective.includes('queued')) {
      return {
        status: 'completed',
        result: { summary: 'bridge second task completed' },
        stopEvidence: {
          confirmed: true,
          source: 'native_idle',
          at: new Date().toISOString(),
          taskId: body.taskId,
          attemptId: body.attemptId
        }
      };
    }
    return {
      status: 'completed',
      result: { summary: 'report arrived before native stop' },
      stopEvidence: null
    };
  });
  const { runtime, workspace } = createFixture(t, {
    overrides: {
      maxConcurrent: 1,
      executors: { bridge: bridgeExecutor(bridge.endpoint) }
    }
  });
  const service = runtime.service;
  const contract = (objective) => ({
    title: 'V03 bridge',
    objective,
    workspace,
    scope: ['out.txt'],
    checks: [passingCheck({ inputs: null })],
    timeoutSeconds: 30,
    maxAttempts: 2,
    execution: { executorId: 'bridge', connectionId: 'bridge', providerId: 'bridge', modelId: 'demo-model', reasoningEffort: 'none' }
  });

  const first = service.createTask(contract('V03 report without stop'), { operationId: 'v03-create-first', actor: 'qa' });
  let view = await waitForState(service, first.id, 'waiting_stop', { timeoutMs: 8000 });
  assert.equal(view.currentAttempt.state, 'waiting_stop');
  assert.equal(view.currentAttempt.stop, null);
  assert.equal(view.stopConfirmed, false);
  assert.equal(view.result.summary, 'report arrived before native stop');
  assert.equal(view.allowedActions.includes('accept'), false);
  assert.equal(view.allowedActions.includes('confirm_stop'), true);

  const acceptOperation = () => service.acceptTask(first.id, {
    operationId: 'v03-accept-early',
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    actor: 'qa'
  });
  assert.throws(acceptOperation, (error) => ['STOP_UNCONFIRMED', 'INVALID_TRANSITION', 'EVIDENCE_STALE'].includes(error.code));

  const second = service.createTask(contract('V03 queued behind stop'), { operationId: 'v03-create-second', actor: 'qa' });
  await sleep(250);
  assert.equal(service.getTaskView(second.id).state, 'queued', 'unconfirmed stop must retain the single execution slot');

  const stopped = await service.confirmStop(first.id, {
    attemptId: view.currentAttempt.id,
    stopEvidence: {
      confirmed: true,
      source: 'native_idle',
      at: new Date().toISOString(),
      taskId: first.id,
      attemptId: view.currentAttempt.id
    },
    actor: 'qa'
  });
  assert.equal(stopped.state, 'needs_review');
  assert.equal(stopped.stopConfirmed, true);
  assert.equal(stopped.currentAttempt.stop.source, 'native_idle');

  const review = approveIndependently(service, first.id, stopped, 'v03-manual-review');
  const accepted = service.acceptTask(first.id, {
    operationId: 'v03-accept-after-confirmation',
    expectedRevision: review.task.revision,
    expectedAttemptId: stopped.currentAttempt.id,
    actor: 'qa'
  });
  assert.equal(accepted.state, 'accepted');

  const secondDone = await waitForReview(service, second.id);
  assert.equal(secondDone.checks.length, 1);
  assert.equal(secondDone.checks[0].status, 'passed');
  assert.equal(secondDone.currentAttempt.stop.confirmed, true);
});
