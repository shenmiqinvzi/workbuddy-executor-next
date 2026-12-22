import { WbxError, assertArray, assertString, isPlainObject } from '../util.mjs';
import { normalizeExecution } from '../core/contract.mjs';
import { enforceModelPolicy, resolveSelection } from '../config.mjs';

export const ROUTING_MODES = Object.freeze(['manual', 'recommended', 'automatic']);
export const ROUTE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const ROUTE_FIELDS = new Set(['routeId', 'execution', 'executionPolicy', 'priority', 'eligible', 'requirements']);
const POLICY_FIELDS = new Set(['requireFree', 'allowedModels']);
const REQUIREMENT_FIELDS = new Set(['knownPricing']);
const DEFAULT_ROUTE_PRIORITY = 100;
const DEFAULT_ROUTE_ELIGIBLE = false;

function invalid(message) {
  return new WbxError('PLAN_INVALID', message, { status: 400 });
}

function onlyKeys(value, allowed, name) {
  if (!isPlainObject(value)) throw invalid(`${name} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw invalid(`${name} contains unsupported field: ${key}`);
  }
}

function booleanField(value, name) {
  if (typeof value !== 'boolean') throw invalid(`${name} must be a boolean`);
  return value;
}

export function normalizeRoutingMode(raw) {
  if (raw === undefined) return undefined;
  if (!ROUTING_MODES.includes(raw)) {
    throw invalid(`plan.routingMode must be one of: ${ROUTING_MODES.join(', ')}`);
  }
  return raw;
}

function normalizeExecutionPolicy(raw, name) {
  if (raw === undefined) return undefined;
  onlyKeys(raw, POLICY_FIELDS, name);
  const policy = {};
  if (raw.requireFree !== undefined) policy.requireFree = booleanField(raw.requireFree, `${name}.requireFree`);
  if (raw.allowedModels !== undefined) {
    assertArray(raw.allowedModels, `${name}.allowedModels`, { max: 100 });
    policy.allowedModels = [...new Set(raw.allowedModels.map((item, index) => (
      assertString(item, `${name}.allowedModels[${index}]`, { min: 1, max: 256 })
    )))].sort();
  }
  return policy;
}

function normalizeRequirements(raw, name) {
  if (raw === undefined) return undefined;
  onlyKeys(raw, REQUIREMENT_FIELDS, name);
  const requirements = {};
  if (raw.knownPricing !== undefined) {
    requirements.knownPricing = booleanField(raw.knownPricing, `${name}.knownPricing`);
  }
  return requirements;
}

export function normalizeRoutes(raw, name = 'routes') {
  try {
    assertArray(raw, name, { max: 32 });
    const seen = new Set();
    const routes = raw.map((candidate, index) => {
      const prefix = `${name}[${index}]`;
      onlyKeys(candidate, ROUTE_FIELDS, prefix);
      const routeId = assertString(candidate.routeId, `${prefix}.routeId`, { min: 1, max: 64, pattern: ROUTE_ID_PATTERN });
      if (seen.has(routeId)) throw invalid(`Duplicate routeId in ${name}: ${routeId}`);
      seen.add(routeId);
      let execution;
      try {
        execution = normalizeExecution(candidate.execution);
      } catch (error) {
        throw invalid(`${prefix}.execution is invalid: ${error.message}`);
      }
      let priority = DEFAULT_ROUTE_PRIORITY;
      if (candidate.priority !== undefined) {
        if (!Number.isInteger(candidate.priority) || candidate.priority < 0 || candidate.priority > 100000) {
          throw invalid(`${prefix}.priority must be an integer between 0 and 100000`);
        }
        priority = candidate.priority;
      }
      let eligible = DEFAULT_ROUTE_ELIGIBLE;
      if (candidate.eligible !== undefined) eligible = booleanField(candidate.eligible, `${prefix}.eligible`);
      const route = { routeId, execution, priority, eligible };
      const executionPolicy = normalizeExecutionPolicy(candidate.executionPolicy, `${prefix}.executionPolicy`);
      if (executionPolicy !== undefined) route.executionPolicy = executionPolicy;
      const requirements = normalizeRequirements(candidate.requirements, `${prefix}.requirements`);
      if (requirements !== undefined) route.requirements = requirements;
      return route;
    });
    return routes.sort((a, b) => a.priority - b.priority || a.routeId.localeCompare(b.routeId));
  } catch (error) {
    if (error?.code === 'PLAN_INVALID') throw error;
    throw invalid(`${name} is invalid: ${error.message}`);
  }
}

function routePolicyFor(route) {
  return {
    selectionMode: 'user_choice',
    requireFree: route.executionPolicy?.requireFree === true,
    allowedModels: route.executionPolicy?.allowedModels ?? []
  };
}

/**
 * Evaluate one declared candidate without any side effects. The result is the
 * stable proposal shape exposed by preview/list/status and the input to the
 * manual, recommended and automatic selection paths.
 */
export function evaluateRouteCandidate({ route, task, planPolicy, config }) {
  const issues = [];
  const candidate = {
    routeId: route.routeId,
    priority: route.priority,
    eligible: route.eligible === true,
    execution: JSON.parse(JSON.stringify(route.execution)),
    ...(route.executionPolicy !== undefined ? { executionPolicy: JSON.parse(JSON.stringify(route.executionPolicy)) } : {}),
    ...(route.requirements !== undefined ? { requirements: JSON.parse(JSON.stringify(route.requirements)) } : {}),
    available: false,
    policySatisfied: false,
    routePolicySatisfied: false,
    pricingKnown: false,
    free: false,
    dshBound: false,
    qualifiedForManual: false,
    qualifiedForAutomatic: false,
    recommended: false,
    issues,
    automaticIssues: [],
    model: null
  };

  let resolved = null;
  try {
    resolved = resolveSelection(config, route.execution);
    candidate.available = true;
  } catch (error) {
    issues.push({ code: error?.code ?? 'MODEL_UNVERIFIED', message: error?.message ?? String(error) });
  }

  if (resolved) {
    const { executor, model } = resolved;
    const pricing = model.pricing ?? null;
    candidate.pricingKnown = pricing?.known === true;
    candidate.free = model.free === true;
    candidate.model = {
      executorId: route.execution.executorId,
      executorType: executor.type,
      connectionId: route.execution.connectionId,
      providerId: route.execution.providerId,
      modelId: route.execution.modelId,
      reasoningEffort: route.execution.reasoningEffort,
      free: model.free === true,
      pricingKnown: pricing?.known === true,
      pricing: pricing ?? null
    };
    try {
      enforceModelPolicy(route.execution, model, planPolicy);
      candidate.policySatisfied = true;
    } catch (error) {
      issues.push({ code: error?.code ?? 'MODEL_POLICY_BLOCKED', message: error?.message ?? String(error) });
    }
    try {
      enforceModelPolicy(route.execution, model, routePolicyFor(route));
      candidate.routePolicySatisfied = true;
    } catch (error) {
      issues.push({ code: error?.code ?? 'MODEL_POLICY_BLOCKED', message: error?.message ?? String(error) });
    }
    if (route.requirements?.knownPricing === true && !candidate.pricingKnown) {
      issues.push({ code: 'PLAN_ROUTE_REQUIREMENTS_UNMET', message: `Route ${route.routeId} requires known model pricing` });
    }
    if (executor.type === 'dsh') {
      if (!task.collaboration?.sessionId) {
        issues.push({ code: 'INPUT_REQUIRED', message: `DSH route ${route.routeId} requires task.collaboration.sessionId` });
      } else {
        candidate.dshBound = true;
      }
    } else {
      candidate.dshBound = true;
    }
  } else {
    candidate.model = null;
  }

  candidate.qualifiedForManual = candidate.available && issues.length === 0;
  candidate.automaticIssues = [...issues];
  if (!candidate.eligible) {
    candidate.automaticIssues.push({
      code: 'PLAN_ROUTE_NOT_ELIGIBLE',
      message: `Route ${route.routeId} is not marked eligible for automatic routing`
    });
  }
  if (!candidate.pricingKnown) {
    candidate.automaticIssues.push({
      code: 'PLAN_ROUTE_PRICING_UNKNOWN',
      message: `Route ${route.routeId} has unknown model pricing; automatic routing fails closed`
    });
  }
  candidate.qualifiedForAutomatic = candidate.qualifiedForManual && candidate.automaticIssues.length === 0;
  return candidate;
}
