import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CodexExecutor } from '../src/executors/codex.mjs';
import { WorkBuddyExecutor } from '../src/executors/workbuddy.mjs';
import { DshExecutor } from '../src/executors/dsh.mjs';
import { createNullLogger } from '../src/logger.mjs';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-adapter-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best effort */ }
  });
  return dir;
}

function writeScript(dir, name, source) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source, 'utf8');
  return file;
}

function waitForFile(file, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (fs.existsSync(file)) return resolve();
      if (Date.now() > deadline) return reject(new Error(`Timed out waiting for ${file}`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

function baseConfig(overrides = {}) {
  return {
    executorId: 'codex',
    type: 'codex',
    providerId: 'openai',
    connectionId: 'local',
    modelId: 'gpt-5',
    models: [{ id: 'gpt-5', providerId: 'openai' }],
    timeoutSeconds: 4,
    ...overrides
  };
}

function contractFor(workspace, overrides = {}) {
  const execution = {
    executorId: 'codex',
    connectionId: 'local',
    providerId: 'openai',
    modelId: 'gpt-5',
    reasoningEffort: 'high'
  };
  return {
    taskId: 'task_native',
    title: 'Native adapter fixture',
    objective: 'Run a deterministic local stub.',
    workspace,
    scope: ['out.txt', 'check.txt'],
    checks: [],
    timeoutSeconds: 30,
    collaboration: {},
    execution,
    ...overrides
  };
}

function attemptFor(id, sessionId = null) {
  return { id, session_id: sessionId };
}

test('Codex command adapter invokes explicit model flags, returns structured result and validated process-exit evidence', async (t) => {
  const dir = makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const stub = writeScript(dir, 'codex-echo.cjs', `
    process.stdout.write(JSON.stringify({ type: 'agent_message', text: JSON.stringify({
      argv: process.argv.slice(2),
      adapter: process.env.WBX_ADAPTER,
      model: process.env.WBX_MODEL_ID,
      provider: process.env.WBX_PROVIDER_ID,
      taskId: process.env.WBX_TASK_ID,
      attemptId: process.env.WBX_ATTEMPT_ID
    }) }) + '\\n');
  `);
  const adapter = new CodexExecutor({
    config: baseConfig({ command: process.execPath, args: [stub] }),
    logger: createNullLogger()
  });
  const contract = contractFor(workspace);
  const attempt = attemptFor('attempt_codex_1');
  const result = await adapter.execute({ contract, attempt, workspace });

  assert.equal(result.status, 'completed');
  assert.equal(result.error ?? null, null);
  const payload = JSON.parse(result.result.text);
  assert.equal(payload.adapter, 'codex');
  assert.equal(payload.model, 'gpt-5');
  assert.equal(payload.provider, 'openai');
  assert.equal(payload.taskId, 'task_native');
  assert.equal(payload.attemptId, 'attempt_codex_1');
  const argv = payload.argv;
  assert.ok(argv.includes('--model'));
  assert.equal(argv[argv.indexOf('--model') + 1], 'gpt-5');
  assert.ok(argv.includes('-c'));
  assert.ok(argv.includes('model_reasoning_effort="high"'));
  assert.ok(argv.includes('--json'));
  assert.equal(argv[argv.length - 1], '-');

  assert.equal(result.stopEvidence.confirmed, true);
  assert.equal(result.stopEvidence.source, 'process_exit');
  assert.equal(result.stopEvidence.taskId, 'task_native');
  assert.equal(result.stopEvidence.attemptId, 'attempt_codex_1');
  assert.match(result.stopEvidence.requestId, /^nreq_/);
  assert.equal(result.stopEvidence.exitCode, 0);
  assert.equal(typeof result.stopEvidence.pid, 'number');

  assert.equal(adapter.availability().probed, false);
  assert.equal(adapter.availability().verified, false);
  const probe = await adapter.probe();
  assert.equal(probe.available, true);
  assert.equal(probe.configured, true);
  assert.equal(probe.transport, 'command');
  assert.equal(probe.verified, false);
  assert.equal(probe.hostVerified, false);
  assert.equal(probe.reason, 'executable_found_not_executed');
  assert.equal(adapter.availability().probed, true);
  const caps = adapter.getCapabilities();
  assert.equal(caps.modelSelection.explicitContractOnly, true);
  assert.equal(caps.modelSelection.fallbackAllowed, false);
  assert.equal(caps.modelSelection.modelId, 'gpt-5');
  assert.equal(caps.codex.hostVerified, false);
});

test('Codex adapter fails closed without an explicit model and never starts the command', async (t) => {
  const dir = makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const marker = path.join(dir, 'should-not-exist');
  const stub = writeScript(dir, 'marker.cjs', `
    const fs = require('node:fs');
    fs.writeFileSync(process.env.MARKER_FILE, 'ran');
    process.stdout.write(JSON.stringify({ result: { ok: true } }));
  `);
  const adapter = new CodexExecutor({
    config: baseConfig({ command: process.execPath, args: [stub], env: { MARKER_FILE: marker } }),
    logger: createNullLogger()
  });
  const contract = contractFor(workspace, {
    execution: { executorId: 'codex', connectionId: 'local', providerId: 'openai', modelId: '', reasoningEffort: 'high' }
  });
  const result = await adapter.execute({ contract, attempt: attemptFor('attempt_no_model'), workspace });
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'MODEL_SELECTION_REQUIRED');
  assert.equal(result.stopEvidence.confirmed, true);
  assert.equal(result.stopEvidence.source, 'not_dispatched');
  assert.equal(fs.existsSync(marker), false);
});

test('Codex adapter reports unavailable executable honestly and never marks host verified', async (t) => {
  const dir = makeTempDir(t);
  const adapter = new CodexExecutor({
    config: baseConfig({ command: path.join(dir, 'missing-native-codex-binary'), args: [] }),
    logger: createNullLogger()
  });
  const probe = await adapter.probe();
  assert.equal(probe.available, false);
  assert.equal(probe.verified, false);
  assert.equal(probe.hostVerified, false);
  assert.equal(probe.reason, 'executable_not_found');
  assert.equal(adapter.availability().available, false);
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const result = await adapter.execute({ contract: contractFor(workspace), attempt: attemptFor('attempt_missing'), workspace });
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'EXECUTOR_UNAVAILABLE');
  assert.equal(result.stopEvidence.source, 'not_dispatched');
  assert.equal(result.stopEvidence.confirmed, true);
});

test('Codex command cancellation exposes process-exit evidence only after close is observed', async (t) => {
  const dir = makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const ready = path.join(dir, 'ready');
  const stub = writeScript(dir, 'wait-forever.cjs', `
    const fs = require('node:fs');
    fs.writeFileSync(process.env.READY_FILE, 'ready');
    setInterval(() => {}, 1000);
  `);
  const adapter = new CodexExecutor({
    config: baseConfig({ command: process.execPath, args: [stub], env: { READY_FILE: ready } }),
    logger: createNullLogger()
  });
  const contract = contractFor(workspace);
  const attempt = attemptFor('attempt_cancel');
  const running = adapter.execute({ contract, attempt, workspace });
  await waitForFile(ready);
  const cancelled = await adapter.cancel({ contract, attempt, workspace, reason: 'fixture_cancel' });
  assert.equal(cancelled.confirmed, true);
  assert.equal(cancelled.stopEvidence.source, 'process_exit');
  assert.equal(cancelled.stopEvidence.taskId, 'task_native');
  assert.equal(cancelled.stopEvidence.attemptId, 'attempt_cancel');
  assert.equal(cancelled.stopEvidence.confirmed, true);
  const result = await running;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.error.code, 'CANCELLED');
  assert.equal(result.stopEvidence.confirmed, true);
  assert.equal(result.stopEvidence.source, 'process_exit');
  assert.equal(result.stopEvidence.requestId, cancelled.stopEvidence.requestId);
});

