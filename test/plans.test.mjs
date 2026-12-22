import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestEnv, contractFor, waitFor, waitForReview, waitForState } from './helpers.mjs';
import { PlanService } from '../src/plans/service.mjs';
import { executeCollaborationPlanRoute, matchCollaborationPlanRoute } from '../src/plans/routes.mjs';

const demoModel = {
  id: 'demo-model',
  providerId: 'demo',
  reasoningEfforts: ['none'],
  pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' }
};

function taskFor(workspace, title, extra = {}) {
  return contractFor(workspace, {
    title,
    objective: `Complete ${title} under independent review.`,
    scope: ['out.txt'],
    checks: [{
      name: 'work-check',
      executable: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: '.',
      timeoutSeconds: 10,
      inputs: ['out.txt']
    }],
    ...extra
  });
}

function planInput(workspace, { planId = 'plan_sequential', revision = 0, steps = null, policy = undefined, description = 'Plan test' } = {}) {
  return {
    planId,
    revision,
    title: 'Sequential collaboration',
    description,
    policy,
    steps: steps ?? [
      { stepId: 'step_a', dependsOn: [], task: taskFor(workspace, 'Step A') },
      { stepId: 'step_b', dependsOn: ['step_a'], task: taskFor(workspace, 'Step B') }
    ]
  };
}

function makePlans(env, t, { now } = {}) {
  const plans = new PlanService({
    db: env.runtime.db,
    taskService: env.runtime.service,
    config: env.runtime.config,
    guard: env.runtime.guard,
    ...(now ? { now } : {})
  });
  t.after(() => plans.close());
  return plans;
}

async function approveTask(env, taskId) {
  const ready = await waitForReview(env.runtime.service, taskId, { timeoutMs: 10000 });
  const reviewed = env.runtime.service.createManualReview(taskId, {
    operationId: `manual-review:${taskId}:${ready.revision}`,
    expectedRevision: ready.revision,
    expectedAttemptId: ready.currentAttempt.id,
    verdict: 'passed',
    summary: 'Verified in the plan test fixture.',
    reviewer: 'user',
    independent: true,
    reviewerIndependentVerified: true
  });
  const current = reviewed.task;
  return env.runtime.service.acceptTask(taskId, {
    operationId: `accept:${taskId}:${current.revision}`,
    expectedRevision: current.revision,
    expectedAttemptId: current.currentAttempt.id,
    reviewId: reviewed.review.id
  });
}

function prepareConfirmation(plans, planId, revision = 0) {
  const issued = plans.requestConfirmation({ planId, revision, ttlSeconds: 120 });
  const confirmed = plans.confirm({ planId, revision, confirmationId: issued.confirmationId, secret: issued.secret });
  return { issued, confirmed };
}

test('plan registration is immutable and preview has no task side effects', async (t) => {
  const env = createTestEnv(t, { maxConcurrent: 1 });
  const plans = makePlans(env, t);
  const input = planInput(env.workspace);
  const taskCount = () => env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n;

  assert.throws(() => plans.preview('plan_missing', 0), (error) => error.code === 'PLAN_NOT_FOUND');
  assert.equal(plans.createPlan(input).created, true);
  assert.equal(plans.createPlan(input).created, false);
  assert.throws(() => plans.createPlan({ ...input, title: 'Conflicting title' }), (error) => error.code === 'PLAN_REVISION_CONFLICT');

  const view = plans.preview(input.planId, input.revision);
  assert.equal(view.state, 'draft');
  assert.equal(view.ready, true);
  assert.equal(view.steps.length, 2);
  assert.equal(view.steps[0].stepId, 'step_a');
  assert.equal(view.steps[1].dependsOn[0], 'step_a');
  assert.equal(view.steps[0].model.free, true);
  assert.equal(view.steps[0].model.pricingKnown, true);
  assert.equal(taskCount(), 0);

  // Preview is also read-only at the table level.
  const beforeEvents = env.runtime.db.get('SELECT COUNT(*) AS n FROM events').n;
  plans.preview(input.planId, input.revision);
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM events').n, beforeEvents);
  assert.equal(taskCount(), 0);
});

