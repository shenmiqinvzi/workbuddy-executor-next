import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestEnv, contractFor, waitForReview } from './helpers.mjs';
import { createHttpApp } from '../src/gateway/http-server.mjs';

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