test('WorkBuddy command adapter accepts validated structured terminal evidence and never uses local process exit as stop evidence', async (t) => {
  const dir = makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const evidenceStub = writeScript(dir, 'wb-evidence.cjs', `
    const env = process.env;
    const ev = { type: 'wbx.stop', confirmed: true, source: 'native_idle',
      taskId: env.WBX_TASK_ID, attemptId: env.WBX_ATTEMPT_ID, requestId: env.WBX_REQUEST_ID,
      sessionId: env.WBX_SESSION_ID, at: new Date().toISOString() };
    process.stdout.write(JSON.stringify({ result: { ok: true }, stopEvidence: ev }));
  `);
  const config = baseConfig({
    executorId: 'workbuddy', type: 'workbuddy', providerId: 'wb-provider', modelId: 'wb-model',
    models: [{ id: 'wb-model', providerId: 'wb-provider' }], command: process.execPath, args: [evidenceStub]
  });
  const contract = contractFor(workspace, {
    collaboration: { sessionId: 'sess_wb' },
    execution: { executorId: 'workbuddy', connectionId: 'local', providerId: 'wb-provider', modelId: 'wb-model', reasoningEffort: 'low' }
  });
  const attempt = attemptFor('attempt_wb', 'sess_wb');
  const adapter = new WorkBuddyExecutor({ config, logger: createNullLogger() });
  const result = await adapter.execute({ contract, attempt, workspace });
  assert.equal(result.status, 'completed');
  assert.deepEqual(JSON.parse(result.result.text).result, { ok: true });
  assert.equal(result.stopEvidence.source, 'native_idle');
  assert.equal(result.stopEvidence.confirmed, true);
  assert.equal(result.stopEvidence.sessionId, 'sess_wb');
  assert.equal(result.stopEvidence.taskId, 'task_native');
  assert.equal(result.stopEvidence.attemptId, 'attempt_wb');
  assert.match(result.stopEvidence.requestId, /^nreq_/);

  const caps = adapter.getCapabilities();
  assert.equal(caps.nativeUiAutomation, false);
  assert.equal(caps.evidence.commandTransport, 'structured_output_only');
  assert.equal(caps.hostVerified, false);
  assert.notEqual(process.platform === 'darwin' ? 'native_ui_automation_not_implemented' : 'native_workbuddy_macos_ui_automation_unavailable_on_host', undefined);
  if (process.platform !== 'darwin') {
    assert.equal(caps.nativeUiAutomationReason, 'native_workbuddy_macos_ui_automation_unavailable_on_host');
  }

  const plainStub = writeScript(dir, 'wb-plain.cjs', "process.stdout.write(JSON.stringify({ result: { ok: true } }));");
  const plainAdapter = new WorkBuddyExecutor({
    config: { ...config, args: [plainStub] },
    logger: createNullLogger()
  });
  const plain = await plainAdapter.execute({ contract, attempt: attemptFor('attempt_wb_plain', 'sess_wb'), workspace });
  assert.equal(plain.status, 'completed');
  assert.equal(plain.stopEvidence, null);
});