test('preview rejects invalid plans, cycles, and unavailable model policy without writing tasks', async (t) => {
  const env = createTestEnv(t, { maxConcurrent: 1 });
  const plans = makePlans(env, t);
  const cyclic = planInput(env.workspace, {
    planId: 'plan_cycle',
    steps: [
      { stepId: 'a', dependsOn: ['b'], task: taskFor(env.workspace, 'A') },
      { stepId: 'b', dependsOn: ['a'], task: taskFor(env.workspace, 'B') }
    ]
  });
  assert.throws(() => plans.createPlan(cyclic), (error) => error.code === 'PLAN_INVALID');

  const unknownDep = planInput(env.workspace, {
    planId: 'plan_missing_dep',
    steps: [{ stepId: 'a', dependsOn: ['nope'], task: taskFor(env.workspace, 'A') }]
  });
  assert.throws(() => plans.createPlan(unknownDep), (error) => error.code === 'PLAN_INVALID');

  const badTask = planInput(env.workspace, {
    planId: 'plan_bad_override',
    steps: [{ stepId: 'a', dependsOn: [], task: { ...taskFor(env.workspace, 'A'), taskId: 'task_bad' } }]
  });
  assert.throws(() => plans.createPlan(badTask), (error) => error.code === 'PLAN_INVALID');

  // Model is no longer verified as free after registration; preview and confirmation fail closed.
  const policyPlan = planInput(env.workspace, {
    planId: 'plan_policy',
    policy: { selectionMode: 'user_choice', requireFree: true, allowedModels: [] },
    steps: [{ stepId: 'a', dependsOn: [], task: taskFor(env.workspace, 'A') }]
  });
  plans.createPlan(policyPlan);
  env.runtime.config.executors.demo.models[0].free = false;
  const blocked = plans.preview('plan_policy', 0);
  assert.equal(blocked.ready, false);
  assert.equal(blocked.blockers[0].code, 'MODEL_POLICY_BLOCKED');
  assert.throws(() => plans.requestConfirmation({ planId: 'plan_policy', revision: 0 }), (error) => error.code === 'MODEL_POLICY_BLOCKED');
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n, 0);
});

test('DSH steps require a bound session and preview does not register or consume a plan', async (t) => {
  const env = createTestEnv(t, { maxConcurrent: 1 });
  const dshExecutor = {
    type: 'dsh',
    enabled: true,
    connectionId: 'local',
    providerId: 'dsh-provider',
    models: [{ id: 'dsh-model', providerId: 'dsh-provider', reasoningEfforts: ['high'], free: false, pricing: { known: false } }]
  };
  env.runtime.config.executors.dsh = dshExecutor;
  const plans = makePlans(env, t);
  const dshExecution = { executorId: 'dsh', connectionId: 'local', providerId: 'dsh-provider', modelId: 'dsh-model', reasoningEffort: 'high' };
  const baseTask = {
    title: 'DSH work',
    objective: 'Exercise the DSH plan gate.',
    workspace: env.workspace,
    scope: ['out.txt'],
    checks: [],
    timeoutSeconds: 30,
    maxAttempts: 1,
    execution: dshExecution
  };
  plans.createPlan(planInput(env.workspace, {
    planId: 'plan_dsh',
    steps: [{ stepId: 'dsh_step', dependsOn: [], task: baseTask }]
  }));
  const blocked = plans.preview('plan_dsh', 0);
  assert.equal(blocked.ready, false);
  assert.equal(blocked.blockers[0].code, 'INPUT_REQUIRED');
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM plans').n, 0);

  plans.createPlan(planInput(env.workspace, {
    planId: 'plan_dsh_bound',
    steps: [{
      stepId: 'dsh_step',
      dependsOn: [],
      task: { ...baseTask, collaboration: { sessionId: 'session-fixture', hostId: 'host-fixture' } }
    }]
  }));
  const bound = plans.preview('plan_dsh_bound', 0);
  assert.equal(bound.ready, true);
  assert.equal(bound.steps[0].model.executorType, 'dsh');
  assert.equal(bound.steps[0].model.pricingKnown, false);
  // Preview must not write to the existing authorization-plan table.
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM plans').n, 0);
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n, 0);
});

