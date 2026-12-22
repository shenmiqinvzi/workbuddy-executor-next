import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { makeTempDir, baseConfig, contractFor, waitForReview } from './helpers.mjs';
import { createRuntime } from '../src/runtime.mjs';
import { createNullLogger } from '../src/logger.mjs';
import { createLegacyHttpHandler } from '../src/compat/router.mjs';
import { initCompatSchema, COMPAT_SCHEMA_VERSION } from '../src/compat/schema.mjs';

async function listenCompat(runtime) {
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
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve()))
  };
}

test('compat schema is additive/idempotent and workspace bindings survive a runtime restart', async (t) => {
  const root = makeTempDir('wbx-compat-restart-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const configPath = path.join(root, 'wbx.config.json');
  fs.writeFileSync(configPath, JSON.stringify(baseConfig(root), null, 2), 'utf8');
  let runtime = null;
  let server = null;
  t.after(async () => {
    try { await server?.close(); } catch { /* ignore */ }
    try { await runtime?.close({ drain: false, timeoutMs: 2000 }); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true });
  });

  runtime = createRuntime({ configPath, startScheduler: true, acquireLock: true, logger: createNullLogger() });
  server = await listenCompat(runtime);
  const headers = { Authorization: `Bearer ${runtime.token}`, 'Content-Type': 'application/json' };

  const modernTask = runtime.service.createTask(contractFor(workspace), { operationId: 'compat-restart-modern-task', actor: 'test' });
  await waitForReview(runtime.service, modernTask.id, { timeoutMs: 8000 });

  const bindResponse = await fetch(`${server.url}/v1/providers/demo/workspaces`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspace, model: 'demo-model', title: 'Persistent binding' })
  });
  assert.equal(bindResponse.status, 200);
  const bound = (await bindResponse.json()).binding;
  assert.equal(bound.revision, 1);

  assert.equal(initCompatSchema(runtime.db), COMPAT_SCHEMA_VERSION);
  assert.equal(initCompatSchema(runtime.db), COMPAT_SCHEMA_VERSION);
  assert.deepEqual(
    runtime.db.all('SELECT version FROM compat_schema_migrations ORDER BY version').map((row) => Number(row.version)),
    [1, 2]
  );
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM legacy_workspace_bindings').count, 1);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM tasks WHERE id = ?', modernTask.id).count, 1);

  // Simulate upgrading a database that recorded only the v1 compatibility migration.
  runtime.db.run('DELETE FROM compat_schema_migrations WHERE version = 2');
  runtime.db.exec('DROP TABLE legacy_feedback');
  assert.equal(initCompatSchema(runtime.db), COMPAT_SCHEMA_VERSION);
  assert.ok(runtime.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'legacy_feedback'"));
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM legacy_workspace_bindings').count, 1);

  await server.close();
  server = null;
  await runtime.close({ drain: false, timeoutMs: 2000 });
  runtime = null;

  runtime = createRuntime({ configPath, startScheduler: true, acquireLock: true, logger: createNullLogger() });
  server = await listenCompat(runtime);
  const restartedHeaders = { Authorization: `Bearer ${runtime.token}`, 'Content-Type': 'application/json' };

  const workspacesResponse = await fetch(`${server.url}/v1/workspaces`, { headers: restartedHeaders });
  assert.equal(workspacesResponse.status, 200);
  const workspaces = (await workspacesResponse.json()).workspaces;
  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0].workspace, workspace);
  assert.equal(workspaces[0].sessionId, bound.sessionId);
  assert.equal(workspaces[0].title, 'Persistent binding');

  const modernView = runtime.service.getTaskView(modernTask.id);
  assert.equal(modernView.id, modernTask.id);
  assert.equal(modernView.state, 'needs_review');

  const submitResponse = await fetch(`${server.url}/v1/runs`, {
    method: 'POST',
    headers: restartedHeaders,
    body: JSON.stringify({
      idempotencyKey: 'compat-restart-run-1',
      task: 'Use the persisted session binding',
      sessionId: bound.sessionId,
      output: 'text',
      timeoutSeconds: 30
    })
  });
  assert.equal(submitResponse.status, 201);
  const submitted = (await submitResponse.json()).run;
  assert.equal(submitted.workspace, workspace);
  assert.equal(submitted.sessionId, bound.sessionId);

  const waitResponse = await fetch(`${server.url}/v1/runs/${submitted.id}/wait?timeoutSeconds=10`, { headers: restartedHeaders });
  assert.equal(waitResponse.status, 200);
  const waited = await waitResponse.json();
  assert.equal(waited.run.status, 'completed');
  assert.equal(waited.run.sessionId, bound.sessionId);

  const legacyList = await fetch(`${server.url}/v1/runs`, { headers: restartedHeaders });
  const listed = await legacyList.json();
  assert.equal(listed.runs.some((run) => run.id === modernTask.id), false, 'legacy list must not expose unrelated modern tasks');
});
