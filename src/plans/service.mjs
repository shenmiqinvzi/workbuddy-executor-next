import crypto from 'node:crypto';
import { WbxError, assert, assertArray, assertInteger, assertPlainObject, assertString, canonicalJson, isPlainObject, randomId, safeEqual, sha256 } from '../util.mjs';
import { buildContract, contractHash, normalizePolicy, normalizeScopePattern } from '../core/contract.mjs';
import { enforceModelPolicy, resolveSelection } from '../config.mjs';
import { evaluateRouteCandidate, normalizeRoutes, normalizeRoutingMode } from './routing.mjs';

const PLAN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/;
const STEP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const CONFIRMATION_STATUSES = new Set(['issued', 'confirmed', 'consumed', 'revoked', 'expired']);
const TERMINAL_TASK_STATES = new Set(['accepted', 'failed', 'cancelled', 'expired']);
const BLOCKING_TASK_STATES = new Set(['failed', 'cancelled', 'expired', 'unknown']);
const PLAN_STATES = new Set(['active', 'cancelling', 'completed', 'blocked', 'cancelled']);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS collaboration_plan_revisions (
  plan_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  plan_hash TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY(plan_id, revision)
);
CREATE TABLE IF NOT EXISTS collaboration_plan_confirmations (
  confirmation_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  plan_hash TEXT NOT NULL,
  policy_digest TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  confirmation_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('issued','confirmed','consumed','revoked','expired')),
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  confirmed_at TEXT,
  confirmed_by TEXT,
  consumed_at TEXT,
  consumed_by TEXT,
  FOREIGN KEY(plan_id, revision) REFERENCES collaboration_plan_revisions(plan_id, revision) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_collab_confirmations_plan ON collaboration_plan_confirmations(plan_id, revision, status);
