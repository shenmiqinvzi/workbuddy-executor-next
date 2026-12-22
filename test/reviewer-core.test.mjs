import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSemanticReviewer, validateReviewerPayload, parseReviewerOutput, REVIEWER_PROTOCOL } from '../src/core/reviewer.mjs';
import { sha256 } from '../src/util.mjs';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-reviewer-test-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best effort */ }
  });
  return dir;
}

function reviewerStub(dir) {
  const file = path.join(dir, 'reviewer-stub.cjs');
  fs.writeFileSync(file, `
    const fs = require('node:fs');
    const path = require('node:path');
    const [requestFile, isolatedWorkspace] = process.argv.slice(2);
    const mode = process.env.REVIEW_MODE || 'pass';
    if (process.env.REVIEW_MARKER) fs.writeFileSync(process.env.REVIEW_MARKER, 'started');
    if (mode === 'hang') {
      setInterval(() => {}, 1000);
      return;
    }
    if (mode === 'malformed') {
      process.stdout.write('{not valid json');
      return;
    }
    if (mode === 'nonzero') {
      process.stderr.write('reviewer failed before producing a verdict');
      process.exit(2);
      return;
    }
    const request = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
    const artifact = request.artifacts.find((item) => item.path === 'out.txt') || request.artifacts[0];
    const content = fs.readFileSync(path.join(isolatedWorkspace, ...artifact.path.split('/')), 'utf8');
    const base = {
      summary: 'Reviewed ' + artifact.path + ' at revision ' + request.task.expectedRevision + '.',
      evidence: [{ path: artifact.path, sha256: artifact.sha256 }],
      checks: [{ name: 'artifact-readable', status: 'passed', detail: 'snapshot content length ' + content.length }]
    };
    if (mode === 'fail') {
      process.stdout.write(JSON.stringify({ ...base, verdict: 'failed', checks: [{ name: 'acceptance', status: 'failed' }] }));
      return;
    }
    if (mode === 'unknown-evidence') {
      process.stdout.write(JSON.stringify({ ...base, verdict: 'passed', evidence: [{ path: 'missing.txt' }] }));
      return;
    }
    if (mode === 'hash-mismatch') {
      process.stdout.write(JSON.stringify({ ...base, verdict: 'passed', evidence: [{ path: artifact.path, sha256: '0'.repeat(64) }] }));
      return;
    }
    if (mode === 'inconsistent') {
      process.stdout.write(JSON.stringify({ ...base, verdict: 'passed', checks: [{ name: 'lint', status: 'unknown' }] }));
      return;
    }
    process.stdout.write(JSON.stringify({ ...base, verdict: 'passed' }));
  `, 'utf8');
  return file;
}

function baseRequest(dir, workspace, stub, overrides = {}) {
  const reviewerOverride = overrides.reviewer ?? {};
  const reviewer = reviewerOverride.adapter
    ? { timeoutSeconds: 5, ...reviewerOverride }
    : {
      id: 'reviewer-alpha',
      command: process.execPath,
      args: [stub, '{request}', '{workspace}'],
      env: { REVIEW_MODE: 'pass' },
      timeoutSeconds: 5,
      ...reviewerOverride
    };
  return {
    taskId: 'task-review',
    attemptId: 'attempt-review',
    expectedRevision: 3,
    workspace,
    scope: ['out.txt', 'check.txt'],
    contract: { taskId: 'task-review', title: 'Review fixture', objective: 'Verify the artifact.' },
    worker: { executorId: 'worker-exec', providerId: 'worker-provider', modelId: 'worker-model' },
    actor: 'fixture-test',
    operationId: 'review-op-1',
    ...overrides,
    reviewer
  };
}

function fixture(t, files = { 'out.txt': 'hello\n', 'check.txt': 'checks: ok\n' }) {
  const dir = makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(workspace, name), content, 'utf8');
  const stub = reviewerStub(dir);
  const reviewer = createSemanticReviewer({
    config: { workspace: { exclude: ['.git'], maxScanFiles: 50, maxFileBytes: 1024 * 1024 }, configDir: dir },
    now: () => Date.parse('2026-12-22T00:00:00.000Z')
  });
  return { dir, workspace, stub, reviewer };
}

