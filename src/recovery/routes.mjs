import { WbxError, assertPlainObject } from '../util.mjs';

const BASES = ['/workbench/v1/recovery', '/v1/recovery'];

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
 * Pure route matcher for the operation-recovery API.
 * It returns null for an unknown path or method and performs no I/O.
 */
export function matchRecoveryRoute(method, pathname) {
  const verb = String(method ?? '').toUpperCase();
  if (typeof pathname !== 'string') return null;
  for (const base of BASES) {
    if (pathname !== base && !pathname.startsWith(`${base}/`)) continue;
    const tail = pathname.slice(base.length).replace(/^\/+|\/+$/g, '');
    if (!tail) return null;
    const parts = tail.split('/').map((part) => decodeSegment(part, 'recovery path segment'));

    if (parts[0] === 'operations') {
      if (parts.length === 1) {
        if (verb === 'GET') return { action: 'list_operations' };
        return null;
      }
      const operationId = parts[1];
      if (parts.length === 2) {
        if (verb === 'GET') return { action: 'get_operation', operationId };
        return null;
      }
      if (parts.length === 3) {
        const sub = parts[2];
        if (verb === 'GET' && sub === 'show') return { action: 'show_operation', operationId };
        if (verb === 'GET' && sub === 'history') return { action: 'list_recovery_actions', operationId };
        if (verb === 'POST' && sub === 'observe') return { action: 'observe', operationId };
        if (verb === 'POST' && sub === 'reconcile') return { action: 'reconcile', operationId };
        if (verb === 'POST' && sub === 'close') return { action: 'close', operationId };
      }
      return null;
    }

    if (parts[0] === 'actions') {
      const recoveryId = parts[1];
      if (parts.length === 2 && verb === 'GET') return { action: 'get_recovery_action', recoveryId };
      if (parts.length === 3 && parts[2] === 'verify' && verb === 'GET') {
        return { action: 'verify_recovery_action', recoveryId };
      }
      return null;
    }
  }
  return null;
}

/**
 * Execute a matched recovery route. The authenticated actor is supplied by the
 * host (normally derived from the request's authorization context); body.actor
 * is deliberately ignored so a request cannot attribute itself to another user.
 */
export function executeRecoveryRoute(recoveryService, route, rawBody, { actor = 'user' } = {}) {
  if (!recoveryService) throw new Error('Recovery service is not configured');
  if (!route || typeof route.action !== 'string') throw invalid('A matched recovery route is required');
  const body = asObject(rawBody);
  switch (route.action) {
    case 'list_operations':
      return { status: 200, body: recoveryService.listOperations() };
    case 'get_operation':
      return { status: 200, body: recoveryService.getOperation(requireString(route, 'operationId')) };
    case 'show_operation':
      return { status: 200, body: recoveryService.showOperation(requireString(route, 'operationId')) };
    case 'list_recovery_actions':
      return {
        status: 200,
        body: recoveryService.listRecoveryActions({ targetOperationId: requireString(route, 'operationId'), limit: 1000 })
      };
    case 'get_recovery_action':
      return { status: 200, body: recoveryService.getRecoveryAction(requireString(route, 'recoveryId')) };
    case 'verify_recovery_action':
      return { status: 200, body: recoveryService.verifyRecoveryAction(requireString(route, 'recoveryId')) };
    case 'observe': {
      const result = recoveryService.observe(requireString(route, 'operationId'), {
        operationId: body.operationId,
        reason: body.reason,
        actor
      });
      return { status: 200, body: result };
    }
    case 'reconcile': {
      const result = recoveryService.reconcile(requireString(route, 'operationId'), {
        operationId: body.operationId,
        reason: body.reason,
        actor
      });
      return { status: 200, body: result };
    }
    case 'close': {
      const result = recoveryService.close(requireString(route, 'operationId'), {
        operationId: requireString(body, 'operationId'),
        expectedRevision: body.expectedRevision,
        confirmStop: body.confirmStop,
        reason: body.reason,
        actor
      });
      return { status: 200, body: result };
    }
    default:
      throw invalid('Unsupported recovery action');
  }
}