test('confirmation is single-use, bound to revision, and start is idempotent', async (t) => {
  const env = createTestEnv(t, { maxConcurrent: 1 });
  const plans = makePlans(env, t);
  const input = planInput(env.workspace, { planId: 'plan_confirm' });
  plans.createPlan(input);
  const wrongRev = plans.requestConfirmation({ planId: 'plan_confirm', revision: 0, ttlSeconds: 120 });
  assert.throws(() => plans.confirm({ planId: 'plan_confirm', revision: 1, confirmationId: wrongRev.confirmationId, secret: wrongRev.secret }), (error) => error.code === 'PLAN_NOT_FOUND');
  assert.throws(() => plans.confirm({ planId: 'plan_confirm', revision: 0, confirmationId: wrongRev.confirmationId, secret: 'wrong' }), (error) => error.code === 'CONFIRMATION_MISMATCH');
  assert.throws(() => plans.start({ planId: 'plan_confirm', revision: 0, confirmationId: wrongRev.confirmationId, secret: wrongRev.secret }), (error) => error.code === 'CONFIRMATION_STATE_CONFLICT');
  const confirmed = plans.confirm({ planId: 'plan_confirm', revision: 0, confirmationId: wrongRev.confirmationId, secret: wrongRev.secret });
  assert.equal(confirmed.status, 'confirmed');

  const started = plans.start({ planId: 'plan_confirm', revision: 0, confirmationId: wrongRev.confirmationId, secret: wrongRev.secret });
  assert.equal(started.started, true);
  assert.equal(started.state, 'active');
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n, 1);
  assert.equal(started.steps.find((s) => s.stepId === 'step_b').taskState, null);

  const again = plans.start({ planId: 'plan_confirm', revision: 0, confirmationId: wrongRev.confirmationId, secret: wrongRev.secret });
  assert.equal(again.started, false);
  assert.equal(again.alreadyStarted, true);
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n, 1);
  assert.throws(() => plans.requestConfirmation({ planId: 'plan_confirm', revision: 0 }), (error) => error.code === 'PLAN_ALREADY_STARTED');
  assert.throws(() => plans.start({ planId: 'plan_confirm', revision: 0, confirmationId: 'confirmation_missing', secret: wrongRev.secret }), (error) => error.code === 'CONFIRMATION_NOT_FOUND');
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n, 1);
});

test('confirmations revoke older grants, expire coherently, and consumed starts stay idempotent', async (t) => {
  const env = createTestEnv(t, { maxConcurrent: 1 });
  let now = new Date('2026-12-22T00:00:00.000Z');
  const plans = makePlans(env, t, { now: () => now });
  plans.createPlan(planInput(env.workspace, { planId: 'plan_expiry' }));

  const first = plans.requestConfirmation({ planId: 'plan_expiry', revision: 0, ttlSeconds: 120 });
  plans.confirm({ planId: 'plan_expiry', revision: 0, confirmationId: first.confirmationId, secret: first.secret });
  now = new Date(now.getTime() + 5_000);
  const second = plans.requestConfirmation({ planId: 'plan_expiry', revision: 0, ttlSeconds: 30 });
  assert.equal(env.runtime.db.get('SELECT status FROM collaboration_plan_confirmations WHERE confirmation_id = ?', first.confirmationId).status, 'revoked');
  assert.throws(() => plans.start({ planId: 'plan_expiry', revision: 0, confirmationId: first.confirmationId, secret: first.secret }), (error) => error.code === 'CONFIRMATION_STATE_CONFLICT');

  plans.confirm({ planId: 'plan_expiry', revision: 0, confirmationId: second.confirmationId, secret: second.secret });
  const started = plans.start({ planId: 'plan_expiry', revision: 0, confirmationId: second.confirmationId, secret: second.secret });
  assert.equal(started.started, true);
  now = new Date(now.getTime() + 3_600_000);
  const replay = plans.start({ planId: 'plan_expiry', revision: 0, confirmationId: second.confirmationId, secret: second.secret });
  assert.equal(replay.alreadyStarted, true);
  assert.equal(env.runtime.db.get('SELECT status FROM collaboration_plan_confirmations WHERE confirmation_id = ?', second.confirmationId).status, 'consumed');

  plans.createPlan(planInput(env.workspace, { planId: 'plan_expire_unused' }));
  const unused = plans.requestConfirmation({ planId: 'plan_expire_unused', revision: 0, ttlSeconds: 30 });
  now = new Date(now.getTime() + 31_000);
  assert.throws(() => plans.confirm({ planId: 'plan_expire_unused', revision: 0, confirmationId: unused.confirmationId, secret: unused.secret }), (error) => error.code === 'CONFIRMATION_EXPIRED');
  assert.equal(env.runtime.db.get('SELECT status FROM collaboration_plan_confirmations WHERE confirmation_id = ?', unused.confirmationId).status, 'expired');
  assert.throws(() => plans.start({ planId: 'plan_expire_unused', revision: 0, confirmationId: unused.confirmationId, secret: unused.secret }), (error) => error.code === 'CONFIRMATION_EXPIRED');
});