test('semantic reviewer command pass returns a verified independent review payload with artifact hashes', async (t) => {
  const { dir, workspace, stub, reviewer } = fixture(t);
  const request = baseRequest(dir, workspace, stub);
  const result = await reviewer.review(request);

  assert.equal(result.ok, true);
  assert.equal(result.verdict, 'passed');
  assert.equal(result.failedClosed, false);
  assert.equal(result.independent, true);
  assert.equal(result.reviewer, 'reviewer-alpha');
  assert.equal(result.reviewer === result.evidence.worker.executorId, false);
  assert.equal(result.evidence.reviewer.id, 'reviewer-alpha');
  assert.equal(result.evidence.reviewer.executorId, 'reviewer-alpha');
  assert.equal(result.evidence.worker.executorId, 'worker-exec');
  assert.equal(result.evidence.independent, true);
  assert.equal(result.evidence.verdict, 'passed');
  assert.equal(result.evidence.reviewedAttemptId, 'attempt-review');
  assert.equal(result.evidence.expectedRevision, 3);
  assert.equal(result.artifacts.length, 2);
  for (const artifact of result.artifacts) {
    assert.match(artifact.sha256, /^[0-9a-f]{64}$/);
    assert.equal(artifact.sha256, sha256(fs.readFileSync(path.join(workspace, artifact.path))));
  }
  assert.equal(result.evidence.citedEvidence.length, 1);
  assert.equal(result.evidence.citedEvidence[0].path, 'out.txt');
  assert.equal(result.evidence.citedEvidence[0].sha256, sha256('hello\n'));
  assert.match(result.evidence.artifactDigest, /^[0-9a-f]{64}$/);
  assert.equal(result.evidence.execution.mode, 'command');
  assert.equal(result.evidence.execution.exitCode, 0);
  assert.equal(result.evidence.protocol, REVIEWER_PROTOCOL);

  assert.deepEqual(result.manualReviewArgs, result.review);
  assert.equal(result.manualReviewArgs.operationId, 'review-op-1');
  assert.equal(result.manualReviewArgs.expectedRevision, 3);
  assert.equal(result.manualReviewArgs.expectedAttemptId, 'attempt-review');
  assert.equal(result.manualReviewArgs.verdict, 'passed');
  assert.equal(result.manualReviewArgs.reviewer, 'reviewer-alpha');
  assert.equal(result.manualReviewArgs.independent, true);
  assert.equal(result.manualReviewArgs.actor, 'fixture-test');
});

test('semantic reviewer command failed verdict is a successful structured review, not a malformed failure', async (t) => {
  const { dir, workspace, stub, reviewer } = fixture(t);
  const request = baseRequest(dir, workspace, stub, { reviewer: { env: { REVIEW_MODE: 'fail' } } });
  const result = await reviewer.review(request);
  assert.equal(result.ok, true);
  assert.equal(result.failedClosed, false);
  assert.equal(result.verdict, 'failed');
  assert.equal(result.independent, true);
  assert.equal(result.manualReviewArgs.verdict, 'failed');
  assert.deepEqual(result.checks.map((check) => check.status), ['failed']);
  assert.equal(result.evidence.verdict, 'failed');
});

