import fs from 'node:fs';
import path from 'node:path';
import { WbxError, asWbxError, errorEnvelope, parseJsonBody, randomId, safeEqual, sleep } from '../util.mjs';
import { getLegacyService } from './legacy-service.mjs';

export const LEGACY_PUBLIC_PATHS = Object.freeze(['/v1/health']);
const SSE_TERMINAL = new Set(['completed', 'blocked', 'failed', 'cancelled', 'uncertain']);
const BODY_ROUTES = new Set(['runs_create', 'bind', 'run_cancel', 'run_rework', 'run_accept']);

function decodeSegments(pathname) {
  return pathname.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment));
}

export function matchLegacyRoute(method, pathname) {
  if (typeof pathname !== 'string' || (pathname !== '/v1' && !pathname.startsWith('/v1/'))) return null;
  let segments;
  try {
    segments = decodeSegments(pathname);
  } catch {
    return null;
  }
  if (segments[0] !== 'v1') return null;
  const rest = segments.slice(1);
  const verb = String(method ?? 'GET').toUpperCase();
  const allow = (name, params, allowed) => {
    if (allowed.includes(verb)) return { name, params, public: name === 'health', method: verb };
    return { name: 'method_not_allowed', params, public: name === 'health', allowed };
  };

  if (rest.length === 1 && rest[0] === 'health') return allow('health', {}, ['GET']);
  if (rest.length === 1 && rest[0] === 'providers') return allow('providers', {}, ['GET']);
  if (rest.length === 1 && rest[0] === 'models') return allow('models', {}, ['GET']);
  if (rest.length === 1 && rest[0] === 'workspaces') return allow('workspaces', {}, ['GET']);
  if (rest.length === 1 && rest[0] === 'runs') return allow(verb === 'POST' ? 'runs_create' : 'runs_list', {}, ['GET', 'POST']);

  if (rest.length === 2 && rest[0] === 'providers') return allow('provider', { provider: rest[1] }, ['GET']);
  if (rest.length === 3 && rest[0] === 'providers' && rest[2] === 'models') return allow('models', { provider: rest[1] }, ['GET']);
  if (rest.length === 3 && rest[0] === 'providers' && rest[2] === 'workspaces') {
    if (verb === 'POST') return allow('bind', { provider: rest[1] }, ['GET', 'POST']);
    return allow('workspaces', { provider: rest[1] }, ['GET', 'POST']);
  }
  if (rest.length === 3 && rest[0] === 'providers' && rest[2] === 'bind') return allow('bind', { provider: rest[1] }, ['POST']);

  if (rest.length === 2 && rest[0] === 'runs') return allow('run_get', { id: rest[1] }, ['GET']);
  if (rest.length === 3 && rest[0] === 'runs') {
    const id = rest[1];
    switch (rest[2]) {
      case 'status': return allow('run_status', { id }, ['GET']);
      case 'wait': return allow('run_wait', { id }, ['GET']);
      case 'events': return allow('run_events', { id }, ['GET']);
      case 'stream': return allow('run_stream', { id }, ['GET']);
      case 'cancel': return allow('run_cancel', { id }, ['POST']);
      case 'rework': return allow('run_rework', { id }, ['POST']);
      case 'accept': return allow('run_accept', { id }, ['POST']);
      default: return null;
    }
  }
  if (rest.length === 4 && rest[0] === 'runs' && rest[2] === 'artifacts') {
    return allow('run_artifact', { id: rest[1], index: rest[3] }, ['GET']);
  }
  return null;
}

function queryObject(url) {
  const output = {};
  for (const [key, value] of url.searchParams) output[key] = value;
  return output;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function sendError(res, error) {
  const wrapped = asWbxError(error);
  sendJson(res, wrapped.status ?? 500, errorEnvelope(wrapped, randomId('legacy-req')));
}

function readJson(req, { allowEmpty = false, maxBytes = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      finish(reject, new WbxError('PAYLOAD_TOO_LARGE', 'Request body exceeds the configured limit', { status: 413 }));
      req.resume();
      return;
    }
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        finish(reject, new WbxError('PAYLOAD_TOO_LARGE', 'Request body exceeds the configured limit', { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim().length === 0) {
        if (allowEmpty) finish(resolve, {});
        else finish(reject, new WbxError('INVALID_REQUEST', 'Request body is required', { status: 400 }));
        return;
      }
      try {
        finish(resolve, parseJsonBody(text, maxBytes));
      } catch (error) {
        finish(reject, error);
      }
    });
    req.on('error', (error) => finish(reject, error));
  });
}

function authorized(req, url, runtime, options, context) {
  if (context.authorized === true || options.skipAuth === true) return true;
  if (typeof options.authorize === 'function') return Boolean(options.authorize(req, url));
  const expected = options.token ?? runtime.token;
  if (typeof expected !== 'string' || expected.length === 0) return false;
  const header = req.headers?.authorization;
  let supplied = null;
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) supplied = header.slice(7).trim();
  else if (typeof req.headers?.['x-wbx-token'] === 'string') supplied = req.headers['x-wbx-token'];
  else if (url.searchParams.get('token')) supplied = url.searchParams.get('token');
  return typeof supplied === 'string' && supplied.length > 0 && safeEqual(supplied, expected);
}

function sendArtifact(res, artifact) {
  const safeName = path.basename(artifact.name ?? 'artifact').replace(/["\r\n]/g, '_');
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': artifact.size,
    'Content-Disposition': `attachment; filename="${safeName}"`,
    'Cache-Control': 'no-store',
    'X-Artifact-Sha256': artifact.sha256 ?? ''
  });
  const stream = fs.createReadStream(artifact.path);
  stream.on('error', () => {
    if (!res.writableEnded) res.end();
  });
  stream.pipe(res);
}

