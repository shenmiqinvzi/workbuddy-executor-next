import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WbxError, asWbxError, errorEnvelope, parseJsonBody, randomId, safeEqual } from '../util.mjs';
import { modelCatalog, publicConfig } from '../config.mjs';
import { aggregateQuota } from '../core/quota.mjs';
import { matchCollaborationPlanRoute, executeCollaborationPlanRoute } from '../plans/routes.mjs';
import { matchRecoveryRoute, executeRecoveryRoute } from '../recovery/routes.mjs';
import { createCompatRouter } from '../compat/router.mjs';

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const READ_ONLY_ALLOW = 'GET, HEAD, OPTIONS';
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PUBLIC_PATHS = new Set(['/health', '/workbench/v1/health', '/', '/app.js', '/styles.css', '/favicon.svg']);
const READ_ROUTE_METHODS = Object.freeze(['GET', 'HEAD']);
const READ_POST_ROUTE_METHODS = Object.freeze(['GET', 'HEAD', 'POST']);
const READ_RESOURCE_PATHS = new Set([
  '/workbench/v1/resources/quotas',
  '/workbench/v1/resources/credits',
  '/workbench/v1/resources/capacity',
  '/workbench/v1/resources/snapshots',
  '/workbench/v1/resources/stats',
  '/workbench/v1/resources/errors'
]);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8'
};

const TASK_ROUTE_PATTERN = /^\/workbench\/v1\/tasks\/([^/]+)(?:\/(events|stream|export|cancel|confirm-stop|rework|resume|accept|reviews|semantic-review|checks|attempts))?$/;
const SIMPLE_READ_PATHS = new Set([
  '/health', '/workbench/v1/health', '/', '/app.js', '/styles.css', '/favicon.svg',
  '/workbench/v1/config', '/workbench/v1/models', '/workbench/v1/quota',
  '/workbench/v1/stats', '/workbench/v1/workspaces'
]);

function allowedTaskRouteMethods(suffix) {
  if (suffix === 'reviews') return [...READ_ROUTE_METHODS, 'POST'];
  if (suffix === 'stream') return ['GET'];
  if (suffix && ['cancel', 'confirm-stop', 'rework', 'resume', 'accept', 'semantic-review'].includes(suffix)) return ['POST'];
  return READ_ROUTE_METHODS;
}

function allowedRouteMethods(pathname) {
  if (SIMPLE_READ_PATHS.has(pathname)) return READ_ROUTE_METHODS;
  if (pathname === '/workbench/v1/events') return ['GET'];
  if (pathname === '/workbench/v1/plans' || pathname === '/workbench/v1/tasks') return READ_POST_ROUTE_METHODS;
  if (READ_RESOURCE_PATHS.has(pathname)) return READ_ROUTE_METHODS;
  if (pathname === '/workbench/v1/resources/collect') return ['POST'];
  const match = pathname.match(TASK_ROUTE_PATTERN);
  if (match) return allowedTaskRouteMethods(match[2] ?? null);
  return null;
}

function allowedCollaborationPlanMethods(pathname) {
  const base = '/workbench/v1/collaboration/plans';
  if (pathname !== base && !pathname.startsWith(`${base}/`)) return null;
  const allowed = [];
  for (const method of ['GET', 'POST']) {
    if (matchCollaborationPlanRoute(method, pathname)) allowed.push(method);
  }
  return allowed.length > 0 ? allowed : null;
}

function allowedRecoveryMethods(pathname) {
  const base = '/workbench/v1/recovery';
  if (pathname !== base && !pathname.startsWith(`${base}/`)) return null;
  const allowed = [];
  for (const method of ['GET', 'POST']) {
    if (matchRecoveryRoute(method, pathname)) allowed.push(method);
  }
  return allowed.length > 0 ? allowed : null;
}

export function isReadOnlyRuntime(runtime) {
  return runtime?.readOnly === true || runtime?.config?.server?.readOnly === true;
}

export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false;
  return LOOPBACK_ADDRESSES.has(address.trim().toLowerCase());
}

export function shouldIssueLocalSession(req, method = req?.method) {
  return String(method ?? '').toUpperCase() === 'GET'
    && isLoopbackAddress(req?.socket?.remoteAddress);
}

