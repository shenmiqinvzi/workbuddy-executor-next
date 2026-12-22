import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestEnv, contractFor, waitForReview } from './helpers.mjs';
import { PlanService } from '../src/plans/service.mjs';
import { executeCollaborationPlanRoute, matchCollaborationPlanRoute } from '../src/plans/routes.mjs';
import { openDatabase } from '../src/db/database.mjs';

const base = '/workbench/v1/collaboration/plans';

const freePricing = { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' };
const paidPricing = { known: true, inputPerMillion: 1, outputPerMillion: 2, currency: 'USD' };

function routingExecutors() {
  return {
    demo: {
      type: 'local',
      enabled: true,
      enableDemoExecutor: true,
      writeFile: 'out.txt',
      content: 'demo output\n',
      models: [
        { id: 'demo-model', label: 'Demo', providerId: 'demo', reasoningEfforts: ['none'], pricing: freePricing },
        { id: 'paid-model', label: 'Paid', providerId: 'demo', reasoningEfforts: ['none'], pricing: paidPricing },
        { id: 'unknown-model', label: 'Unknown price', providerId: 'demo', reasoningEfforts: ['none'], pricing: { known: false } }
      ]
    },
    dsh: {
      type: 'dsh',
      enabled: true,
      transport: 'command',
      connectionId: 'local',
      providerId: 'dsh-provider',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      models: [{
        id: 'dsh-model',
        providerId: 'dsh-provider',
        reasoningEfforts: ['high'],
        pricing: freePricing
      }]
    },
    disabled: {
      type: 'local',
      enabled: false,
      enableDemoExecutor: true,
      models: [{ id: 'demo-model', providerId: 'disabled', reasoningEfforts: ['none'], pricing: freePricing }]
    }
  };
}

function createRoutingEnv(t) {
  return createTestEnv(t, { maxConcurrent: 2, executors: routingExecutors() });
}

function taskFor(workspace, title, extra = {}) {
  return contractFor(workspace, {
    title,
    objective: `Complete ${title} under routing test.`,
    scope: ['out.txt'],
    checks: [{
      name: 'work-check',
      executable: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: '.',
      timeoutSeconds: 10,
      inputs: ['out.txt']
    }],
    timeoutSeconds: 20,
    maxAttempts: 1,
    ...extra
  });
}

const execFree = { executorId: 'demo', connectionId: 'local', providerId: 'demo', modelId: 'demo-model', reasoningEffort: 'none' };
const execPaid = { executorId: 'demo', connectionId: 'local', providerId: 'demo', modelId: 'paid-model', reasoningEffort: 'none' };
const execUnknown = { executorId: 'demo', connectionId: 'local', providerId: 'demo', modelId: 'unknown-model', reasoningEffort: 'none' };
const execDsh = { executorId: 'dsh', connectionId: 'local', providerId: 'dsh-provider', modelId: 'dsh-model', reasoningEffort: 'high' };
const execDisabled = { executorId: 'disabled', connectionId: 'local', providerId: 'disabled', modelId: 'demo-model', reasoningEffort: 'none' };

function route(routeId, execution, extra = {}) {
  return { routeId, execution, ...extra };
}

function planFor({ planId, routingMode, steps, policy }) {
  return {
    planId,
    revision: 0,
    title: 'Routing plan',
    description: 'Routing test',
    ...(routingMode === undefined ? {} : { routingMode }),
    ...(policy === undefined ? {} : { policy }),
    steps
  };
}

function makePlans(env, t) {
  const plans = new PlanService({
    db: env.runtime.db,
    taskService: env.runtime.service,
    config: env.runtime.config,
    guard: env.runtime.guard
  });
  t.after(() => plans.close());
  return plans;
}

function prepareConfirmation(plans, planId, revision = 0) {
  const issued = plans.requestConfirmation({ planId, revision, ttlSeconds: 120 });
  plans.confirm({ planId, revision, confirmationId: issued.confirmationId, secret: issued.secret });
  return issued;
}

async function approveTask(env, taskId) {
  const ready = await waitForReview(env.runtime.service, taskId, { timeoutMs: 10000 });
  const reviewed = env.runtime.service.createManualReview(taskId, {
    operationId: `manual-review:${taskId}:${ready.revision}`,
    expectedRevision: ready.revision,
    expectedAttemptId: ready.currentAttempt.id,
    verdict: 'passed',
    summary: 'Verified in the routing test fixture.',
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

test('legacy plans stay manual; explicit plan routes and runtime route overrides are recorded', async (t) => {
  const env = createRoutingEnv(t);
  const plans = makePlans(env, t);
  const taskCount = () => env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n;

  const legacyInput = planFor({
    planId: 'plan_legacy',
    steps: [{ stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Legacy work') }]
  });
  const legacyCreated = plans.createPlan(legacyInput);
  assert.equal(legacyCreated.created, true);
  assert.equal(legacyCreated.plan.routingMode, 'manual');
  assert.equal(legacyCreated.plan.routing.steps[0].recommendation, null);
  assert.deepEqual(legacyCreated.plan.routing.steps[0].candidates, []);
  const storedLegacy = JSON.parse(env.runtime.db.get(
    'SELECT plan_json FROM collaboration_plan_revisions WHERE plan_id = ? AND revision = 0',
    'plan_legacy'
  ).plan_json);
  assert.equal('routingMode' in storedLegacy, false);
  assert.equal('routes' in storedLegacy.steps[0], false);
  assert.equal(plans.routeProposals('plan_legacy', 0).routingMode, 'manual');
  assert.equal(taskCount(), 0);

  const legacyIssued = prepareConfirmation(plans, 'plan_legacy');
  const legacyStarted = plans.start({
    planId: 'plan_legacy', revision: 0, confirmationId: legacyIssued.confirmationId, secret: legacyIssued.secret
  });
  assert.equal(legacyStarted.started, true);
  assert.equal(legacyStarted.steps[0].routeId, null);
  assert.equal(legacyStarted.steps[0].routeSource, 'manual');
  assert.equal(env.runtime.service.getTaskView(legacyStarted.steps[0].taskId).execution.modelId, 'demo-model');
  assert.equal(taskCount(), 1);

  const routes = [
    route('free', execFree, { priority: 10, eligible: true }),
    route('paid', execPaid, { priority: 20, eligible: true })
  ];
  const manualInput = planFor({
    planId: 'plan_manual_selected',
    routingMode: 'manual',
    steps: [{
      stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Manual selected'), routes, selectedRouteId: 'paid'
    }]
  });
  assert.equal(plans.createPlan(manualInput).created, true);
  assert.equal(plans.createPlan(manualInput).created, false);
  const changedRoutes = manualInput.steps[0].routes.map((item) => (
    item.routeId === 'paid' ? { ...item, priority: 5 } : item
  ));
  assert.throws(
    () => plans.createPlan({
      ...manualInput,
      steps: [{ ...manualInput.steps[0], routes: changedRoutes }]
    }),
    (error) => error.code === 'PLAN_REVISION_CONFLICT'
  );
  assert.equal(plans.listPlans().find((item) => item.planId === 'plan_manual_selected').routingMode, 'manual');
  const manualPreview = plans.preview('plan_manual_selected', 0);
  assert.equal(manualPreview.ready, true);
  assert.equal(manualPreview.steps[0].routeId, 'paid');
  assert.equal(manualPreview.steps[0].routeSource, 'manual');
  assert.equal(manualPreview.steps[0].model.modelId, 'paid-model');
  assert.equal(taskCount(), 1);

  const manualIssued = prepareConfirmation(plans, 'plan_manual_selected');
  const manualStarted = plans.start({
    planId: 'plan_manual_selected', revision: 0, confirmationId: manualIssued.confirmationId, secret: manualIssued.secret
  });
  assert.equal(manualStarted.steps[0].routeId, 'paid');
  assert.equal(manualStarted.steps[0].routeSource, 'manual');
  assert.equal(env.runtime.service.getTaskView(manualStarted.steps[0].taskId).execution.modelId, 'paid-model');
  assert.equal(taskCount(), 2);

  plans.createPlan(planFor({
    planId: 'plan_manual_override',
    routingMode: 'manual',
    steps: [{
      stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Manual override'), routes, selectedRouteId: 'paid'
    }]
  }));
  const overrideIssued = prepareConfirmation(plans, 'plan_manual_override');
  const overrideStarted = plans.start({
    planId: 'plan_manual_override', revision: 0, confirmationId: overrideIssued.confirmationId, secret: overrideIssued.secret,
    routeSelections: { work: 'free' }
  });
  assert.equal(overrideStarted.steps[0].routeId, 'free');
  assert.equal(overrideStarted.steps[0].routeSource, 'manual');
  assert.equal(env.runtime.service.getTaskView(overrideStarted.steps[0].taskId).execution.modelId, 'demo-model');
  assert.equal(taskCount(), 3);

  const replay = plans.start({
    planId: 'plan_manual_override', revision: 0, confirmationId: overrideIssued.confirmationId, secret: overrideIssued.secret,
    routeSelections: { work: 'free' }
  });
  assert.equal(replay.started, false);
  assert.equal(replay.alreadyStarted, true);
  assert.equal(taskCount(), 3);
  assert.throws(
    () => plans.start({
      planId: 'plan_manual_override', revision: 0, confirmationId: overrideIssued.confirmationId, secret: overrideIssued.secret,
      routeSelections: { work: 'paid' }
    }),
    (error) => error.code === 'PLAN_START_CONFLICT' && error.status === 409
  );
  assert.equal(taskCount(), 3);
});

test('recommended mode proposes without adopting, accepts explicit selection, and exposes route proposals over HTTP', async (t) => {
  const env = createRoutingEnv(t);
  const plans = makePlans(env, t);
  const taskCount = () => env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n;

  plans.createPlan(planFor({
    planId: 'plan_recommended',
    routingMode: 'recommended',
    steps: [{
      stepId: 'work',
      dependsOn: [],
      task: taskFor(env.workspace, 'Recommended work'),
      routes: [
        route('paid', execPaid, { priority: 10, eligible: true }),
        route('free', execFree, { priority: 20, eligible: true })
      ]
    }]
  }));
  const view = plans.preview('plan_recommended', 0);
  assert.equal(view.ready, true);
  assert.equal(view.routingMode, 'recommended');
  assert.equal(view.steps[0].routeId, null);
  assert.equal(view.steps[0].model.modelId, 'demo-model');
  assert.equal(view.routing.steps[0].recommendation.routeId, 'paid');
  assert.equal(view.routing.steps[0].recommendation.model.modelId, 'paid-model');
  assert.match(view.routing.steps[0].recommendation.reason, /Recommended/);
  assert.equal(view.routing.steps[0].automaticCandidate.routeId, 'paid');
  assert.equal(view.routing.steps[0].candidates.find((item) => item.routeId === 'paid').recommended, true);
  assert.equal(view.routing.steps[0].candidates.find((item) => item.routeId === 'paid').qualifiedForAutomatic, true);
  assert.equal(view.routing.steps[0].candidates.find((item) => item.routeId === 'free').recommended, false);
  assert.equal(taskCount(), 0);

  const proposals = plans.routeProposals('plan_recommended', 0);
  assert.deepEqual(proposals, view.routing);
  const routesRoute = matchCollaborationPlanRoute('GET', `${base}/plan_recommended/0/routes`);
  assert.deepEqual(routesRoute, { action: 'routes', planId: 'plan_recommended', revision: 0 });
  const routesResponse = executeCollaborationPlanRoute(plans, routesRoute, {});
  assert.equal(routesResponse.status, 200);
  assert.deepEqual(routesResponse.body.routing, view.routing);
  assert.equal('secret' in routesResponse.body, false);
  assert.equal(taskCount(), 0);

  const issued = prepareConfirmation(plans, 'plan_recommended');
  const startRoute = matchCollaborationPlanRoute('POST', `${base}/plan_recommended/0/start`);
  const started = executeCollaborationPlanRoute(plans, startRoute, {
    confirmationId: issued.confirmationId,
    secret: issued.secret,
    routeSelections: { work: 'paid' }
  });
  assert.equal(started.status, 200);
  assert.equal(started.body.started, true);
  assert.equal(started.body.steps[0].routeId, 'paid');
  assert.equal(started.body.steps[0].routeSource, 'accepted');
  assert.equal(env.runtime.service.getTaskView(started.body.steps[0].taskId).execution.modelId, 'paid-model');
  assert.equal(taskCount(), 1);

  const replay = executeCollaborationPlanRoute(plans, startRoute, {
    confirmationId: issued.confirmationId,
    secret: issued.secret,
    routeSelections: { work: 'paid' }
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.alreadyStarted, true);
  assert.equal(taskCount(), 1);
  assert.throws(
    () => executeCollaborationPlanRoute(plans, startRoute, {
      confirmationId: issued.confirmationId,
      secret: issued.secret,
      routeSelections: { work: 'free' }
    }),
    (error) => error.code === 'PLAN_START_CONFLICT'
  );
  assert.equal(taskCount(), 1);
  const status = plans.status({ planId: 'plan_recommended', revision: 0 });
  assert.equal(status.routingMode, 'recommended');
  assert.equal(status.steps[0].routeId, 'paid');
  assert.equal(status.steps[0].routeSource, 'accepted');
  assert.equal(plans.listPlans().find((item) => item.planId === 'plan_recommended').routingMode, 'recommended');
});

test('recommended applyRecommendations records recommended routes and later dispatches use the recorded route', async (t) => {
  const env = createRoutingEnv(t);
  const plans = makePlans(env, t);
  const taskCount = () => env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n;

  plans.createPlan(planFor({
    planId: 'plan_reco_apply',
    routingMode: 'recommended',
    steps: [
      {
        stepId: 'root',
        dependsOn: [],
        task: taskFor(env.workspace, 'Recommended root'),
        routes: [
          route('free', execFree, { priority: 10, eligible: true }),
          route('paid', execPaid, { priority: 20, eligible: true })
        ]
      },
      {
        stepId: 'child',
        dependsOn: ['root'],
        task: taskFor(env.workspace, 'Recommended child'),
        routes: [
          route('paid', execPaid, { priority: 10, eligible: true }),
          route('free', execFree, { priority: 20, eligible: true })
        ]
      }
    ]
  }));
  const preview = plans.preview('plan_reco_apply', 0);
  assert.equal(preview.ready, true);
  assert.equal(preview.routing.steps.find((item) => item.stepId === 'root').recommendation.routeId, 'free');
  assert.equal(preview.routing.steps.find((item) => item.stepId === 'child').recommendation.routeId, 'paid');
  assert.equal(preview.steps.find((item) => item.stepId === 'root').routeId, null);
  assert.equal(taskCount(), 0);

  const issued = prepareConfirmation(plans, 'plan_reco_apply');
  const startPayload = {
    planId: 'plan_reco_apply',
    revision: 0,
    confirmationId: issued.confirmationId,
    secret: issued.secret,
    applyRecommendations: true
  };
  const started = plans.start(startPayload);
  assert.equal(started.started, true);
  const root = started.steps.find((item) => item.stepId === 'root');
  const child = started.steps.find((item) => item.stepId === 'child');
  assert.equal(root.routeId, 'free');
  assert.equal(root.routeSource, 'recommended');
  assert.equal(root.state, 'dispatched');
  assert.equal(child.routeId, 'paid');
  assert.equal(child.routeSource, 'recommended');
  assert.equal(child.state, 'pending');
  assert.equal(env.runtime.service.getTaskView(root.taskId).execution.modelId, 'demo-model');
  assert.equal(taskCount(), 1);

  const replay = plans.start(startPayload);
  assert.equal(replay.alreadyStarted, true);
  assert.equal(taskCount(), 1);
  assert.throws(
    () => plans.start({ ...startPayload, routeSelections: { root: 'paid' } }),
    (error) => error.code === 'PLAN_START_CONFLICT'
  );
  assert.equal(taskCount(), 1);

  await approveTask(env, root.taskId);
  const advanced = plans.advance('plan_reco_apply', 0);
  assert.equal(advanced.state, 'active');
  const dispatchedChild = advanced.steps.find((item) => item.stepId === 'child');
  assert.equal(dispatchedChild.state, 'dispatched');
  assert.equal(dispatchedChild.routeId, 'paid');
  assert.equal(dispatchedChild.routeSource, 'recommended');
  assert.equal(env.runtime.service.getTaskView(dispatchedChild.taskId).execution.modelId, 'paid-model');
  assert.equal(taskCount(), 2);
});

test('automatic routing selects only eligible policy-valid priced routes and blocks when none qualify', async (t) => {
  const env = createRoutingEnv(t);
  const plans = makePlans(env, t);
  const taskCount = () => env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n;

  plans.createPlan(planFor({
    planId: 'plan_auto_select',
    routingMode: 'automatic',
    steps: [{
      stepId: 'work',
      dependsOn: [],
      task: taskFor(env.workspace, 'Automatic work'),
      routes: [
        route('ineligible-free', execFree, { priority: 1, eligible: false }),
        route('unknown', execUnknown, { priority: 2, eligible: true }),
        route('paid', execPaid, { priority: 3, eligible: true }),
        route('free', execFree, { priority: 4, eligible: true })
      ]
    }]
  }));
  const view = plans.preview('plan_auto_select', 0);
  assert.equal(view.ready, true);
  assert.equal(view.routingMode, 'automatic');
  assert.equal(view.steps[0].routeId, 'paid');
  assert.equal(view.steps[0].routeSource, 'automatic');
  assert.equal(view.steps[0].model.modelId, 'paid-model');
  const proposal = view.routing.steps[0];
  assert.equal(proposal.recommendation.routeId, 'ineligible-free');
  assert.equal(proposal.automaticCandidate.routeId, 'paid');
  assert.equal(proposal.automaticCandidate.model.modelId, 'paid-model');
  const ineligible = proposal.candidates.find((item) => item.routeId === 'ineligible-free');
  assert.equal(ineligible.eligible, false);
  assert.equal(ineligible.qualifiedForManual, true);
  assert.equal(ineligible.qualifiedForAutomatic, false);
  assert.ok(ineligible.automaticIssues.some((issue) => issue.code === 'PLAN_ROUTE_NOT_ELIGIBLE'));
  const unknown = proposal.candidates.find((item) => item.routeId === 'unknown');
  assert.equal(unknown.pricingKnown, false);
  assert.equal(unknown.qualifiedForManual, true);
  assert.equal(unknown.qualifiedForAutomatic, false);
  assert.ok(unknown.automaticIssues.some((issue) => issue.code === 'PLAN_ROUTE_PRICING_UNKNOWN'));
  assert.equal(proposal.candidates.find((item) => item.routeId === 'paid').qualifiedForAutomatic, true);
  assert.equal(proposal.candidates.find((item) => item.routeId === 'free').qualifiedForAutomatic, true);
  assert.equal(taskCount(), 0);

  const issued = prepareConfirmation(plans, 'plan_auto_select');
  const started = plans.start({
    planId: 'plan_auto_select', revision: 0, confirmationId: issued.confirmationId, secret: issued.secret
  });
  assert.equal(started.started, true);
  assert.equal(started.steps[0].routeId, 'paid');
  assert.equal(started.steps[0].routeSource, 'automatic');
  assert.equal(env.runtime.service.getTaskView(started.steps[0].taskId).execution.modelId, 'paid-model');
  assert.equal(taskCount(), 1);
  const replay = plans.start({
    planId: 'plan_auto_select', revision: 0, confirmationId: issued.confirmationId, secret: issued.secret
  });
  assert.equal(replay.alreadyStarted, true);
  assert.equal(taskCount(), 1);

  plans.createPlan(planFor({
    planId: 'plan_auto_unknown',
    routingMode: 'automatic',
    steps: [{
      stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Unknown price only'),
      routes: [route('unknown', execUnknown, { priority: 1, eligible: true })]
    }]
  }));
  const unknownView = plans.preview('plan_auto_unknown', 0);
  assert.equal(unknownView.ready, false);
  assert.equal(unknownView.blockers[0].code, 'PLAN_ROUTE_NO_QUALIFIED_CANDIDATE');
  assert.equal(unknownView.routing.steps[0].automaticCandidate, null);
  assert.ok(unknownView.routing.steps[0].candidates[0].automaticIssues.some((issue) => issue.code === 'PLAN_ROUTE_PRICING_UNKNOWN'));
  assert.throws(
    () => plans.requestConfirmation({ planId: 'plan_auto_unknown', revision: 0 }),
    (error) => error.code === 'PLAN_ROUTE_NO_QUALIFIED_CANDIDATE'
  );

  plans.createPlan(planFor({
    planId: 'plan_auto_policy',
    routingMode: 'automatic',
    policy: { selectionMode: 'user_choice', requireFree: true, allowedModels: [] },
    steps: [{
      stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Free policy blocked'),
      routes: [
        route('paid', execPaid, { priority: 1, eligible: true }),
        route('unmarked-free', execFree, { priority: 2, eligible: false })
      ]
    }]
  }));
  const policyView = plans.preview('plan_auto_policy', 0);
  assert.equal(policyView.ready, false);
  assert.equal(policyView.blockers[0].code, 'PLAN_ROUTE_NO_QUALIFIED_CANDIDATE');
  assert.equal(policyView.routing.steps[0].automaticCandidate, null);
  assert.ok(policyView.routing.steps[0].candidates.find((item) => item.routeId === 'paid').issues.some((issue) => issue.code === 'MODEL_POLICY_BLOCKED'));
  assert.ok(policyView.routing.steps[0].candidates.find((item) => item.routeId === 'unmarked-free').automaticIssues.some((issue) => issue.code === 'PLAN_ROUTE_NOT_ELIGIBLE'));
  assert.throws(
    () => plans.requestConfirmation({ planId: 'plan_auto_policy', revision: 0 }),
    (error) => error.code === 'PLAN_ROUTE_NO_QUALIFIED_CANDIDATE'
  );

  plans.createPlan(planFor({
    planId: 'plan_auto_policy_free',
    routingMode: 'automatic',
    policy: { selectionMode: 'user_choice', requireFree: true, allowedModels: [] },
    steps: [{
      stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Free policy allowed'),
      routes: [
        route('paid', execPaid, { priority: 1, eligible: true }),
        route('free', execFree, { priority: 2, eligible: true })
      ]
    }]
  }));
  const policyFreeView = plans.preview('plan_auto_policy_free', 0);
  assert.equal(policyFreeView.ready, true);
  assert.equal(policyFreeView.steps[0].routeId, 'free');
  assert.equal(policyFreeView.steps[0].routeSource, 'automatic');
  assert.equal(policyFreeView.routing.steps[0].automaticCandidate.routeId, 'free');
  assert.equal(taskCount(), 1);

  plans.createPlan(planFor({
    planId: 'plan_auto_noroutes',
    routingMode: 'automatic',
    steps: [{ stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'No candidates') }]
  }));
  const noRoutesView = plans.preview('plan_auto_noroutes', 0);
  assert.equal(noRoutesView.ready, false);
  assert.equal(noRoutesView.blockers[0].code, 'PLAN_ROUTE_NO_CANDIDATES');
  assert.throws(
    () => plans.requestConfirmation({ planId: 'plan_auto_noroutes', revision: 0 }),
    (error) => error.code === 'PLAN_ROUTE_NO_CANDIDATES'
  );
  assert.equal(taskCount(), 1);
});

test('invalid, unavailable, policy-restricted, price-unknown and DSH-unbound candidates fail closed without fallback', async (t) => {
  const env = createRoutingEnv(t);
  const plans = makePlans(env, t);
  const taskCount = () => env.runtime.db.get('SELECT COUNT(*) AS n FROM tasks').n;
  const dshPlanCount = () => env.runtime.db.get('SELECT COUNT(*) AS n FROM plans').n;

  assert.throws(
    () => plans.createPlan(planFor({
      planId: 'plan_bad_mode', routingMode: 'turbo',
      steps: [{ stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Bad mode') }]
    })),
    (error) => error.code === 'PLAN_INVALID'
  );
  assert.throws(
    () => plans.createPlan(planFor({
      planId: 'plan_bad_route_field',
      steps: [{
        stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Bad route field'),
        routes: [route('ok', execFree, { bogus: true })]
      }]
    })),
    (error) => error.code === 'PLAN_INVALID'
  );
  assert.throws(
    () => plans.createPlan(planFor({
      planId: 'plan_bad_selection',
      steps: [{
        stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Bad selection'),
        routes: [route('ok', execFree)], selectedRouteId: 'missing'
      }]
    })),
    (error) => error.code === 'PLAN_INVALID'
  );
  assert.throws(
    () => plans.createPlan(planFor({
      planId: 'plan_duplicate_routes',
      steps: [{
        stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Duplicate routes'),
        routes: [route('same', execFree), route('same', execPaid)]
      }]
    })),
    (error) => error.code === 'PLAN_INVALID'
  );
  const missing = { ...execFree };
  delete missing.modelId;
  assert.throws(
    () => plans.createPlan(planFor({
      planId: 'plan_bad_execution',
      steps: [{
        stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Bad execution'),
        routes: [route('ok', missing)]
      }]
    })),
    (error) => error.code === 'PLAN_INVALID'
  );

  plans.createPlan(planFor({
    planId: 'plan_ghost',
    routingMode: 'manual',
    steps: [{
      stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Ghost selected'),
      routes: [
        route('ok', execFree, { priority: 1 }),
        route('ghost', { ...execFree, executorId: 'missing' }, { priority: 2 })
      ],
      selectedRouteId: 'ghost'
    }]
  }));
  const ghost = plans.preview('plan_ghost', 0);
  assert.equal(ghost.ready, false);
  assert.equal(ghost.blockers[0].code, 'MODEL_UNVERIFIED');

  plans.createPlan(planFor({
    planId: 'plan_disabled',
    routingMode: 'manual',
    steps: [{
      stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Disabled selected'),
      routes: [route('disabled', execDisabled)], selectedRouteId: 'disabled'
    }]
  }));
  const disabled = plans.preview('plan_disabled', 0);
  assert.equal(disabled.ready, false);
  assert.equal(disabled.blockers[0].code, 'EXECUTOR_UNAVAILABLE');

  plans.createPlan(planFor({
    planId: 'plan_route_policy',
    routingMode: 'manual',
    steps: [{
      stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Route policy blocked'),
      routes: [route('paid', execPaid, { executionPolicy: { requireFree: true } })],
      selectedRouteId: 'paid'
    }]
  }));
  const routePolicy = plans.preview('plan_route_policy', 0);
  assert.equal(routePolicy.ready, false);
  assert.equal(routePolicy.blockers[0].code, 'MODEL_POLICY_BLOCKED');

  plans.createPlan(planFor({
    planId: 'plan_unknown_required',
    routingMode: 'manual',
    steps: [{
      stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Known pricing required'),
      routes: [route('unknown', execUnknown, { requirements: { knownPricing: true } })],
      selectedRouteId: 'unknown'
    }]
  }));
  const unknownRequired = plans.preview('plan_unknown_required', 0);
  assert.equal(unknownRequired.ready, false);
  assert.equal(unknownRequired.blockers[0].code, 'PLAN_ROUTE_REQUIREMENTS_UNMET');

  plans.createPlan(planFor({
    planId: 'plan_dsh_unbound',
    routingMode: 'manual',
    steps: [{
      stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'DSH unbound'),
      routes: [route('dsh', execDsh, { priority: 1, eligible: true })],
      selectedRouteId: 'dsh'
    }]
  }));
  const dshUnbound = plans.preview('plan_dsh_unbound', 0);
  assert.equal(dshUnbound.ready, false);
  assert.equal(dshUnbound.blockers[0].code, 'INPUT_REQUIRED');
  assert.ok(dshUnbound.routing.steps[0].candidates[0].issues.some((issue) => issue.code === 'INPUT_REQUIRED'));
  assert.throws(
    () => plans.requestConfirmation({ planId: 'plan_dsh_unbound', revision: 0 }),
    (error) => error.code === 'INPUT_REQUIRED'
  );
  assert.equal(dshPlanCount(), 0);

  plans.createPlan(planFor({
    planId: 'plan_dsh_bound',
    routingMode: 'manual',
    steps: [{
      stepId: 'work',
      dependsOn: [],
      task: taskFor(env.workspace, 'DSH bound', { collaboration: { sessionId: 'session-fixture' } }),
      routes: [route('dsh', execDsh, { priority: 1, eligible: true })],
      selectedRouteId: 'dsh'
    }]
  }));
  const dshBound = plans.preview('plan_dsh_bound', 0);
  assert.equal(dshBound.ready, true);
  assert.equal(dshBound.steps[0].routeId, 'dsh');
  assert.equal(dshBound.steps[0].routeSource, 'manual');
  assert.equal(dshBound.steps[0].model.executorType, 'dsh');
  assert.equal(dshBound.steps[0].model.modelId, 'dsh-model');
  assert.equal(dshPlanCount(), 0);
  assert.equal(taskCount(), 0);

  plans.createPlan(planFor({
    planId: 'plan_auto_invalid_only',
    routingMode: 'automatic',
    steps: [{
      stepId: 'work', dependsOn: [], task: taskFor(env.workspace, 'Invalid automatic only'),
      routes: [route('ghost', { ...execFree, modelId: 'no-such-model' }, { eligible: true })]
    }]
  }));
  const autoInvalid = plans.preview('plan_auto_invalid_only', 0);
  assert.equal(autoInvalid.ready, false);
  assert.equal(autoInvalid.blockers[0].code, 'PLAN_ROUTE_NO_QUALIFIED_CANDIDATE');
  assert.equal(autoInvalid.routing.steps[0].automaticCandidate, null);
  assert.ok(autoInvalid.routing.steps[0].candidates[0].issues.some((issue) => issue.code === 'MODEL_UNVERIFIED'));
  assert.equal(taskCount(), 0);
  assert.equal(dshPlanCount(), 0);
});

test('legacy collaboration_plan_run_steps tables gain nullable route columns without losing rows', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE collaboration_plan_run_steps (
      plan_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      step_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      state TEXT NOT NULL,
      operation_id TEXT,
      dispatched_at TEXT,
      updated_at TEXT NOT NULL,
      error_json TEXT,
      PRIMARY KEY(plan_id, revision, step_id)
    );
  `);
  db.run(
    "INSERT INTO collaboration_plan_run_steps(plan_id, revision, step_id, task_id, state, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    'legacy_plan', 0, 'step_a', 'task_legacy', 'pending', '2026-01-01T00:00:00.000Z'
  );
  const plans = new PlanService({ db, taskService: {}, config: {}, guard: {} });
  t.after(() => plans.close());
  const columns = new Set(db.all('PRAGMA table_info(collaboration_plan_run_steps)').map((row) => row.name));
  assert.equal(columns.has('route_id'), true);
  assert.equal(columns.has('route_source'), true);
  const row = db.get(
    'SELECT step_id, task_id, state, route_id, route_source FROM collaboration_plan_run_steps WHERE plan_id = ? AND revision = 0',
    'legacy_plan'
  );
  assert.equal(row.step_id, 'step_a');
  assert.equal(row.task_id, 'task_legacy');
  assert.equal(row.state, 'pending');
  assert.equal(row.route_id, null);
  assert.equal(row.route_source, null);
  const second = new PlanService({ db, taskService: {}, config: {}, guard: {} });
  t.after(() => second.close());
  assert.equal(db.all('PRAGMA table_info(collaboration_plan_run_steps)').filter((item) => item.name === 'route_id').length, 1);
});