async function streamRun(req, res, service, id, query) {
  service.get(id);
  const headerCursor = Number(req.headers?.['last-event-id']);
  const initialCursor = query.cursor ?? query.after ?? (Number.isFinite(headerCursor) ? headerCursor : 0);
  let cursor = Number.isFinite(Number(initialCursor)) ? Math.max(0, Math.trunc(Number(initialCursor))) : 0;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('retry: 1000\n\n');
  const send = (event, data, eventId) => {
    if (res.writableEnded) return;
    if (eventId !== undefined) res.write(`id: ${eventId}\n`);
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };
  let closed = false;
  const close = () => { closed = true; };
  req.on('close', close);
  res.on('close', close);
  try {
    send('hello', { runId: id, cursor, run: service.get(id) });
    let lastHeartbeat = Date.now();
    while (!closed) {
      const page = service.events(id, { after: cursor, limit: 500 });
      for (const event of page.events) {
        send(event.type, event, event.id);
        cursor = event.id;
      }
      const run = service.get(id);
      if (SSE_TERMINAL.has(run.status)) {
        send('done', { runId: id, cursor, run });
        break;
      }
      if (Date.now() - lastHeartbeat >= 15000) {
        if (!res.writableEnded) res.write(': keep-alive\n\n');
        lastHeartbeat = Date.now();
      }
      await sleep(200);
    }
  } catch (error) {
    if (!res.writableEnded) send('error', errorEnvelope(asWbxError(error)));
  } finally {
    req.off?.('close', close);
    res.off?.('close', close);
    if (!res.writableEnded) res.end();
  }
}

export async function executeLegacyRoute(runtime, route, context = {}) {
  const service = context.service ?? getLegacyService(runtime);
  const query = context.query ?? {};
  const body = context.body ?? {};
  switch (route.name) {
    case 'health':
      return { status: 200, body: service.health() };
    case 'providers':
      return { status: 200, body: service.providers() };
    case 'provider':
      return { status: 200, body: service.provider(route.params.provider) };
    case 'models':
      return { status: 200, body: service.models(route.params.provider ?? query.provider ?? null, query) };
    case 'workspaces':
      return { status: 200, body: service.workspaces(route.params.provider ?? query.provider ?? null) };
    case 'bind':
      return { status: 200, body: { binding: service.bindWorkspace(route.params.provider, body), nativeHost: false } };
    case 'runs_list':
      return { status: 200, body: service.list(query) };
    case 'runs_create':
      return { status: 201, body: { run: service.submit(null, body) } };
    case 'run_get':
      return { status: 200, body: { run: service.get(route.params.id) } };
    case 'run_status':
      return { status: 200, body: { statusView: service.status(route.params.id), run: service.get(route.params.id) } };
    case 'run_wait': {
      const result = await service.wait(route.params.id, query);
      return { status: 200, body: { run: result.run, timedOut: result.timedOut } };
    }
    case 'run_events':
      return { status: 200, body: service.events(route.params.id, query) };
    case 'run_stream':
      await streamRun(context.req, context.res, service, route.params.id, query);
      return { streamed: true };
    case 'run_cancel':
      return { status: 200, body: { run: service.cancel(route.params.id, body) } };
    case 'run_rework':
      return { status: 200, body: { run: service.rework(route.params.id, body) } };
    case 'run_accept':
      return { status: 200, body: { run: service.accept(route.params.id, body) } };
    case 'run_artifact': {
      const artifact = service.artifact(route.params.id, route.params.index);
      return { status: 200, file: artifact };
    }
    case 'method_not_allowed':
      return {
        status: 405,
        body: { error: { code: 'METHOD_NOT_ALLOWED', message: `Method ${route.method ?? ''} is not allowed for this route` } },
        headers: { Allow: (route.allowed ?? []).join(', ') }
      };
    default:
      return null;
  }
}

export function createCompatRouter(runtime, options = {}) {
  const service = getLegacyService(runtime);
  return {
    service,
    publicPaths: LEGACY_PUBLIC_PATHS,
    match(method, pathname) {
      return matchLegacyRoute(method, pathname);
    },
    async execute(route, context = {}) {
      return executeLegacyRoute(runtime, route, { ...context, service });
    },
    async handle(req, res, url, context = {}) {
      const parsedUrl = url instanceof URL ? url : new URL(url ?? req.url, 'http://127.0.0.1');
      const route = matchLegacyRoute(req.method, parsedUrl.pathname);
      if (!route) return false;
      try {
        if (!route.public && !authorized(req, parsedUrl, runtime, options, context)) {
          sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Missing or invalid bearer token' } });
          return true;
        }
        if (route.name === 'method_not_allowed') {
          const result = await executeLegacyRoute(runtime, route, { service });
          sendJson(res, 405, result.body, result.headers);
          return true;
        }
        const query = queryObject(parsedUrl);
        const body = BODY_ROUTES.has(route.name) ? await readJson(req, { allowEmpty: route.name !== 'runs_create' }) : {};
        const result = await executeLegacyRoute(runtime, route, { service, query, body, req, res });
        if (!result) {
          sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Legacy route is not implemented' } });
          return true;
        }
        if (result.streamed) return true;
        if (result.file) {
          sendArtifact(res, result.file);
          return true;
        }
        sendJson(res, result.status ?? 200, result.body, result.headers);
        return true;
      } catch (error) {
        if (!res.headersSent) sendError(res, error);
        else if (!res.writableEnded) res.end();
        return true;
      }
    }
  };
}

export function createLegacyHttpHandler(runtime, options = {}) {
  const router = createCompatRouter(runtime, options);
  return (req, res, url) => router.handle(req, res, url);
}
