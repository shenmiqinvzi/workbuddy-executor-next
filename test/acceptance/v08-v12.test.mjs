import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createFixture,
  demoExecutor,
  passingCheck,
  fileContainsCheck,
  contractFor,
  waitForReview,
  waitForState,
  waitFor,
  countEvents
} from './helpers.mjs';

function independentReview(service, taskId, view, operationId) {
  return service.createManualReview(taskId, {
    operationId,
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    verdict: 'passed',
    summary: 'Independent semantic review confirmed the repair matches the objective.',
    reviewer: 'qa-independent-reviewer',
    independent: true,
    reviewerIndependentVerified: true,
    actor: 'qa-reviewer'
  });
}

test('V08: changing checked inputs invalidates acceptance evidence', async (t) => {
  const { runtime, workspace } = createFixture(t, { overrides: { executors: { demo: demoExecutor() } } });
  const service = runtime.service;
  const contract = contractFor(workspace, { checks: [fileContainsCheck('demo output')] });
  const created = service.createTask(contract, { operationId: 'v08-stale-create', actor: 'qa' });
  let view = await waitForReview(service, created.id);
  assert.equal(view.checks[0].status, 'passed');

  const reviewed = independentReview(service, created.id, view, 'v08-stale-review');
  view = reviewed.task;
  fs.writeFileSync(path.join(workspace, 'out.txt'), 'changed after the check ran\n', 'utf8');

  assert.throws(
    () => service.acceptTask(created.id, {
      operationId: 'v08-stale-accept',
      expectedRevision: view.revision,
      expectedAttemptId: view.currentAttempt.id,
      reviewId: reviewed.review.id,
      actor: 'qa'
    }),
    (error) => error.code === 'EVIDENCE_STALE'
  );
  const after = service.getTaskView(created.id);
  assert.equal(after.state, 'needs_review');
  assert.equal(after.acceptedReviewId, null);
  assert.equal(countEvents(service.listEvents(created.id).events, 'task.accepted'), 0);
});

test('V08: an old attempt review cannot be used to accept a newer attempt', async (t) => {
  const { runtime, workspace } = createFixture(t, { overrides: { executors: { demo: demoExecutor() } } });
  const service = runtime.service;
  const contract = contractFor(workspace, { maxAttempts: 2, checks: [fileContainsCheck('demo output')] });
  const created = service.createTask(contract, { operationId: 'v08-round-create', actor: 'qa' });
  let view = await waitForReview(service, created.id);
  const attemptOne = view.currentAttempt.id;
  const oldReview = view.latestReview;
  view = independentReview(service, created.id, view, 'v08-round-review-one').task;

  service.requestRework(created.id, {
    operationId: 'v08-round-rework',
    expectedRevision: view.revision,
    expectedAttemptId: attemptOne,
    reason: 're-run with a fresh attempt',
    actor: 'qa'
  });
  view = await waitFor(() => {
    const candidate = service.getTaskView(created.id);
    return candidate.currentAttempt?.number === 2
      && candidate.state === 'needs_review'
      && candidate.latestReview?.attemptId === candidate.currentAttempt.id
      ? candidate
      : null;
  }, { timeoutMs: 8000, message: 'attempt 2 review' });
  assert.notEqual(view.currentAttempt.id, attemptOne);
  const newReview = independentReview(service, created.id, view, 'v08-round-review-two');
  view = newReview.task;

  assert.throws(
    () => service.acceptTask(created.id, {
      operationId: 'v08-old-attempt-accept',
      expectedRevision: view.revision,
      expectedAttemptId: view.currentAttempt.id,
      reviewId: oldReview.id,
      actor: 'qa'
    }),
    (error) => error.code === 'STALE_ATTEMPT'
  );

  const accepted = service.acceptTask(created.id, {
    operationId: 'v08-current-attempt-accept',
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    reviewId: newReview.review.id,
    actor: 'qa'
  });
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.currentAttempt.number, 2);
});

test('V09: checker_error is attributed to the checker, never shown as a passed worker result', async (t) => {
  const { runtime, workspace } = createFixture(t, { overrides: { executors: { demo: demoExecutor() } } });
  const service = runtime.service;
  const contract = contractFor(workspace, {
    checks: [{
      name: 'missing-checker',
      executable: `wbx-missing-checker-${process.pid}-${Date.now()}-no-such-binary`,
      args: [],
      cwd: '.',
      timeoutSeconds: 5,
      inputs: ['out.txt']
    }]
  });
  const created = service.createTask(contract, { operationId: 'v09-checker-error-create', actor: 'qa' });
  let view = await waitForReview(service, created.id);
  const check = view.checks[0];
  assert.equal(view.currentAttempt.state, 'completed', 'the worker itself completed');
  assert.equal(view.currentAttempt.error, null);
  assert.equal(check.status, 'checker_error');
  assert.equal(check.exitCode, null);
  assert.match(check.output, /ENOENT|spawn|not found/i);
  assert.equal(view.latestReview.verdict, 'manual_required');
  assert.equal(view.latestReview.reviewer, 'system:command-checks');
  assert.match(view.latestReview.summary, /0\/1 checks passed|checker_error|not all checks passed/i);
  assert.equal(view.latestReview.checks[0].status, 'checker_error');
  assert.equal(view.allowedActions.includes('accept'), false);

  view = independentReview(service, created.id, view, 'v09-checker-error-review').task;
  assert.throws(
    () => service.acceptTask(created.id, {
      operationId: 'v09-checker-error-accept',
      expectedRevision: view.revision,
      expectedAttemptId: view.currentAttempt.id,
      actor: 'qa'
    }),
    (error) => error.code === 'CHECKS_INCOMPLETE'
  );
});