CREATE TABLE IF NOT EXISTS collaboration_plan_runs (
  plan_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  plan_hash TEXT NOT NULL,
  confirmation_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active','cancelling','completed','blocked','cancelled')),
  blocker_json TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  PRIMARY KEY(plan_id, revision),
  FOREIGN KEY(plan_id, revision) REFERENCES collaboration_plan_revisions(plan_id, revision) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS collaboration_plan_run_steps (
  plan_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  step_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','dispatched','accepted','blocked','skipped')),
  operation_id TEXT,
  dispatched_at TEXT,
  updated_at TEXT NOT NULL,
  error_json TEXT,
  route_id TEXT,
  route_source TEXT,
  PRIMARY KEY(plan_id, revision, step_id),
  FOREIGN KEY(plan_id, revision) REFERENCES collaboration_plan_runs(plan_id, revision) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS collaboration_plan_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  plan_id TEXT,
  revision INTEGER,
  detail_json TEXT
);
`;

function onlyKeys(value, allowed, name) {
  assertPlainObject(value, name, 'PLAN_INVALID');
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new WbxError('PLAN_INVALID', `${name} contains unsupported field: ${key}`, { status: 400 });
    }
  }
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeId(value, name, { pattern = PLAN_ID_PATTERN, min = 2, max = 128 } = {}) {
  return assertString(value, name, { min, max, pattern });
}

function taskIdFor(planId, revision, stepId) {
  return `task_${sha256(`collaboration-plan:${planId}:${revision}:${stepId}`).slice(0, 20)}`;
}

function childPlanIdFor(planId, revision, stepId) {
  return `cplan_${sha256(`${planId}:${revision}:${stepId}`).slice(0, 32)}`;
}

function operationIdFor(kind, planId, revision, stepId) {
  return `plan-${sha256(`${kind}:${planId}:${revision}:${stepId}`).slice(0, 40)}`;
}

function confirmationDigest({ planId, revision, planHash, policyDigest, confirmationId, expiresAt }) {
  return sha256(canonicalJson({ planId, revision, planHash, policyDigest, confirmationId, expiresAt }));
}

function errorDetails(error) {
  return { code: error?.code ?? 'INTERNAL_ERROR', message: error?.message ?? String(error) };
}

function normalizePlanInput(input, { guard, now, actor }) {
  onlyKeys(input, new Set(['planId', 'revision', 'title', 'description', 'policy', 'routingMode', 'steps']), 'plan');
  const planId = normalizeId(input.planId, 'plan.planId');
  const revision = assertInteger(input.revision, 'plan.revision', { min: 0, max: 1_000_000 });
  const title = assertString(input.title, 'plan.title', { min: 1, max: 120 });
  const description = input.description === undefined ? '' : assertString(input.description, 'plan.description', { min: 0, max: 4000 });
  const policy = normalizePolicy(input.policy);
  const routingMode = normalizeRoutingMode(input.routingMode);
  assertArray(input.steps, 'plan.steps', { max: 64 });
  assert(input.steps.length > 0, 'PLAN_INVALID', 'plan.steps must contain at least one step');
  const steps = input.steps.map((step, index) => {
    const prefix = `plan.steps[${index}]`;
    onlyKeys(step, new Set(['stepId', 'dependsOn', 'task', 'routes', 'selectedRouteId']), prefix);
    const stepId = normalizeId(step.stepId, `${prefix}.stepId`, { pattern: STEP_ID_PATTERN, min: 1, max: 64 });
    const dependsOnRaw = step.dependsOn === undefined ? [] : step.dependsOn;
    assertArray(dependsOnRaw, `${prefix}.dependsOn`, { max: 64 });
    const dependsOn = [...new Set(dependsOnRaw.map((item, j) => normalizeId(item, `${prefix}.dependsOn[${j}]`, { pattern: STEP_ID_PATTERN, min: 1, max: 64 })))].sort();
    const task = step.task;
    if (!isPlainObject(task)) throw new WbxError('PLAN_INVALID', `${prefix}.task must be an object`, { status: 400 });
    onlyKeys(task, new Set(['title', 'objective', 'workspace', 'scope', 'checks', 'timeoutSeconds', 'maxAttempts', 'execution', 'collaboration', 'metadata']), `${prefix}.task`);
    for (const forbidden of ['taskId', 'createdAt', 'policy']) {
      if (Object.prototype.hasOwnProperty.call(task, forbidden)) {
        throw new WbxError('PLAN_INVALID', `${prefix}.task.${forbidden} is controlled by the plan and cannot be set`, { status: 400 });
      }
    }
    if (task.collaboration !== undefined && task.collaboration !== null) {
      onlyKeys(task.collaboration, new Set(['sessionId', 'hostId']), `${prefix}.task.collaboration`);
      for (const forbidden of ['planId', 'expectedPlanRevision']) {
        if (Object.prototype.hasOwnProperty.call(task.collaboration, forbidden)) {
          throw new WbxError('PLAN_INVALID', `${prefix}.task.collaboration.${forbidden} is controlled by the plan`, { status: 400 });
        }
      }
    }
    const normalizedTask = cloneJson(task);
    normalizedTask.title = assertString(normalizedTask.title, `${prefix}.task.title`, { min: 1, max: 120 });
    normalizedTask.objective = assertString(normalizedTask.objective, `${prefix}.task.objective`, { min: 1, max: 100000 });
    assertString(normalizedTask.workspace, `${prefix}.task.workspace`, { min: 1, max: 1024 });
    normalizedTask.workspace = guard.resolveWorkspace(normalizedTask.workspace);
    assertArray(normalizedTask.scope, `${prefix}.task.scope`, { max: 200 });
    assert(normalizedTask.scope.length > 0, 'PLAN_INVALID', `${prefix}.task.scope must contain at least one entry`);
    normalizedTask.scope = [...new Set(normalizedTask.scope.map((item, j) => normalizeScopePattern(item, `${prefix}.task.scope[${j}]`)))].sort();
    if (normalizedTask.checks !== undefined) assertArray(normalizedTask.checks, `${prefix}.task.checks`, { max: 32 });
    const routes = step.routes === undefined ? undefined : normalizeRoutes(step.routes, `${prefix}.routes`);
    let selectedRouteId;
    if (step.selectedRouteId !== undefined) {
      if (!routes || !routes.some((route) => route.routeId === step.selectedRouteId)) {
        throw new WbxError('PLAN_INVALID', `${prefix}.selectedRouteId must reference one of the step routes`, { status: 400 });
      }
      selectedRouteId = assertString(step.selectedRouteId, `${prefix}.selectedRouteId`, { min: 1, max: 64, pattern: STEP_ID_PATTERN });
    }
    const normalizedStep = { stepId, dependsOn, task: normalizedTask };
    if (routes !== undefined) normalizedStep.routes = routes;
    if (selectedRouteId !== undefined) normalizedStep.selectedRouteId = selectedRouteId;
    return normalizedStep;
  });
  const ids = new Set();
  for (const step of steps) {
    assert(!ids.has(step.stepId), 'PLAN_INVALID', `Duplicate stepId: ${step.stepId}`);
    ids.add(step.stepId);
  }
  for (const step of steps) {
    assert(!step.dependsOn.includes(step.stepId), 'PLAN_INVALID', `Step ${step.stepId} cannot depend on itself`);
    for (const dependency of step.dependsOn) {
      assert(ids.has(dependency), 'PLAN_INVALID', `Step ${step.stepId} depends on unknown step ${dependency}`);
    }
  }
  // Topological validation through Kahn's algorithm. It also produces a stable execution order.
  const indegree = new Map(steps.map((step) => [step.stepId, step.dependsOn.length]));
  const dependents = new Map(steps.map((step) => [step.stepId, []]));
  for (const step of steps) for (const dependency of step.dependsOn) dependents.get(dependency).push(step.stepId);
  const queue = steps.filter((step) => indegree.get(step.stepId) === 0).map((step) => step.stepId);
  const ordered = [];
  while (queue.length) {
    queue.sort();
    const current = queue.shift();
    ordered.push(current);
    for (const next of dependents.get(current)) {
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  assert(ordered.length === steps.length, 'PLAN_INVALID', 'plan.steps contains a dependency cycle');
  const byId = new Map(steps.map((step) => [step.stepId, step]));
  const content = {
    schemaVersion: 1,
    planId,
    revision,
    title,
    description,
    policy,
    ...(routingMode === undefined ? {} : { routingMode }),
    steps: ordered.map((id) => byId.get(id))
  };
  const hash = sha256(canonicalJson(content));
  return {
    content,
    planHash: hash,
    createdAt: now,
    createdBy: actor,
    policyDigest: sha256(canonicalJson(policy))
  };
}

export class PlanService {
  constructor({ db, taskService, config = taskService?.config, guard = taskService?.guard, logger = null, now = () => new Date() } = {}) {
    if (!db) throw new Error('PlanService requires a database');
    if (!taskService) throw new Error('PlanService requires a TaskService');
    if (!config) throw new Error('PlanService requires the runtime config');
    if (!guard) throw new Error('PlanService requires the WorkspaceGuard');
    this.db = db;
    this.taskService = taskService;
    this.config = config;
    this.guard = guard;
    this.logger = logger;
    this.now = now;
    this.timer = null;
    this.db.exec(SCHEMA);
    this._migrateRunStepRoutingColumns();
  }

  _migrateRunStepRoutingColumns() {
    const columns = new Set(this.db.all('PRAGMA table_info(collaboration_plan_run_steps)').map((row) => row.name));
    if (!columns.has('route_id')) {
      this.db.run('ALTER TABLE collaboration_plan_run_steps ADD COLUMN route_id TEXT');
    }
    if (!columns.has('route_source')) {
      this.db.run('ALTER TABLE collaboration_plan_run_steps ADD COLUMN route_source TEXT');
    }
  }

  _nowIso() {
    return this.now().toISOString();
  }

  _nowMs() {
    return this.now().getTime();
  }

  _audit(actor, action, planId, revision, detail = null) {
    this.db.run(
      'INSERT INTO collaboration_plan_audit(ts, actor, action, plan_id, revision, detail_json) VALUES (?, ?, ?, ?, ?, ?)',
      this._nowIso(), actor, action, planId ?? null, revision ?? null, detail === null ? null : canonicalJson(detail)
    );
  }

  _loadPlan(planId, revision, { actor = 'system' } = {}) {
    normalizeId(planId, 'planId');
    assertInteger(revision, 'revision', { min: 0, max: 1_000_000 });
    const row = this.db.get('SELECT * FROM collaboration_plan_revisions WHERE plan_id = ? AND revision = ?', planId, revision);
    if (!row) throw new WbxError('PLAN_NOT_FOUND', `Plan not found: ${planId}@${revision}`, { status: 404 });
    let content;
    try {
      content = JSON.parse(row.plan_json);
    } catch {
      throw new WbxError('PLAN_INTEGRITY_FAILURE', `Stored plan ${planId}@${revision} is not valid JSON`, { status: 500 });
    }
    if (sha256(canonicalJson(content)) !== row.plan_hash) {
      throw new WbxError('PLAN_INTEGRITY_FAILURE', `Stored plan ${planId}@${revision} does not match its recorded hash`, { status: 500 });
    }
    return { row, content, planHash: row.plan_hash };
  }

  _run(planId, revision) {
    return this.db.get('SELECT * FROM collaboration_plan_runs WHERE plan_id = ? AND revision = ?', planId, revision);
  }

  _runSteps(planId, revision) {
    return this.db.all('SELECT * FROM collaboration_plan_run_steps WHERE plan_id = ? AND revision = ?', planId, revision);
  }

  _stepRowsById(planId, revision) {
    return new Map(this._runSteps(planId, revision).map((row) => [row.step_id, row]));
  }

  _effectiveRoutingMode(plan) {
    return plan.content.routingMode ?? 'manual';
  }

  _routeReason(candidate, recommended) {
    if (!candidate.qualifiedForManual) {
      return `Not qualified: ${candidate.issues[0]?.message ?? 'route constraints are not satisfied'}`;
    }
    const notes = [];
    if (recommended && recommended.routeId === candidate.routeId) {
      notes.push(`Recommended: highest-priority qualified route (priority ${candidate.priority})`);
    } else if (recommended) {
      notes.push(`Qualified alternative ranked below ${recommended.routeId} (priority ${candidate.priority})`);
    } else {
      notes.push(`Qualified route (priority ${candidate.priority})`);
    }
    if (candidate.qualifiedForAutomatic) {
      notes.push('eligible for automatic routing');
    } else {
      if (!candidate.eligible) notes.push('not marked eligible for automatic routing');
      if (!candidate.pricingKnown) notes.push('pricing unknown, so automatic routing fails closed');
    }
    return notes.join('; ');
  }

  _routingEvaluation(plan, step) {
    const mode = this._effectiveRoutingMode(plan);
    const candidates = (step.routes ?? []).map((route) => evaluateRouteCandidate({
      route,
      task: step.task,
      planPolicy: plan.content.policy,
      config: this.config
    }));
    const recommended = candidates.find((candidate) => candidate.qualifiedForManual) ?? null;
    if (recommended) recommended.recommended = true;
    const automaticCandidate = candidates.find((candidate) => candidate.qualifiedForAutomatic) ?? null;
    for (const candidate of candidates) candidate.reason = this._routeReason(candidate, recommended);
    return { mode, candidates, recommended, automaticCandidate };
  }

  _routeDecision(plan, step, routing = {}) {
    const mode = this._effectiveRoutingMode(plan);
    const evaluation = this._routingEvaluation(plan, step);
    const routesById = new Map((step.routes ?? []).map((route) => [route.routeId, route]));
    const candidatesById = new Map(evaluation.candidates.map((candidate) => [candidate.routeId, candidate]));
    const routeSelections = routing.routeSelections ?? {};
    const runtimeRouteId = Object.prototype.hasOwnProperty.call(routeSelections, step.stepId)
      ? routeSelections[step.stepId]
      : null;

    const sourceForExplicit = (routeId) => (
      mode === 'recommended' && evaluation.recommended?.routeId === routeId ? 'accepted' : 'manual'
    );
    const choose = (routeId, source) => {
      const route = routesById.get(routeId);
      const candidate = candidatesById.get(routeId);
      if (!route || !candidate) {
        return {
          mode,
          routeId,
          source,
          execution: null,
          route: null,
          candidate: null,
          blocker: { code: 'PLAN_ROUTE_UNKNOWN', message: `Step ${step.stepId} references unknown route ${routeId}` }
        };
      }
      const qualified = source === 'automatic' ? candidate.qualifiedForAutomatic : candidate.qualifiedForManual;
      if (!qualified) {
        const issue = (source === 'automatic' ? candidate.automaticIssues[0] : candidate.issues[0])
          ?? { code: 'PLAN_ROUTE_NO_QUALIFIED_CANDIDATE', message: `Route ${routeId} is not qualified for ${source} routing` };
        return {
          mode,
          routeId,
          source,
          execution: null,
          route,
          candidate,
          blocker: {
            code: issue.code,
            message: issue.message,
            details: {
              stepId: step.stepId,
              routeId,
              source,
              issues: source === 'automatic' ? candidate.automaticIssues : candidate.issues
            }
          }
        };
      }
      return {
        mode,
        routeId,
        source,
        execution: cloneJson(route.execution),
        route,
        candidate,
        blocker: null
      };
    };
    const defaultDecision = () => ({
      mode,
      routeId: null,
      source: 'manual',
      execution: step.task.execution,
      route: null,
      candidate: null,
      blocker: null
    });

    if (runtimeRouteId !== null && runtimeRouteId !== undefined) {
      const source = sourceForExplicit(runtimeRouteId);
      return choose(runtimeRouteId, source);
    }
    if (step.selectedRouteId !== undefined) {
      const source = sourceForExplicit(step.selectedRouteId);
      return choose(step.selectedRouteId, source);
    }
    if (mode === 'recommended' && routing.applyRecommendations === true) {
      if (!(step.routes?.length)) return defaultDecision();
      if (!evaluation.recommended) {
        return {
          mode,
          routeId: null,
          source: null,
          execution: null,
          route: null,
          candidate: null,
          blocker: {
            code: 'PLAN_ROUTE_NO_QUALIFIED_CANDIDATE',
            message: `Step ${step.stepId} has no qualified candidate to apply as a recommendation`,
            details: {
              stepId: step.stepId,
              candidates: evaluation.candidates.map((candidate) => ({
                routeId: candidate.routeId,
                issues: candidate.issues
              }))
            }
          }
        };
      }
      return choose(evaluation.recommended.routeId, 'recommended');
    }
    if (mode === 'automatic') {
      if (!(step.routes?.length)) {
        return {
          mode,
          routeId: null,
          source: null,
          execution: null,
          route: null,
          candidate: null,
          blocker: {
            code: 'PLAN_ROUTE_NO_CANDIDATES',
            message: `Automatic routing for step ${step.stepId} requires at least one declared candidate route`,
            details: { stepId: step.stepId }
          }
        };
      }
      if (!evaluation.automaticCandidate) {
        return {
          mode,
          routeId: null,
          source: null,
          execution: null,
          route: null,
          candidate: null,
          blocker: {
            code: 'PLAN_ROUTE_NO_QUALIFIED_CANDIDATE',
            message: `Automatic routing for step ${step.stepId} has no eligible candidate that satisfies all policy, pricing and binding constraints`,
            details: {
              stepId: step.stepId,
              candidates: evaluation.candidates.map((candidate) => ({
                routeId: candidate.routeId,
                eligible: candidate.eligible,
                pricingKnown: candidate.pricingKnown,
                automaticIssues: candidate.automaticIssues
              }))
            }
          }
        };
      }
      return choose(evaluation.automaticCandidate.routeId, 'automatic');
    }
    return defaultDecision();
  }

  _decisionFromRecordedRow(plan, step, row) {
    if (!row || row.route_source === null || row.route_source === undefined) {
      return this._routeDecision(plan, step, {});
    }
    const mode = this._effectiveRoutingMode(plan);
    if (row.route_id === null || row.route_id === undefined) {
      if (row.route_source !== 'manual') {
        return {
          mode,
          routeId: null,
          source: row.route_source,
          execution: null,
          route: null,
          candidate: null,
          blocker: { code: 'PLAN_INTEGRITY_FAILURE', message: `Step ${step.stepId} has a route source without a routeId` }
        };
      }
      return {
        mode,
        routeId: null,
        source: 'manual',
        execution: step.task.execution,
        route: null,
        candidate: null,
        blocker: null
      };
    }
    const evaluation = this._routingEvaluation(plan, step);
    const route = (step.routes ?? []).find((item) => item.routeId === row.route_id);
    const candidate = evaluation.candidates.find((item) => item.routeId === row.route_id);
    if (!route || !candidate) {
      return {
        mode,
        routeId: row.route_id,
        source: row.route_source,
        execution: null,
        route: null,
        candidate: null,
        blocker: { code: 'PLAN_INTEGRITY_FAILURE', message: `Step ${step.stepId} recorded unknown route ${row.route_id}` }
      };
    }
    const qualified = row.route_source === 'automatic'
      ? candidate.qualifiedForAutomatic
      : candidate.qualifiedForManual;
    if (!qualified) {
      const issue = (row.route_source === 'automatic' ? candidate.automaticIssues[0] : candidate.issues[0])
        ?? { code: 'PLAN_ROUTE_NO_QUALIFIED_CANDIDATE', message: `Route ${row.route_id} is no longer qualified` };
      return {
        mode,
        routeId: row.route_id,
        source: row.route_source,
        execution: null,
        route,
        candidate,
        blocker: {
          code: issue.code,
          message: issue.message,
          details: {
            stepId: step.stepId,
            routeId: row.route_id,
            source: row.route_source,
            issues: row.route_source === 'automatic' ? candidate.automaticIssues : candidate.issues
          }
        }
      };
    }
    return {
      mode,
      routeId: row.route_id,
      source: row.route_source,
      execution: cloneJson(route.execution),
      route,
      candidate,
      blocker: null
    };
  }

  _routeProposalView(plan) {
    const mode = this._effectiveRoutingMode(plan);
    const steps = plan.content.steps.map((step) => {
      const evaluation = this._routingEvaluation(plan, step);
      return {
        stepId: step.stepId,
        explicitRouteId: step.selectedRouteId ?? null,
        recommendation: evaluation.recommended ? {
          routeId: evaluation.recommended.routeId,
          priority: evaluation.recommended.priority,
          execution: cloneJson(evaluation.recommended.execution),
          model: cloneJson(evaluation.recommended.model),
          reason: evaluation.recommended.reason,
          eligibleForAutomatic: evaluation.recommended.qualifiedForAutomatic
        } : null,
        automaticCandidate: evaluation.automaticCandidate ? {
          routeId: evaluation.automaticCandidate.routeId,
          priority: evaluation.automaticCandidate.priority,
          execution: cloneJson(evaluation.automaticCandidate.execution),
          model: cloneJson(evaluation.automaticCandidate.model),
          reason: evaluation.automaticCandidate.reason
        } : null,
        candidates: evaluation.candidates.map((candidate) => cloneJson(candidate))
      };
    });
    return {
      planId: plan.content.planId,
      revision: plan.content.revision,
      routingMode: mode,
      steps
    };
  }

  routeProposals(planId, revision) {
    const plan = this._loadPlan(planId, revision);
    return this._routeProposalView(plan);
  }

  _normalizeStartRoutingOptions(plan, { routeSelections, applyRecommendations } = {}) {
    const hasRouteSelections = routeSelections !== undefined;
    const hasApplyRecommendations = applyRecommendations !== undefined;
    const normalized = {
      routeSelections: {},
      applyRecommendations: false,
      hasRoutingRequest: hasRouteSelections || hasApplyRecommendations
    };
    if (hasRouteSelections) {
      if (!isPlainObject(routeSelections)) {
        throw new WbxError('PLAN_INVALID', 'routeSelections must be an object mapping stepId to routeId', { status: 400 });
      }
      const stepById = new Map(plan.content.steps.map((step) => [step.stepId, step]));
      for (const [stepId, routeId] of Object.entries(routeSelections)) {
        const step = stepById.get(stepId);
        if (!step) throw new WbxError('PLAN_INVALID', `routeSelections references unknown step: ${stepId}`, { status: 400 });
        if (!(step.routes ?? []).some((route) => route.routeId === routeId)) {
          throw new WbxError('PLAN_INVALID', `routeSelections for step ${stepId} references unknown route: ${routeId}`, { status: 400 });
        }
        normalized.routeSelections[stepId] = routeId;
      }
    }
    if (hasApplyRecommendations) {
      if (typeof applyRecommendations !== 'boolean') {
        throw new WbxError('PLAN_INVALID', 'applyRecommendations must be a boolean', { status: 400 });
      }
      if (applyRecommendations && this._effectiveRoutingMode(plan) !== 'recommended') {
        throw new WbxError('PLAN_INVALID', 'applyRecommendations=true requires plan.routingMode=recommended', { status: 400 });
      }
      normalized.applyRecommendations = applyRecommendations;
    }
    return normalized;
  }

  _assertReplayRoutingMatches(plan, routingOptions) {
    if (!routingOptions.hasRoutingRequest) return;
    const rows = this._stepRowsById(plan.content.planId, plan.content.revision);
    for (const [stepId, routeId] of Object.entries(routingOptions.routeSelections)) {
      const row = rows.get(stepId);
      if (!row || (row.route_id ?? null) !== routeId) {
        throw new WbxError('PLAN_START_CONFLICT', `Replayed start route selection for step ${stepId} does not match the already-started run`, { status: 409 });
      }
    }
    if (routingOptions.applyRecommendations) {
      for (const step of plan.content.steps) {
        if (!(step.routes?.length) || step.selectedRouteId !== undefined) continue;
        if (routingOptions.routeSelections[step.stepId] !== undefined) continue;
        const row = rows.get(step.stepId);
        if (!row || row.route_source !== 'recommended') {
          throw new WbxError('PLAN_START_CONFLICT', `Replayed applyRecommendations request does not match the already-started step ${step.stepId}`, { status: 409 });
        }
      }
    }
  }

  _materializeStep(plan, step, { preview = false, routing = undefined, recorded = null } = {}) {
    const decision = recorded
      ? this._decisionFromRecordedRow(plan, step, recorded)
      : this._routeDecision(plan, step, routing ?? {});
    if (decision.blocker) {
      throw new WbxError(decision.blocker.code, decision.blocker.message, {
        status: decision.blocker.status ?? 409,
        details: decision.blocker.details ?? null
      });
    }
    const execution = decision.execution;
    const executorConfig = execution ? this.config.executors?.[execution.executorId] : undefined;
    const isDsh = executorConfig?.type === 'dsh';
    const taskId = taskIdFor(plan.content.planId, plan.content.revision, step.stepId);
    const childPlanId = childPlanIdFor(plan.content.planId, plan.content.revision, step.stepId);
    const collaboration = { ...(step.task.collaboration ?? {}) };
    if (isDsh) {
      if (!collaboration.sessionId) {
        throw new WbxError('INPUT_REQUIRED', `DSH step ${step.stepId} requires task.collaboration.sessionId`, { status: 428 });
      }
      collaboration.planId = childPlanId;
      collaboration.expectedPlanRevision = 1;
    }
    const input = {
      ...cloneJson(step.task),
      execution: execution === undefined ? undefined : cloneJson(execution),
      taskId,
      createdAt: plan.content.createdAt ?? plan.row.created_at,
      policy: cloneJson(plan.content.policy),
      collaboration
    };
    const workspacePath = this.guard.resolveWorkspace(input.workspace);
    const contract = buildContract(input, { now: plan.row.created_at, workspacePath });
    const { executor, model } = resolveSelection(this.config, contract.execution);
    enforceModelPolicy(contract.execution, model, contract.policy);
    if (decision.route?.executionPolicy) {
      enforceModelPolicy(contract.execution, model, {
        selectionMode: 'user_choice',
        requireFree: decision.route.executionPolicy.requireFree === true,
        allowedModels: decision.route.executionPolicy.allowedModels ?? []
      });
    }
    if (decision.routeId !== null && decision.candidate) {
      const qualified = decision.source === 'automatic'
        ? decision.candidate.qualifiedForAutomatic
        : decision.candidate.qualifiedForManual;
      if (!qualified) {
        const issue = (decision.source === 'automatic' ? decision.candidate.automaticIssues[0] : decision.candidate.issues[0])
          ?? { code: 'PLAN_ROUTE_NO_QUALIFIED_CANDIDATE', message: `Route ${decision.routeId} is not qualified` };
        throw new WbxError(issue.code, issue.message, { status: 409 });
      }
    }
    if (executor.type === 'dsh' && (!contract.collaboration?.planId || !contract.collaboration?.sessionId)) {
      throw new WbxError('INPUT_REQUIRED', `DSH step ${step.stepId} requires a bound session and a one-time plan`, { status: 428 });
    }
    const materialized = {
      stepId: step.stepId,
      dependsOn: step.dependsOn,
      taskId,
      contract,
      contractHash: contractHash(contract),
      operationId: operationIdFor('create', plan.content.planId, plan.content.revision, step.stepId),
      childPlanId: isDsh ? childPlanId : null,
      executorType: executor.type,
      model,
      routeId: decision.routeId,
      routeSource: decision.source,
      routingMode: decision.mode,
      input
    };
    if (preview) {
      const existing = this.db.get('SELECT id, contract_hash FROM tasks WHERE id = ?', taskId);
      if (existing && existing.contract_hash !== materialized.contractHash) {
        throw new WbxError('TASK_CONFLICT', `Step ${step.stepId} would collide with an existing task ${taskId}`, { status: 409 });
      }
      if (isDsh) {
        const authPlan = this.db.get('SELECT task_id FROM plans WHERE plan_id = ? AND revision = 1', childPlanId);
        if (authPlan?.task_id && authPlan.task_id !== taskId) {
          throw new WbxError('PLAN_CONFLICT', `DSH authorization plan ${childPlanId} is already bound to another task`, { status: 409 });
        }
      }
    }
    return materialized;
  }

  _describeStep(plan, step, runRows = null, routing = undefined) {
    const taskId = taskIdFor(plan.content.planId, plan.content.revision, step.stepId);
    const row = runRows?.get(step.stepId);
    const base = {
      stepId: step.stepId,
      dependsOn: step.dependsOn,
      taskId,
      title: step.task.title,
      execution: step.task.execution ?? null,
      routingMode: this._effectiveRoutingMode(plan),
      routeId: row?.route_id ?? null,
      routeSource: row?.route_source ?? null,
      model: null,
      blocker: null
    };
    try {
      const recorded = row && row.route_source !== null && row.route_source !== undefined
        ? { route_id: row.route_id ?? null, route_source: row.route_source }
        : null;
      const materialized = this._materializeStep(plan, step, {
        preview: true,
        routing: routing ?? {},
        recorded
      });
      const pricing = materialized.model?.pricing ?? null;
      base.execution = materialized.contract.execution;
      base.routeId = materialized.routeId;
      base.routeSource = materialized.routeSource;
      base.model = {
        executorId: materialized.contract.execution.executorId,
        executorType: materialized.executorType,
        connectionId: materialized.contract.execution.connectionId,
        providerId: materialized.contract.execution.providerId,
        modelId: materialized.contract.execution.modelId,
        reasoningEffort: materialized.contract.execution.reasoningEffort,
        free: materialized.model?.free === true,
        pricingKnown: pricing?.known === true,
        pricing: pricing ?? null
      };
    } catch (error) {
      base.blocker = errorDetails(error);
    }
    base.state = row?.state ?? 'pending';
    base.taskState = null;
    if (row?.task_id) base.taskId = row.task_id;
    if (row && row.task_id && row.state !== 'pending' && row.state !== 'skipped') {
      try {
        base.taskState = this.taskService.getTaskView(row.task_id).state;
      } catch (error) {
        base.taskState = 'integrity_error';
        base.blocker = base.blocker ?? errorDetails(error);
      }
    }
    return base;
  }

  _preview(plan, routing = {}) {
    const run = this._run(plan.content.planId, plan.content.revision);
    const rows = run ? this._stepRowsById(plan.content.planId, plan.content.revision) : null;
    const blockers = [];
    const steps = plan.content.steps.map((step) => {
      const description = this._describeStep(plan, step, rows, routing);
      if (description.blocker) blockers.push({ stepId: step.stepId, ...description.blocker });
      return description;
    });
    if (run?.state === 'blocked' && run.blocker_json) {
      try {
        blockers.push({ stepId: null, ...JSON.parse(run.blocker_json) });
      } catch {
        blockers.push({ stepId: null, code: 'PLAN_BLOCKED', message: 'Plan is blocked' });
      }
    }
    return {
      planId: plan.content.planId,
      revision: plan.content.revision,
      title: plan.content.title,
      description: plan.content.description,
      createdAt: plan.row.created_at,
      planHash: plan.planHash,
      policy: plan.content.policy,
      routingMode: this._effectiveRoutingMode(plan),
      routing: this._routeProposalView(plan),
      state: run?.state ?? 'draft',
      ready: blockers.length === 0 && (!run || run.state === 'draft'),
      blockers,
      steps
    };
  }

  _hasNewerRevision(planId, revision) {
    return Boolean(this.db.get('SELECT 1 AS present FROM collaboration_plan_revisions WHERE plan_id = ? AND revision > ? LIMIT 1', planId, revision));
  }

  _assertNotSuperseded(plan) {
    if (this._hasNewerRevision(plan.content.planId, plan.content.revision)) {
      throw new WbxError('PLAN_REVISION_SUPERSEDED', `Plan ${plan.content.planId}@${plan.content.revision} was superseded by a newer revision`, { status: 409 });
    }
  }

  _supersedeRevisions(planId, newRevision, actor) {
    const now = this._nowIso();
    const confirmations = this.db.all(
      "SELECT confirmation_id, revision FROM collaboration_plan_confirmations WHERE plan_id = ? AND revision < ? AND status IN ('issued','confirmed')",
      planId, newRevision
    );
    for (const confirmation of confirmations) {
      this.db.run("UPDATE collaboration_plan_confirmations SET status = 'revoked' WHERE confirmation_id = ? AND status IN ('issued','confirmed')", confirmation.confirmation_id);
    }
    const oldRevisions = this.db.all('SELECT plan_id, revision, plan_hash FROM collaboration_plan_revisions WHERE plan_id = ? AND revision < ? ORDER BY revision ASC', planId, newRevision);
    let supersededDrafts = 0;
    for (const old of oldRevisions) {
      if (this._run(planId, old.revision)) continue;
      const blocker = { code: 'PLAN_REVISION_SUPERSEDED', message: `Plan revision ${old.revision} was superseded by revision ${newRevision}` };
      this.db.run(
        "INSERT INTO collaboration_plan_runs(plan_id, revision, plan_hash, confirmation_id, state, blocker_json, started_at, updated_at, completed_at) VALUES (?, ?, ?, ?, 'cancelled', ?, ?, ?, ?)",
        planId, old.revision, old.plan_hash, `superseded:${sha256(`${planId}:${old.revision}:${newRevision}`).slice(0, 32)}`, canonicalJson(blocker), now, now, now
      );
      const oldContent = JSON.parse(this.db.get('SELECT plan_json FROM collaboration_plan_revisions WHERE plan_id = ? AND revision = ?', planId, old.revision).plan_json);
      for (const step of oldContent.steps) {
        this.db.run(
          "INSERT INTO collaboration_plan_run_steps(plan_id, revision, step_id, task_id, state, operation_id, dispatched_at, updated_at, error_json) VALUES (?, ?, ?, ?, 'skipped', NULL, NULL, ?, ?)",
          planId, old.revision, step.stepId, taskIdFor(planId, old.revision, step.stepId), now, canonicalJson(blocker)
        );
      }
      supersededDrafts += 1;
    }
    if (confirmations.length > 0 || supersededDrafts > 0) {
      this._audit(actor, 'plan.revision_superseded', planId, newRevision, {
        revokedConfirmations: confirmations.map((row) => row.confirmation_id),
        supersededDrafts
      });
    }
  }

  createPlan(input, { actor = 'user' } = {}) {
    assertString(actor, 'actor', { min: 1, max: 128 });
    const normalized = normalizePlanInput(input, { guard: this.guard, now: this._nowIso(), actor });
    return this.db.transaction(() => {
      const existing = this.db.get('SELECT * FROM collaboration_plan_revisions WHERE plan_id = ? AND revision = ?', normalized.content.planId, normalized.content.revision);
      if (existing) {
        if (existing.plan_hash !== normalized.planHash) {
          throw new WbxError('PLAN_REVISION_CONFLICT', `Plan ${normalized.content.planId}@${normalized.content.revision} already exists with different content`, { status: 409 });
        }
        return { created: false, plan: this._planView({ row: existing, content: JSON.parse(existing.plan_json), planHash: existing.plan_hash }) };
      }
      const { planId, revision } = normalized.content;
      if (revision > 0) {
        const previous = this.db.get('SELECT 1 AS present FROM collaboration_plan_revisions WHERE plan_id = ? AND revision = ?', planId, revision - 1);
        if (!previous) {
          throw new WbxError('PLAN_REVISION_CONFLICT', `Plan revision ${revision} requires revision ${revision - 1} to exist first`, { status: 409 });
        }
      }
      const liveOlderRun = this.db.get(
        "SELECT revision, state FROM collaboration_plan_runs WHERE plan_id = ? AND revision < ? AND state IN ('active','cancelling') ORDER BY revision DESC LIMIT 1",
        planId, revision
      );
      if (liveOlderRun) {
        throw new WbxError('PLAN_RUN_ACTIVE', `Cannot register revision ${revision} while revision ${liveOlderRun.revision} is ${liveOlderRun.state}`, { status: 409 });
      }
      this.db.run(
        'INSERT INTO collaboration_plan_revisions(plan_id, revision, plan_hash, plan_json, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)',
        planId, revision, normalized.planHash, canonicalJson(normalized.content), normalized.createdAt, normalized.createdBy
      );
      this._supersedeRevisions(planId, revision, actor);
      this._audit(actor, 'plan.registered', planId, revision, { planHash: normalized.planHash });
      const row = this.db.get('SELECT * FROM collaboration_plan_revisions WHERE plan_id = ? AND revision = ?', planId, revision);
      return { created: true, plan: this._planView({ row, content: normalized.content, planHash: normalized.planHash }) };
    });
  }

  _planView(plan) {
    return {
      ...this._preview(plan),
      policyDigest: sha256(canonicalJson(plan.content.policy))
    };
  }

  preview(planId, revision) {
    const plan = this._loadPlan(planId, revision);
    return this._planView(plan);
  }

  listPlans() {
    const rows = this.db.all('SELECT * FROM collaboration_plan_revisions ORDER BY plan_id ASC, revision DESC');
    return rows.map((row) => {
      const content = JSON.parse(row.plan_json);
      const run = this._run(row.plan_id, row.revision);
      return {
        planId: row.plan_id,
        revision: row.revision,
        title: content.title,
        planHash: row.plan_hash,
        routingMode: content.routingMode ?? 'manual',
        state: run?.state ?? 'draft',
        stepCount: content.steps.length,
        createdAt: row.created_at,
        createdBy: row.created_by
      };
    });
  }

  requestConfirmation({ planId, revision, ttlSeconds = 300, actor = 'user' } = {}) {
    assertString(actor, 'actor', { min: 1, max: 128 });
    assertInteger(ttlSeconds, 'ttlSeconds', { min: 30, max: 3600 });
    const plan = this._loadPlan(planId, revision);
    this._assertNotSuperseded(plan);
    const preview = this._preview(plan);
    if (preview.blockers.length > 0) {
      throw new WbxError(preview.blockers[0].code ?? 'PLAN_POLICY_BLOCKED', `Plan cannot be confirmed: ${preview.blockers[0].message}`, {
        status: 409,
        details: { blockers: preview.blockers }
      });
    }
    if (preview.state !== 'draft') {
      throw new WbxError('PLAN_ALREADY_STARTED', `Plan ${planId}@${revision} is not a draft`, { status: 409 });
    }
    const issuedAt = this._nowIso();
    const expiresAt = new Date(this._nowMs() + ttlSeconds * 1000).toISOString();
    const confirmationId = randomId('confirm');
    const secret = crypto.randomBytes(32).toString('base64url');
    const secretHash = sha256(secret);
    const policyDigest = sha256(canonicalJson(plan.content.policy));
    const digest = confirmationDigest({ planId, revision, planHash: plan.planHash, policyDigest, confirmationId, expiresAt });
    return this.db.transaction(() => {
      this.db.run(
        "UPDATE collaboration_plan_confirmations SET status = 'revoked' WHERE plan_id = ? AND revision = ? AND status IN ('issued','confirmed')",
        planId, revision
      );
      this.db.run(
        `INSERT INTO collaboration_plan_confirmations(confirmation_id, plan_id, revision, plan_hash, policy_digest, secret_hash, confirmation_digest, status, issued_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'issued', ?, ?)`,
        confirmationId, planId, revision, plan.planHash, policyDigest, secretHash, digest, issuedAt, expiresAt
      );
      this._audit(actor, 'plan.confirmation_requested', planId, revision, { confirmationId, expiresAt, policyDigest });
      return {
        confirmationId,
        secret,
        planId,
        revision,
        planHash: plan.planHash,
        policyDigest,
        digest,
        issuedAt,
        expiresAt,
        warning: 'The single-use secret is shown once. Store it locally and pass it only to the local confirmation endpoint.'
      };
    });
  }

  _confirmation(confirmationId) {
    normalizeId(confirmationId, 'confirmationId', { pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]{2,95}$/, min: 3, max: 96 });
    const row = this.db.get('SELECT * FROM collaboration_plan_confirmations WHERE confirmation_id = ?', confirmationId);
    if (!row) throw new WbxError('CONFIRMATION_NOT_FOUND', `Confirmation not found: ${confirmationId}`, { status: 404 });
    return row;
  }

  _verifyConfirmation(row, { planId, revision, secret, allowedStatuses, nowIso, nowMs }) {
    if (row.plan_id !== planId || row.revision !== revision) {
      throw new WbxError('CONFIRMATION_MISMATCH', 'Confirmation does not belong to the requested plan revision', { status: 409 });
    }
    if (!allowedStatuses.has(row.status)) {
      if (row.status === 'expired' || ((row.status === 'issued' || row.status === 'confirmed') && row.expires_at <= nowIso)) {
        throw new WbxError('CONFIRMATION_EXPIRED', 'Confirmation has expired', { status: 409, details: { expiresAt: row.expires_at } });
      }
      throw new WbxError('CONFIRMATION_STATE_CONFLICT', `Confirmation is ${row.status}, expected one of ${[...allowedStatuses].join(', ')}`, { status: 409 });
    }
    if (!safeEqual(sha256(String(secret ?? '')), row.secret_hash)) {
      throw new WbxError('CONFIRMATION_MISMATCH', 'Confirmation secret does not match', { status: 403 });
    }
    if ((row.status === 'issued' || row.status === 'confirmed') && row.expires_at <= nowIso) {
      throw new WbxError('CONFIRMATION_EXPIRED', 'Confirmation has expired', { status: 409, details: { expiresAt: row.expires_at } });
    }
    const expected = confirmationDigest({
      planId: row.plan_id,
      revision: row.revision,
      planHash: row.plan_hash,
      policyDigest: row.policy_digest,
      confirmationId: row.confirmation_id,
      expiresAt: row.expires_at
    });
    if (!safeEqual(expected, row.confirmation_digest)) {
      throw new WbxError('PLAN_INTEGRITY_FAILURE', 'Confirmation digest does not match its stored fields', { status: 500 });
    }
    return row;
  }

  _expireConfirmationIfStale(row, nowIso) {
    if ((row.status === 'issued' || row.status === 'confirmed') && row.expires_at <= nowIso) {
      // Persist expiry outside the confirmation/start transaction. A throw inside
      // that transaction would roll this status transition back and the caller
      // would observe a still-"confirmed" confirmation after the error.
      this.db.run(
        "UPDATE collaboration_plan_confirmations SET status = 'expired' WHERE confirmation_id = ? AND status IN ('issued','confirmed') AND expires_at <= ?",
        row.confirmation_id, nowIso
      );
    }
  }

  confirm({ planId, revision, confirmationId, secret, actor = 'user' } = {}) {
    assertString(actor, 'actor', { min: 1, max: 128 });
    const plan = this._loadPlan(planId, revision);
    this._assertNotSuperseded(plan);
    let row = this._confirmation(confirmationId);
    if (row.plan_hash !== plan.planHash) throw new WbxError('PLAN_INTEGRITY_FAILURE', 'Confirmation does not match the current plan hash', { status: 409 });
    const nowIso = this._nowIso();
    const nowMs = this._nowMs();
    this._expireConfirmationIfStale(row, nowIso);
    return this.db.transaction(() => {
      row = this.db.get('SELECT * FROM collaboration_plan_confirmations WHERE confirmation_id = ?', confirmationId);
      if (row.status === 'confirmed') {
        this._verifyConfirmation(row, { planId, revision, secret, allowedStatuses: new Set(['confirmed']), nowIso, nowMs });
        return this._confirmationView(row, { alreadyConfirmed: true });
      }
      this._verifyConfirmation(row, { planId, revision, secret, allowedStatuses: new Set(['issued']), nowIso, nowMs });
      const result = this.db.run(
        "UPDATE collaboration_plan_confirmations SET status = 'confirmed', confirmed_at = ?, confirmed_by = ? WHERE confirmation_id = ? AND status = 'issued'",
        nowIso, actor, confirmationId
      );
      if (result.changes !== 1) throw new WbxError('CONFIRMATION_STATE_CONFLICT', 'Confirmation changed concurrently', { status: 409 });
      this._audit(actor, 'plan.confirmed', planId, revision, { confirmationId, policyDigest: row.policy_digest });
      row = this.db.get('SELECT * FROM collaboration_plan_confirmations WHERE confirmation_id = ?', confirmationId);
      return this._confirmationView(row);
    });
  }

  _confirmationView(row, extra = {}) {
    return {
      confirmationId: row.confirmation_id,
      planId: row.plan_id,
      revision: row.revision,
      planHash: row.plan_hash,
      policyDigest: row.policy_digest,
      digest: row.confirmation_digest,
      status: row.status,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      confirmedAt: row.confirmed_at,
      consumedAt: row.consumed_at,
      ...extra
    };
  }

  _dispatchStep(plan, step, materialized, run, actor) {
    if (materialized.childPlanId) {
      this.taskService.registerPlan({ planId: materialized.childPlanId, revision: 1, actor });
    }
    const view = this.taskService.createTask(materialized.input, { operationId: materialized.operationId, actor });
    const now = this._nowIso();
    this.db.run(
      "UPDATE collaboration_plan_run_steps SET state = 'dispatched', route_id = ?, route_source = ?, operation_id = ?, dispatched_at = COALESCE(dispatched_at, ?), updated_at = ?, error_json = NULL WHERE plan_id = ? AND revision = ? AND step_id = ? AND state = 'pending'",
      materialized.routeId ?? null, materialized.routeSource ?? null, materialized.operationId, now, now, plan.content.planId, plan.content.revision, step.stepId
    );
    this._audit(actor, 'plan.step_dispatched', plan.content.planId, plan.content.revision, {
      stepId: step.stepId,
      taskId: view.taskId,
      operationId: materialized.operationId,
      routeId: materialized.routeId ?? null,
      routeSource: materialized.routeSource ?? null
    });
    return view;
  }

  _blockRun(plan, blocker, actor = 'system') {
    const now = this._nowIso();
    this.db.run(
      "UPDATE collaboration_plan_runs SET state = 'blocked', blocker_json = ?, updated_at = ? WHERE plan_id = ? AND revision = ? AND state IN ('active')",
      canonicalJson(blocker), now, plan.content.planId, plan.content.revision
    );
    this._audit(actor, 'plan.blocked', plan.content.planId, plan.content.revision, blocker);
  }

  _advanceTransaction(plan, actor) {
    const { planId, revision } = plan.content;
    let run = this._run(planId, revision);
    if (!run || !PLAN_STATES.has(run.state)) throw new WbxError('PLAN_NOT_STARTED', `Plan ${planId}@${revision} has not started`, { status: 409 });
    if (run.state === 'completed' || run.state === 'cancelled') return this._status(plan, run);
    const rows = this._stepRowsById(planId, revision);
    const taskStates = new Map();
    for (const step of plan.content.steps) {
      const row = rows.get(step.stepId);
      if (!row) throw new WbxError('PLAN_INTEGRITY_FAILURE', `Plan run is missing step ${step.stepId}`, { status: 500 });
      if (row.state === 'dispatched' || row.state === 'accepted') {
        try {
          const view = this.taskService.getTaskView(row.task_id);
          taskStates.set(step.stepId, view.state);
        } catch (error) {
          this.db.run("UPDATE collaboration_plan_run_steps SET state = 'blocked', error_json = ?, updated_at = ? WHERE plan_id = ? AND revision = ? AND step_id = ?", canonicalJson(errorDetails(error)), this._nowIso(), planId, revision, step.stepId);
        }
      }
    }
    if (run.state === 'cancelling') {
      const allTerminal = plan.content.steps.every((step) => {
        const row = rows.get(step.stepId);
        if (row.state === 'pending' || row.state === 'skipped' || row.state === 'blocked') return true;
        const state = taskStates.get(step.stepId);
        return state && TERMINAL_TASK_STATES.has(state);
      });
      if (allTerminal) {
        const now = this._nowIso();
        this.db.run("UPDATE collaboration_plan_runs SET state = 'cancelled', updated_at = ?, completed_at = ? WHERE plan_id = ? AND revision = ?", now, now, planId, revision);
        this._audit(actor, 'plan.cancelled', planId, revision, {});
      }
      return this._status(plan, this._run(planId, revision));
    }
    if (run.state === 'blocked') return this._status(plan, run);

    // Active: reflect terminal child states first. A failure anywhere blocks further dispatch.
    for (const step of plan.content.steps) {
      const row = rows.get(step.stepId);
      if (row.state !== 'dispatched' && row.state !== 'pending') continue;
      const taskState = taskStates.get(step.stepId);
      if (!taskState) continue;
      if (taskState === 'accepted') {
        this.db.run(
          "UPDATE collaboration_plan_run_steps SET state = 'accepted', updated_at = ? WHERE plan_id = ? AND revision = ? AND step_id = ?",
          this._nowIso(), planId, revision, step.stepId
        );
        row.state = 'accepted';
        this._audit(actor, 'plan.step_accepted', planId, revision, { stepId: step.stepId, taskId: row.task_id });
      } else if (BLOCKING_TASK_STATES.has(taskState)) {
        const blocker = {
          code: taskState === 'unknown' ? 'STEP_OUTCOME_UNKNOWN' : 'STEP_NOT_ACCEPTABLE',
          message: `Step ${step.stepId} reached ${taskState}; the plan will not dispatch later steps`,
          stepId: step.stepId,
          taskId: row.task_id,
          taskState
        };
        this.db.run("UPDATE collaboration_plan_run_steps SET state = 'blocked', error_json = ?, updated_at = ? WHERE plan_id = ? AND revision = ? AND step_id = ?", canonicalJson(blocker), this._nowIso(), planId, revision, step.stepId);
        row.state = 'blocked';
        this._blockRun(plan, blocker, actor);
        run = this._run(planId, revision);
        return this._status(plan, run);
      }
    }
    const refreshed = this._stepRowsById(planId, revision);
    if (plan.content.steps.every((step) => refreshed.get(step.stepId).state === 'accepted')) {
      const now = this._nowIso();
      this.db.run("UPDATE collaboration_plan_runs SET state = 'completed', updated_at = ?, completed_at = ? WHERE plan_id = ? AND revision = ?", now, now, planId, revision);
      this._audit(actor, 'plan.completed', planId, revision, {});
      return this._status(plan, this._run(planId, revision));
    }
    // Dispatch every dependency-ready step whose dependencies have been independently accepted.
    for (const step of plan.content.steps) {
      const row = refreshed.get(step.stepId);
      if (row.state !== 'pending') continue;
      const depsAccepted = step.dependsOn.every((dependency) => refreshed.get(dependency).state === 'accepted');
      if (!depsAccepted) continue;
      const materialized = this._materializeStep(plan, step, {
        recorded: { route_id: row.route_id ?? null, route_source: row.route_source ?? null }
      });
      this._dispatchStep(plan, step, materialized, run, actor);
    }
    return this._status(plan, this._run(planId, revision));
  }

  start({ planId, revision, confirmationId, secret, routeSelections, applyRecommendations, actor = 'user' } = {}) {
    assertString(actor, 'actor', { min: 1, max: 128 });
    const plan = this._loadPlan(planId, revision);
    const routingOptions = this._normalizeStartRoutingOptions(plan, { routeSelections, applyRecommendations });
    const confirmationRow = this._confirmation(confirmationId);
    if (confirmationRow.plan_hash !== plan.planHash) throw new WbxError('PLAN_INTEGRITY_FAILURE', 'Confirmation plan hash does not match', { status: 409 });
    const nowIso = this._nowIso();
    const nowMs = this._nowMs();
    this._expireConfirmationIfStale(confirmationRow, nowIso);
    return this.db.transaction(() => {
      let row = this.db.get('SELECT * FROM collaboration_plan_confirmations WHERE confirmation_id = ?', confirmationId);
      const run = this._run(planId, revision);
      if (run && run.confirmation_id === confirmationId) {
        // Retry of the same start is idempotent; do not consume another confirmation or dispatch a second task.
        this._verifyConfirmation(row, { planId, revision, secret, allowedStatuses: new Set(['consumed']), nowIso, nowMs });
        this._assertReplayRoutingMatches(plan, routingOptions);
        return { started: false, alreadyStarted: true, ...this._status(plan, run) };
      }
      this._assertNotSuperseded(plan);
      if (run) throw new WbxError('PLAN_ALREADY_STARTED', `Plan ${planId}@${revision} was already started with another confirmation`, { status: 409 });
      const preview = this._preview(plan, routingOptions);
      if (preview.blockers.length > 0) {
        throw new WbxError(preview.blockers[0].code ?? 'PLAN_POLICY_BLOCKED', `Plan cannot start: ${preview.blockers[0].message}`, { status: 409, details: { blockers: preview.blockers } });
      }
      const decisions = new Map(plan.content.steps.map((step) => [step.stepId, this._routeDecision(plan, step, routingOptions)]));
      for (const step of plan.content.steps) {
        const decision = decisions.get(step.stepId);
        if (decision.blocker) {
          throw new WbxError(decision.blocker.code, decision.blocker.message, { status: 409, details: decision.blocker.details ?? null });
        }
      }
      row = this._verifyConfirmation(row, { planId, revision, secret, allowedStatuses: new Set(['confirmed']), nowIso, nowMs });
      const consumed = this.db.run(
        "UPDATE collaboration_plan_confirmations SET status = 'consumed', consumed_at = ?, consumed_by = ? WHERE confirmation_id = ? AND status = 'confirmed'",
        nowIso, actor, confirmationId
      );
      if (consumed.changes !== 1) throw new WbxError('CONFIRMATION_STATE_CONFLICT', 'Confirmation was consumed concurrently', { status: 409 });
      this.db.run(
        "INSERT INTO collaboration_plan_runs(plan_id, revision, plan_hash, confirmation_id, state, blocker_json, started_at, updated_at, completed_at) VALUES (?, ?, ?, ?, 'active', NULL, ?, ?, NULL)",
        planId, revision, plan.planHash, confirmationId, nowIso, nowIso
      );
      for (const step of plan.content.steps) {
        const decision = decisions.get(step.stepId);
        this.db.run(
          "INSERT INTO collaboration_plan_run_steps(plan_id, revision, step_id, task_id, state, operation_id, dispatched_at, updated_at, error_json, route_id, route_source) VALUES (?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL, ?, ?)",
          planId, revision, step.stepId, taskIdFor(planId, revision, step.stepId), nowIso, decision.routeId ?? null, decision.source ?? 'manual'
        );
      }
      this._audit(actor, 'plan.started', planId, revision, { confirmationId, planHash: plan.planHash, policyDigest: row.policy_digest });
      const runRow = this._run(planId, revision);
      // Only roots are materialized at start. dependents wait for accepted predecessors.
      for (const step of plan.content.steps) {
        if (step.dependsOn.length > 0) continue;
        const decision = decisions.get(step.stepId);
        const materialized = this._materializeStep(plan, step, {
          recorded: { route_id: decision.routeId ?? null, route_source: decision.source ?? 'manual' }
        });
        this._dispatchStep(plan, step, materialized, runRow, actor);
      }
      return { started: true, alreadyStarted: false, ...this._status(plan, this._run(planId, revision)) };
    });
  }

  advance(planId, revision, { actor = 'plan-orchestrator' } = {}) {
    assertString(actor, 'actor', { min: 1, max: 128 });
    const plan = this._loadPlan(planId, revision);
    const run = this._run(planId, revision);
    if (!run) throw new WbxError('PLAN_NOT_STARTED', `Plan ${planId}@${revision} has not started`, { status: 409 });
    if (run.state === 'completed' || run.state === 'cancelled' || run.state === 'blocked') return this._status(plan, run);
    try {
      return this.db.transaction(() => this._advanceTransaction(plan, actor));
    } catch (error) {
      // A dispatch/integrity failure blocks progress rather than silently skipping a step.
      try {
        this._blockRun(plan, errorDetails(error), actor);
      } catch {
        // Preserve the original failure; the active run remains retryable if the block write failed.
      }
      throw error;
    }
  }

  advanceAll({ actor = 'plan-orchestrator' } = {}) {
    const rows = this.db.all("SELECT plan_id, revision FROM collaboration_plan_runs WHERE state IN ('active','cancelling') ORDER BY plan_id ASC, revision ASC");
    const results = [];
    for (const row of rows) {
      try {
        results.push({ planId: row.plan_id, revision: row.revision, ok: true, result: this.advance(row.plan_id, row.revision, { actor }) });
      } catch (error) {
        results.push({ planId: row.plan_id, revision: row.revision, ok: false, error: errorDetails(error) });
      }
    }
    return results;
  }

  cancel({ planId, revision, operationId, reason = 'cancelled_by_user', actor = 'user' } = {}) {
    assertString(actor, 'actor', { min: 1, max: 128 });
    assertString(operationId, 'operationId', { min: 1, max: 200 });
    const plan = this._loadPlan(planId, revision);
    const now = this._nowIso();
    // Cancel drafts and pending confirmations without creating a child task or an execution session.
    const draft = !this._run(planId, revision);
    if (draft) {
      return this.db.transaction(() => {
        const revoked = this.db.run("UPDATE collaboration_plan_confirmations SET status = 'revoked' WHERE plan_id = ? AND revision = ? AND status IN ('issued','confirmed')", planId, revision).changes;
        this.db.run(
          "INSERT INTO collaboration_plan_runs(plan_id, revision, plan_hash, confirmation_id, state, blocker_json, started_at, updated_at, completed_at) VALUES (?, ?, ?, ?, 'cancelled', NULL, ?, ?, ?)",
          planId, revision, plan.planHash, `draft-cancel:${sha256(operationId).slice(0, 32)}`, now, now, now
        );
        for (const step of plan.content.steps) {
          this.db.run(
            "INSERT INTO collaboration_plan_run_steps(plan_id, revision, step_id, task_id, state, operation_id, dispatched_at, updated_at, error_json) VALUES (?, ?, ?, ?, 'skipped', NULL, NULL, ?, NULL)",
            planId, revision, step.stepId, taskIdFor(planId, revision, step.stepId), now
          );
        }
        this._audit(actor, 'plan.cancelled_draft', planId, revision, { operationId, revokedConfirmations: revoked, reason });
        return { cancelled: true, revokedConfirmations: revoked, ...this._status(plan, this._run(planId, revision)) };
      });
    }
    return this.db.transaction(() => {
      let run = this._run(planId, revision);
      if (run.state === 'completed') throw new WbxError('TASK_CONFLICT', 'A completed plan cannot be cancelled', { status: 409 });
      if (run.state === 'cancelled') return { cancelled: true, alreadyCancelled: true, ...this._status(plan, run) };
      const errors = [];
      const rows = this._stepRowsById(planId, revision);
      for (const step of plan.content.steps) {
        const row = rows.get(step.stepId);
        if (row.state === 'pending') {
          this.db.run(
            "UPDATE collaboration_plan_run_steps SET state = 'skipped', updated_at = ?, error_json = ? WHERE plan_id = ? AND revision = ? AND step_id = ?",
            now, canonicalJson({ code: 'PLAN_CANCELLED', message: reason }), planId, revision, step.stepId
          );
          continue;
        }
        if (row.state !== 'dispatched') continue;
        let view;
        try {
          view = this.taskService.getTaskView(row.task_id);
        } catch (error) {
          errors.push({ stepId: step.stepId, taskId: row.task_id, ...errorDetails(error) });
          continue;
        }
        if (['accepted', 'failed', 'cancelled', 'expired'].includes(view.state)) continue;
        try {
          this.taskService.requestCancel(row.task_id, {
            operationId: `plan-${sha256(`cancel:${planId}:${revision}:${row.task_id}:${view.revision}:${operationId}`).slice(0, 40)}`,
            expectedRevision: view.revision,
            expectedAttemptId: view.currentAttempt?.id ?? null,
            reason,
            actor
          });
        } catch (error) {
          errors.push({ stepId: step.stepId, taskId: row.task_id, ...errorDetails(error) });
        }
      }
      this.db.run("UPDATE collaboration_plan_runs SET state = 'cancelling', updated_at = ? WHERE plan_id = ? AND revision = ? AND state NOT IN ('completed','cancelled')", now, planId, revision);
      this._audit(actor, 'plan.cancel_requested', planId, revision, { operationId, reason, errors });
      this._advanceTransaction(plan, actor);
      run = this._run(planId, revision);
      return { cancelled: run.state === 'cancelled' || run.state === 'cancelling', errors, ...this._status(plan, run) };
    });
  }

  _status(plan, run) {
    const rows = this._stepRowsById(plan.content.planId, plan.content.revision);
    const steps = plan.content.steps.map((step) => {
      const row = rows.get(step.stepId);
      const result = {
        stepId: step.stepId,
        dependsOn: step.dependsOn,
        title: step.task.title,
        execution: step.task.execution ?? null,
        routingMode: this._effectiveRoutingMode(plan),
        routeId: row?.route_id ?? null,
        routeSource: row?.route_source ?? null,
        taskId: row?.task_id ?? taskIdFor(plan.content.planId, plan.content.revision, step.stepId),
        state: row?.state ?? 'pending',
        taskState: null,
        revision: null,
        error: null
      };
      if (row?.error_json) {
        try { result.error = JSON.parse(row.error_json); } catch { result.error = { code: 'PLAN_INTEGRITY_FAILURE', message: 'Invalid stored step error' }; }
      }
      if (row && row.state === 'dispatched') {
        try {
          const view = this.taskService.getTaskView(row.task_id);
          result.taskState = view.state;
          result.revision = view.revision;
        } catch (error) {
          result.taskState = 'integrity_error';
          result.error = result.error ?? errorDetails(error);
        }
      }
      return result;
    });
    let blocker = null;
    if (run?.blocker_json) {
      try { blocker = JSON.parse(run.blocker_json); } catch { blocker = { code: 'PLAN_BLOCKED', message: 'Plan is blocked' }; }
    }
    return {
      planId: plan.content.planId,
      revision: plan.content.revision,
      title: plan.content.title,
      planHash: plan.planHash,
      routingMode: this._effectiveRoutingMode(plan),
      state: run?.state ?? 'draft',
      blocker,
      confirmationId: run?.confirmation_id && !String(run.confirmation_id).startsWith('draft-cancel:') ? run.confirmation_id : null,
      startedAt: run?.started_at ?? null,
      completedAt: run?.completed_at ?? null,
      updatedAt: run?.updated_at ?? null,
      steps
    };
  }

  status({ planId, revision } = {}) {
    const plan = this._loadPlan(planId, revision);
    return this._status(plan, this._run(planId, revision));
  }

  startAutoAdvance({ intervalMs = 500, logger = this.logger } = {}) {
    if (this.timer) return;
    assertInteger(intervalMs, 'intervalMs', { min: 50, max: 60000 });
    this.timer = setInterval(() => {
      try {
        this.advanceAll();
      } catch (error) {
        if (logger?.error) logger.error('plan.advance_failed', { message: error.message, code: error.code });
      }
    }, intervalMs);
    this.timer.unref?.();
  }

  stopAutoAdvance() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  close() {
    this.stopAutoAdvance();
  }
}

export function createPlanService(runtime) {
  return new PlanService({
    db: runtime.db,
    taskService: runtime.service,
    config: runtime.config,
    guard: runtime.guard,
    logger: runtime.logger
  });
}