test('semantic reviewer fails closed on malformed, non-zero, unknown-evidence, hash-mismatch and inconsistent output', async (t) => {
  const cases = [
    ['malformed', 'REVIEWER_MALFORMED_OUTPUT'],
    ['nonzero', 'REVIEWER_NONZERO_EXIT'],
    ['unknown-evidence', 'REVIEWER_EVIDENCE_UNKNOWN'],
    ['hash-mismatch', 'REVIEWER_EVIDENCE_HASH_MISMATCH'],
    ['inconsistent', 'REVIEWER_VERDICT_INCONSISTENT']
  ];
  for (const [mode, code] of cases) {
    const { dir, workspace, stub, reviewer } = fixture(t);
    const result = await reviewer.review(baseRequest(dir, workspace, stub, { reviewer: { env: { REVIEW_MODE: mode } } }));
    assert.equal(result.ok, false, mode);
    assert.equal(result.failedClosed, true, mode);
    assert.equal(result.verdict, 'failed', mode);
    assert.equal(result.independent, true, mode);
    assert.equal(result.error.code, code, mode);
    assert.equal(result.artifacts.length, 2, mode);
    assert.equal(result.manualReviewArgs.verdict, 'failed', mode);
    assert.equal(result.manualReviewArgs.independent, true, mode);
  }
});

test('semantic reviewer timeout fails closed and cleans up the reviewer process', async (t) => {
  const { dir, workspace, stub, reviewer } = fixture(t);
  const started = Date.now();
  const result = await reviewer.review(baseRequest(dir, workspace, stub, {
    reviewer: { env: { REVIEW_MODE: 'hang' }, timeoutSeconds: 0.15 }
  }));
  assert.ok(Date.now() - started < 4000);
  assert.equal(result.ok, false);
  assert.equal(result.failedClosed, true);
  assert.equal(result.error.code, 'REVIEWER_TIMEOUT');
  assert.equal(result.manualReviewArgs.verdict, 'failed');
});

test('semantic reviewer rejects reviewer identity equal to the worker and same adapter instance without spawning', async (t) => {
  const { dir, workspace, stub, reviewer } = fixture(t);
  const marker = path.join(dir, 'marker');
  const sameIdentity = await reviewer.review(baseRequest(dir, workspace, stub, {
    reviewer: { id: 'worker-exec', env: { REVIEW_MODE: 'pass', REVIEW_MARKER: marker } }
  }));
  assert.equal(sameIdentity.ok, false);
  assert.equal(sameIdentity.failedClosed, true);
  assert.equal(sameIdentity.independent, false);
  assert.equal(sameIdentity.error.code, 'REVIEWER_NOT_INDEPENDENT');
  assert.equal(sameIdentity.manualReviewArgs, null);
  assert.equal(fs.existsSync(marker), false);

  const adapter = { id: 'shared-adapter', execute: async () => ({ status: 'completed', result: '{}' }) };
  const sameAdapter = await reviewer.review(baseRequest(dir, workspace, stub, {
    worker: { executorId: 'worker-exec', adapter },
    reviewer: { id: 'reviewer-beta', adapter }
  }));
  assert.equal(sameAdapter.ok, false);
  assert.equal(sameAdapter.independent, false);
  assert.equal(sameAdapter.error.code, 'REVIEWER_NOT_INDEPENDENT');
  assert.equal(sameAdapter.manualReviewArgs, null);
});

test('semantic reviewer supports an explicit input package without a workspace and keeps package hash', async (t) => {
  const { dir, stub, reviewer } = fixture(t);
  const request = baseRequest(dir, null, stub, {
    workspace: null,
    inputPackage: { diff: '+hello', note: 'explicit package' }
  });
  const result = await reviewer.review(request);
  assert.equal(result.ok, true);
  assert.equal(result.verdict, 'passed');
  assert.equal(result.evidence.snapshotDigest, null);
  assert.equal(result.artifacts.length, 1);
  assert.equal(result.artifacts[0].path, '.wbx-review/input.json');
  assert.equal(result.artifacts[0].source, 'input_package');
  assert.equal(result.artifacts[0].sha256, sha256(JSON.stringify({ diff: '+hello', note: 'explicit package' }, null, 2)));
  assert.equal(result.evidence.citedEvidence[0].path, '.wbx-review/input.json');
});

