import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTestEnv, baseConfig, waitFor } from './helpers.mjs';
import { createLegacyHttpHandler } from '../src/compat/router.mjs';
import { AgentHubClient, AgentHubClientError } from '../src/compat/client.mjs';

async function startCompatServer(t, runtime) {
  const handler = createLegacyHttpHandler(runtime);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    Promise.resolve(handler(req, res, url))
      .then((handled) => {
        if (!handled && !res.headersSent) {
          res.statusCode = 404;
          res.end('not found');
        }
      })
      .catch((error) => {
        if (!res.headersSent) {
          res.statusCode = 500;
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
  return `http://127.0.0.1:${address.port}`;
}

test('AgentHubClient drives the real legacy HTTP/SSE surface and SQLite runtime', async (t) => {
  const { runtime, workspace, configPath } = createTestEnv(t);
  const url = await startCompatServer(t, runtime);
  const client = new AgentHubClient({ baseUrl: url, token: runtime.token, timeoutMs: 5000 });

  const health = await client.health();
  assert.equal(health.ok, true);
  assert.equal(health.quota.known, false);
  assert.equal(health.quota.remaining, null);

  const providers = await client.providers();
  assert.equal(providers.providers.some((provider) => provider.id === 'demo'), true);

  const models = await client.models(null, { provider: 'demo' });
  assert.equal(models.models.some((model) => model.id === 'demo-model'), true);

  const binding = await client.bindWorkspace({ provider: 'demo', workspace, model: 'demo-model', title: 'Client workspace' });
  assert.equal(binding.workspace, workspace);
  assert.match(binding.sessionId, /^compat_/);
  const workspaces = await client.workspaces({ provider: 'demo' });
  assert.equal(workspaces.workspaces.some((item) => item.sessionId === binding.sessionId), true);

  const submitted = await client.submit({
    idempotencyKey: 'compat-client-run-1',
    task: 'Client task',
    workspace,
    model: 'demo-model',
    output: 'text',
    timeoutSeconds: 30
  });
  assert.match(submitted.id, /^legacy_/);
  const waited = await client.wait(submitted.id, { timeoutSeconds: 10 });
  assert.equal(waited.status, 'completed');
  assert.equal(waited.timedOut, false);
  assert.equal(waited.review, 'passed');

  const got = await client.get(submitted.id);
  assert.equal(got.id, submitted.id);
  const list = await client.list({ provider: 'demo' });
  assert.equal(list.runs.some((run) => run.id === submitted.id), true);
  const events = await client.events(submitted.id, { after: 0, limit: 100 });
  assert.equal(events.events.length > 0, true);

  const streamed = [];
  for await (const event of client.stream(submitted.id, { after: 0 })) {
    streamed.push(event);
    if (event.event === 'done') break;
  }
  assert.equal(streamed[0].event, 'hello');
  assert.equal(streamed.some((event) => event.event === 'done'), true);

  const reworked = await client.rework(submitted.id, 'Run the local fixture again');
  assert.equal(['queued', 'running', 'completed'].includes(reworked.status), true);
  const afterRework = await client.wait(submitted.id, { timeoutSeconds: 10 });
  assert.equal(afterRework.status, 'completed');
  assert.equal(afterRework.review, 'passed');

  const beforeIndependent = runtime.service.getTaskView(submitted.id);
  runtime.service.createManualReview(submitted.id, {
    operationId: 'compat-client-independent-review',
    expectedRevision: beforeIndependent.revision,
    expectedAttemptId: beforeIndependent.currentAttempt.id,
    verdict: 'passed',
    summary: 'Server-verified independent review fixture.',
    reviewer: 'fixture-verified-reviewer',
    independent: true,
    reviewerIndependentVerified: true,
    actor: 'test'
  });
  const accepted = await client.accept(submitted.id, 'Accepted by client test', { source: 'compat-client-test' });
  assert.equal(accepted.status, 'completed');
  assert.equal(accepted.review, 'accepted');

  const completed = await client.run({
    idempotencyKey: 'compat-client-run-2',
    task: 'Run through the convenience method',
    workspace,
    model: 'demo-model',
    timeoutSeconds: 30
  }, { timeoutMs: 10000 });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.timedOut, false);

  const discovered = AgentHubClient.local({ configPath, baseUrl: url });
  assert.equal(discovered.token, runtime.token);
  assert.equal(discovered.baseUrl, url);
  const discoveredHealth = await discovered.health();
  assert.equal(discoveredHealth.ok, true);
});

test('AgentHubClient dependency-injects fetch, validates idempotency, and omits tokens from errors', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const client = new AgentHubClient({ baseUrl: 'http://127.0.0.1:1/', token: 'test-token', fetch: fakeFetch });
  const result = await client.health();
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:1/v1/health');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-token');

  await assert.rejects(
    () => client.submit({ task: 'missing key' }),
    (error) => error instanceof AgentHubClientError && error.code === 'IDEMPOTENCY_KEY_REQUIRED'
  );

  const failing = new AgentHubClient({
    baseUrl: 'http://127.0.0.1:1',
    token: 'do-not-leak-this-token',
    fetch: async () => new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid bearer token' } }), { status: 401 })
  });
  await assert.rejects(
    () => failing.providers(),
    (error) => error instanceof AgentHubClientError
      && error.status === 401
      && error.code === 'UNAUTHORIZED'
      && !String(error.message).includes('do-not-leak-this-token')
  );
});

test('AgentHubClient cancel and run timeout keep non-terminal states explicit', async (t) => {
  const demo = baseConfig('client-cancel').executors.demo;
  const { runtime, workspace } = createTestEnv(t, {
    maxConcurrent: 1,
    executors: { demo: { ...demo, delayMs: 3000 } }
  });
  const url = await startCompatServer(t, runtime);
  const client = new AgentHubClient({ baseUrl: url, token: runtime.token, timeoutMs: 5000 });

  const submitted = await client.submit({
    idempotencyKey: 'compat-client-cancel-1',
    task: 'Client cancel',
    workspace,
    model: 'demo-model',
    timeoutSeconds: 30
  });
  await waitFor(async () => {
    const current = await client.get(submitted.id);
    return current.status === 'running' ? current : null;
  }, { message: 'client run to be running' });

  const cancelled = await client.cancel(submitted.id, 'client requested cancellation');
  assert.equal(cancelled.status, 'cancel_requested');
  assert.equal(cancelled.stopConfirmed, false);
  const finished = await client.wait(submitted.id, { timeoutSeconds: 10 });
  assert.equal(finished.status, 'cancelled');
  assert.equal(finished.stopConfirmed, true);

  const timed = await client.run({
    idempotencyKey: 'compat-client-cancel-2',
    task: 'Client run timeout',
    workspace,
    model: 'demo-model',
    timeoutSeconds: 30
  }, { timeoutMs: 100, pollTimeoutSeconds: 1 });
  assert.equal(['queued', 'running'].includes(timed.status), true);
  assert.equal(timed.timedOut, true);
});
