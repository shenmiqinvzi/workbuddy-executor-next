import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTestEnv, contractFor, waitForReview, waitForState } from './helpers.mjs';

const okCheck = {
  name: 'artifact-present',
  executable: process.execPath,
  args: ['-e', "require('node:fs').statSync('out.txt'); require('node:fs').writeFileSync('check.txt','ok')"],
  cwd: '.',
  timeoutSeconds: 15,
  inputs: ['out.txt']
};

function reviewerScript(root) {
  const file = path.join(root, 'semantic-reviewer.cjs');
  fs.writeFileSync(file, `
    const fs = require('node:fs');
    const request = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
    const artifact = (request.artifacts || []).find((item) => item.path === 'out.txt');
    const objective = request.task?.objective || '';
    const failed = objective.includes('SEMANTIC_FAIL');
    const verdict = failed ? 'failed' : 'passed';
    process.stdout.write(JSON.stringify({
      summary: failed ? 'The objective and artifact do not support acceptance.' : 'The artifact matches the requested objective.',
      verdict,
      evidence: artifact ? [{ path: artifact.path, sha256: artifact.sha256 }] : [],
      checks: [{ name: 'semantic-acceptance', status: verdict, detail: 'fixture reviewer checked the snapshot' }]
    }));
  `, 'utf8');
  return file;
}

test('independent semantic review is persisted as an immutable review and is idempotent', async (t) => {
  let root;
  const env = createTestEnv(t);
  root = env.root;
  env.runtime.config.reviewer = {
    id: 'semantic-reviewer-fixture',
    command: process.execPath,
    args: [reviewerScript(root), '{request}', '{workspace}'],
    timeoutSeconds: 15
  };
  // The runtime graph was constructed before the override; the reviewer service
  // reads its defaults from the reviewer instance, so rebuild that service only.
  const { createSemanticReviewer } = await import('../src/core/reviewer.mjs');
  const { createSemanticReviewService } = await import('../src/core/semantic-review-service.mjs');
  env.runtime.semanticReviews = createSemanticReviewService({
    taskService: env.runtime.service,
    reviewer: createSemanticReviewer({ config: env.runtime.config, workspaceGuard: env.runtime.guard, adapters: env.runtime.executors, logger: env.runtime.logger })
  });
  const created = env.runtime.service.createTask(contractFor(env.workspace, { checks: [okCheck] }), { operationId: 'op-semantic-create', actor: 'test' });
  const view = await waitForReview(env.runtime.service, created.id, { timeoutMs: 8000 });
  assert.equal(view.latestReview.verdict, 'passed');

  const args = { operationId: 'op-semantic-1', expectedRevision: view.revision, expectedAttemptId: view.currentAttempt.id, actor: 'test' };
  const result = await env.runtime.semanticReviews.reviewTask(created.id, args);
  assert.equal(result.review.verdict, 'passed');
  assert.equal(result.review.independent, true);
  assert.equal(result.review.reviewer, 'semantic-reviewer-fixture');
  assert.equal(result.semanticReview.ok, true);
  assert.equal(result.task.revision, view.revision + 1);
  assert.equal(result.task.latestReview.id, result.review.id);

  const replay = await env.runtime.semanticReviews.reviewTask(created.id, args);
  assert.equal(replay.review.id, result.review.id);
  assert.equal(replay.task.revision, result.task.revision);
  await assert.rejects(
    () => env.runtime.semanticReviews.reviewTask(created.id, { ...args, expectedRevision: view.revision + 99 }),
    (error) => error.code === 'OPERATION_CONFLICT'
  );
});

test('a failed semantic review blocks acceptance until a later independent review passes', async (t) => {
  const env = createTestEnv(t);
  env.runtime.config.reviewer = {
    id: 'semantic-reviewer-fixture',
    command: process.execPath,
    args: [reviewerScript(env.root), '{request}', '{workspace}'],
    timeoutSeconds: 15,
    env: {}
  };
  const { createSemanticReviewer } = await import('../src/core/reviewer.mjs');
  const { createSemanticReviewService } = await import('../src/core/semantic-review-service.mjs');
  env.runtime.semanticReviews = createSemanticReviewService({
    taskService: env.runtime.service,
    reviewer: createSemanticReviewer({ config: env.runtime.config, workspaceGuard: env.runtime.guard, adapters: env.runtime.executors, logger: env.runtime.logger })
  });
  const created = env.runtime.service.createTask(
    contractFor(env.workspace, { objective: 'SEMANTIC_FAIL: this content must be rejected.', checks: [okCheck] }),
    { operationId: 'op-semantic-fail-create', actor: 'test' }
  );
  const view = await waitForReview(env.runtime.service, created.id, { timeoutMs: 8000 });
  const result = await env.runtime.semanticReviews.reviewTask(created.id, {
    operationId: 'op-semantic-fail', expectedRevision: view.revision, expectedAttemptId: view.currentAttempt.id, actor: 'test'
  });
  assert.equal(result.review.verdict, 'failed');
  assert.equal(result.semanticReview.ok, true);
  assert.equal(result.task.allowedActions.includes('accept'), false);
  assert.throws(
    () => env.runtime.service.acceptTask(created.id, {
      operationId: 'op-semantic-fail-accept', expectedRevision: result.task.revision, expectedAttemptId: result.task.currentAttempt.id, actor: 'test'
    }),
    (error) => error.code === 'CHECKS_INCOMPLETE'
  );
});

test('semantic review refuses a stale revision before touching the ledger', async (t) => {
  const env = createTestEnv(t);
  const { createSemanticReviewer } = await import('../src/core/reviewer.mjs');
  const { createSemanticReviewService } = await import('../src/core/semantic-review-service.mjs');
  env.runtime.semanticReviews = createSemanticReviewService({
    taskService: env.runtime.service,
    reviewer: createSemanticReviewer({ config: { ...env.runtime.config, reviewer: { command: process.execPath, args: ['-e', 'process.stdout.write("{}")'] } }, workspaceGuard: env.runtime.guard, adapters: env.runtime.executors, logger: env.runtime.logger })
  });
  const created = env.runtime.service.createTask(contractFor(env.workspace, { checks: [okCheck] }), { operationId: 'op-semantic-stale-create', actor: 'test' });
  const view = await waitForReview(env.runtime.service, created.id, { timeoutMs: 8000 });
  const before = env.runtime.service.listReviews(created.id).length;
  await assert.rejects(
    () => env.runtime.semanticReviews.reviewTask(created.id, {
      operationId: 'op-semantic-stale', expectedRevision: view.revision - 1, expectedAttemptId: view.currentAttempt.id, actor: 'test'
    }),
    (error) => error.code === 'STALE_REVISION'
  );
  assert.equal(env.runtime.service.listReviews(created.id).length, before);
  assert.equal(env.runtime.service.getTaskView(created.id).revision, view.revision);
});
