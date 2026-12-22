import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRuntime } from '../../src/runtime.mjs';
import { createNullLogger } from '../../src/logger.mjs';
import {
  createFixture,
  createBridge,
  openRuntime,
  demoExecutor,
  processExecutor,
  passingCheck,
  fileContainsCheck,
  bridgeExecutor,
  contractFor,
  waitForReview,
  waitForState,
  sleep
} from './helpers.mjs';

function independentReview(service, taskId, view, operationId = 'qa-review') {
  return service.createManualReview(taskId, {
    operationId,
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    verdict: 'passed',
    summary: 'Independent QA review of the current attempt.',
    reviewer: 'qa-independent-reviewer',
    independent: true,
    reviewerIndependentVerified: true,
    actor: 'qa-reviewer'
  });
}

function bridgeContract(workspace, objective) {
  return {
    title: 'V04 bridge',
    objective,
    workspace,
    scope: ['out.txt'],
    checks: [],
    timeoutSeconds: 30,
    maxAttempts: 2,
    execution: {
      executorId: 'bridge',
      connectionId: 'bridge',
      providerId: 'bridge',
      modelId: 'demo-model',
      reasoningEffort: 'none'
    }
  };
}

test('V04: unknown outcome and unconfirmed cancellation retain capacity until stop evidence is confirmed', async (t) => {
  const bridge = await createBridge(t, (body) => {
    if (body.objective.includes('hold-unknown')) {
      return {
        status: 'unknown',
        error: { code: 'OUTCOME_UNKNOWN', message: 'remote outcome is unknown' },
        stopEvidence: null
      };
    }
    return {
      status: 'completed',
      result: { summary: 'normal task completed' },
      stopEvidence: {
        confirmed: true,
        source: 'native_idle',
        at: new Date().toISOString(),
        taskId: body.taskId,
        attemptId: body.attemptId
      }
    };
  });
  const fixture = createFixture(t, {
    overrides: { maxConcurrent: 1, executors: { bridge: bridgeExecutor(bridge.endpoint) } }
  });
  const { runtime, workspace, configPath } = fixture;
  const service = runtime.service;

  const first = service.createTask(bridgeContract(workspace, 'hold-unknown'), { operationId: 'v04-create-unknown', actor: 'qa' });
  let view = await waitForState(service, first.id, 'unknown');
  assert.equal(view.currentAttempt.state, 'unknown');
  assert.equal(view.stopConfirmed, false);
  const attemptId = view.currentAttempt.id;

  const second = service.createTask(bridgeContract(workspace, 'normal task behind unknown'), { operationId: 'v04-create-second', actor: 'qa' });
  await sleep(250);
  assert.equal(service.getTaskView(second.id).state, 'queued', 'unknown task must occupy the only capacity slot');

  const cancelRequested = service.requestCancel(first.id, {
    operationId: 'v04-cancel-unknown',
    expectedRevision: view.revision,
    expectedAttemptId: attemptId,
    reason: 'user cancelled after unknown outcome',
    actor: 'qa'
  });
  assert.ok(
    ['unknown', 'waiting_stop'].includes(cancelRequested.state),
    `cancelling an unknown task must not transition through an invalid waiting_stop edge; got ${cancelRequested.state}`
  );
  await sleep(200);
  assert.equal(service.getTaskView(second.id).state, 'queued', 'cancellation request without confirmed stop must not release capacity');

  const cancelled = await service.confirmStop(first.id, {
    attemptId,
    stopEvidence: {
      confirmed: true,
      source: 'native_idle',
      at: new Date().toISOString(),
      taskId: first.id,
      attemptId
    },
    actor: 'qa'
  });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.currentAttempt.state, 'cancelled');
  assert.equal(cancelled.stopConfirmed, true);

  const secondDone = await waitForState(service, second.id, 'needs_review', { timeoutMs: 8000 });
  assert.equal(secondDone.currentAttempt.stop.confirmed, true);

  // The old unknown attempt must not be re-dispatched just because capacity is released.
  assert.equal(service.getTaskView(first.id).state, 'cancelled');
  assert.equal(service.getTaskView(first.id).currentAttempt.id, attemptId);
  assert.equal(fs.existsSync(path.join(configPath, '..', 'data')), true, 'fixture data directory remains isolated');
});

test('V04: an unknown task occupies one slot but does not stop work that still has a second slot', async (t) => {
  const bridge = await createBridge(t, (body) => {
    if (body.objective.includes('hold-unknown')) {
      return { status: 'unknown', error: { code: 'OUTCOME_UNKNOWN', message: 'unknown' }, stopEvidence: null };
    }
    return {
      status: 'completed',
      result: { summary: 'other session work completed' },
      stopEvidence: {
        confirmed: true,
        source: 'native_idle',
        at: new Date().toISOString(),
        taskId: body.taskId,
        attemptId: body.attemptId
      }
    };
  });
  const { runtime, workspace } = createFixture(t, {
    overrides: { maxConcurrent: 2, executors: { bridge: bridgeExecutor(bridge.endpoint) } }
  });
  const service = runtime.service;
  const blocked = service.createTask(bridgeContract(workspace, 'hold-unknown'), { operationId: 'v04-two-slot-unknown', actor: 'qa' });
  await waitForState(service, blocked.id, 'unknown');
  const independent = service.createTask(bridgeContract(workspace, 'other work'), { operationId: 'v04-two-slot-other', actor: 'qa' });
  const done = await waitForState(service, independent.id, 'needs_review', { timeoutMs: 8000 });
  assert.equal(done.currentAttempt.state, 'completed');
  assert.equal(service.getTaskView(blocked.id).state, 'unknown');
});