export function hostHeaderAllowed(rawHost, { configuredHost = '127.0.0.1', localAddress = '', allowedHosts = [] } = {}) {
  if (typeof rawHost !== 'string' || rawHost.length === 0 || rawHost.length > 512) return false;
  if (/[\s/@?#\\]/.test(rawHost)) return false;
  let parsed;
  try {
    parsed = new URL(`http://${rawHost}`);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return false;
  const normalize = (value) => String(value ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:/, '').replace(/%.*$/, '');
  const hostname = normalize(parsed.hostname);
  const configured = normalize(configuredHost);
  const local = normalize(localAddress);
  const loopback = new Set(['localhost', '127.0.0.1', '::1']);
  const localIsLoopback = loopback.has(local);
  // A Host header must name the address this connection actually reached.
  // In particular, a remote client on a wildcard or LAN bind must not claim
  // 127.0.0.1 to obtain a browser session through DNS rebinding.
  if (hostname === local && hostname.length > 0) return true;
  if (configured !== '0.0.0.0' && configured !== '::' && hostname === configured) {
    if (!loopback.has(configured) || localIsLoopback) return true;
  }
  // Friendly loopback names are accepted only when the peer reached a
  // loopback socket, or when the operator explicitly listed that Host.
  if (loopback.has(hostname) && localIsLoopback) return true;
  for (const entry of Array.isArray(allowedHosts) ? allowedHosts : []) {
    if (typeof entry !== 'string' || entry.length === 0) continue;
    const normalized = entry.toLowerCase();
    if (normalized === rawHost.toLowerCase() || normalize(normalized) === hostname) return true;
  }
  return false;
}

export function createHttpApp(runtime, { logger = runtime.logger } = {}) {
  const sessions = new Map();
  const compat = createCompatRouter(runtime);
  const startedAt = Date.now();
  let boundUrl = null;

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      const requestId = res.getHeader('X-Request-Id') ?? null;
      const wbxError = asWbxError(error);
      if (wbxError.status >= 500) logger?.error?.('http request failed', { requestId, error: error.message, stack: error.stack });
      if (!res.headersSent) sendJson(res, wbxError.status, errorEnvelope(wbxError, requestId));
      else res.end();
    });
  });

  async function handleRequest(req, res) {
    const requestId = randomId('req');
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    const url = new URL(req.url, 'http://localhost');
    let pathname = url.pathname;
    const readOnly = isReadOnlyRuntime(runtime);
    const requestedMethod = String(req.method ?? 'GET').toUpperCase();
    const isReadMethod = requestedMethod === 'GET' || requestedMethod === 'HEAD';
    if (!isAllowedHost(req.headers.host, req)) {
      throw new WbxError('FORBIDDEN', 'Host header is not allowed for this gateway', { status: 403 });
    }
    const origin = req.headers.origin;
    if (origin) {
      const expected = `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`;
      const allowed = runtime.config.server.allowedOrigins ?? [];
      if (origin !== expected && !allowed.includes(origin)) {
        throw new WbxError('FORBIDDEN', 'Cross-origin requests are not allowed', { status: 403 });
      }
    }
    if (requestedMethod === 'OPTIONS') {
      res.writeHead(204, { Allow: readOnly ? READ_ONLY_ALLOW : 'GET, POST, OPTIONS' });
      res.end();
      return;
    }
    if (readOnly && !SAFE_METHODS.has(requestedMethod)) {
      if (!isRequestAuthenticated(req, url)) {
        throw new WbxError('UNAUTHORIZED', 'A bearer token or local session is required', { status: 401 });
      }
      const readOnlyError = new WbxError('READ_ONLY_MODE', 'The gateway is running in read-only mode; write methods are disabled', {
        status: 405,
        details: { readOnly: true }
      });
      sendJson(res, 405, errorEnvelope(readOnlyError, requestId), { Allow: READ_ONLY_ALLOW });
      return;
    }
    // In read-only mode HEAD is still a read operation. Treat it like GET for
    // route selection while leaving SSE endpoints out (a HEAD cannot stream).
    if (readOnly && requestedMethod === 'HEAD') {
      const streamPath = pathname === '/workbench/v1/events'
        || /^\/workbench\/v1\/tasks\/[^/]+\/stream$/.test(pathname)
        || /^\/v1\/runs\/[^/]+\/stream$/.test(pathname);
      if (streamPath) {
        if (!isRequestAuthenticated(req, url)) {
          throw new WbxError('UNAUTHORIZED', 'A bearer token or local session is required', { status: 401 });
        }
        methodNotAllowed(res, 'GET, OPTIONS');
        return;
      }
      req.method = 'GET';
    }
    // The legacy /v1 surface owns its authentication and must see the original
    // path before the modern /v1 -> /workbench/v1 compatibility rewrite.
    if (await compat.handle(req, res, url)) return;
    if (pathname.startsWith('/v1/')) pathname = `/workbench/v1${pathname.slice(3)}`;
    const isPublic = PUBLIC_PATHS.has(pathname);
    if (!isPublic && !isAuthorized(req)) {
      throw new WbxError('UNAUTHORIZED', 'A bearer token or local session is required', { status: 401 });
    }
    const routeMethods = allowedRouteMethods(pathname);
    if (routeMethods && !routeMethods.includes(req.method)) {
      methodNotAllowed(res, [...routeMethods, 'OPTIONS'].join(', '));
      return;
    }
    if (pathname === '/health' || pathname === '/workbench/v1/health') {
      sendJson(res, 200, healthPayload());
      return;
    }
    if (pathname === '/') {
      // Only an actual loopback GET may mint a browser session. HEAD and
      // non-loopback clients can still read the public shell.
      if (shouldIssueLocalSession(req, requestedMethod)) ensureSession(req, res);
      serveStatic(res, 'index.html');
      return;
    }
    if (pathname === '/app.js' || pathname === '/styles.css' || pathname === '/favicon.svg') {
      serveStatic(res, pathname.slice(1));
      return;
    }
    if (pathname === '/workbench/v1/config') {
      sendJson(res, 200, { config: publicConfig(runtime.config), version: VERSION, readOnly });
      return;
    }
    const planRoute = matchCollaborationPlanRoute(req.method, pathname);
    if (planRoute) {
      const body = req.method === 'POST' ? await readJson(req, runtime.config.limits.bodyBytes) : {};
      const result = executeCollaborationPlanRoute(runtime.planService, planRoute, body, { actor: 'user' });
      sendJson(res, result.status, result.body);
      return;
    }
    const planMethods = allowedCollaborationPlanMethods(pathname);
    if (planMethods) {
      methodNotAllowed(res, [...planMethods, 'OPTIONS'].join(', '));
      return;
    }
    const recoveryRoute = matchRecoveryRoute(req.method, pathname);
    if (recoveryRoute) {
      if (!runtime.recovery) throw new WbxError('NOT_CONFIGURED', 'Recovery service is not configured', { status: 503 });
      const body = req.method === 'POST' ? await readJson(req, runtime.config.limits.bodyBytes) : {};
      const result = executeRecoveryRoute(runtime.recovery, recoveryRoute, body, { actor: 'user' });
      sendJson(res, result.status, result.body);
      return;
    }
    const recoveryMethods = allowedRecoveryMethods(pathname);
    if (recoveryMethods) {
      methodNotAllowed(res, [...recoveryMethods, 'OPTIONS'].join(', '));
      return;
    }
    if (pathname.startsWith('/workbench/v1/resources')) {
      const resources = runtime.resources;
      if (!resources) throw new WbxError('NOT_CONFIGURED', 'Resource monitoring is not configured', { status: 503 });
      const includeStale = url.searchParams.get('includeStale') === 'true';
      if (pathname === '/workbench/v1/resources/quotas' && isReadMethod) {
        sendJson(res, 200, { quotas: resources.listQuotas({ includeStale }) });
        return;
      }
      if (pathname === '/workbench/v1/resources/credits' && isReadMethod) {
        sendJson(res, 200, { credits: resources.listCreditBalances({ includeStale }) });
        return;
      }
      if (pathname === '/workbench/v1/resources/capacity' && isReadMethod) {
        sendJson(res, 200, { capacity: resources.getCapacity() });
        return;
      }
      if (pathname === '/workbench/v1/resources/snapshots' && isReadMethod) {
        const limit = clampInt(url.searchParams.get('limit'), 200, 1, 5000);
        const kind = url.searchParams.get('kind') || null;
        const sourceKey = url.searchParams.get('sourceKey') || null;
        sendJson(res, 200, { snapshots: resources.listSnapshots({ includeStale: true, includeRejected: true, kind, sourceKey, limit }) });
        return;
      }
      if (pathname === '/workbench/v1/resources/stats' && isReadMethod) {
        sendJson(res, 200, resources.stats());
        return;
      }
      if (pathname === '/workbench/v1/resources/errors' && isReadMethod) {
        const limit = clampInt(url.searchParams.get('limit'), 100, 1, 1000);
        sendJson(res, 200, { errors: resources.listCollectionErrors({ sourceKey: url.searchParams.get('sourceKey') || null, limit }) });
        return;
      }
      if (pathname === '/workbench/v1/resources/collect' && req.method === 'POST') {
        const body = await readJson(req, runtime.config.limits.bodyBytes);
        sendJson(res, 200, await resources.collectOnce({ force: body.force === true }));
        return;
      }
      methodNotAllowed(res);
      return;
    }
    if (pathname === '/workbench/v1/models' && isReadMethod) {
      sendJson(res, 200, {
        models: modelCatalog(runtime.config),
        note: 'Models are listed from local configuration. Pricing marked known=false is not zero.'
      });
      return;
    }
    if (pathname === '/workbench/v1/quota' && isReadMethod) {
      sendJson(res, 200, await aggregateQuota(runtime.executors));
      return;
    }
    if (pathname === '/workbench/v1/stats' && isReadMethod) {
      sendJson(res, 200, runtime.service.getStats());
      return;
    }
    if (pathname === '/workbench/v1/workspaces' && isReadMethod) {
      const known = runtime.service.db.all('SELECT DISTINCT workspace_path FROM tasks ORDER BY workspace_path').map((row) => row.workspace_path);
      sendJson(res, 200, { roots: runtime.config.workspaceRoots, taskWorkspaces: known });
      return;
    }
    if (pathname === '/workbench/v1/plans' && req.method === 'POST') {
      const body = await readJson(req, runtime.config.limits.bodyBytes);
      sendJson(res, 201, runtime.service.registerPlan({ planId: body.planId, revision: body.revision, actor: 'user' }));
      return;
    }
    if (pathname === '/workbench/v1/plans' && isReadMethod) {
      sendJson(res, 200, { plans: runtime.service.listPlans() });
      return;
    }
    if (pathname === '/workbench/v1/events' && req.method === 'GET') {
      streamEvents(req, res, { after: Number(url.searchParams.get('after') ?? 0), taskId: null });
      return;
    }
    if (pathname === '/workbench/v1/tasks') {
      if (isReadMethod) {
        const state = url.searchParams.get('state') || null;
        const executorId = url.searchParams.get('executorId') || null;
        const limit = clampInt(url.searchParams.get('limit'), 100, 1, 500);
        const offset = clampInt(url.searchParams.get('offset'), 0, 0, 100000);
        sendJson(res, 200, runtime.service.listTasks({ state, executorId, limit, offset }));
        return;
      }
      if (req.method === 'POST') {
        const body = await readJson(req, runtime.config.limits.bodyBytes);
        const operationId = body.operationId;
        const contract = body.contract ?? body;
        const view = runtime.service.createTask(contract, { operationId, actor: 'user' });
        sendJson(res, 201, view);
        return;
      }
      methodNotAllowed(res);
      return;
    }
    const taskMatch = pathname.match(TASK_ROUTE_PATTERN);
    if (taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1]);
      const suffix = taskMatch[2] ?? null;
      if (!suffix && isReadMethod) {
        sendJson(res, 200, runtime.service.getTaskView(taskId));
        return;
      }
      if (suffix === 'events' && isReadMethod) {
        const after = clampInt(url.searchParams.get('after'), 0, 0, Number.MAX_SAFE_INTEGER);
        const limit = clampInt(url.searchParams.get('limit'), 500, 1, 5000);
        sendJson(res, 200, runtime.service.listEvents(taskId, { after, limit }));
        return;
      }
      if (suffix === 'stream' && req.method === 'GET') {
        streamEvents(req, res, { after: Number(url.searchParams.get('after') ?? 0), taskId });
        return;
      }
      if (suffix === 'export' && isReadMethod) {
        const payload = runtime.service.exportTask(taskId);
        res.setHeader('Content-Disposition', `attachment; filename="wbx-${taskId}.json"`);
        sendJson(res, 200, payload);
        return;
      }
      if (suffix === 'reviews' && isReadMethod) {
        sendJson(res, 200, { reviews: runtime.service.listReviews(taskId) });
        return;
      }
      if (suffix === 'checks' && isReadMethod) {
        sendJson(res, 200, { checks: runtime.service.listChecks(taskId) });
        return;
      }
      if (suffix === 'attempts' && isReadMethod) {
        sendJson(res, 200, { attempts: runtime.service.listAttempts(taskId) });
        return;
      }
      if (req.method === 'POST') {
        const body = await readJson(req, runtime.config.limits.bodyBytes);
        if (suffix === 'cancel') {
          sendJson(res, 200, runtime.service.requestCancel(taskId, { ...body, actor: 'user' }));
          return;
        }
        if (suffix === 'confirm-stop') {
          sendJson(res, 200, await runtime.service.confirmStop(taskId, {
            attemptId: body.attemptId ?? null,
            stopEvidence: body.stopEvidence,
            result: body.result,
            actor: 'user'
          }));
          return;
        }
        if (suffix === 'rework') {
          sendJson(res, 200, runtime.service.requestRework(taskId, { ...body, actor: 'user' }));
          return;
        }
        if (suffix === 'resume') {
          sendJson(res, 200, runtime.service.resumeTask(taskId, { ...body, actor: 'user' }));
          return;
        }
        if (suffix === 'accept') {
          sendJson(res, 200, runtime.service.acceptTask(taskId, { ...body, actor: 'user' }));
          return;
        }
        if (suffix === 'reviews') {
          sendJson(res, 201, runtime.service.createManualReview(taskId, {
            operationId: body.operationId,
            expectedRevision: body.expectedRevision,
            expectedAttemptId: body.expectedAttemptId ?? null,
            verdict: body.verdict,
            summary: body.summary,
            reviewer: body.reviewer,
            independent: body.independent === true,
            actor: 'user'
          }));
          return;
        }
        if (suffix === 'semantic-review') {
          const result = await runtime.semanticReviews.reviewTask(taskId, {
            operationId: body.operationId,
            expectedRevision: body.expectedRevision,
            expectedAttemptId: body.expectedAttemptId ?? null,
            actor: 'independent-reviewer'
          });
          sendJson(res, 201, result);
          return;
        }
      }
      methodNotAllowed(res);
      return;
    }
    throw new WbxError('NOT_FOUND', `No route for ${req.method} ${pathname}`, { status: 404 });
  }

  function isAllowedHost(rawHost, req) {
    return hostHeaderAllowed(rawHost, {
      configuredHost: runtime.config.server.host ?? '127.0.0.1',
      localAddress: req.socket?.localAddress,
      allowedHosts: runtime.config.server.allowedHosts
    });
  }

  function healthPayload() {
    const stats = runtime.service.getStats();
    return {
      ok: true,
      service: 'workbuddy-executor-next',
      version: VERSION,
      instanceId: runtime.instanceId,
      startedAt: runtime.startedAt,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      queue: {
        running: stats.tasks.byState.running ?? 0,
        queued: stats.tasks.byState.queued ?? 0,
        waitingStop: stats.tasks.byState.waiting_stop ?? 0,
        activeWorkers: runtime.scheduler.running.size,
        maxConcurrent: runtime.config.maxConcurrent
      },
      database: runtime.db.integrity()[0] === 'ok' ? 'ok' : 'degraded',
      schedulerStarted: runtime.schedulerStarted
    };
  }

  function isAuthorized(req) {
    const header = req.headers.authorization;
    if (typeof header === 'string' && header.startsWith('Bearer ')) {
      const supplied = header.slice(7).trim();
      if (safeEqual(supplied, runtime.token)) return true;
    }
    const sessionId = parseCookies(req.headers.cookie).wbx_session;
    if (!sessionId) return false;
    const session = sessions.get(sessionId);
    if (!session) return false;
    if (session.expiresAt <= Date.now()) {
      sessions.delete(sessionId);
      return false;
    }
    session.expiresAt = Date.now() + SESSION_TTL_MS;
    return true;
  }

  function isRequestAuthenticated(req, url) {
    if (isAuthorized(req)) return true;
    const pathname = url?.pathname ?? '';
    if (pathname !== '/v1' && !pathname.startsWith('/v1/')) return false;
    // Legacy routes additionally accept x-wbx-token and ?token= from their
    // existing compatibility contract. Read-only mode must not bypass it.
    const headerToken = req.headers['x-wbx-token'];
    const queryToken = url.searchParams.get('token');
    const supplied = typeof headerToken === 'string' && headerToken.length > 0 ? headerToken : queryToken;
    return typeof supplied === 'string' && supplied.length > 0 && safeEqual(supplied, runtime.token);
  }

  function ensureSession(req, res) {
    const existing = parseCookies(req.headers.cookie).wbx_session;
    if (existing && sessions.has(existing) && sessions.get(existing).expiresAt > Date.now()) return;
    const id = crypto.randomBytes(24).toString('base64url');
    sessions.set(id, { expiresAt: Date.now() + SESSION_TTL_MS });
    res.setHeader('Set-Cookie', `wbx_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`);
    if (sessions.size > 1000) {
      const now = Date.now();
      for (const [key, session] of sessions) if (session.expiresAt <= now) sessions.delete(key);
    }
  }

  function streamEvents(req, res, { after, taskId }) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ cursor: after, taskId })}\n\n`);
    let cursor = Number.isFinite(after) && after > 0 ? after : 0;
    let closed = false;
    const poll = () => {
      if (closed) return;
      try {
        const rows = taskId
          ? runtime.service.db.all('SELECT * FROM events WHERE task_id = ? AND id > ? ORDER BY id ASC LIMIT 100', taskId, cursor)
          : runtime.service.db.all('SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT 100', cursor);
        for (const row of rows) {
          cursor = row.id;
          res.write(`id: ${row.id}\nevent: task-event\ndata: ${JSON.stringify({
            id: row.id, taskId: row.task_id, seq: row.seq, type: row.type, payload: safeParse(row.payload_json), actor: row.actor, attemptId: row.attempt_id, createdAt: row.created_at
          })}\n\n`);
        }
      } catch (error) {
        res.write(`event: error\ndata: ${JSON.stringify({ code: 'STREAM_ERROR', message: error.message })}\n\n`);
      }
    };
    const timer = setInterval(poll, 400);
    const heartbeat = setInterval(() => { if (!closed) res.write(`: heartbeat ${Date.now()}\n\n`); }, 15000);
    timer.unref?.();
    heartbeat.unref?.();
    const cleanup = () => {
      closed = true;
      clearInterval(timer);
      clearInterval(heartbeat);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    poll();
  }

  function serveStatic(res, name) {
    const safe = path.basename(name);
    const full = path.join(WEB_DIR, safe);
    if (!fs.existsSync(full)) throw new WbxError('NOT_FOUND', 'Static asset not found', { status: 404 });
    const type = MIME[path.extname(safe)] ?? 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'"
    });
    res.end(fs.readFileSync(full));
  }

  return {
    server,
    sessions,
    get url() { return boundUrl; },
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (error) => { server.off('listening', onListening); reject(error); };
        const onListening = () => {
          server.off('error', onError);
          const address = server.address();
          const host = address.address === '::' || address.address === '0.0.0.0' ? '127.0.0.1' : address.address;
          boundUrl = `http://${host}:${address.port}`;
          resolve(boundUrl);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(runtime.config.server.port, runtime.config.server.host);
      });
    },
    async close() {
      sessions.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

function parseCookies(header) {
  const output = {};
  if (typeof header !== 'string') return output;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) output[key] = decodeURIComponent(value);
  }
  return output;
}

function safeParse(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function methodNotAllowed(res, allow = null) {
  const headers = allow ? { Allow: allow } : {};
  const error = new WbxError('METHOD_NOT_ALLOWED', 'Method not allowed for this route', { status: 405 });
  sendJson(res, 405, errorEnvelope(error), headers);
}

async function readJson(req, limit) {
  const text = await readBody(req, limit);
  return parseJsonBody(text, limit);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new WbxError('PAYLOAD_TOO_LARGE', 'Request body exceeds the configured limit', { status: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', (error) => reject(new WbxError('INVALID_REQUEST', `Request body read failed: ${error.message}`, { status: 400 })));
  });
}

function clampInt(raw, fallback, min, max) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}
