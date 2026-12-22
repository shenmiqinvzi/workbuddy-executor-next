import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestEnv, contractFor } from './helpers.mjs';
import { createHttpApp } from '../src/gateway/http-server.mjs';

test('HTTP recovery routes require auth, expose audits, use a trusted actor and support the /v1 alias', async (t) => {
  const { runtime, workspace } = createTestEnv(t, { maxConcurrent: 1, queue: { pollIntervalMs: 50, leaseSeconds: 30 } });
  await runtime.scheduler.stop({ drain: false, timeoutMs: 1000 });
  const app = createHttpApp(runtime);
  const url = await app.listen();
  t.after(() => app.close());
  const headers = { Authorization: `Bearer ${runtime.token}`, 'Content-Type': 'application/json' };

  const task = runtime.service.createTask(contractFor(workspace, { title: 'recovery HTTP' }), {
    operationId: 'recovery-http-create',
    actor: 'requester'
  });

  assert.equal((await fetch(`${url}/workbench/v1/recovery/operations`)).status, 401);
  const list = await fetch(`${url}/workbench/v1/recovery/operations?taskId=${encodeURIComponent(task.id)}`, { headers });
  assert.equal(list.status, 200);
  const listBody = await list.json();
  assert.equal(listBody.total, 1);
  assert.equal(listBody.operations[0].operationId, 'recovery-http-create');
  assert.equal(listBody.operations[0].taskId, task.id);

  const observe = await fetch(`${url}/v1/recovery/operations/recovery-http-create/observe`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ operationId: 'recovery-http-observe', actor: 'spoofed-body-actor', reason: 'HTTP integration check' })
  });
  assert.equal(observe.status, 200);
  const observed = await observe.json();
  assert.equal(observed.actor, 'user');
  assert.equal(observed.action, 'observe');

  const shown = await fetch(`${url}/workbench/v1/recovery/operations/recovery-http-create/show`, { headers });
  assert.equal(shown.status, 200);
  const shownBody = await shown.json();
  assert.equal(shownBody.operation.operationId, 'recovery-http-create');
  assert.equal(shownBody.recoveryActions.length, 1);

  const history = await fetch(`${url}/workbench/v1/recovery/operations/recovery-http-create/history`, { headers });
  assert.equal(history.status, 200);
  assert.equal((await history.json()).actions.length, 1);

  const invalid = await fetch(`${url}/workbench/v1/recovery/operations/recovery-http-create/close`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ operationId: 'recovery-http-close', expectedRevision: task.revision, actor: 'spoofed', reason: 'missing confirm' })
  });
  assert.equal(invalid.status, 409);
  assert.equal((await invalid.json()).error.code, 'CONFIRMATION_REQUIRED');
});