test('V05: deadline expiry preserves the attempt and lets the next queued task run', async (t) => {
  const { runtime, workspace } = createFixture(t, {
    overrides: {
      maxConcurrent: 1,
      executors: { demo: demoExecutor({ delayMs: 5000 }) }
    }
  });
  const service = runtime.service;
  const contract = contractFor(workspace, { timeoutSeconds: 1, checks: [passingCheck()] });
  const created = service.createTask(contract, { operationId: 'v05-deadline', actor: 'qa' });
  const expired = await waitForState(service, created.id, 'expired', { timeoutMs: 8000 });
  assert.equal(expired.currentAttempt.state, 'expired');
  assert.equal(expired.currentAttempt.number, 1);
  assert.equal(expired.allowedActions.includes('rework'), false);
  assert.equal(expired.deadlineAt, created.deadlineAt);

  const next = service.createTask(contractFor(workspace, { timeoutSeconds: 30, checks: [passingCheck()] }), {
    operationId: 'v05-after-deadline',
    actor: 'qa'
  });
  const running = await waitForState(service, next.id, 'running', { timeoutMs: 3000 });
  const cancelRequested = service.requestCancel(next.id, {
    operationId: 'v05-cancel-next',
    expectedRevision: running.revision,
    expectedAttemptId: running.currentAttempt.id,
    actor: 'qa'
  });
  assert.equal(cancelRequested.state, 'waiting_stop');
  const cancelled = await waitForState(service, next.id, 'cancelled', { timeoutMs: 8000 });
  assert.equal(cancelled.currentAttempt.stop.confirmed, true);
});

test('V05: recovery keeps an interrupted attempt unknown, does not auto re-dispatch it, and confirms stop explicitly', async (t) => {
  const fixture = createFixture(t, {
    overrides: {
      maxConcurrent: 1,
      executors: { demo: demoExecutor({ delayMs: 5000 }) }
    }
  });
  const { runtime, workspace, configPath } = fixture;
  const contract = contractFor(workspace, { timeoutSeconds: 30, checks: [passingCheck()] });
  const created = runtime.service.createTask(contract, { operationId: 'v05-recovery-create', actor: 'qa' });
  const running = await waitForState(runtime.service, created.id, 'running', { timeoutMs: 4000 });
  const attemptId = running.currentAttempt.id;
  const deadlineAt = running.deadlineAt;
  const eventCountBefore = runtime.service.listEvents(created.id).events.length;

  await runtime.close({ drain: false, timeoutMs: 1000 });
  const reopened = openRuntime(t, { configPath, startScheduler: true });
  const recovered = await waitForState(reopened.service, created.id, 'unknown', { timeoutMs: 8000 });
  assert.equal(recovered.currentAttempt.id, attemptId);
  assert.equal(recovered.currentAttempt.number, 1);
  assert.equal(recovered.deadlineAt, deadlineAt);
  assert.equal(recovered.stopConfirmed, false);
  assert.equal(reopened.service.listEvents(created.id).events.slice(0, eventCountBefore).length, eventCountBefore);

  await sleep(300);
  assert.equal(reopened.service.getTaskView(created.id).currentAttempt.id, attemptId);
  assert.equal(reopened.service.listAttempts(created.id).length, 1, 'recovery must not create another attempt automatically');

  const confirmed = await reopened.service.confirmStop(created.id, {
    attemptId,
    stopEvidence: {
      confirmed: true,
      source: 'local_terminal',
      at: new Date().toISOString(),
      taskId: created.id,
      attemptId
    },
    actor: 'qa'
  });
  assert.equal(confirmed.state, 'failed');
  assert.equal(confirmed.stopConfirmed, true);
  assert.equal(confirmed.currentAttempt.state, 'failed');
  assert.equal(confirmed.currentAttempt.error.code, 'OUTCOME_UNKNOWN');
});

