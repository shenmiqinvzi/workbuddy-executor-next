import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WbxError, asWbxError, errorEnvelope, parseJsonBody, randomId, safeEqual } from '../util.mjs';
import { modelCatalog, publicConfig } from '../config.mjs';
import { aggregateQuota } from '../core/quota.mjs';

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PUBLIC_PATHS = new Set(['/health', '/workbench/v1/health', '/', '/app.js', '/styles.css', '/favicon.svg']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8'
};

export function createHttpApp(runtime, { logger = runtime.logger } = {}) {
  const sessions = new Map();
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
    if (pathname.startsWith('/v1/')) pathname = `/workbench/v1${pathname.slice(3)}`;
    const isPublic = PUBLIC_PATHS.has(pathname);
    const origin = req.headers.origin;
    if (origin) {
      const expected = `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`;
      const allowed = runtime.config.server.allowedOrigins ?? [];
      if (origin !== expected && !allowed.includes(origin)) {
        throw new WbxError('FORBIDDEN', 'Cross-origin requests are not allowed', { status: 403 });
      }
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { Allow: 'GET, POST, OPTIONS' });
      res.end();
      return;
    }
    if (!isPublic && !isAuthorized(req)) {
      throw new WbxError('UNAUTHORIZED', 'A bearer token or local session is required', { status: 401 });
    }
    if (pathname === '/health' || pathname === '/workbench/v1/health') {
      sendJson(res, 200, healthPayload());
      return;
    }
    if (pathname === '/' && req.method === 'GET') {
      ensureSession(req, res);
      serveStatic(res, 'index.html');
      return;
    }
    if (pathname === '/app.js' || pathname === '/styles.css' || pathname === '/favicon.svg') {
      serveStatic(res, pathname.slice(1));
      return;
    }
    if (pathname === '/workbench/v1/config' && req.method === 'GET') {
      sendJson(res, 200, { config: publicConfig(runtime.config), version: VERSION });
      return;
    }
    if (pathname === '/workbench/v1/models' && req.method === 'GET') {
      sendJson(res, 200, {
        models: modelCatalog(runtime.config),
        note: 'Models are listed from local configuration. Pricing marked known=false is not zero.'
      });
      return;
    }
    if (pathname === '/workbench/v1/quota' && req.method === 'GET') {
      sendJson(res, 200, await aggregateQuota(runtime.executors));
      return;
    }
    if (pathname === '/workbench/v1/stats' && req.method === 'GET') {
      sendJson(res, 200, runtime.service.getStats());
      return;
    }
    if (pathname === '/workbench/v1/workspaces' && req.method === 'GET') {
      const known = runtime.service.db.all('SELECT DISTINCT workspace_path FROM tasks ORDER BY workspace_path').map((row) => row.workspace_path);
      sendJson(res, 200, { roots: runtime.config.workspaceRoots, taskWorkspaces: known });
      return;
    }
    if (pathname === '/workbench/v1/plans' && req.method === 'POST') {
      const body = await readJson(req, runtime.config.limits.bodyBytes);
      sendJson(res, 201, runtime.service.registerPlan({ planId: body.planId, revision: body.revision, actor: 'user' }));
      return;
    }
    if (pathname === '/workbench/v1/plans' && req.method === 'GET') {
      sendJson(res, 200, { plans: runtime.service.listPlans() });
      return;
    }
    if (pathname === '/workbench/v1/events' && req.method === 'GET') {
      streamEvents(req, res, { after: Number(url.searchParams.get('after') ?? 0), taskId: null });
      return;
    }
    if (pathname === '/workbench/v1/tasks') {
      if (req.method === 'GET') {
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
    const taskMatch = pathname.match(/^\/workbench\/v1\/tasks\/([^/]+)(?:\/(events|stream|export|cancel|confirm-stop|rework|resume|accept|reviews|checks|attempts))?$/);
    if (taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1]);
      const suffix = taskMatch[2] ?? null;
      if (!suffix && req.method === 'GET') {
        sendJson(res, 200, runtime.service.getTaskView(taskId));
        return;
      }
      if (suffix === 'events' && req.method === 'GET') {
        const after = clampInt(url.searchParams.get('after'), 0, 0, Number.MAX_SAFE_INTEGER);
        const limit = clampInt(url.searchParams.get('limit'), 500, 1, 5000);
        sendJson(res, 200, runtime.service.listEvents(taskId, { after, limit }));
        return;
      }
      if (suffix === 'stream' && req.method === 'GET') {
        streamEvents(req, res, { after: Number(url.searchParams.get('after') ?? 0), taskId });
        return;
      }
      if (suffix === 'export' && req.method === 'GET') {
        const payload = runtime.service.exportTask(taskId);
        res.setHeader('Content-Disposition', `attachment; filename="wbx-${taskId}.json"`);
        sendJson(res, 200, payload);
        return;
      }
      if (suffix === 'reviews' && req.method === 'GET') {
        sendJson(res, 200, { reviews: runtime.service.listReviews(taskId) });
        return;
      }
      if (suffix === 'checks' && req.method === 'GET') {
        sendJson(res, 200, { checks: runtime.service.listChecks(taskId) });
        return;
      }
      if (suffix === 'attempts' && req.method === 'GET') {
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
          sendJson(res, 201, runtime.service.createManualReview(taskId, { ...body, actor: 'user' }));
          return;
        }
      }
      methodNotAllowed(res);
      return;
    }
    throw new WbxError('NOT_FOUND', `No route for ${req.method} ${pathname}`, { status: 404 });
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

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function methodNotAllowed(res) {
  throw new WbxError('METHOD_NOT_ALLOWED', 'Method not allowed for this route', { status: 405 });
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
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}
