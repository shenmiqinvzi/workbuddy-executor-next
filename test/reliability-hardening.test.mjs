import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestEnv, contractFor, waitForReview, waitForState } from './helpers.mjs';
import { runCommandCheck, sanitizedEnvironment } from '../src/core/checks.mjs';

const EPOCH = '2000-01-01T00:00:00.000Z';

test('expired heartbeat is not renewed by its former worker and does not mutate the attempt', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  await runtime.scheduler.stop({ drain: false });
  const created = runtime.service.createTask(contractFor(workspace), { operationId: 'reliability-heartbeat' });
  const claim = runtime.service.claimNextTask('worker-expired', 30);
  assert.equal(claim.task.id, created.id);
  runtime.db.run('UPDATE tasks SET lease_expires_at = ? WHERE id = ?', EPOCH, created.id);
  const attemptBefore = runtime.db.get('SELECT heartbeat_at FROM attempts WHERE id = ?', claim.attempt.id);

  const renewed = runtime.service.heartbeat(created.id, claim.attempt.id, 'worker-expired', 30);

  assert.equal(renewed, false);
  const row = runtime.db.get('SELECT lease_expires_at FROM tasks WHERE id = ?', created.id);
  const attemptAfter = runtime.db.get('SELECT heartbeat_at FROM attempts WHERE id = ?', claim.attempt.id);
  assert.equal(row.lease_expires_at, EPOCH);
  assert.equal(attemptAfter.heartbeat_at, attemptBefore.heartbeat_at);
});

test('scheduler recovers an expired running lease and releases the slot without success', async (t) => {
  const demo = {
    type: 'local', enabled: true, enableDemoExecutor: true, delayMs: 5000,
    writeFile: 'out.txt', content: 'delayed output\n',
    models: [{ id: 'demo-model', label: 'Delayed demo', reasoningEfforts: ['none'], pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' } }]
  };
  const { runtime, workspace, root } = createTestEnv(t, { maxConcurrent: 1, executors: { demo } });
  const created = runtime.service.createTask(contractFor(workspace, { execution: { executorId: 'demo', connectionId: 'local', providerId: 'demo', modelId: 'demo-model', reasoningEffort: 'none' }, scope: ['out.txt'] }), { operationId: 'reliability-lease-recovery' });
  await waitForState(runtime.service, created.id, 'running', { timeoutMs: 3000 });
  runtime.db.run('UPDATE tasks SET lease_expires_at = ? WHERE id = ?', EPOCH, created.id);

  const recovered = await waitForState(runtime.service, created.id, 'unknown', { timeoutMs: 3000 });
  assert.equal(recovered.currentAttempt.state, 'unknown');
  assert.equal(recovered.result, null);
  assert.equal(recovered.stopConfirmed, false);
  assert.equal(fs.existsSync(path.join(workspace, 'out.txt')), false, 'demo writes only after its delay; unknown must not record success');
  assert.equal(root.length > 0, true);
});

test('a completed report after the task deadline expires without recording artifacts', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  await runtime.scheduler.stop({ drain: false });
  const created = runtime.service.createTask(contractFor(workspace, { scope: ['out.txt'] }), { operationId: 'reliability-late-deadline' });
  const claim = runtime.service.claimNextTask('worker-late', 30);
  fs.writeFileSync(path.join(workspace, 'out.txt'), 'late output\n');
  runtime.db.run('UPDATE tasks SET deadline_at = ? WHERE id = ?', EPOCH, created.id);

  const view = await runtime.service.submitAttemptResult(created.id, claim.attempt.id, {
    status: 'completed',
    result: { summary: 'too late' },
    stopEvidence: {
      confirmed: true,
      source: 'process_exit',
      at: new Date().toISOString(),
      taskId: created.id,
      attemptId: claim.attempt.id
    },
    artifacts: [{ path: 'out.txt' }]
  });

  assert.equal(view.state, 'expired');
  assert.equal(view.currentAttempt.state, 'expired');
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM artifacts WHERE task_id = ?', created.id).count, 0);
  assert.notEqual(runtime.db.get('SELECT state FROM attempts WHERE id = ?', claim.attempt.id).state, 'completed');
});

test('artifact and status updates roll back together when an event insert fails', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  await runtime.scheduler.stop({ drain: false });
  const created = runtime.service.createTask(contractFor(workspace, { scope: ['out.txt'] }), { operationId: 'reliability-atomic-artifacts' });
  const claim = runtime.service.claimNextTask('worker-atomic', 30);
  fs.writeFileSync(path.join(workspace, 'out.txt'), 'atomic output\n');
  runtime.db.exec("CREATE TRIGGER reliability_fail_event BEFORE INSERT ON events WHEN NEW.type = 'attempt.completed' BEGIN SELECT RAISE(ABORT, 'fixture event failure'); END;");

  await assert.rejects(() => runtime.service.submitAttemptResult(created.id, claim.attempt.id, {
    status: 'completed',
    result: { summary: 'must roll back' },
    stopEvidence: {
      confirmed: true,
      source: 'process_exit',
      at: new Date().toISOString(),
      taskId: created.id,
      attemptId: claim.attempt.id
    },
    artifacts: [{ path: 'out.txt' }]
  }), /fixture event failure/);

  const view = runtime.service.getTaskView(created.id);
  assert.equal(view.state, 'running');
  assert.equal(view.currentAttempt.state, 'running');
  assert.equal(view.artifacts.length, 0);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM events WHERE task_id = ? AND type = ?', created.id, 'attempt.completed').count, 0);
});

