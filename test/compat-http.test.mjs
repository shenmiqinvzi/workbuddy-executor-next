import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTestEnv, baseConfig, waitFor } from './helpers.mjs';
import { createLegacyHttpHandler } from '../src/compat/router.mjs';
import { mapLegacyStatus } from '../src/compat/mapping.mjs';

async function startCompatServer(t, runtime) {
  const handler = createLegacyHttpHandler(runtime);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    Promise.resolve(handler(req, res, url))
      .then((handled) => {
        if (!handled && !res.headersSent) {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not a legacy route' } }));
        }
      })
      .catch((error) => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: { code: 'TEST_SERVER_ERROR', message: error?.message ?? String(error) } }));
        } else if (!res.writableEnded) {
          res.end();
        }
      });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${address.port}`, server };
}

function authHeaders(runtime) {
  return { Authorization: `Bearer ${runtime.token}`, 'Content-Type': 'application/json' };
}

async function callJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body = null;
  if (text.length > 0) {
    try { body = JSON.parse(text); } catch { body = { raw: text }; }
  }
  return { response, body };
}

function parseSseBlock(block) {
  const lines = block.split(/\r?\n/);
  let id = null;
  let event = 'message';
  const data = [];
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id') id = value;
    else if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  if (data.length === 0) return null;
  const raw = data.join('\n');
  let parsed = raw;
  try { parsed = JSON.parse(raw); } catch { /* keep raw */ }
  return { id, event, data: parsed };
}

async function readSse(response, { until = 'done', timeoutMs = 8000 } = {}) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = '';
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`SSE read timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    while (true) {
      const { value, done } = await Promise.race([reader.read(), timeout]);
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const event = parseSseBlock(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        if (event) {
          events.push(event);
          if (event.event === until) return events;
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
    return events;
  } finally {
    if (timer) clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
}

async function submitRun(url, headers, body) {
  return callJson(`${url}/v1/runs`, { method: 'POST', headers, body: JSON.stringify(body) });
}

test('legacy HTTP surface uses the shared TaskService over real HTTP and SQLite', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  const { url } = await startCompatServer(t, runtime);
  const headers = authHeaders(runtime);

  const publicHealth = await callJson(`${url}/v1/health`);
  assert.equal(publicHealth.response.status, 200);
  assert.equal(publicHealth.body.ok, true);
  assert.equal(publicHealth.body.compatibility, true);
  assert.equal(publicHealth.body.nativeHost, false);
  assert.deepEqual(publicHealth.body.quota, { known: false, remaining: null, unit: null, source: 'unavailable' });
  assert.equal(publicHealth.body.stats.tasks.total, 0);

  const unauthorized = await callJson(`${url}/v1/runs`);
  assert.equal(unauthorized.response.status, 401);
  assert.equal(unauthorized.body.error.code, 'UNAUTHORIZED');

  const providers = await callJson(`${url}/v1/providers`, { headers });
  assert.equal(providers.response.status, 200);
  assert.equal(providers.body.nativeHost, false);
  const demoProvider = providers.body.providers.find((provider) => provider.id === 'demo');
  assert.ok(demoProvider);
  assert.equal(demoProvider.type, 'local');
  assert.equal(demoProvider.available, true);
  assert.equal(demoProvider.nativeHost, false);
  assert.equal(demoProvider.runtimeSource, 'compat_local');

  const models = await callJson(`${url}/v1/providers/demo/models`, { headers });
  assert.equal(models.response.status, 200);
  assert.equal(models.body.nativeHost, false);
  assert.equal(models.body.provider, 'demo');
  assert.equal(models.body.models.some((model) => model.id === 'demo-model'), true);

  const bind = await callJson(`${url}/v1/providers/demo/workspaces`, {
    method: 'POST', headers, body: JSON.stringify({ workspace, model: 'demo-model', title: 'Legacy workspace' })
  });
  assert.equal(bind.response.status, 200);
  assert.equal(bind.body.nativeHost, false);
  assert.equal(bind.body.binding.workspace, workspace);
  assert.equal(bind.body.binding.model, 'demo-model');
  assert.match(bind.body.binding.sessionId, /^compat_/);

  const rebound = await callJson(`${url}/v1/providers/demo/workspaces`, {
    method: 'POST', headers, body: JSON.stringify({ workspace, model: 'demo-model', title: 'Legacy workspace v2' })
  });
  assert.equal(rebound.response.status, 200);
  assert.equal(rebound.body.binding.sessionId, bind.body.binding.sessionId);
  assert.equal(rebound.body.binding.revision, 2);
  assert.equal(rebound.body.binding.title, 'Legacy workspace v2');

  const workspaces = await callJson(`${url}/v1/workspaces`, { headers });
  assert.equal(workspaces.response.status, 200);
  assert.equal(workspaces.body.workspaces.length, 1);
  assert.equal(workspaces.body.workspaces[0].workspace, workspace);

  const submitted = await submitRun(url, headers, {
    idempotencyKey: 'compat-http-run-1',
    task: 'Produce the legacy text output',
    workspace,
    model: 'demo-model',
    output: 'text',
    timeoutSeconds: 30,
    acceptanceCommands: []
  });
  assert.equal(submitted.response.status, 201);
  const runId = submitted.body.run.id;
  assert.equal(submitted.body.run.nativeHost, false);
  assert.equal(submitted.body.run.workspace, workspace);

  const waited = await callJson(`${url}/v1/runs/${runId}/wait?timeoutSeconds=10`, { headers });
  assert.equal(waited.response.status, 200);
  assert.equal(waited.body.timedOut, false);
  assert.equal(waited.body.run.status, 'completed');
  assert.equal(waited.body.run.review, 'passed');
  assert.equal(waited.body.run.result.text, 'Demo task completed.');
  assert.equal(waited.body.run.stopConfirmed, true);
  assert.equal(waited.body.run.usage.credits, null);
  assert.equal(waited.body.run.usage.source, 'unavailable');

  const got = await callJson(`${url}/v1/runs/${runId}`, { headers });
  assert.equal(got.response.status, 200);
  assert.equal(got.body.run.id, runId);

  const status = await callJson(`${url}/v1/runs/${runId}/status`, { headers });
  assert.equal(status.response.status, 200);
  assert.equal(status.body.statusView.remoteStopped, true);
  assert.equal(status.body.statusView.run.id, runId);

  const events = await callJson(`${url}/v1/runs/${runId}/events?after=0&limit=100`, { headers });
  assert.equal(events.response.status, 200);
  assert.equal(events.body.events.length > 0, true);
  assert.equal(events.body.run.id, runId);
  assert.equal(typeof events.body.nextCursor, 'number');

  const artifact = await fetch(`${url}/v1/runs/${runId}/artifacts/0`, { headers });
  assert.equal(artifact.status, 200);
  assert.equal(artifact.headers.get('x-artifact-sha256').length > 0, true);
  assert.equal(await artifact.text(), 'demo output\n');

  const beforeIndependent = runtime.service.getTaskView(runId);
  runtime.service.createManualReview(runId, {
    operationId: 'compat-http-independent-review',
    expectedRevision: beforeIndependent.revision,
    expectedAttemptId: beforeIndependent.currentAttempt.id,
    verdict: 'passed',
    summary: 'Server-verified independent review fixture.',
    reviewer: 'fixture-verified-reviewer',
    independent: true,
    reviewerIndependentVerified: true,
    actor: 'test'
  });
  const accepted = await callJson(`${url}/v1/runs/${runId}/accept`, {
    method: 'POST', headers, body: JSON.stringify({ note: 'Legacy acceptance verified by test' })
  });
  assert.equal(accepted.response.status, 200);
  assert.equal(accepted.body.run.status, 'completed');
  assert.equal(accepted.body.run.review, 'accepted');
  assert.equal(accepted.body.run.allowedActions.includes('accept'), false);

  const acceptAgain = await callJson(`${url}/v1/runs/${runId}/accept`, {
    method: 'POST', headers, body: JSON.stringify({ note: 'Legacy acceptance verified by test' })
  });
  assert.equal(acceptAgain.response.status, 200);
  assert.equal(acceptAgain.body.run.review, 'accepted');

  const reworkAccepted = await callJson(`${url}/v1/runs/${runId}/rework`, {
    method: 'POST', headers, body: JSON.stringify({ feedback: 'Should not run after acceptance' })
  });
  assert.equal(reworkAccepted.response.status, 409);
  assert.equal(reworkAccepted.body.error.code, 'INVALID_TRANSITION');
});

test('legacy idempotency maps to deterministic task identity and rejects conflicts', async (t) => {
  const { runtime } = createTestEnv(t);
  const { url } = await startCompatServer(t, runtime);
  const headers = authHeaders(runtime);

  const first = await submitRun(url, headers, {
    idempotencyKey: 'compat-idem-1',
    task: 'First task body',
    output: 'text',
    timeoutSeconds: 30
  });
  assert.equal(first.response.status, 201);
  const runId = first.body.run.id;
  assert.match(runId, /^legacy_/);
  await callJson(`${url}/v1/runs/${runId}/wait?timeoutSeconds=10`, { headers });

  const same = await submitRun(url, headers, {
    idempotencyKey: 'compat-idem-1',
    task: 'First task body',
    output: 'text',
    timeoutSeconds: 30
  });
  assert.equal(same.response.status, 201);
  assert.equal(same.body.run.id, runId);

  const conflict = await submitRun(url, headers, {
    idempotencyKey: 'compat-idem-1',
    task: 'A different task body',
    output: 'text',
    timeoutSeconds: 30
  });
  assert.equal(conflict.response.status, 409);
  assert.equal(['OPERATION_CONFLICT', 'TASK_CONFLICT'].includes(conflict.body.error.code), true);

  const list = await callJson(`${url}/v1/runs`, { headers });
  assert.equal(list.response.status, 200);
  assert.equal(list.body.runs.length, 1);
  assert.equal(list.body.runs[0].id, runId);
  assert.equal(list.body.nativeHost, false);
});

test('legacy SSE supports cursor and Last-Event-ID without duplicating events', async (t) => {
  const demo = baseConfig('sse').executors.demo;
  const { runtime, workspace } = createTestEnv(t, { executors: { demo: { ...demo, delayMs: 250 } } });
  const { url } = await startCompatServer(t, runtime);
  const headers = authHeaders(runtime);

  const submitted = await submitRun(url, headers, {
    idempotencyKey: 'compat-sse-1',
    task: 'Stream the lifecycle',
    workspace,
    model: 'demo-model',
    timeoutSeconds: 30
  });
  assert.equal(submitted.response.status, 201);
  const runId = submitted.body.run.id;
  await waitFor(async () => {
    const current = await callJson(`${url}/v1/runs/${runId}`, { headers });
    return ['running', 'cancel_requested'].includes(current.body.run?.status) ? current : null;
  }, { message: 'legacy run to start' });

  const controller = new AbortController();
  const streamResponse = await fetch(`${url}/v1/runs/${runId}/stream?after=0`, {
    headers: { ...headers, Accept: 'text/event-stream', 'Last-Event-ID': '0' },
    signal: controller.signal
  });
  assert.equal(streamResponse.status, 200);
  assert.match(streamResponse.headers.get('content-type'), /text\/event-stream/);
  const events = await readSse(streamResponse, { until: 'done' });
  assert.equal(events[0].event, 'hello');
  assert.equal(events[0].data.runId, runId);
  assert.equal(events.some((event) => event.event === 'done'), true);
  const taskEvents = events.filter((event) => event.id !== null && event.id !== undefined);
  assert.equal(taskEvents.length > 0, true);
  for (let i = 1; i < taskEvents.length; i += 1) {
    assert.equal(Number(taskEvents[i].id) > Number(taskEvents[i - 1].id), true);
  }
  const lastId = Number(taskEvents[taskEvents.length - 1].id);

  const resumed = await fetch(`${url}/v1/runs/${runId}/stream?after=${lastId}`, {
    headers: { ...headers, Accept: 'text/event-stream', 'Last-Event-ID': String(lastId) },
    signal: AbortSignal.timeout(5000)
  });
  const resumedEvents = await readSse(resumed, { until: 'done' });
  assert.equal(resumedEvents[0].event, 'hello');
  assert.equal(resumedEvents[0].data.cursor, lastId);
  assert.equal(resumedEvents.filter((event) => event.id !== null && Number(event.id) <= lastId).length, 0);
  assert.equal(resumedEvents.some((event) => event.event === 'done'), true);
});

test('cancel is non-success until stop is confirmed and unknown stays uncertain', async (t) => {
  const demo = baseConfig('cancel').executors.demo;
  const { runtime, workspace } = createTestEnv(t, {
    maxConcurrent: 1,
    executors: { demo: { ...demo, delayMs: 900 } }
  });
  const { url } = await startCompatServer(t, runtime);
  const headers = authHeaders(runtime);

  const submitted = await submitRun(url, headers, {
    idempotencyKey: 'compat-cancel-1',
    task: 'Cancel this run',
    workspace,
    model: 'demo-model',
    timeoutSeconds: 30
  });
  const runId = submitted.body.run.id;
  await waitFor(async () => {
    const current = await callJson(`${url}/v1/runs/${runId}`, { headers });
    return current.body.run?.status === 'running' ? current : null;
  }, { message: 'legacy run to be running' });

  const cancelled = await callJson(`${url}/v1/runs/${runId}/cancel`, {
    method: 'POST', headers, body: JSON.stringify({ reason: 'test cancellation' })
  });
  assert.equal(cancelled.response.status, 200);
  assert.equal(cancelled.body.run.status, 'cancel_requested');
  assert.equal(cancelled.body.run.stopConfirmed, false);

  const finished = await callJson(`${url}/v1/runs/${runId}/wait?timeoutSeconds=10`, { headers });
  assert.equal(finished.response.status, 200);
  assert.equal(finished.body.run.status, 'cancelled');
  assert.equal(finished.body.run.stopConfirmed, true);

  assert.equal(mapLegacyStatus({ state: 'waiting_stop', cancelRequested: false }).status, 'blocked');
  assert.equal(mapLegacyStatus({ state: 'waiting_stop', cancelRequested: false }).holdsCapacity, true);
  assert.equal(mapLegacyStatus({ state: 'unknown' }).status, 'uncertain');
  assert.equal(mapLegacyStatus({ state: 'needs_review' }, { outputOk: false, enforceOutput: true }).status, 'failed');

  const unknownDemo = baseConfig('unknown').executors.demo;
  const unknownEnv = createTestEnv(t, { executors: { demo: { ...unknownDemo, unknown: true } } });
  const unknownServer = await startCompatServer(t, unknownEnv.runtime);
  const unknownHeaders = authHeaders(unknownEnv.runtime);
  const unknownSubmit = await submitRun(unknownServer.url, unknownHeaders, {
    idempotencyKey: 'compat-unknown-1',
    task: 'Unknown outcome',
    workspace: unknownEnv.workspace,
    model: 'demo-model',
    timeoutSeconds: 30
  });
  const unknownRun = unknownSubmit.body.run;
  const unknownWait = await callJson(`${unknownServer.url}/v1/runs/${unknownRun.id}/wait?timeoutSeconds=10`, { headers: unknownHeaders });
  assert.equal(unknownWait.response.status, 200);
  assert.equal(unknownWait.body.run.status, 'uncertain');
  assert.notEqual(unknownWait.body.run.status, 'completed');
  assert.equal(unknownWait.body.run.error.code, 'OUTCOME_UNKNOWN');
  assert.equal(unknownWait.body.run.stopConfirmed, false);
});
