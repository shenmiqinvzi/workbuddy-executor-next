import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../src/runtime.mjs';
import { createNullLogger } from '../src/logger.mjs';
import { sleep } from '../src/util.mjs';

export function makeTempDir(prefix = 'wbx-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function baseConfig(root, overrides = {}) {
  return {
    version: 1,
    server: { host: '127.0.0.1', port: 0 },
    dataDir: './data',
    maxConcurrent: 2,
    queue: { pollIntervalMs: 30, leaseSeconds: 30 },
    workspaceRoots: ['./workspace'],
    workspace: { exclude: ['.git', 'node_modules', 'dist', 'coverage', 'data'], maxScanFiles: 2000, maxFileBytes: 1024 * 1024 },
    logging: { level: 'silent', file: null },
    auth: { tokenFile: 'token' },
    executors: {
      demo: {
        type: 'local',
        enabled: true,
        enableDemoExecutor: true,
        writeFile: 'out.txt',
        content: 'demo output\n',
        models: [{ id: 'demo-model', label: 'Demo', reasoningEfforts: ['none'], pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' } }]
      }
    },
    ...overrides
  };
}

export function createTestEnv(t, configOverrides = {}) {
  const root = makeTempDir();
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const config = baseConfig(root, configOverrides);
  const configPath = path.join(root, 'wbx.config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  const runtime = createRuntime({
    configPath,
    startScheduler: true,
    acquireLock: true,
    logger: createNullLogger()
  });
  t.after(async () => {
    await runtime.close({ drain: false, timeoutMs: 2000 });
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, workspace, configPath, runtime };
}

export function contractFor(workspace, overrides = {}) {
  return {
    title: 'Test task',
    objective: 'Exercise the local fixture executor.',
    workspace,
    scope: ['out.txt', 'check.txt'],
    checks: [],
    timeoutSeconds: 30,
    maxAttempts: 2,
    execution: {
      executorId: 'demo',
      connectionId: 'local',
      providerId: 'demo',
      modelId: 'demo-model',
      reasoningEffort: 'none'
    },
    ...overrides
  };
}

export async function waitFor(fn, { timeoutMs = 5000, intervalMs = 20, message = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${message}; last=${JSON.stringify(last)}`);
}

export async function waitForState(service, taskId, states, options = {}) {
  const wanted = new Set(Array.isArray(states) ? states : [states]);
  return waitFor(() => {
    const view = service.getTaskView(taskId);
    return wanted.has(view.state) ? view : null;
  }, { ...options, message: `task ${taskId} to reach ${[...wanted].join('/')}` });
}

export async function waitForReview(service, taskId, options = {}) {
  return waitFor(() => {
    const view = service.getTaskView(taskId);
    const ready = view.state === 'needs_review'
      && view.latestReview
      && view.latestReview.attemptId === view.currentAttempt?.id;
    return ready ? view : null;
  }, { ...options, message: `task ${taskId} to have a review for the current attempt` });
}
