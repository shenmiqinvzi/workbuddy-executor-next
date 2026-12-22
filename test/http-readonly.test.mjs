import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestEnv, contractFor } from './helpers.mjs';
import { createHttpApp, isLoopbackAddress, shouldIssueLocalSession } from '../src/gateway/http-server.mjs';

test('read-only gateway rejects every mutation before routing and never starts background work', async (t) => {
  const { runtime, workspace } = createTestEnv(t, {
    server: { host: '127.0.0.1', port: 0, readOnly: true }
  });
  assert.equal(runtime.readOnly, true);
  assert.equal(runtime.schedulerStarted, false);
  assert.equal(runtime.scheduler.running.size, 0);
  const app = createHttpApp(runtime);
  const url = await app.listen();
  t.after(() => app.close());
  const auth = { Authorization: `Bearer ${runtime.token}` };
  const before = runtime.service.listTasks({ limit: 500 }).tasks.length;

  const anonymous = await fetch(`${url}/workbench/v1/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contract: contractFor(workspace), operationId: 'op-readonly-anon' })
  });
  assert.equal(anonymous.status, 401);

  for (const [method, requestPath, body] of [
    ['POST', '/workbench/v1/tasks', { contract: contractFor(workspace), operationId: 'op-readonly-create' }],
    ['POST', '/v1/runs', { contract: contractFor(workspace), operationId: 'op-readonly-legacy' }],
    ['POST', '/workbench/v1/resources/collect', { force: true }],
    ['PUT', '/workbench/v1/stats', {}]
  ]) {
    const response = await fetch(`${url}${requestPath}`, {
      method,
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    assert.equal(response.status, 405, `${method} ${requestPath}`);
    assert.match(response.headers.get('allow') ?? '', /GET, HEAD, OPTIONS/);
    assert.equal((await response.json()).error.code, 'READ_ONLY_MODE');
  }
  assert.equal(runtime.service.listTasks({ limit: 500 }).tasks.length, before);

  const options = await fetch(`${url}/workbench/v1/tasks`, { method: 'OPTIONS' });
  assert.equal(options.status, 204);
  assert.match(options.headers.get('allow') ?? '', /GET, HEAD, OPTIONS/);

  const config = await fetch(`${url}/workbench/v1/config`, { headers: auth });
  assert.equal(config.status, 200);
  const configBody = await config.json();
  assert.equal(configBody.readOnly, true);
  assert.equal(configBody.config.server.readOnly, true);

  const list = await fetch(`${url}/workbench/v1/tasks`, { headers: auth });
  assert.equal(list.status, 200);
  assert.equal((await list.json()).tasks.length, before);

  const headEvents = await fetch(`${url}/workbench/v1/events`, { method: 'HEAD', headers: auth });
  assert.equal(headEvents.status, 405);
  assert.match(headEvents.headers.get('allow') ?? '', /GET, OPTIONS/);
});

test('local session minting requires an actual loopback GET and never a HEAD request', async (t) => {
  const { runtime } = createTestEnv(t, {
    server: { host: '127.0.0.1', port: 0, readOnly: true }
  });
  const app = createHttpApp(runtime);
  const url = await app.listen();
  t.after(() => app.close());

  const getRoot = await fetch(`${url}/`, { method: 'GET' });
  assert.equal(getRoot.status, 200);
  assert.match(getRoot.headers.get('set-cookie') ?? '', /wbx_session=/);

  const headRoot = await fetch(`${url}/`, { method: 'HEAD' });
  assert.equal(headRoot.status, 200);
  assert.equal(headRoot.headers.get('set-cookie'), null);

  // Read-only HEAD stays a read method for most GET routes but must still be
  // represented as HEAD when deciding whether to mint a browser session.
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.0.2.10'), false);
  assert.equal(shouldIssueLocalSession({ method: 'GET', socket: { remoteAddress: '127.0.0.1' } }), true);
  assert.equal(shouldIssueLocalSession({ method: 'HEAD', socket: { remoteAddress: '127.0.0.1' } }), false);
  assert.equal(shouldIssueLocalSession({ method: 'GET', socket: { remoteAddress: '192.0.2.10' } }), false);
});