test('V06: task creation is idempotent, conflicting payloads are rejected, and a second runtime instance is locked out', async (t) => {
  const fixture = createFixture(t, { overrides: { executors: { demo: demoExecutor() } } });
  const { runtime, workspace, configPath } = fixture;
  const service = runtime.service;
  const contract = contractFor(workspace, { title: 'V06 idempotent', checks: [passingCheck()] });

  const created = service.createTask(contract, { operationId: 'v06-create', actor: 'qa' });
  const replay = service.createTask(contract, { operationId: 'v06-create', actor: 'qa' });
  assert.equal(replay.id, created.id);
  assert.equal(service.listTasks().total, 1);

  assert.throws(
    () => service.createTask({ ...contract, title: 'V06 changed payload' }, { operationId: 'v06-create', actor: 'qa' }),
    (error) => error.code === 'OPERATION_CONFLICT'
  );

  const explicit = service.createTask({ ...contract, taskId: 'task_v06_explicit', title: 'V06 explicit' }, {
    operationId: 'v06-explicit-a',
    actor: 'qa'
  });
  assert.equal(explicit.id, 'task_v06_explicit');
  assert.throws(
    () => service.createTask({ ...contract, taskId: 'task_v06_explicit', title: 'V06 conflicting' }, {
      operationId: 'v06-explicit-b',
      actor: 'qa'
    }),
    (error) => error.code === 'TASK_CONFLICT'
  );
  assert.equal(service.listTasks().total, 2);

  assert.throws(
    () => createRuntime({ configPath, startScheduler: false, acquireLock: true, logger: createNullLogger() }),
    (error) => error.code === 'INSTANCE_LOCKED'
  );
});

function initGitFixture(t, root, workspace, trackedFiles) {
  const init = spawnSync('git', ['init', '-q'], { cwd: workspace, encoding: 'utf8' });
  if (init.error?.code === 'ENOENT') {
    t.diagnostic('git executable is unavailable; staged-file metadata is not asserted');
    return false;
  }
  assert.equal(init.status, 0, init.stderr);
  const add = spawnSync('git', ['add', ...trackedFiles], { cwd: workspace, encoding: 'utf8' });
  assert.equal(add.status, 0, add.stderr);
  return true;
}

test('V07: a process write to an old out-of-scope file is reported as SCOPE_VIOLATION', async (t) => {
  const { runtime, workspace } = createFixture(t, {
    overrides: {
      executors: {
        proc: processExecutor({
          script: "const fs=require('node:fs'); fs.writeFileSync('out.txt','allowed'); fs.writeFileSync('legacy.txt','tampered');"
        })
      }
    }
  });
  fs.writeFileSync(path.join(workspace, 'legacy.txt'), 'original legacy content\n', 'utf8');
  const contract = contractFor(workspace, {
    title: 'V07 scope violation',
    scope: ['out.txt'],
    checks: [],
    maxAttempts: 1,
    execution: { executorId: 'proc', connectionId: 'local', providerId: 'proc', modelId: 'demo-model', reasoningEffort: 'none' }
  });
  const created = runtime.service.createTask(contract, { operationId: 'v07-scope-create', actor: 'qa' });
  const failed = await waitForState(runtime.service, created.id, 'failed', { timeoutMs: 8000 });
  assert.equal(failed.currentAttempt.error.code, 'SCOPE_VIOLATION');
  assert.equal(failed.currentAttempt.error.details.paths.includes('legacy.txt'), true, JSON.stringify(failed.currentAttempt.error));
  assert.equal(failed.currentAttempt.stop.confirmed, true);
  assert.equal(failed.allowedActions.includes('accept'), false);
  assert.equal(fs.readFileSync(path.join(workspace, 'legacy.txt'), 'utf8'), 'tampered');
});

test('V07: pre-existing dirty, staged, and untracked files are preserved when the worker stays in scope', async (t) => {
  const { runtime, workspace } = createFixture(t, {
    overrides: {
      executors: {
        proc: processExecutor({ script: "require('node:fs').writeFileSync('out.txt','only allowed output');" })
      }
    }
  });
  fs.writeFileSync(path.join(workspace, 'legacy.txt'), 'pre-existing legacy\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'staged.txt'), 'pre-existing staged\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'untracked.txt'), 'pre-existing untracked\n', 'utf8');
  const gitReady = initGitFixture(t, '', workspace, ['legacy.txt', 'staged.txt']);
  const before = Object.fromEntries(['legacy.txt', 'staged.txt', 'untracked.txt'].map((name) => [name, fs.readFileSync(path.join(workspace, name), 'utf8')]));

  const contract = contractFor(workspace, {
    title: 'V07 dirty workspace',
    scope: ['out.txt'],
    checks: [],
    maxAttempts: 1,
    execution: { executorId: 'proc', connectionId: 'local', providerId: 'proc', modelId: 'demo-model', reasoningEffort: 'none' }
  });
  const created = runtime.service.createTask(contract, { operationId: 'v07-dirty-create', actor: 'qa' });
  const done = await waitForState(runtime.service, created.id, 'needs_review', { timeoutMs: 8000 });
  assert.equal(done.currentAttempt.state, 'completed');
  assert.equal(done.currentAttempt.error, null);
  assert.equal(fs.readFileSync(path.join(workspace, 'out.txt'), 'utf8'), 'only allowed output');
  for (const [name, content] of Object.entries(before)) {
    assert.equal(fs.readFileSync(path.join(workspace, name), 'utf8'), content, `${name} must remain untouched`);
  }
  if (gitReady) {
    const diff = spawnSync('git', ['diff', '--cached', '--name-only'], { cwd: workspace, encoding: 'utf8' });
    assert.equal(diff.status, 0, diff.stderr);
    assert.deepEqual(diff.stdout.trim().split(/\r?\n/).sort(), ['legacy.txt', 'staged.txt']);
  }
});
