#!/usr/bin/env node
/** Reproducible micro-benchmark for local task persistence (not an end-to-end LLM benchmark). */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../src/runtime.mjs';

const iterations = Number(process.argv[2] ?? 200);
if (!Number.isInteger(iterations) || iterations < 10 || iterations > 5000) throw new Error('iterations must be 10..5000');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-bench-'));
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace);
const runtime = createRuntime({
  cwd: root,
  startScheduler: false,
  acquireLock: false,
  overrides: {
    dataDir: path.join(root, 'data'),
    workspaceRoots: [workspace],
    logging: { level: 'silent' },
    executors: {
      bench: {
        type: 'local', enableDemoExecutor: true, providerId: 'bench', connectionId: 'local',
        models: [{ id: 'bench-model', pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' }, reasoningEfforts: ['low'] }]
      }
    }
  }
});
const contract = {
  title: 'benchmark', objective: 'measure local persistence', workspace, scope: ['**'],
  timeoutSeconds: 60, maxAttempts: 3,
  execution: { executorId: 'bench', connectionId: 'local', providerId: 'bench', modelId: 'bench-model', reasoningEffort: 'low' }
};
const timings = [];
try {
  for (let i = 0; i < 10; i += 1) runtime.service.createTask(contract, { operationId: `warmup-${i}`, actor: 'bench' });
  for (let i = 0; i < iterations; i += 1) {
    const start = process.hrtime.bigint();
    runtime.service.createTask(contract, { operationId: `run-${i}`, actor: 'bench' });
    timings.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  const listStart = process.hrtime.bigint();
  const listed = runtime.service.listTasks({ limit: 500 });
  const listMs = Number(process.hrtime.bigint() - listStart) / 1e6;
  const sorted = [...timings].sort((a, b) => a - b);
  const p = (q) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
  const stats = runtime.service.getStats();
  const report = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpu: os.cpus()[0]?.model ?? 'unknown',
    iterations,
    createTaskMs: { min: p(0), p50: p(0.5), p95: p(0.95), p99: p(0.99), max: p(1), mean: timings.reduce((a, b) => a + b, 0) / timings.length },
    listTasksMs: listMs,
    listedTasks: listed.tasks?.length ?? listed.length ?? null,
    totalTasks: stats.tasks?.total ?? null,
    note: 'Local task service operations only; excludes model execution, network, UI rendering and LLM time.'
  };
  const output = path.resolve(process.argv[3] ?? path.join('docs', 'reports', 'benchmark-200.json'));
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(report, null, 2));
} finally {
  await runtime.close({ drain: false });
  fs.rmSync(root, { recursive: true, force: true });
}