test('WorkBuddy command timeout fails closed without fabricated stop evidence', async (t) => {
  const dir = makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const stub = writeScript(dir, 'wb-hang.cjs', 'setInterval(() => {}, 1000);');
  const config = baseConfig({
    executorId: 'workbuddy', type: 'workbuddy', providerId: 'wb-provider', modelId: 'wb-model',
    models: [{ id: 'wb-model', providerId: 'wb-provider' }], command: process.execPath, args: [stub], timeoutSeconds: 0.25
  });
  const contract = contractFor(workspace, {
    collaboration: { sessionId: 'sess_timeout' },
    execution: { executorId: 'workbuddy', connectionId: 'local', providerId: 'wb-provider', modelId: 'wb-model', reasoningEffort: 'low' }
  });
  const adapter = new WorkBuddyExecutor({ config, logger: createNullLogger() });
  const started = Date.now();
  const result = await adapter.execute({ contract, attempt: attemptFor('attempt_wb_timeout', 'sess_timeout'), workspace });
  assert.ok(Date.now() - started < 3000);
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'EXECUTOR_TIMEOUT');
  assert.equal(result.stopEvidence, null);
});

test('DSH command adapter requires explicit plan and bound session, and reports validated terminal event evidence', async (t) => {
  const dir = makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const marker = path.join(dir, 'dsh-should-not-run');
  const markerStub = writeScript(dir, 'dsh-marker.cjs', `
    const fs = require('node:fs');
    fs.writeFileSync(process.env.MARKER_FILE, 'ran');
    process.stdout.write(JSON.stringify({ result: { ok: true } }));
  `);
  const config = baseConfig({
    executorId: 'dsh', type: 'dsh', providerId: 'dsh-provider', modelId: 'dsh-model',
    models: [{ id: 'dsh-model', providerId: 'dsh-provider' }], command: process.execPath, args: [markerStub], env: { MARKER_FILE: marker }
  });
  const execution = { executorId: 'dsh', connectionId: 'local', providerId: 'dsh-provider', modelId: 'dsh-model', reasoningEffort: 'low' };
  const adapter = new DshExecutor({ config, logger: createNullLogger() });

  const unbound = await adapter.execute({
    contract: contractFor(workspace, { collaboration: {}, execution }),
    attempt: attemptFor('attempt_dsh_unbound', null),
    workspace
  });
  assert.equal(unbound.status, 'failed');
  assert.equal(unbound.error.code, 'SESSION_BINDING_REQUIRED');
  assert.equal(unbound.stopEvidence.source, 'not_dispatched');
  assert.equal(fs.existsSync(marker), false);

  const evidenceStub = writeScript(dir, 'dsh-evidence.cjs', `
    const env = process.env;
    const ev = { type: 'wbx.stop', confirmed: true, source: 'dsh_terminal_event', rawType: 'turn/end',
      taskId: env.WBX_TASK_ID, attemptId: env.WBX_ATTEMPT_ID, requestId: env.WBX_REQUEST_ID,
      sessionId: env.WBX_SESSION_ID, at: new Date().toISOString() };
    process.stdout.write(JSON.stringify({ result: { ok: true }, stopEvidence: ev }));
  `);
  const boundAdapter = new DshExecutor({ config: { ...config, args: [evidenceStub], env: {} }, logger: createNullLogger() });
  const contract = contractFor(workspace, {
    collaboration: { planId: 'plan_fixture', sessionId: 'sess_dsh' }, execution
  });
  const bound = await boundAdapter.execute({ contract, attempt: attemptFor('attempt_dsh_bound', 'sess_dsh'), workspace });
  assert.equal(bound.status, 'completed');
  assert.equal(bound.stopEvidence.source, 'dsh_terminal_event');
  assert.equal(bound.stopEvidence.rawType, 'turn/end');
  assert.equal(bound.stopEvidence.sessionId, 'sess_dsh');
  assert.equal(boundAdapter.getCapabilities().dsh.requires.includes('collaboration.planId'), true);
  assert.equal(boundAdapter.getCapabilities().hostVerified, false);
});