test('cancelling waiting_stop records a cancel request, advertises the action, and notifies once', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  await runtime.scheduler.stop({ drain: false });
  const created = runtime.service.createTask(contractFor(workspace, { scope: ['out.txt'] }), { operationId: 'reliability-waiting-stop-cancel' });
  const claim = runtime.service.claimNextTask('worker-stop', 30);
  const pending = await runtime.service.submitAttemptResult(created.id, claim.attempt.id, {
    status: 'completed',
    result: { summary: 'report arrived without stop proof' },
    stopEvidence: null
  });
  assert.equal(pending.state, 'waiting_stop');
  assert.ok(pending.allowedActions.includes('cancel'));
  let notifications = 0;
  runtime.service.setCancelHandler(() => { notifications += 1; });
  const request = {
    operationId: 'reliability-cancel-waiting-stop',
    expectedRevision: pending.revision,
    expectedAttemptId: pending.currentAttempt.id,
    reason: 'user stopped waiting'
  };

  const cancelled = await runtime.service.requestCancel(created.id, request);
  assert.equal(cancelled.state, 'waiting_stop');
  assert.equal(cancelled.cancelRequested, true);
  assert.equal(notifications, 1);
  assert.ok(cancelled.revision > pending.revision);

  const replay = await runtime.service.requestCancel(created.id, request);
  assert.equal(replay.cancelRequested, true);
  assert.equal(notifications, 1, 'an operationId replay must not re-issue the cancel notification');
  assert.equal(replay.revision, cancelled.revision);

  const confirmed = await runtime.service.confirmStop(created.id, {
    attemptId: pending.currentAttempt.id,
    expectedRevision: replay.revision,
    stopEvidence: {
      confirmed: true,
      source: 'process_exit',
      at: new Date().toISOString(),
      taskId: created.id,
      attemptId: pending.currentAttempt.id
    }
  });
  assert.equal(confirmed.state, 'cancelled');
});

