import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { makeTempDir, baseConfig, contractFor, waitForState } from './helpers.mjs';
import { createRuntime } from '../src/runtime.mjs';

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : null); } catch (error) { reject(error); } });
    req.on('error', reject);
  });
}

test('HTTP bridge completes a task, reports quota, and maps protocol errors', async (t) => {
  const requests = [];
  const { server, url } = await listen(async (req, res) => {
    const body = req.url === '/run' ? await readJson(req) : null;
    requests.push({ url: req.url, body });
    if (req.url === '/quota') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ known: true, remaining: 42, unit: 'requests', source: 'fixture' }));
      return;
    }
    if (req.url === '/run' && body?.objective === 'fail') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'BRIDGE_REJECTED', message: 'fixture rejected' } }));
      return;
    }
    if (req.url === '/run') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        status: 'completed',
        result: { summary: 'bridge completed', sessionId: 'session-1' },
        stopEvidence: {
          confirmed: true,
          source: 'native_idle',
          at: new Date().toISOString(),
          taskId: body?.taskId,
          attemptId: body?.attemptId,
          sessionId: 'session-1'
        },
        sessionId: 'session-1'
      }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const root = makeTempDir();
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const config = baseConfig(root, {
    executors: {
      wb: {
        type: 'http-bridge',
        enabled: true,
        endpoint: `${url}/run`,
        cancelEndpoint: `${url}/cancel`,
        quotaEndpoint: `${url}/quota`,
        connectionId: 'wb-connection',
        models: [{
          id: 'wb-model',
          label: 'Bridge fixture',
          reasoningEfforts: ['default'],
          pricing: { known: false, notes: 'Fixture pricing is unknown.' }
        }]
      }
    }
  });
  const configPath = path.join(root, 'wbx.config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  const runtime = createRuntime({ configPath, startScheduler: true, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  t.after(async () => {
    await runtime.close({ drain: false, timeoutMs: 2000 });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const contract = contractFor(workspace, {
    title: 'Bridge task',
    objective: 'complete through bridge',
    scope: ['**'],
    execution: {
      executorId: 'wb',
      connectionId: 'wb-connection',
      providerId: 'wb',
      modelId: 'wb-model',
      reasoningEffort: 'default'
    }
  });
  const view = runtime.service.createTask(contract, { operationId: 'op-bridge-complete', actor: 'test' });
  const done = await waitForState(runtime.service, view.id, 'needs_review', { timeoutMs: 5000 });
  assert.equal(done.result.summary, 'bridge completed');
  assert.equal(done.stopConfirmed, true);
  assert.equal(requests.filter((item) => item.url === '/run').length, 1);
  assert.equal(requests.find((item) => item.url === '/run').body.protocol, 'wbx-bridge/1');

  const quota = await runtime.executors.get('wb').quota();
  assert.equal(quota.known, true);
  assert.equal(quota.remaining, 42);
  assert.equal(quota.source, 'fixture');

  const failed = runtime.service.createTask(contractFor(workspace, {
    title: 'Bridge rejected',
    objective: 'fail',
    scope: ['**'],
    execution: contract.execution
  }), { operationId: 'op-bridge-fail', actor: 'test' });
  const failedView = await waitForState(runtime.service, failed.id, 'failed', { timeoutMs: 5000 });
  assert.equal(failedView.error.code, 'BRIDGE_REJECTED');
  assert.equal(failedView.stopConfirmed, true);
});