test('semantic reviewer adapter path uses a distinct reviewer execution, parses structured verdict and never uses worker executor', async (t) => {
  const { dir, workspace, reviewer } = fixture(t);
  const captured = [];
  const adapter = {
    id: 'reviewer-adapter',
    config: { providerId: 'review-provider', modelId: 'review-model' },
    async execute(args) {
      captured.push(args);
      const artifact = args.input.artifacts.find((item) => item.path === 'out.txt');
      return {
        status: 'completed',
        result: JSON.stringify({
          verdict: 'failed',
          summary: 'Independent adapter rejected the change.',
          evidence: [{ path: artifact.path, sha256: artifact.sha256 }],
          checks: [{ name: 'acceptance', status: 'failed' }]
        }).toString(),        stopEvidence: { confirmed: true, source: 'process_exit' }
      };
    }
  };
  const result = await reviewer.review(baseRequest(dir, workspace, reviewerStub(dir), {
    reviewer: {
      id: 'reviewer-alpha',
      adapter,
      executorId: 'reviewer-adapter',
      providerId: 'review-provider',
      modelId: 'review-model'
    }
  }));
  assert.equal(result.ok, true);
  assert.equal(result.verdict, 'failed');
  assert.equal(result.independent, true);
  assert.equal(result.evidence.execution.mode, 'adapter');
  assert.equal(result.evidence.execution.adapterId, 'reviewer-adapter');
  assert.equal(result.evidence.reviewer.executorId, 'reviewer-adapter');
  assert.equal(result.evidence.worker.executorId, 'worker-exec');
  assert.equal(result.manualReviewArgs.reviewer, 'reviewer-alpha');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].contract.execution.executorId, 'reviewer-adapter');
  assert.notEqual(captured[0].contract.execution.executorId, 'worker-exec');
  assert.equal(captured[0].contract.execution.providerId, 'review-provider');
  assert.equal(captured[0].contract.execution.modelId, 'review-model');
  assert.equal(captured[0].contract.metadata.reviewer, true);
  assert.match(captured[0].attempt.id, /^review:attempt-review$/);
  assert.equal(captured[0].input.worker.executorId, 'worker-exec');
});

test('semantic reviewer validation API rejects bad payloads and accepts cited artifact evidence', () => {
  const artifacts = [{ path: 'out.txt', size: 3, sha256: sha256('abc'), source: 'workspace_snapshot' }];
  assert.throws(
    () => validateReviewerPayload({ verdict: 'maybe', summary: 'x', evidence: ['out.txt'] }, artifacts),
    (error) => error.code === 'REVIEWER_MALFORMED_OUTPUT'
  );
  assert.throws(
    () => validateReviewerPayload({ verdict: 'passed', summary: 'x', evidence: [] }, artifacts),
    (error) => error.code === 'REVIEWER_EVIDENCE_MISSING'
  );
  assert.throws(
    () => parseReviewerOutput('not-json', { artifacts }),
    (error) => error.code === 'REVIEWER_MALFORMED_OUTPUT'
  );
  const parsed = parseReviewerOutput(JSON.stringify({
    verdict: 'passed', summary: 'ok', evidence: [{ path: './out.txt', sha256: sha256('abc') }]
  }), { artifacts });
  assert.deepEqual(parsed.evidence, [{ path: 'out.txt', sha256: sha256('abc'), size: 3, source: 'workspace_snapshot' }]);
});

test('semantic reviewer fails closed when no reviewer command or adapter is configured', async (t) => {
  const { workspace, reviewer } = fixture(t);
  const result = await reviewer.review({
    taskId: 'task-review',
    attemptId: 'attempt-review',
    expectedRevision: 3,
    workspace,
    scope: ['out.txt'],
    worker: { executorId: 'worker-exec', providerId: 'worker-provider', modelId: 'worker-model' }
  });
  assert.equal(result.ok, false);
  assert.equal(result.failedClosed, true);
  assert.equal(result.error.code, 'REVIEWER_NOT_CONFIGURED');
  assert.equal(result.manualReviewArgs.verdict, 'failed');
});