test('a plan advances through auto-advance with one task per step and completes only after acceptance', async (t) => {
  const env = createTestEnv(t, { maxConcurrent: 1 });
  const plans = makePlans(env, t);
  plans.createPlan(planInput(env.workspace, { planId: 'plan_auto' }));
  const { issued } = prepareConfirmation(plans, 'plan_auto');
  const started = plans.start({ planId: 'plan_auto', revision: 0, confirmationId: issued.confirmationId, secret: issued.secret });
  assert.equal(started.started, true);
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n, 1);

  const stepA = started.steps.find((s) => s.stepId === 'step_a');
  await waitForReview(env.runtime.service, stepA.taskId, { timeoutMs: 10000 });
  plans.startAutoAdvance({ intervalMs: 50 });
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n, 1);
  await approveTask(env, stepA.taskId);

  const stepB = await waitFor(() => {
    const rows = env.runtime.db.all('SELECT id FROM tasks ORDER BY created_at ASC, rowid ASC');
    return rows.length === 2 ? rows[1].id : null;
  }, { timeoutMs: 10000, message: 'dependent task created after step_a accepted' });
  assert.equal(plans.status({ planId: 'plan_auto', revision: 0 }).state, 'active');
  await waitForReview(env.runtime.service, stepB, { timeoutMs: 10000 });
  assert.equal((await approveTask(env, stepB)).state, 'accepted');
  const completed = await waitFor(() => {
    const status = plans.status({ planId: 'plan_auto', revision: 0 });
    return status.state === 'completed' ? status : null;
  }, { timeoutMs: 10000, message: 'plan completion after step_b accepted' });
  assert.equal(completed.steps.every((step) => step.state === 'accepted'), true);
  plans.advance('plan_auto', 0);
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n, 2);
});

test('a failed child blocks dependents and cancellation reaches a terminal plan state', async (t) => {
  const env = createTestEnv(t, {
    maxConcurrent: 1,
    executors: { demo: { type: 'local', enabled: true, enableDemoExecutor: true, fail: true, models: [demoModel] } }
  });
  const plans = makePlans(env, t);
  plans.createPlan(planInput(env.workspace, { planId: 'plan_failed' }));
  const { issued } = prepareConfirmation(plans, 'plan_failed');
  const started = plans.start({ planId: 'plan_failed', revision: 0, confirmationId: issued.confirmationId, secret: issued.secret });
  const stepA = started.steps.find((s) => s.stepId === 'step_a');
  const failed = await waitForState(env.runtime.service, stepA.taskId, 'failed', { timeoutMs: 10000 });
  assert.equal(failed.currentAttempt.state, 'failed');
  const blocked = plans.advance('plan_failed', 0);
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.blocker.code, 'STEP_NOT_ACCEPTABLE');
  assert.equal(blocked.blocker.stepId, 'step_a');
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n, 1);
  assert.equal(blocked.steps.find((s) => s.stepId === 'step_b').state, 'pending');

  const cancelled = plans.cancel({ planId: 'plan_failed', revision: 0, operationId: 'cancel-plan-failed' });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(plans.advance('plan_failed', 0).state, 'cancelled');
});

