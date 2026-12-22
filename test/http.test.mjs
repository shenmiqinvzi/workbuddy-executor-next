import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTestEnv, contractFor, waitForReview } from './helpers.mjs';
import { createHttpApp, hostHeaderAllowed } from '../src/gateway/http-server.mjs';

test('HTTP gateway enforces auth, serves the workbench, and completes a task over the API', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  const app = createHttpApp(runtime);
  const url = await app.listen();
  t.after(() => app.close());
  const headers = { Authorization: `Bearer ${runtime.token}`, 'Content-Type': 'application/json' };

  const health = await fetch(`${url}/health`);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.database, 'ok');

  const unauthorized = await fetch(`${url}/workbench/v1/tasks`);
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.json()).error.code, 'UNAUTHORIZED');

  const root = await fetch(`${url}/`);
  assert.equal(root.status, 200);
  assert.equal(root.headers.get('x-frame-options'), 'DENY');
  assert.match(root.headers.get('content-security-policy'), /default-src 'self'/);
  const cookie = root.headers.get('set-cookie');
  assert.match(cookie, /wbx_session=/);
  assert.match(cookie, /HttpOnly/);
  const cookieOnly = await fetch(`${url}/workbench/v1/config`, { headers: { Cookie: cookie.split(';')[0] } });
  assert.equal(cookieOnly.status, 200);

  const tasks = await fetch(`${url}/v1/tasks`, { headers });
  assert.equal(tasks.status, 200);
  assert.deepEqual((await tasks.json()).tasks, []);

  const createdResponse = await fetch(`${url}/workbench/v1/tasks`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ contract: contractFor(workspace), operationId: 'op-http-create' })
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(created.state, 'queued');

  const review = await waitForReview(runtime.service, created.id, { timeoutMs: 8000 });
  const viewResponse = await fetch(`${url}/workbench/v1/tasks/${created.id}`, { headers });
  assert.equal(viewResponse.status, 200);
  assert.equal((await viewResponse.json()).latestReview.verdict, 'manual_required');

  const acceptedResponse = await fetch(`${url}/workbench/v1/tasks/${created.id}/accept`, {
    method: 'POST', headers, body: JSON.stringify({
      operationId: 'op-http-accept', expectedRevision: review.revision, expectedAttemptId: review.currentAttempt.id
    })
  });
  assert.equal(acceptedResponse.status, 409, 'acceptance must require at least one passed command check');

  const exportResponse = await fetch(`${url}/workbench/v1/tasks/${created.id}/export`, { headers });
  assert.equal(exportResponse.status, 200);
  const exported = await exportResponse.json();
  assert.equal(exported.task.id, created.id);
  assert.equal(exported.events.length > 0, true);

  const badOrigin = await fetch(`${url}/workbench/v1/tasks`, {
    method: 'POST',
    headers: { ...headers, Origin: 'http://evil.example' },
    body: JSON.stringify({ contract: contractFor(workspace), operationId: 'op-http-origin' })
  });
  assert.equal(badOrigin.status, 403);
});

test('HTTP SSE stream emits a hello event and task events', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  const app = createHttpApp(runtime);
  const url = await app.listen();
  t.after(() => app.close());
  const headers = { Authorization: `Bearer ${runtime.token}`, 'Content-Type': 'application/json' };
  const created = runtime.service.createTask(contractFor(workspace), { operationId: 'op-sse-task', actor: 'test' });
  const controller = new AbortController();
  const response = await fetch(`${url}/workbench/v1/tasks/${created.id}/stream?after=0`, { headers, signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const reader = response.body.getReader();
  const { value } = await reader.read();
  const text = Buffer.from(value).toString('utf8');
  assert.match(text, /event: hello/);
  controller.abort();
  await reader.cancel().catch(() => {});
});

test('HTTP gateway rejects an untrusted Host before issuing a local session or reaching legacy routes', async (t) => {
  const { runtime } = createTestEnv(t);
  const app = createHttpApp(runtime);
  const url = new URL(await app.listen());
  t.after(() => app.close());

  const rawRequest = (requestPath, host) => new Promise((resolve, reject) => {
    const request = http.request({
      hostname: url.hostname,
      port: Number(url.port),
      path: requestPath,
      method: 'GET',
      headers: { Host: host, Origin: `http://${host}` }
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    request.on('error', reject);
    request.end();
  });

  const host = `attacker.example:${url.port}`;
  for (const requestPath of ['/', '/v1/health']) {
    const raw = await rawRequest(requestPath, host);
    assert.equal(raw.status, 403);
    assert.equal(raw.headers['set-cookie'], undefined, 'a rejected Host must never receive a session cookie');
    assert.equal(JSON.parse(raw.body).error.code, 'FORBIDDEN');
  }
});

test('Host validation binds loopback names to the local socket and accepts explicit LAN aliases', () => {
  const wildcardLan = { configuredHost: '0.0.0.0', localAddress: '192.0.2.10', allowedHosts: [] };
  assert.equal(hostHeaderAllowed('127.0.0.1:18765', wildcardLan), false, 'remote client cannot claim loopback');
  assert.equal(hostHeaderAllowed('localhost:18765', wildcardLan), false);
  assert.equal(hostHeaderAllowed('192.0.2.10:18765', wildcardLan), true);
  assert.equal(hostHeaderAllowed('127.0.0.1:18765', {
    configuredHost: '0.0.0.0', localAddress: '127.0.0.1', allowedHosts: []
  }), true, 'a real loopback connection may use a loopback name');
  assert.equal(hostHeaderAllowed('localhost:18765', {
    configuredHost: '127.0.0.1', localAddress: '::ffff:127.0.0.1', allowedHosts: []
  }), true);
  assert.equal(hostHeaderAllowed('[::1]:18765', {
    configuredHost: '::1', localAddress: '::1', allowedHosts: []
  }), true);
  assert.equal(hostHeaderAllowed('gateway.internal:18765', {
    configuredHost: '0.0.0.0', localAddress: '192.0.2.10', allowedHosts: ['gateway.internal:18765']
  }), true, 'explicit operator aliases remain available');
});