test('V09: passing syntax command still requires an independent semantic review', async (t) => {
  const { runtime, workspace } = createFixture(t, { overrides: { executors: { demo: demoExecutor() } } });
  const service = runtime.service;
  const contract = contractFor(workspace, { checks: [passingCheck()] });
  const created = service.createTask(contract, { operationId: 'v09-semantic-create', actor: 'qa' });
  let view = await waitForReview(service, created.id);
  assert.equal(view.checks[0].status, 'passed');
  assert.equal(view.latestReview.reviewer, 'system:command-checks');
  assert.equal(view.latestReview.verdict, 'passed');
  assert.equal(view.latestReview.independent, false, 'command checks are evidence, not an independent semantic approval');
  assert.equal(view.allowedActions.includes('accept'), false);
  view = independentReview(service, created.id, view, 'v09-semantic-review').task;
  const accepted = service.acceptTask(created.id, {
    operationId: 'v09-semantic-accept',
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    actor: 'qa'
  });
  assert.equal(accepted.state, 'accepted');
});

test('V10: exhausted attempts and model-policy blocks stop execution without silent fallback', async (t) => {
  const exhausted = createFixture(t, {
    overrides: { executors: { demo: demoExecutor({ fail: true }) } }
  });
  const service = exhausted.runtime.service;
  const contract = contractFor(exhausted.workspace, { maxAttempts: 1, checks: [] });
  const created = service.createTask(contract, { operationId: 'v10-limit-create', actor: 'qa' });
  const failed = await waitForState(service, created.id, 'failed');
  assert.equal(failed.attemptCount, 1);
  assert.equal(failed.allowedActions.includes('rework'), false);
  assert.throws(
    () => service.requestRework(created.id, {
      operationId: 'v10-limit-rework',
      expectedRevision: failed.revision,
      expectedAttemptId: failed.currentAttempt.id,
      actor: 'qa'
    }),
    (error) => error.code === 'ATTEMPT_LIMIT'
  );

  const policyFixture = createFixture(t, { overrides: { executors: { demo: demoExecutor() } } });
  const policyService = policyFixture.runtime.service;
  const policyWorkspace = policyFixture.workspace;
  assert.throws(
    () => policyService.createTask(contractFor(policyWorkspace, {
      execution: { executorId: 'demo', connectionId: 'local', providerId: 'demo', modelId: 'missing-model', reasoningEffort: 'none' }
    }), { operationId: 'v10-unknown-model', actor: 'qa' }),
    (error) => error.code === 'MODEL_UNVERIFIED'
  );
  assert.throws(
    () => policyService.createTask(contractFor(policyWorkspace, {
      policy: { selectionMode: 'user_choice', requireFree: false, allowedModels: ['other/provider-model'] }
    }), { operationId: 'v10-disallowed-model', actor: 'qa' }),
    (error) => error.code === 'MODEL_POLICY_BLOCKED'
  );
  assert.equal(policyService.listTasks().total, 0, 'blocked creation must not reserve a task slot');

  const allowed = policyService.createTask(contractFor(policyWorkspace, {
    policy: { selectionMode: 'user_choice', requireFree: true, allowedModels: ['demo/demo-model'] },
    checks: [passingCheck()]
  }), { operationId: 'v10-allowed-model', actor: 'qa' });
  const done = await waitForReview(policyService, allowed.id);
  assert.equal(done.execution.modelId, 'demo-model');
  assert.equal(done.policy.requireFree, true);
  assert.deepEqual(done.policy.allowedModels, ['demo/demo-model']);

  const unknownPricing = createFixture(t, {
    overrides: {
      executors: {
        demo: demoExecutor({
          models: [{
            id: 'demo-model', label: 'Unknown cost model', reasoningEfforts: ['none'],
            pricing: { known: false, notes: 'not verified' }
          }]
        })
      }
    }
  });
  assert.throws(
    () => unknownPricing.runtime.service.createTask(contractFor(unknownPricing.workspace, {
      policy: { selectionMode: 'user_choice', requireFree: true, allowedModels: [] }
    }), { operationId: 'v10-unknown-cost-free', actor: 'qa' }),
    (error) => error.code === 'MODEL_POLICY_BLOCKED'
  );
  assert.equal(unknownPricing.runtime.service.listTasks().total, 0);
});

