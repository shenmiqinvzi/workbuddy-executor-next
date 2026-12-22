import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../../src/runtime.mjs';
import { createNullLogger } from '../../src/logger.mjs';
import { baseConfig, contractFor, waitFor, waitForReview, waitForState } from '../helpers.mjs';
import { sleep } from '../../src/util.mjs';

export { baseConfig, contractFor, sleep, waitFor, waitForReview, waitForState };

const trackedRuntimes = new Map();

export const DEMO_MODELS = [
  {
    id: 'demo-model',
    label: 'Demo model',
    reasoningEfforts: ['none'],
    pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' }
  }
];

export function demoExecutor(overrides = {}) {
  return {
    type: 'local',
    enabled: true,
    enableDemoExecutor: true,
    writeFile: 'out.txt',
    content: 'demo output\n',
    models: DEMO_MODELS,
    ...overrides
  };
}

export function passingCheck({ name = 'acceptance-check', inputs = ['out.txt'], timeoutSeconds = 10, cwd = '.', code = 'process.exit(0)' } = {}) {
  const check = {
    name,
    executable: process.execPath,
    args: ['-e', code],
    cwd,
    timeoutSeconds
  };
  if (inputs !== null) check.inputs = inputs;
  return check;
}

export function fileContainsCheck(needle, { name = 'verify-output', inputs = ['out.txt'], timeoutSeconds = 10 } = {}) {
  const code = `const fs = require('node:fs'); const got = fs.readFileSync(${JSON.stringify(inputs[0])}, 'utf8'); if (!got.includes(${JSON.stringify(needle)})) { console.error('unexpected output: ' + got); process.exit(1); }`;
  return {
    name,
    executable: process.execPath,
    args: ['-e', code],
    cwd: '.',
    timeoutSeconds,
    inputs
  };
}

export function processExecutor({ script, args = [], models = DEMO_MODELS, ...overrides }) {
  return {
    type: 'process',
    enabled: true,
    command: process.execPath,
    args: ['-e', script, ...args],
    models,
    ...overrides
  };
}

export function bridgeExecutor(endpoint, { models = DEMO_MODELS, ...overrides } = {}) {
  return {
    type: 'http-bridge',
    enabled: true,
    endpoint,
    connectionId: 'bridge',
    providerId: 'bridge',
    models,
    ...overrides
  };
}

export function bridgeContract(workspace, overrides = {}) {
  return {
    title: 'Bridge acceptance task',
    objective: 'Exercise the HTTP bridge contract.',
    workspace,
    scope: ['out.txt'],
    checks: [],
    timeoutSeconds: 20,
    maxAttempts: 2,
    execution: {
      executorId: 'bridge',
      connectionId: 'bridge',
      providerId: 'bridge',
      modelId: 'demo-model',
      reasoningEffort: 'none'
    },
    ...overrides
  };
}

export function createFixture(t, {
  prefix = 'wbx-acceptance-',
  workspaceName = 'workspace',
  overrides = {},
  startScheduler = true
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const workspace = path.join(root, workspaceName);
  fs.mkdirSync(workspace, { recursive: true });
  const config = baseConfig(root, {
    workspaceRoots: [`./${workspaceName}`],
    ...overrides
  });
  const configPath = path.join(root, 'wbx.config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  const runtime = createRuntime({
    configPath,
    startScheduler,
    acquireLock: true,
    logger: createNullLogger()
  });
  trackedRuntimes.set(root, [runtime]);
  t.after(async () => {
    for (const instance of trackedRuntimes.get(root) ?? []) {
      await instance.close({ drain: false, timeoutMs: 2000 });
    }
    trackedRuntimes.delete(root);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, workspace, configPath, config, runtime, service: runtime.service };
}

export function openRuntime(t, { configPath, startScheduler = true } = {}) {
  const runtime = createRuntime({
    configPath,
    startScheduler,
    acquireLock: true,
    logger: createNullLogger()
  });
  const root = path.dirname(configPath);
  const instances = trackedRuntimes.get(root);
  if (instances) instances.push(runtime);
  else trackedRuntimes.set(root, [runtime]);
  void t;
  return runtime;
}

export function createBridge(t, handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = { raw };
    }
    requests.push({ url: req.url, method: req.method, body });
    let reply;
    try {
      reply = await handler(body, req);
    } catch (error) {
      if (!res.writableEnded) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'BRIDGE_FIXTURE_ERROR', message: error.message } }));
      }
      return;
    }
    if (reply === 'hang') return;
    if (!res.writableEnded) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const endpoint = `http://127.0.0.1:${port}/bridge`;
      t.after(async () => {
        await new Promise((done) => {
          server.close(done);
          server.closeAllConnections?.();
          const timer = setTimeout(done, 500);
          timer.unref?.();
        });
      });
      resolve({ server, endpoint, requests });
    });
  });
}

export function hasCode(code) {
  return (error) => {
    if (!error || error.code !== code) {
      throw new Error(`expected error code ${code}, got ${error?.code}: ${error?.message}`);
    }
    return true;
  };
}

export function eventTypes(view) {
  return view.events.map((item) => item.type);
}

export function countEvents(items, type) {
  if (!Array.isArray(items)) throw new TypeError('countEvents requires an event array');
  return items.filter((item) => item.type === type).length;
}

export function makeTaskContract(workspace, overrides = {}) {
  return contractFor(workspace, {
    title: 'Acceptance task',
    objective: 'Verify the acceptance contract in an isolated fixture.',
    scope: ['out.txt'],
    checks: [passingCheck()],
    timeoutSeconds: 30,
    maxAttempts: 2,
    ...overrides
  });
}
