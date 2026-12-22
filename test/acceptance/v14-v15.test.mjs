import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createFixture,
  demoExecutor,
  processExecutor,
  contractFor,
  fileContainsCheck,
  waitFor,
  waitForReview,
  waitForState
} from './helpers.mjs';

const procContract = (workspace, overrides = {}) => contractFor(workspace, {
  execution: {
    executorId: 'proc',
    connectionId: 'local',
    providerId: 'proc',
    modelId: 'demo-model',
    reasoningEffort: 'none'
  },
  ...overrides
});

test('V14: Windows Chinese and space-containing paths work end to end with backslash scope and check inputs', async (t) => {
  const script = "const fs=require('node:fs'); const path=require('node:path'); fs.mkdirSync('子目录',{recursive:true}); fs.writeFileSync(path.join('子目录','结果 文件.txt'),'Windows 路径 OK\\n');";
  const { runtime, workspace } = createFixture(t, {
    workspaceName: 'ws 中文 空格',
    overrides: { executors: { proc: processExecutor({ script }) } }
  });
  assert.match(workspace, /ws 中文 空格/);
  const service = runtime.service;
  const created = service.createTask(procContract(workspace, {
    title: 'Windows 中文路径验收',
    scope: ['子目录\\结果 文件.txt'],
    checks: [fileContainsCheck('Windows 路径 OK', { inputs: ['子目录\\结果 文件.txt'] })],
    maxAttempts: 1
  }), { operationId: 'v14-windows-path-create', actor: 'qa' });

  const view = await waitForReview(service, created.id, { timeoutMs: 12000 });
  assert.equal(view.currentAttempt.state, 'completed');
  assert.equal(view.checks[0].status, 'passed');
  assert.equal(fs.readFileSync(path.join(workspace, '子目录', '结果 文件.txt'), 'utf8'), 'Windows 路径 OK\n');
  assert.equal(view.allowedActions.includes('accept'), false, 'command checks alone must not authorize acceptance');
  const reviewed = service.createManualReview(created.id, {
    operationId: 'v14-windows-path-review',
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    verdict: 'passed',
    summary: 'Independent review confirmed the Windows path output and command check.',
    reviewer: 'qa-independent-reviewer',
    independent: true,
    reviewerIndependentVerified: true,
    actor: 'qa-reviewer'
  });
  const accepted = service.acceptTask(created.id, {
    operationId: 'v14-windows-path-accept',
    expectedRevision: reviewed.task.revision,
    expectedAttemptId: reviewed.task.currentAttempt.id,
    actor: 'qa'
  });
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.currentAttempt.state, 'completed');
});

test('V14: cancellation of a real Windows child process reaches confirmed stop without leaving the task active', async (t) => {
  const script = "const fs=require('node:fs'); fs.writeFileSync('running.txt','started'); setInterval(()=>{}, 1000);";
  const { runtime, workspace } = createFixture(t, {
    workspaceName: 'ws 中文 空格',
    overrides: { executors: { proc: processExecutor({ script }) } }
  });
  const service = runtime.service;
  const created = service.createTask(procContract(workspace, {
    title: 'Windows cancellation acceptance',
    scope: ['running.txt'],
    checks: [],
    maxAttempts: 1
  }), { operationId: 'v14-windows-cancel-create', actor: 'qa' });

  await waitFor(() => fs.existsSync(path.join(workspace, 'running.txt')), {
    timeoutMs: 8000,
    message: 'child process to write its start marker'
  });
  const running = await waitForState(service, created.id, 'running', { timeoutMs: 5000 });
  const requested = service.requestCancel(created.id, {
    operationId: 'v14-windows-cancel-request',
    expectedRevision: running.revision,
    expectedAttemptId: running.currentAttempt.id,
    actor: 'qa'
  });
  assert.equal(requested.state, 'waiting_stop');

  const cancelled = await waitForState(service, created.id, 'cancelled', { timeoutMs: 10000 });
  assert.equal(cancelled.currentAttempt.state, 'cancelled');
  assert.equal(cancelled.currentAttempt.stop.confirmed, true);
  assert.equal(
    ['process_exit', 'not_dispatched'].includes(cancelled.currentAttempt.stop.source),
    true,
    `unexpected stop source: ${cancelled.currentAttempt.stop.source}`
  );
  assert.equal(cancelled.stopConfirmed, true);
  // The cancellation must not turn a killed process into a successful reviewable result.
  assert.notEqual(cancelled.state, 'needs_review');
});

