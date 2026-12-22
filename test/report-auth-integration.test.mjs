import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { baseConfig, contractFor, makeTempDir, waitForState } from './helpers.mjs';
import { createRuntime } from '../src/runtime.mjs';
import { ReportAuthenticator } from '../src/core/report-auth.mjs';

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

test('authenticated bridge reports release the slot only with a valid signed report', async (t) => {
  const secret = Buffer.alloc(32, 7).toString('base64url');
  const signer = new ReportAuthenticator({ secret });
  const { server, url } = await listen(async (req, res) => {
    const body = await readJson(req);
    const sessionId = `signed-${body.taskId}`;
    const stopEvidence = {
      confirmed: true,
      source: 'native_idle',
      at: new Date().toISOString(),
      taskId: body.taskId,
      attemptId: body.attemptId,
      sessionId
    };
    const payload = {
      taskId: body.taskId,
      attemptId: body.attemptId,
      status: 'completed',
      result: { summary: body.objective },
      stopEvidence,
      sessionId
    };
    let response;
    if (body.objective === 'signed') {
      response = signer.attach(payload);
    } else if (body.objective === 'tampered') {
      response = signer.attach(payload);
      response.result = { summary: 'changed after signing' };
    } else {
      response = payload;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const root = makeTempDir();
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const config = baseConfig(root, {
    maxConcurrent: 3,
    reportAuth: { secret, requireEnvelope: true },
    executors: {
      bridge: {
        type: 'http-bridge',
        enabled: true,
        endpoint: `${url}/run`,
        connectionId: 'bridge-connection',
        models: [{
          id: 'bridge-model',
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

  assert.equal(runtime.publicConfig().reportAuth.configured, true);
  assert.equal(runtime.publicConfig().reportAuth.requireEnvelope, true);
  assert.equal(JSON.stringify(runtime.publicConfig()).includes(secret), false, 'public configuration must not expose the signing secret');
  assert.equal(runtime.publicConfig().reportAuth.secret, undefined);

  const contract = (objective) => contractFor(workspace, {
    title: `Report auth ${objective}`,
    objective,
    scope: ['**'],
    execution: {
      executorId: 'bridge',
      connectionId: 'bridge-connection',
      providerId: 'bridge',
      modelId: 'bridge-model',
      reasoningEffort: 'default'
    }
  });

  const valid = runtime.service.createTask(contract('signed'), { operationId: 'report-auth-signed', actor: 'test' });
  const validView = await waitForState(runtime.service, valid.id, 'needs_review', { timeoutMs: 5000 });
  assert.equal(validView.result.summary, 'signed');
  assert.equal(validView.stopConfirmed, true);

  const tampered = runtime.service.createTask(contract('tampered'), { operationId: 'report-auth-tampered', actor: 'test' });
  const tamperedView = await waitForState(runtime.service, tampered.id, 'unknown', { timeoutMs: 5000 });
  assert.equal(tamperedView.stopConfirmed, false);
  assert.equal(tamperedView.error.code, 'REPORT_AUTH_FAILED');
  assert.equal(tamperedView.result, null);

  const unsigned = runtime.service.createTask(contract('unsigned'), { operationId: 'report-auth-unsigned', actor: 'test' });
  const unsignedView = await waitForState(runtime.service, unsigned.id, 'unknown', { timeoutMs: 5000 });
  assert.equal(unsignedView.stopConfirmed, false);
  assert.equal(unsignedView.error.code, 'REPORT_AUTH_FAILED');
});
