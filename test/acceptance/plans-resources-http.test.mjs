import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFixture,
  demoExecutor,
  contractFor,
  passingCheck,
  waitFor
} from './helpers.mjs';
import { createHttpApp } from '../../src/gateway/http-server.mjs';

async function jsonRequest(base, pathname, { method = 'GET', headers = {}, body } = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  return { response, text, json: parsed };
}

test('collaboration plans are HTTP-only, confirmed once, and started idempotently', async (t) => {
  const { runtime, workspace } = createFixture(t, { overrides: { maxConcurrent: 1 } });
  const app = createHttpApp(runtime);
  const base = await app.listen();
  t.after(() => app.close());
  const headers = { Authorization: `Bearer ${runtime.token}` };
  const planId = 'acceptance_plan_http';
  const revision = 0;
  const plan = {
    planId,
    revision,
    title: 'HTTP plan acceptance',
    description: 'Two dependent steps, preview must not create tasks.',
    steps: [
      {
        stepId: 'step_a',
        dependsOn: [],
        task: contractFor(workspace, {
          title: 'Step A from HTTP plan',
          checks: [passingCheck()]
        })
      },
      {
        stepId: 'step_b',
        dependsOn: ['step_a'],
        task: contractFor(workspace, {
          title: 'Step B from HTTP plan',
          checks: [passingCheck()]
        })
      }
    ]
  };
  const planBase = '/workbench/v1/collaboration/plans';

  const unauthenticated = await jsonRequest(base, planBase);
  assert.equal(unauthenticated.response.status, 401);

  const created = await jsonRequest(base, planBase, { method: 'POST', headers, body: plan });
  assert.equal(created.response.status, 201);
  assert.equal(created.json.created, true);
  assert.equal(created.json.plan.planId, planId);
  assert.equal(created.json.plan.revision, revision);
  assert.equal(created.json.plan.state, 'draft');

  const replayedCreate = await jsonRequest(base, planBase, { method: 'POST', headers, body: plan });
  assert.equal(replayedCreate.response.status, 200);
  assert.equal(replayedCreate.json.created, false);
  assert.equal(replayedCreate.json.plan.planHash, created.json.plan.planHash);

  const conflicting = await jsonRequest(base, planBase, {
    method: 'POST',
    headers,
    body: { ...plan, title: 'Different immutable content' }
  });
  assert.equal(conflicting.response.status, 409);
  assert.equal(conflicting.json.error.code, 'PLAN_REVISION_CONFLICT');

  const preview = await jsonRequest(base, `${planBase}/${planId}/${revision}`, { headers });
  assert.equal(preview.response.status, 200);
  assert.equal(preview.json.plan.state, 'draft');
  assert.equal(preview.json.plan.steps.length, 2);

  const statusDraft = await jsonRequest(base, `${planBase}/${planId}/${revision}/status`, { headers });
  assert.equal(statusDraft.response.status, 200);
  assert.equal(statusDraft.json.state, 'draft');

  const beforeStartTasks = await jsonRequest(base, '/workbench/v1/tasks', { headers });
  assert.equal(beforeStartTasks.json.tasks.length, 0, 'preview/status/create must not create tasks');

  const issued = await jsonRequest(base, `${planBase}/${planId}/${revision}/confirmations`, {
    method: 'POST',
    headers,
    body: { ttlSeconds: 120 }
  });
  assert.equal(issued.response.status, 201);
  const { confirmationId, secret } = issued.json;
  assert.equal(typeof confirmationId, 'string');
  assert.match(secret, /^[A-Za-z0-9_-]{40,}$/);

  const previewAfterIssue = await jsonRequest(base, `${planBase}/${planId}/${revision}`, { headers });
  assert.equal(previewAfterIssue.text.includes(secret), false, 'read endpoints must not reveal the confirmation secret');
  assert.equal(previewAfterIssue.text.includes('confirmation secret'), false);

  const wrongSecret = await jsonRequest(base, `${planBase}/${planId}/${revision}/confirmations/confirm`, {
    method: 'POST',
    headers,
    body: { confirmationId, secret: 'wrong-secret' }
  });
  assert.equal(wrongSecret.response.ok, false);
  assert.equal(wrongSecret.json.error.code, 'CONFIRMATION_MISMATCH');

  const confirmed = await jsonRequest(base, `${planBase}/${planId}/${revision}/confirmations/confirm`, {
    method: 'POST',
    headers,
    body: { confirmationId, secret }
  });
  assert.equal(confirmed.response.status, 200);
  assert.equal(confirmed.json.status, 'confirmed');
  assert.equal(confirmed.text.includes(secret), false, 'confirmation response must not echo the secret');

  const started = await jsonRequest(base, `${planBase}/${planId}/${revision}/start`, {
    method: 'POST',
    headers,
    body: { confirmationId, secret }
  });
  assert.equal(started.response.status, 200);
  assert.equal(started.json.started, true);
  assert.equal(started.json.alreadyStarted, false);
  assert.equal(started.text.includes(secret), false, 'start response must not echo the secret');

  const firstStepTask = await waitFor(async () => {
    const listed = await jsonRequest(base, '/workbench/v1/tasks', { headers });
    return listed.json.tasks.length === 1 ? listed.json.tasks[0] : null;
  }, { timeoutMs: 8000, message: 'first plan step to create exactly one task' });
  assert.match(firstStepTask.title, /Step A/);

  const replayStart = await jsonRequest(base, `${planBase}/${planId}/${revision}/start`, {
    method: 'POST',
    headers,
    body: { confirmationId, secret }
  });
  assert.equal(replayStart.response.status, 200);
  assert.equal(replayStart.json.alreadyStarted, true);
  const afterReplay = await jsonRequest(base, '/workbench/v1/tasks', { headers });
  assert.equal(afterReplay.json.tasks.length, 1, 'duplicate start must not duplicate the first step task');

  const alias = await jsonRequest(base, '/v1/collaboration/plans', { headers });
  assert.equal(alias.response.status, 200);
  assert.equal(alias.json.plans.some((item) => item.planId === planId && item.revision === revision), true);
});