test('V11: stale revisions, stale reviews, and stale attempts are rejected; accepted replay is idempotent', async (t) => {
  const { runtime, workspace } = createFixture(t, { overrides: { executors: { demo: demoExecutor() } } });
  const service = runtime.service;
  const task = service.createTask(contractFor(workspace, { checks: [passingCheck()] }), { operationId: 'v11-create', actor: 'qa' });
  let view = await waitForReview(service, task.id);
  const oldRevision = view.revision;
  const attemptId = view.currentAttempt.id;

  const reviewA = independentReview(service, task.id, view, 'v11-review-a');
  const reviewB = independentReview(service, task.id, reviewA.task, 'v11-review-b');
  view = reviewB.task;
  assert.notEqual(reviewA.review.id, reviewB.review.id);

  assert.throws(
    () => service.acceptTask(task.id, {
      operationId: 'v11-stale-revision',
      expectedRevision: oldRevision,
      expectedAttemptId: attemptId,
      actor: 'qa'
    }),
    (error) => error.code === 'STALE_REVISION'
  );
  assert.throws(
    () => service.acceptTask(task.id, {
      operationId: 'v11-stale-attempt',
      expectedRevision: view.revision,
      expectedAttemptId: 'attempt_does_not_exist',
      actor: 'qa'
    }),
    (error) => error.code === 'STALE_ATTEMPT'
  );
  assert.throws(
    () => service.acceptTask(task.id, {
      operationId: 'v11-stale-review',
      expectedRevision: view.revision,
      expectedAttemptId: attemptId,
      reviewId: reviewA.review.id,
      actor: 'qa'
    }),
    (error) => error.code === 'EVIDENCE_STALE'
  );

  const accepted = service.acceptTask(task.id, {
    operationId: 'v11-accept',
    expectedRevision: view.revision,
    expectedAttemptId: attemptId,
    actor: 'qa'
  });
  assert.equal(accepted.state, 'accepted');
  const replayed = service.acceptTask(task.id, {
    operationId: 'v11-accept',
    expectedRevision: view.revision,
    expectedAttemptId: attemptId,
    actor: 'qa'
  });
  assert.equal(replayed.state, 'accepted');
  assert.equal(countEvents(service.listEvents(task.id).events, 'task.accepted'), 1);
  assert.throws(
    () => service.acceptTask(task.id, {
      operationId: 'v11-accept-again',
      expectedRevision: view.revision,
      expectedAttemptId: attemptId,
      actor: 'qa'
    }),
    (error) => ['STALE_REVISION', 'INVALID_TRANSITION', 'CANCELLED_TERMINAL'].includes(error.code)
  );
  assert.equal(service.listEvents(task.id).events.length > 0, true);
});

test('V12: unknown metrics stay null, duplicate operation input is not stored twice, and acceptance statistics recompute', async (t) => {
  const { runtime, workspace } = createFixture(t, {
    overrides: { executors: { demo: demoExecutor({ waitForInput: true }) } }
  });
  const service = runtime.service;
  const initialQuota = service.getQuota();
  assert.equal(initialQuota.known, false);
  assert.equal(initialQuota.remaining, null);
  assert.equal(initialQuota.unit, null);
  assert.equal(initialQuota.source, null);
  const initialStats = service.getStats();
  assert.equal(initialStats.acceptance.rate, null);
  assert.equal(initialStats.acceptance.sampleSize, 0);
  assert.equal(initialStats.acceptance.accepted, 0);

  const created = service.createTask(contractFor(workspace, { checks: [passingCheck()] }), {
    operationId: 'v12-wait-create',
    actor: 'qa'
  });
  let view = await waitForState(service, created.id, 'waiting_input');
  const request = {
    operationId: 'v12-resume',
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    input: { answer: '人工输入' },
    actor: 'qa'
  };
  const first = service.resumeTask(created.id, request);
  const second = service.resumeTask(created.id, request);
  assert.equal(first.id, created.id);
  assert.equal(second.id, created.id);

  view = await waitForReview(service, created.id);
  assert.equal(view.currentAttempt.number, 1);
  assert.deepEqual(view.currentAttempt.result.input, { answer: '人工输入' });
  assert.equal(countEvents(service.listEvents(created.id).events, 'task.resume_queued'), 1);
  assert.equal(service.listAttempts(created.id).length, 1);
  const seqs = service.listEvents(created.id).events.map((event) => event.seq);
  assert.equal(new Set(seqs).size, seqs.length, 'event sequence numbers must be unique');
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'event sequence numbers must be monotonic');

  view = independentReview(service, created.id, view, 'v12-review').task;
  const accepted = service.acceptTask(created.id, {
    operationId: 'v12-accept',
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    actor: 'qa'
  });
  assert.equal(accepted.state, 'accepted');
  const stats = service.getStats();
  assert.equal(stats.acceptance.accepted, 1);
  assert.equal(stats.acceptance.sampleSize, 1);
  assert.equal(stats.acceptance.rate, 1);
  assert.equal(service.getQuota().remaining, null);
});