test('active cancellation waits for terminal evidence and a cancelled draft cannot start', async (t) => {
  const env = createTestEnv(t, {
    maxConcurrent: 1,
    executors: { demo: { type: 'local', enabled: true, enableDemoExecutor: true, delayMs: 2000, models: [demoModel] } }
  });
  const plans = makePlans(env, t);
  plans.createPlan(planInput(env.workspace, { planId: 'plan_cancel_active' }));
  const { issued } = prepareConfirmation(plans, 'plan_cancel_active');
  const started = plans.start({ planId: 'plan_cancel_active', revision: 0, confirmationId: issued.confirmationId, secret: issued.secret });
  const stepA = started.steps.find((s) => s.stepId === 'step_a');
  await waitForState(env.runtime.service, stepA.taskId, 'running', { timeoutMs: 5000 });
  plans.startAutoAdvance({ intervalMs: 50 });
  const requested = plans.cancel({ planId: 'plan_cancel_active', revision: 0, operationId: 'cancel-active-plan' });
  assert.notEqual(requested.state, 'completed');
  const final = await waitFor(() => {
    const status = plans.status({ planId: 'plan_cancel_active', revision: 0 });
    return status.state === 'cancelled' ? status : null;
  }, { timeoutMs: 10000, message: 'active plan to finish cancellation' });
  assert.equal(final.steps.find((s) => s.stepId === 'step_b').state, 'skipped');
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n, 1);

  plans.createPlan(planInput(env.workspace, { planId: 'plan_cancel_draft' }));
  const draftConfirm = plans.requestConfirmation({ planId: 'plan_cancel_draft', revision: 0, ttlSeconds: 120 });
  const draft = plans.cancel({ planId: 'plan_cancel_draft', revision: 0, operationId: 'cancel-draft-plan' });
  assert.equal(draft.state, 'cancelled');
  assert.throws(() => plans.confirm({ planId: 'plan_cancel_draft', revision: 0, confirmationId: draftConfirm.confirmationId, secret: draftConfirm.secret }), (error) => error.code === 'CONFIRMATION_STATE_CONFLICT');
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n, 1);
});

test('collaboration plan routes use a separate namespace and keep confirmation secrets out of read endpoints', async (t) => {
  const env = createTestEnv(t, { maxConcurrent: 1 });
  const plans = makePlans(env, t);
  const base = '/workbench/v1/collaboration/plans';

  assert.equal(matchCollaborationPlanRoute('GET', '/workbench/v1/plans'), null);
  assert.equal(matchCollaborationPlanRoute('POST', `${base}/plan_routes`), null);
  assert.throws(() => matchCollaborationPlanRoute('POST', `${base}/plan_routes/not-a-number/start`), (error) => error.code === 'INVALID_REQUEST');
  assert.equal(matchCollaborationPlanRoute('DELETE', `${base}/plan_routes/0`), null);
  assert.deepEqual(matchCollaborationPlanRoute('GET', base), { action: 'list' });

  const input = planInput(env.workspace, {
    planId: 'plan_routes',
    steps: [{ stepId: 'only', dependsOn: [], task: taskFor(env.workspace, 'Routed step') }]
  });
  const create = matchCollaborationPlanRoute('POST', base);
  assert.equal(create.action, 'create');
  assert.equal(executeCollaborationPlanRoute(plans, create, input, { actor: 'route-user' }).status, 201);

  // Unknown fields on create are rejected; actor comes only from the authenticated route context.
  assert.throws(
    () => executeCollaborationPlanRoute(plans, create, { ...input, actor: 'spoofed' }),
    (error) => error.code === 'PLAN_INVALID'
  );

  assert.equal(executeCollaborationPlanRoute(plans, matchCollaborationPlanRoute('GET', base), {}).body.plans.length, 1);
  const previewRoute = matchCollaborationPlanRoute('GET', `${base}/plan_routes/0`);
  assert.deepEqual(previewRoute, { action: 'preview', planId: 'plan_routes', revision: 0 });
  const preview = executeCollaborationPlanRoute(plans, previewRoute, undefined);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.plan.ready, true);
  assert.equal('secret' in preview.body.plan, false);
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n, 0);

  const requestRoute = matchCollaborationPlanRoute('POST', `${base}/plan_routes/0/confirmations`);
  const issued = executeCollaborationPlanRoute(plans, requestRoute, { ttlSeconds: 120 });
  assert.equal(issued.status, 201);
  assert.match(issued.body.secret, /^[A-Za-z0-9_-]{40,}$/);
  assert.equal('secret' in executeCollaborationPlanRoute(plans, previewRoute, {}).body.plan, false);

  const confirmRoute = matchCollaborationPlanRoute('POST', `${base}/plan_routes/0/confirmations/confirm`);
  assert.equal(confirmRoute.action, 'confirm');
  assert.throws(
    () => executeCollaborationPlanRoute(plans, confirmRoute, { confirmationId: issued.body.confirmationId, secret: 'wrong' }),
    (error) => error.code === 'CONFIRMATION_MISMATCH' && error.status === 403
  );
  const confirmed = executeCollaborationPlanRoute(plans, confirmRoute, { confirmationId: issued.body.confirmationId, secret: issued.body.secret });
  assert.equal(confirmed.body.status, 'confirmed');
  assert.equal('secret' in confirmed.body, false);

  const startRoute = matchCollaborationPlanRoute('POST', `/v1/collaboration/plans/plan_routes/0/start`);
  assert.equal(startRoute.action, 'start');
  const started = executeCollaborationPlanRoute(plans, startRoute, { confirmationId: issued.body.confirmationId, secret: issued.body.secret });
  assert.equal(started.body.started, true);
  assert.equal(started.body.state, 'active');
  assert.equal(env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n, 1);

  const status = executeCollaborationPlanRoute(plans, matchCollaborationPlanRoute('GET', `${base}/plan_routes/0/status`), {});
  assert.equal(status.body.steps.length, 1);
  assert.equal('secret' in status.body, false);
});

