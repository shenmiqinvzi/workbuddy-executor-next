import { WbxError, assertPlainObject } from '../util.mjs';

const BASES = ['/workbench/v1/collaboration/plans', '/v1/collaboration/plans'];

function invalid(message) {
  return new WbxError('INVALID_REQUEST', message, { status: 400 });
}

function decodeSegment(segment, name) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw invalid(`${name} is not valid URL encoding`);
  }
}

function parseRevision(segment) {
  if (!/^\d{1,7}$/.test(segment)) throw invalid('Plan revision must be a non-negative integer');
  const revision = Number(segment);
  if (!Number.isSafeInteger(revision) || revision > 1_000_000) throw invalid('Plan revision is out of range');
  return revision;
}

/**
 * Match the user-facing collaboration-plan API. This route family is separate
 * from /workbench/v1/plans, which registers a DSH authorization plan and has
 * different semantics.
 */
export function matchCollaborationPlanRoute(method, pathname) {
  const verb = String(method ?? '').toUpperCase();
  for (const base of BASES) {
    if (pathname !== base && !pathname.startsWith(`${base}/`)) continue;
    const tail = pathname.slice(base.length).replace(/^\/+|\/+$/g, '');
    const parts = tail === '' ? [] : tail.split('/').map((part) => decodeSegment(part, 'plan path segment'));

    if (parts.length === 0) {
      if (verb === 'GET') return { action: 'list' };
      if (verb === 'POST') return { action: 'create' };
      return null;
    }
    if (parts.length < 2) return null;
    const planId = parts[0];
    const revision = parseRevision(parts[1]);
    if (parts.length === 2) {
      if (verb === 'GET') return { action: 'preview', planId, revision };
      return null;
    }
    if (parts.length === 3) {
      if (parts[2] === 'status' && verb === 'GET') return { action: 'status', planId, revision };
      if (parts[2] === 'routes' && verb === 'GET') return { action: 'routes', planId, revision };
      if (parts[2] === 'confirmations' && verb === 'POST') return { action: 'request_confirmation', planId, revision };
      if (parts[2] === 'start' && verb === 'POST') return { action: 'start', planId, revision };
      if (parts[2] === 'advance' && verb === 'POST') return { action: 'advance', planId, revision };
      if (parts[2] === 'cancel' && verb === 'POST') return { action: 'cancel', planId, revision };
      return null;
    }
    if (parts.length === 4 && parts[2] === 'confirmations' && parts[3] === 'confirm' && verb === 'POST') {
      return { action: 'confirm', planId, revision };
    }
    return null;
  }
  return null;
}

function asObject(body) {
  if (body === undefined || body === null) return {};
  assertPlainObject(body, 'request body', 'INVALID_REQUEST');
  return body;
}

function requireString(body, key) {
  const value = body[key];
  if (typeof value !== 'string' || value.length === 0) throw invalid(`${key} is required`);
  return value;
}

/**
 * Execute one matched plan route. The caller supplies the authenticated actor;
 * body.actor is ignored so a request cannot attribute an action to another
 * user. The single-use confirmation secret is returned only by
 * request_confirmation; it is never written to responses of read endpoints.
 */
export function executeCollaborationPlanRoute(planService, route, rawBody, { actor = 'user' } = {}) {
  if (!planService) throw new Error('Plan service is not configured');
  const body = asObject(rawBody);
  switch (route.action) {
    case 'list':
      return { status: 200, body: { plans: planService.listPlans() } };
    case 'create': {
      const result = planService.createPlan(body, { actor });
      return { status: result.created ? 201 : 200, body: result };
    }
    case 'preview':
      return { status: 200, body: { plan: planService.preview(route.planId, route.revision) } };
    case 'routes':
      return { status: 200, body: { routing: planService.routeProposals(route.planId, route.revision) } };
    case 'status':
      return { status: 200, body: planService.status({ planId: route.planId, revision: route.revision }) };
    case 'request_confirmation': {
      const result = planService.requestConfirmation({
        planId: route.planId,
        revision: route.revision,
        ttlSeconds: body.ttlSeconds,
        actor
      });
      return { status: 201, body: result };
    }
    case 'confirm': {
      const result = planService.confirm({
        planId: route.planId,
        revision: route.revision,
        confirmationId: requireString(body, 'confirmationId'),
        secret: requireString(body, 'secret'),
        actor
      });
      return { status: 200, body: result };
    }
    case 'start': {
      const result = planService.start({
        planId: route.planId,
        revision: route.revision,
        confirmationId: requireString(body, 'confirmationId'),
        secret: requireString(body, 'secret'),
        ...(body.routeSelections !== undefined ? { routeSelections: body.routeSelections } : {}),
        ...(body.applyRecommendations !== undefined ? { applyRecommendations: body.applyRecommendations } : {}),
        actor
      });
      return { status: 200, body: result };
    }
    case 'advance':
      return { status: 200, body: { result: planService.advance(route.planId, route.revision, { actor }) } };
    case 'cancel': {
      const result = planService.cancel({
        planId: route.planId,
        revision: route.revision,
        operationId: requireString(body, 'operationId'),
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        actor
      });
      return { status: 200, body: result };
    }
    default:
      throw invalid('Unsupported collaboration plan action');
  }
}