test('resources HTTP reports observed capacity and read endpoints do not persist writes', async (t) => {
  const { runtime, workspace } = createFixture(t, {
    overrides: {
      maxConcurrent: 2,
      executors: {
        demo: demoExecutor({ waitForInput: true })
      }
    }
  });
  const app = createHttpApp(runtime);
  const base = await app.listen();
  t.after(() => app.close());
  const headers = { Authorization: `Bearer ${runtime.token}` };

  const unauthorized = await jsonRequest(base, '/workbench/v1/resources/capacity');
  assert.equal(unauthorized.response.status, 401);

  const capacity0 = await jsonRequest(base, '/workbench/v1/resources/capacity', { headers });
  assert.equal(capacity0.response.status, 200);
  assert.equal(capacity0.json.capacity.known, true);
  assert.equal(capacity0.json.capacity.limit, 2);
  assert.equal(capacity0.json.capacity.used, 0);
  assert.equal(capacity0.json.capacity.remaining, 2);

  const statsBefore = await jsonRequest(base, '/workbench/v1/resources/stats', { headers });
  assert.equal(statsBefore.response.status, 200);
  assert.equal(typeof statsBefore.json.snapshots.total, 'number');

  for (const pathname of [
    '/workbench/v1/resources/quotas',
    '/workbench/v1/resources/credits',
    '/workbench/v1/resources/snapshots',
    '/workbench/v1/resources/errors',
    '/workbench/v1/resources/capacity',
    '/workbench/v1/resources/stats'
  ]) {
    const result = await jsonRequest(base, pathname, { headers });
    assert.equal(result.response.status, 200, `${pathname} should be served over HTTP`);
  }
  const statsAfter = await jsonRequest(base, '/workbench/v1/resources/stats', { headers });
  assert.equal(statsAfter.json.snapshots.total, statsBefore.json.snapshots.total);
  assert.equal(statsAfter.json.errors.total, statsBefore.json.errors.total);

  const created = await jsonRequest(base, '/workbench/v1/tasks', {
    method: 'POST',
    headers,
    body: {
      operationId: 'acceptance-resources-create',
      contract: contractFor(workspace, {
        title: 'Hold one active slot for resource observation',
        scope: ['out.txt'],
        checks: [],
        maxAttempts: 1
      })
    }
  });
  assert.equal(created.response.status, 201);
  const taskId = created.json.id;

  await waitFor(async () => {
    const response = await jsonRequest(base, `/workbench/v1/tasks/${taskId}`, { headers });
    return response.json.state === 'waiting_input' ? response.json : null;
  }, { timeoutMs: 8000, message: 'demo task to reach waiting_input' });

  const capacity1 = await jsonRequest(base, '/workbench/v1/resources/capacity', { headers });
  assert.equal(capacity1.json.capacity.used, 1);
  assert.equal(capacity1.json.capacity.remaining, 1);
  assert.equal(capacity1.json.capacity.known, true);

  const current = await jsonRequest(base, `/workbench/v1/tasks/${taskId}`, { headers });
  const cancelled = await jsonRequest(base, `/workbench/v1/tasks/${taskId}/cancel`, {
    method: 'POST',
    headers,
    body: {
      operationId: 'acceptance-resources-cancel',
      expectedRevision: current.json.revision,
      expectedAttemptId: current.json.currentAttempt.id
    }
  });
  assert.equal(cancelled.response.ok, true);
  await waitFor(async () => {
    const response = await jsonRequest(base, `/workbench/v1/tasks/${taskId}`, { headers });
    return response.json.state === 'cancelled' ? response.json : null;
  }, { timeoutMs: 8000, message: 'waiting_input task to cancel' });

  const capacity2 = await jsonRequest(base, '/workbench/v1/resources/capacity', { headers });
  assert.equal(capacity2.json.capacity.used, 0);
  assert.equal(capacity2.json.capacity.remaining, 2);

  const collected = await jsonRequest(base, '/workbench/v1/resources/collect', {
    method: 'POST',
    headers,
    body: { force: true }
  });
  assert.equal(collected.response.status, 200);
  assert.equal(typeof collected.json, 'object');
});