test('unknown outcomes retain scheduler capacity until a terminal stop decision', async (t) => {
  const { runtime, workspace } = createTestEnv(t, {
    maxConcurrent: 1,
    executors: {
      stuck: {
        type: 'local', enabled: true, enableDemoExecutor: true, unknown: true,
        models: [{ id: 'stuck-model', label: 'Stuck fixture', reasoningEfforts: ['none'], pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' } }]
      },
      ok: {
        type: 'local', enabled: true, enableDemoExecutor: true, writeFile: 'out.txt', content: 'ok\n',
        models: [{ id: 'ok-model', label: 'OK fixture', reasoningEfforts: ['none'], pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' } }]
      }
    }
  });
  const stuck = runtime.service.createTask(contractFor(workspace, {
      scope: ['out.txt'],
      execution: { executorId: 'stuck', connectionId: 'local', providerId: 'stuck', modelId: 'stuck-model', reasoningEffort: 'none' }
    }), { operationId: 'reliability-unknown-slot' });
  const stuckUnknown = await waitForState(runtime.service, stuck.id, 'unknown', { timeoutMs: 3000 });
  const next = runtime.service.createTask(contractFor(workspace, {
      scope: ['out.txt'],
      execution: { executorId: 'ok', connectionId: 'local', providerId: 'ok', modelId: 'ok-model', reasoningEffort: 'none' }
    }), { operationId: 'reliability-unknown-slot-next' });
  await delay(300);
  assert.equal(runtime.service.getTaskView(next.id).state, 'queued', 'unknown task must keep the only capacity slot occupied');
  const confirmed = await runtime.service.confirmStop(stuck.id, {
    attemptId: stuckUnknown.currentAttempt.id,
    stopEvidence: { confirmed: true, source: 'not_dispatched', at: new Date().toISOString() }
  });
  assert.equal(confirmed.state, 'failed');
  const review = await waitForState(runtime.service, next.id, 'needs_review', { timeoutMs: 5000 });
  assert.equal(review.currentAttempt.state, 'completed');
});

test('executor-created symlink or junction is a scope violation even when the link name is outside scope', async (t) => {
  const script = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "fs.symlinkSync(path.resolve('..', 'outside'), 'linked', process.platform === 'win32' ? 'junction' : 'dir');",
    "console.log(JSON.stringify({ ok: true }));"
  ].join(' ');
  const { runtime, workspace, root } = createTestEnv(t, {
    executors: {
      proc: {
        type: 'process', enabled: true, command: process.execPath, args: ['-e', script],
        models: [{ id: 'proc-model', label: 'Process fixture', reasoningEfforts: ['none'], pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' } }]
      }
    }
  });
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const probe = path.join(workspace, 'link-probe');
  try {
    fs.symlinkSync(outside, probe, process.platform === 'win32' ? 'junction' : 'dir');
    fs.unlinkSync(probe);
  } catch (error) {
    t.skip(`symlink fixture unavailable: ${error.code}`);
    return;
  }
  const created = runtime.service.createTask(contractFor(workspace, {
      scope: ['out.txt'],
      execution: { executorId: 'proc', connectionId: 'local', providerId: 'proc', modelId: 'proc-model', reasoningEffort: 'none' }
    }), { operationId: 'reliability-scope-link' });
  const failed = await waitForState(runtime.service, created.id, 'failed', { timeoutMs: 8000 });
  assert.equal(failed.currentAttempt.error?.code, 'SCOPE_VIOLATION');
  assert.equal(failed.currentAttempt.error?.details?.unsafeLinks?.includes('linked'), true);
});

test('command checks receive a minimal environment and honor an already-aborted signal before spawning', async (t) => {
  const { runtime, workspace, root } = createTestEnv(t);
  const marker = path.join(workspace, 'env-marker.txt');
  const old = process.env.RELIABILITY_LEAK_VALUE;
  const oldNodeOptions = process.env.NODE_OPTIONS;
  process.env.RELIABILITY_LEAK_VALUE = 'do-not-export';
  process.env.NODE_OPTIONS = '--no-warnings';
  t.after(() => {
    if (old === undefined) delete process.env.RELIABILITY_LEAK_VALUE;
    else process.env.RELIABILITY_LEAK_VALUE = old;
    if (oldNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = oldNodeOptions;
  });
  assert.equal(sanitizedEnvironment({}).RELIABILITY_LEAK_VALUE, undefined);
  const envResult = await runCommandCheck({
    name: 'minimal-env',
    executable: process.execPath,
    args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.env))`],
    cwd: '.', timeoutSeconds: 5, inputs: ['env-marker.txt']
  }, { workspace, guard: runtime.guard });
  assert.equal(envResult.status, 'passed');
  const childEnv = JSON.parse(fs.readFileSync(marker, 'utf8'));
  assert.equal(childEnv.RELIABILITY_LEAK_VALUE, undefined);
  assert.equal(childEnv.NODE_OPTIONS, undefined);

  const controller = new AbortController();
  controller.abort();
  const aborted = await runCommandCheck({
    name: 'pre-aborted',
    executable: path.join(root, 'definitely-missing-executable.exe'),
    args: [], cwd: '.', timeoutSeconds: 5, inputs: ['out.txt']
  }, { workspace, guard: runtime.guard, signal: controller.signal });
  assert.equal(aborted.status, 'checker_error');
  assert.match(aborted.output, /aborted/i);
  assert.doesNotMatch(aborted.output, /ENOENT|process error/);
});

test('check inputs that cannot be hashed after the check fail closed', async (t) => {
  const { runtime, workspace } = createTestEnv(t, {
    workspace: { exclude: ['.git', 'node_modules', 'dist', 'coverage', 'data'], maxScanFiles: 2000, maxFileBytes: 64 }
  });
  const task = runtime.service.createTask(contractFor(workspace, {
    checks: [{
      name: 'grow out.txt',
      executable: process.execPath,
      args: ['-e', "require('node:fs').appendFileSync('out.txt', 'x'.repeat(200))"],
      cwd: '.',
      inputs: ['out.txt'],
      timeoutSeconds: 10
    }]
  }), { operationId: 'reliability-check-unhashable' });
  const ready = await waitForReview(runtime.service, task.id, { timeoutMs: 5000 });
  assert.equal(ready.latestReview.verdict, 'manual_required');
  const check = ready.checks.at(-1);
  assert.equal(check.status, 'checker_error');
  assert.match(check.output, /post-check input snapshot failed|exceeds hash limit/);
  assert.equal(ready.allowedActions.includes('accept'), false);
});

test('user edits after checks invalidate acceptance evidence', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  const task = runtime.service.createTask(contractFor(workspace, {
    checks: [{
      name: 'out exists',
      executable: process.execPath,
      args: ['-e', "require('node:fs').accessSync('out.txt')"],
      cwd: '.',
      inputs: ['out.txt'],
      timeoutSeconds: 10
    }]
  }), { operationId: 'reliability-user-edit' });
  const ready = await waitForReview(runtime.service, task.id, { timeoutMs: 5000 });
  assert.equal(ready.checks.at(-1).status, 'passed');
  const verified = runtime.service.createManualReview(task.id, {
    operationId: 'reliability-user-edit-review',
    expectedRevision: ready.revision,
    expectedAttemptId: ready.currentAttempt.id,
    verdict: 'passed',
    summary: 'Independent review completed before the user edit',
    reviewer: 'test-independent-reviewer',
    independent: true,
    reviewerIndependentVerified: true
  });
  assert.equal(verified.review.independent, true);
  fs.writeFileSync(path.join(workspace, 'out.txt'), 'edited by user after checks\n', 'utf8');
  assert.throws(() => runtime.service.acceptTask(task.id, {
    operationId: 'reliability-user-edit-accept',
    expectedRevision: verified.task.revision,
    expectedAttemptId: ready.currentAttempt.id,
    reviewId: verified.review.id
  }), (error) => error.code === 'EVIDENCE_STALE');
  const after = runtime.service.getTaskView(task.id);
  assert.equal(after.state, 'needs_review');
  assert.equal(after.acceptedReviewId, null);
});

test('requireFree rejects an unknown-priced model without creating a task', async (t) => {
  const { runtime, workspace } = createTestEnv(t, {
    executors: {
      demo: {
        type: 'local', enabled: true, enableDemoExecutor: true,
        models: [{
          id: 'demo-model', label: 'Unknown price fixture', reasoningEfforts: ['none'],
          pricing: { known: false }
        }]
      }
    }
  });
  assert.throws(() => runtime.service.createTask(contractFor(workspace, {
    policy: { selectionMode: 'user_choice', requireFree: true, allowedModels: [] }
  }), { operationId: 'reliability-require-free' }), (error) => error.code === 'MODEL_POLICY_BLOCKED');
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM tasks').count, 0);
});

test('stopping the scheduler mid-run converges to unknown and does not dispatch queued work', async (t) => {
  const { runtime, workspace } = createTestEnv(t, {
    maxConcurrent: 1,
    executors: {
      demo: {
        type: 'local', enabled: true, enableDemoExecutor: true, delayMs: 1000,
        writeFile: 'out.txt', content: 'late success\n',
        models: [{
          id: 'demo-model', label: 'Slow fixture', reasoningEfforts: ['none'],
          pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' }
        }]
      }
    }
  });
  const first = runtime.service.createTask(contractFor(workspace), { operationId: 'reliability-stop-first' });
  await waitForState(runtime.service, first.id, 'running', { timeoutMs: 3000 });
  const second = runtime.service.createTask(contractFor(workspace), { operationId: 'reliability-stop-second' });
  await runtime.scheduler.stop({ drain: false, timeoutMs: 2000 });
  const stopped = runtime.service.getTaskView(first.id);
  assert.equal(stopped.state, 'unknown');
  assert.equal(stopped.currentAttempt.state, 'unknown');
  assert.equal(stopped.result, null);
  assert.equal(fs.existsSync(path.join(workspace, 'out.txt')), false);
  await delay(200);
  assert.equal(runtime.service.getTaskView(second.id).state, 'queued');
});

test('dispatch revalidates the original free policy when a queued model becomes unknown-priced', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  await runtime.scheduler.stop({ drain: false });
  const task = runtime.service.createTask(contractFor(workspace, {
    policy: { selectionMode: 'user_choice', requireFree: true, allowedModels: [] }
  }), { operationId: 'reliability-dispatch-policy' });
  const model = runtime.config.executors.demo.models[0];
  model.pricing = { known: false };
  model.free = false;
  const claim = runtime.service.claimNextTask('reliability-policy-worker');
  assert.equal(claim?.exhausted, true);
  const view = runtime.service.getTaskView(task.id);
  assert.equal(view.state, 'failed');
  assert.equal(view.error.code, 'MODEL_POLICY_BLOCKED');
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM attempts WHERE task_id = ?', task.id).count, 0);
});

test('resuming a waiting_input task at the attempt limit continues the same attempt', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  const executor = runtime.executors.get('demo');
  executor.config.fail = true;
  const task = runtime.service.createTask(contractFor(workspace, { maxAttempts: 2 }), {
    operationId: 'reliability-resume-at-limit'
  });
  let view = await waitForState(runtime.service, task.id, 'failed', { timeoutMs: 5000 });
  executor.config.fail = false;
  executor.config.waitForInput = true;
  runtime.service.requestRework(task.id, {
    operationId: 'reliability-rework-to-waiting',
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id
  });
  view = await waitForState(runtime.service, task.id, 'waiting_input', { timeoutMs: 5000 });
  assert.equal(view.currentAttempt.number, 2);
  const secondAttemptId = view.currentAttempt.id;
  const queued = runtime.service.resumeTask(task.id, {
    operationId: 'reliability-resume-second-attempt',
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    input: { answer: 'keep going' }
  });
  assert.equal(queued.state, 'queued');
  view = await waitForReview(runtime.service, task.id, { timeoutMs: 5000 });
  assert.equal(view.currentAttempt.id, secondAttemptId);
  assert.equal(view.currentAttempt.number, 2);
  assert.equal(view.currentAttempt.state, 'completed');
  assert.equal(view.currentAttempt.result.input.answer, 'keep going');
});

test('a deadline without bound stop evidence stays pending expiry and retains capacity', async (t) => {
  const { runtime, workspace } = createTestEnv(t, { maxConcurrent: 1 });
  await runtime.scheduler.stop({ drain: false });
  runtime.service.setCancelHandler(null);
  const service = runtime.service;
  const created = service.createTask(contractFor(workspace), { operationId: 'reliability-expiry-no-evidence' });
  const claim = service.claimNextTask('worker-expiry-evidence', 30);
  assert.equal(claim.task.id, created.id);
  runtime.db.run('UPDATE tasks SET deadline_at = ? WHERE id = ?', EPOCH, created.id);

  const pending = service.expireTask(created.id, { reason: 'deadline_exceeded' });
  assert.equal(pending.state, 'waiting_stop');
  assert.equal(pending.pendingStatus, 'expired');
  assert.equal(pending.stopConfirmed, false);
  assert.equal(pending.allowedActions.includes('confirm_stop'), true);
  const stableRevision = pending.revision;

  const repeated = service.expireTask(created.id, { reason: 'deadline_exceeded' });
  assert.equal(repeated.revision, stableRevision, 'a pending expiry must not churn revisions every scheduler tick');
  assert.equal(runtime.scheduler._capacityUsed(), 1, 'unconfirmed expiry still occupies the only slot');

  const wrongIdentity = {
    confirmed: true,
    source: 'not_running',
    at: new Date().toISOString(),
    taskId: 'another-task',
    attemptId: claim.attempt.id
  };
  await assert.rejects(
    service.confirmStop(created.id, { attemptId: claim.attempt.id, stopEvidence: wrongIdentity }),
    (error) => error.code === 'STOP_UNCONFIRMED' && /task_identity_mismatch/.test(error.message)
  );
  assert.equal(service.getTaskView(created.id).state, 'waiting_stop');

  const second = service.createTask(contractFor(workspace), { operationId: 'reliability-expiry-blocked-next' });
  assert.equal(service.getTaskView(second.id).state, 'queued');

  const expired = await service.confirmStop(created.id, {
    attemptId: claim.attempt.id,
    stopEvidence: {
      confirmed: true,
      source: 'not_running',
      at: new Date().toISOString(),
      taskId: created.id,
      attemptId: claim.attempt.id,
      note: 'Operator confirmed that the manually claimed fixture is not running.'
    }
  });
  assert.equal(expired.state, 'expired');
  assert.equal(expired.currentAttempt.state, 'expired');
  assert.equal(expired.stopConfirmed, true);
  assert.equal(runtime.scheduler._capacityUsed(), 0);
});

test('cancelling an unknown task records intent without inventing a stop confirmation', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  await runtime.scheduler.stop({ drain: false });
  runtime.service.setCancelHandler(null);
  const service = runtime.service;
  const task = service.createTask(contractFor(workspace), { operationId: 'reliability-unknown-cancel' });
  const claim = service.claimNextTask('worker-unknown-cancel', 30);
  assert.equal(claim.task.id, task.id);
  const recovered = service.recoverInterrupted({ all: true });
  assert.deepEqual(recovered.taskIds, [task.id]);
  const unknown = service.getTaskView(task.id);
  assert.equal(unknown.state, 'unknown');

  const cancelRequested = service.requestCancel(task.id, {
    operationId: 'reliability-unknown-cancel-request',
    expectedRevision: unknown.revision,
    expectedAttemptId: claim.attempt.id,
    reason: 'operator asked to stop an unknown remote execution'
  });
  assert.equal(cancelRequested.state, 'unknown');
  assert.equal(cancelRequested.cancelRequested, true);
  assert.equal(cancelRequested.stopConfirmed, false);
  assert.equal(cancelRequested.allowedActions.includes('confirm_stop'), true);

  const cancelled = await service.confirmStop(task.id, {
    attemptId: claim.attempt.id,
    stopEvidence: {
      confirmed: true,
      source: 'not_running',
      at: new Date().toISOString(),
      taskId: task.id,
      attemptId: claim.attempt.id
    }
  });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.currentAttempt.state, 'cancelled');
  assert.equal(cancelled.cancelRequested, true);
});

test('oversized artifacts are rejected before an unbounded file read', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  await runtime.scheduler.stop({ drain: false });
  const task = runtime.service.createTask(contractFor(workspace, { scope: ['out.txt'] }), {
    operationId: 'reliability-oversized-artifact'
  });
  const claim = runtime.service.claimNextTask('worker-artifact', 30);
  fs.writeFileSync(path.join(workspace, 'out.txt'), 'x'.repeat(4096));
  runtime.guard.maxFileBytes = 64;
  const view = await runtime.service.submitAttemptResult(task.id, claim.attempt.id, {
    status: 'completed',
    result: { summary: 'large output' },
    stopEvidence: {
      confirmed: true,
      source: 'local_terminal',
      at: new Date().toISOString(),
      taskId: task.id,
      attemptId: claim.attempt.id
    },
    artifacts: [{ path: 'out.txt' }]
  });
  assert.equal(view.state, 'needs_review');
  assert.equal(view.artifacts.length, 0);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM artifacts WHERE task_id = ?', task.id).count, 0);
  const rejected = runtime.db.get(
    "SELECT COUNT(*) AS count FROM events WHERE task_id = ? AND type = 'artifact.rejected'",
    task.id
  );
  assert.equal(rejected.count, 1);
});

test('executor-provided stop evidence must carry the task and attempt identity', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  await runtime.scheduler.stop({ drain: false });
  const service = runtime.service;
  const task = service.createTask(contractFor(workspace, { scope: ['out.txt'] }), { operationId: 'reliability-unbound-stop' });
  const claim = service.claimNextTask('worker-unbound', 30);
  const view = await service.submitAttemptResult(task.id, claim.attempt.id, {
    status: 'completed',
    result: { summary: 'fabricated completion' },
    stopEvidence: { confirmed: true, source: 'not_running', at: new Date().toISOString() }
  });
  assert.equal(view.state, 'waiting_stop');
  assert.equal(view.stopConfirmed, false);
  assert.equal(view.allowedActions.includes('accept'), false);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM reviews WHERE task_id = ?', task.id).count, 0);
});

test('a declared scope that includes an excluded directory is rejected before dispatch', (t) => {
  const { runtime, workspace } = createTestEnv(t);
  fs.mkdirSync(path.join(workspace, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.git', 'hooks', 'post-checkout'), 'existing\n');
  assert.throws(
    () => runtime.service.createTask(contractFor(workspace, { scope: ['**'] }), { operationId: 'reliability-excluded-scope' }),
    (error) => error.code === 'SCOPE_VIOLATION' && /excluded/.test(error.message)
  );
});

test('a directory excluded by workspace policy created during execution is a scope violation', async (t) => {
  const demo = {
    type: 'local', enabled: true, enableDemoExecutor: true,
    writeFile: '.git/hooks/post-checkout', content: 'outside scope\n',
    models: [{
      id: 'demo-model', label: 'Demo', reasoningEfforts: ['none'],
      pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' }
    }]
  };
  const { runtime, workspace } = createTestEnv(t, { maxConcurrent: 1, executors: { demo } });
  const created = runtime.service.createTask(contractFor(workspace, { scope: ['**'] }), {
    operationId: 'reliability-new-excluded-dir'
  });
  const failed = await waitForState(runtime.service, created.id, 'failed', { timeoutMs: 6000 });
  assert.equal(failed.error.code, 'SCOPE_VIOLATION');
  assert.ok(failed.error.details.paths.includes('.git'));
  assert.equal(fs.existsSync(path.join(workspace, '.git', 'hooks', 'post-checkout')), true);
});

test('the total artifact byte budget rejects later files without reading beyond it', async (t) => {
  const { runtime, workspace } = createTestEnv(t, {
    workspace: { exclude: ['.git'], maxScanFiles: 2000, maxFileBytes: 1024 * 1024, maxArtifactBytes: 64 }
  });
  await runtime.scheduler.stop({ drain: false });
  const service = runtime.service;
  const task = service.createTask(contractFor(workspace, { scope: ['a.txt', 'b.txt'] }), {
    operationId: 'reliability-artifact-budget'
  });
  const claim = service.claimNextTask('worker-budget', 30);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'a'.repeat(40));
  fs.writeFileSync(path.join(workspace, 'b.txt'), 'b'.repeat(40));
  const view = await service.submitAttemptResult(task.id, claim.attempt.id, {
    status: 'completed',
    result: { summary: 'two artifacts' },
    stopEvidence: {
      confirmed: true,
      source: 'local_terminal',
      at: new Date().toISOString(),
      taskId: task.id,
      attemptId: claim.attempt.id
    },
    artifacts: [{ path: 'a.txt' }, { path: 'b.txt' }]
  });
  assert.equal(view.artifacts.length, 1);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM artifacts WHERE task_id = ?', task.id).count, 1);
  const rejected = runtime.db.get(
    "SELECT payload_json FROM events WHERE task_id = ? AND type = 'artifact.rejected'",
    task.id
  );
  assert.match(rejected.payload_json, /artifact total byte limit exceeded/);
});