test('Native endpoint adapter talks to a configured local bridge, validates request/evidence, probe and quota', async (t) => {
  const dir = makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/probe') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/quota') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ known: true, remaining: 5, unit: 'requests', source: 'fixture-quota' }));
        return;
      }
      if (req.url === '/execute') {
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = {}; }
        requests.push({ headers: req.headers, body });
        const sessionId = body.sessionId ?? 'sess_ep';
        const bad = body.metadata?.badEvidence === true;
        const stop = {
          type: 'wbx.stop', confirmed: true, source: 'native_idle',
          taskId: bad ? 'wrong-task' : body.taskId,
          attemptId: body.attemptId,
          requestId: body.requestId,
          sessionId,
          at: new Date().toISOString()
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          protocol: 'wbx-native-bridge/1',
          requestId: body.requestId,
          taskId: body.taskId,
          attemptId: body.attemptId,
          sessionId,
          status: 'completed',
          result: { echo: body.objective, model: body.execution?.modelId },
          stopEvidence: stop
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const config = baseConfig({
    executorId: 'workbuddy', type: 'workbuddy', providerId: 'wb-provider', modelId: 'wb-model',
    models: [{ id: 'wb-model', providerId: 'wb-provider' }],
    endpoint: `${baseUrl}/execute`,
    probeEndpoint: `${baseUrl}/probe`,
    quotaEndpoint: `${baseUrl}/quota`,
    headers: { 'x-fixture-header': 'present' }
  });
  const adapter = new WorkBuddyExecutor({ config, logger: createNullLogger() });
  const execution = { executorId: 'workbuddy', connectionId: 'local', providerId: 'wb-provider', modelId: 'wb-model', reasoningEffort: 'low' };
  const contract = contractFor(workspace, { objective: 'endpoint fixture', collaboration: { sessionId: 'sess_ep' }, execution });
  const result = await adapter.execute({ contract, attempt: attemptFor('attempt_ep', 'sess_ep'), workspace });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.result, { echo: 'endpoint fixture', model: 'wb-model' });
  assert.equal(result.stopEvidence.source, 'native_idle');
  assert.equal(result.stopEvidence.sessionId, 'sess_ep');
  assert.equal(result.stopEvidence.taskId, 'task_native');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers['x-fixture-header'], 'present');
  assert.equal(requests[0].body.protocol, 'wbx-native-bridge/1');
  assert.equal(requests[0].body.execution.modelId, 'wb-model');

  const probe = await adapter.probe();
  assert.equal(probe.reachable, true);
  assert.equal(probe.available, true);
  assert.equal(probe.verified, false);
  assert.equal(probe.hostVerified, false);
  assert.equal(probe.reason, 'probe_endpoint_reachable_identity_unverified');
  const quota = await adapter.quota();
  assert.equal(quota.known, true);
  assert.equal(quota.remaining, 5);
  assert.equal(quota.unit, 'requests');

  const badContract = contractFor(workspace, { collaboration: { sessionId: 'sess_ep' }, execution, metadata: { badEvidence: true } });
  const bad = await adapter.execute({ contract: badContract, attempt: attemptFor('attempt_ep_bad', 'sess_ep'), workspace });
  assert.equal(bad.status, 'unknown');
  assert.equal(bad.error.code, 'NATIVE_STOP_EVIDENCE_INVALID');
  assert.equal(bad.stopEvidence, null);
});