test('a newer plan revision supersedes old confirmations and drafts, and cannot replace an active revision', async (t) => {
  const env = createTestEnv(t, { maxConcurrent: 1 });
  const plans = makePlans(env, t);
  const planId = 'plan_revise';
  const taskCount = () => env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n;

  plans.createPlan(planInput(env.workspace, { planId }));
  const oldIssued = plans.requestConfirmation({ planId, revision: 0, ttlSeconds: 120 });
  plans.confirm({ planId, revision: 0, confirmationId: oldIssued.confirmationId, secret: oldIssued.secret });

  assert.throws(
    () => plans.createPlan(planInput(env.workspace, { planId, revision: 2 })),
    (error) => error.code === 'PLAN_REVISION_CONFLICT'
  );

  const revised = plans.createPlan(planInput(env.workspace, { planId, revision: 1, description: 'Revised' }));
  assert.equal(revised.created, true);
  const oldConfirmation = env.runtime.db.get('SELECT status FROM collaboration_plan_confirmations WHERE confirmation_id = ?', oldIssued.confirmationId);
  assert.equal(oldConfirmation.status, 'revoked');
  assert.throws(
    () => plans.requestConfirmation({ planId, revision: 0, ttlSeconds: 120 }),
    (error) => error.code === 'PLAN_REVISION_SUPERSEDED'
  );
  assert.throws(
    () => plans.confirm({ planId, revision: 0, confirmationId: oldIssued.confirmationId, secret: oldIssued.secret }),
    (error) => error.code === 'PLAN_REVISION_SUPERSEDED'
  );
  assert.throws(
    () => plans.start({ planId, revision: 0, confirmationId: oldIssued.confirmationId, secret: oldIssued.secret }),
    (error) => error.code === 'PLAN_REVISION_SUPERSEDED'
  );
  const oldStatus = plans.status({ planId, revision: 0 });
  assert.equal(oldStatus.state, 'cancelled');
  assert.equal(oldStatus.blocker.code, 'PLAN_REVISION_SUPERSEDED');
  assert.equal(taskCount(), 0);

  const newIssued = plans.requestConfirmation({ planId, revision: 1, ttlSeconds: 120 });
  plans.confirm({ planId, revision: 1, confirmationId: newIssued.confirmationId, secret: newIssued.secret });
  const started = plans.start({ planId, revision: 1, confirmationId: newIssued.confirmationId, secret: newIssued.secret });
  assert.equal(started.started, true);
  assert.equal(taskCount(), 1);
  assert.throws(
    () => plans.createPlan(planInput(env.workspace, { planId, revision: 2, description: 'Too early' })),
    (error) => error.code === 'PLAN_RUN_ACTIVE'
  );
});
