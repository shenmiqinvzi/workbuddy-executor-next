import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTestEnv, waitForState } from './helpers.mjs';

function processExecutor(script, extra = {}) {
  return {
    type: 'process',
    enabled: true,
    command: process.execPath,
    args: ['-e', script],
    models: [{
      id: 'proc-model', label: 'Process fixture', reasoningEfforts: ['none'],
      pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' }
    }],
    ...extra
  };
}

function procContract(workspace, overrides = {}) {
  return {
    title: 'Process fixture',
    objective: 'Run a real child process.',
    workspace,
    scope: ['out.txt'],
    checks: [],
    timeoutSeconds: 30,
    maxAttempts: 1,
    execution: { executorId: 'proc', connectionId: 'local', providerId: 'proc', modelId: 'proc-model', reasoningEffort: 'none' },
    ...overrides
  };
}

test('process executor runs a real child, records output, and passes scope verification', async (t) => {
  const script = "const fs=require('node:fs'); fs.writeFileSync('out.txt','from child'); console.log(JSON.stringify({ok:true, value:7}));";
  const { runtime, workspace } = createTestEnv(t, { executors: { proc: processExecutor(script) } });
  const created = runtime.service.createTask(procContract(workspace), { operationId: 'op-proc-ok', actor: 'test' });
  const view = await waitForState(runtime.service, created.id, 'needs_review', { timeoutMs: 8000 });
  assert.equal(view.currentAttempt.state, 'completed');
  assert.equal(view.currentAttempt.result.text.includes('"ok":true'), true);
  assert.equal(fs.readFileSync(path.join(workspace, 'out.txt'), 'utf8'), 'from child');
  assert.equal(view.latestReview.verdict, 'manual_required');
});

test('scope verification turns an out-of-scope process write into a failed task', async (t) => {
  const script = "const fs=require('node:fs'); fs.writeFileSync('out.txt','allowed'); fs.writeFileSync('escape.txt','forbidden');";
  const { runtime, workspace } = createTestEnv(t, { executors: { proc: processExecutor(script) } });
  const created = runtime.service.createTask(procContract(workspace), { operationId: 'op-proc-scope', actor: 'test' });
  const view = await waitForState(runtime.service, created.id, 'failed', { timeoutMs: 8000 });
  assert.equal(view.currentAttempt.error.code, 'SCOPE_VIOLATION');
  assert.equal(view.currentAttempt.error.details.paths.includes('escape.txt'), true);
});

test('process executor cancellation kills the child and records confirmed process exit', async (t) => {
  const script = "setTimeout(()=>{}, 30000);";
  const { runtime, workspace } = createTestEnv(t, { executors: { proc: processExecutor(script) } });
  const created = runtime.service.createTask(procContract(workspace), { operationId: 'op-proc-cancel', actor: 'test' });
  const running = await waitForState(runtime.service, created.id, 'running', { timeoutMs: 4000 });
  const requested = runtime.service.requestCancel(created.id, {
    operationId: 'op-proc-cancel-action', expectedRevision: running.revision, expectedAttemptId: running.currentAttempt.id, actor: 'test'
  });
  assert.equal(requested.state, 'waiting_stop');
  const cancelled = await waitForState(runtime.service, created.id, 'cancelled', { timeoutMs: 8000 });
  assert.equal(cancelled.currentAttempt.state, 'cancelled');
  assert.equal(cancelled.currentAttempt.stop.confirmed, true);
  assert.equal(['process_exit', 'not_dispatched'].includes(cancelled.currentAttempt.stop.source), true);
});

test('process executor reports non-zero exit as a failed attempt with stderr evidence', async (t) => {
  const script = "console.error('fixture stderr'); process.exit(7);";
  const { runtime, workspace } = createTestEnv(t, { executors: { proc: processExecutor(script) } });
  const created = runtime.service.createTask(procContract(workspace), { operationId: 'op-proc-fail', actor: 'test' });
  const view = await waitForState(runtime.service, created.id, 'failed', { timeoutMs: 8000 });
  assert.equal(view.currentAttempt.error.code, 'EXECUTOR_FAILED');
  assert.equal(view.currentAttempt.error.details.exitCode, 7);
  assert.equal(view.currentAttempt.error.details.stderr.includes('fixture stderr'), true);
});