/**
 * V15 is deliberately not converted into a test that passes on this machine.
 * The validator only decides whether operator-provided evidence carries the
 * minimum labels needed to be reviewed as a second-machine report.
 */
function classifySecondMachineEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object') throw new Error('SECOND_MACHINE_EVIDENCE_REQUIRED');
  if (evidence.origin !== 'second-physical-windows') {
    throw new Error(`SECOND_MACHINE_EVIDENCE_REQUIRED: origin=${String(evidence.origin)}`);
  }
  if (evidence.machine?.physical !== true) {
    throw new Error('SECOND_MACHINE_EVIDENCE_REQUIRED: machine.physical must be true');
  }
  if (typeof evidence.machine.anonymousTag !== 'string' || evidence.machine.anonymousTag.length === 0) {
    throw new Error('SECOND_MACHINE_EVIDENCE_REQUIRED: machine.anonymousTag is missing');
  }
  if (evidence.machine.samePhysicalMachineAsMaintainer === true) {
    throw new Error('SECOND_MACHINE_EVIDENCE_REQUIRED: evidence identifies the maintainer machine');
  }
  if (!Array.isArray(evidence.runs) || evidence.runs.length === 0) {
    throw new Error('SECOND_MACHINE_EVIDENCE_REQUIRED: runs are missing');
  }
  for (const run of evidence.runs) {
    if (!run || typeof run.taskId !== 'string' || typeof run.anchorTaskId !== 'string') {
      throw new Error('SECOND_MACHINE_EVIDENCE_REQUIRED: run taskId and anchorTaskId are required');
    }
  }
  return { origin: evidence.origin, anonymousTag: evidence.machine.anonymousTag, runs: evidence.runs.length };
}

test('V15: local/CI artifacts cannot be relabeled as second-machine evidence', () => {
  const local = { origin: 'local-single-machine', machine: { physical: false, anonymousTag: 'local-fixture' }, runs: [] };
  assert.throws(() => classifySecondMachineEvidence(local), /SECOND_MACHINE_EVIDENCE_REQUIRED/);
  assert.throws(
    () => classifySecondMachineEvidence({ ...local, origin: 'ci' }),
    /SECOND_MACHINE_EVIDENCE_REQUIRED/
  );
  assert.throws(
    () => classifySecondMachineEvidence({
      origin: 'second-physical-windows',
      machine: { physical: true, anonymousTag: 'unverified-label' },
      runs: []
    }),
    /runs are missing/i
  );
  assert.throws(
    () => classifySecondMachineEvidence({
      origin: 'second-physical-windows',
      machine: { physical: true, anonymousTag: 'maintainer-host', samePhysicalMachineAsMaintainer: true },
      runs: [{ taskId: 'task_x', anchorTaskId: 'task_y' }]
    }),
    /maintainer machine/i
  );
  assert.deepEqual(
    classifySecondMachineEvidence({
      origin: 'second-physical-windows',
      machine: { physical: true, anonymousTag: 'anon-qa-host-01' },
      runs: [{ taskId: 'task_a', anchorTaskId: 'task_b' }]
    }),
    { origin: 'second-physical-windows', anonymousTag: 'anon-qa-host-01', runs: 1 }
  );
});

test('V15: real second physical Windows machine evidence', (t) => {
  const evidencePath = process.env.WBX_SECOND_MACHINE_EVIDENCE;
  if (!evidencePath) {
    t.skip('SKIPPED (R): requires a real second physical Windows machine; no WBX_SECOND_MACHINE_EVIDENCE report was supplied on this host. Local/CI runs are not accepted as V15 evidence.');
    return;
  }
  const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  const summary = classifySecondMachineEvidence(evidence);
  assert.equal(summary.origin, 'second-physical-windows');
  assert.equal(summary.runs > 0, true);
});
