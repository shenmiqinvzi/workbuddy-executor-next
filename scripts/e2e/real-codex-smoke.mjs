#!/usr/bin/env node
// Opt-in smoke test against a real locally installed Codex CLI.
// This is deliberately NOT part of `npm test`: it invokes the signed-in host
// and may consume the operator's model quota.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createRuntime } from '../../src/runtime.mjs';

const { values } = parseArgs({
  options: {
    command: { type: 'string' },
    model: { type: 'string' },
    reasoning: { type: 'string', default: 'low' },
    timeout: { type: 'string', default: '300' },
    objective: {
      type: 'string',
      default: 'Create a file named answer.txt in the current workspace containing exactly CODEX_E2E_OK with no extra text. Do not modify any other file.'
    },
    keep: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false }
  }
});

if (values.help) {
  console.log(`Usage: node scripts/e2e/real-codex-smoke.mjs --command <codex.exe> --model <model-id> [--reasoning low] [--timeout 300] [--keep]
Uses an isolated temporary workspace/database, submits one explicit Codex task,
waits for an unconfirmed review state, and never records the result as a CI test.`);
  process.exit(0);
}
assert.ok(values.command, '--command is required');
assert.ok(values.model, '--model is required');
const timeoutSeconds = Number(values.timeout);
assert.ok(Number.isFinite(timeoutSeconds) && timeoutSeconds >= 5 && timeoutSeconds <= 3600, '--timeout must be 5..3600 seconds');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-real-codex-'));
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace, { recursive: true });
const runtime = createRuntime({
  cwd: root,
  overrides: {
    dataDir: path.join(root, 'data'),
    workspaceRoots: [root],
    maxConcurrent: 1,
    logging: { level: 'warn', file: path.join(root, 'wbx.log') },
    executors: {
      codex: {
        type: 'codex',
        transport: 'command',
        command: values.command,
        // The workspace is intentionally outside Git. The operator chose the
        // workspace-write sandbox so Codex can leave one scoped artifact. The
        // adapter still forces --json and the explicit model.
        args: ['exec', '--skip-git-repo-check', '--sandbox', 'workspace-write'],
        timeoutSeconds: timeoutSeconds + 5,
        models: [{
          id: values.model,
          label: values.model,
          reasoningEfforts: [values.reasoning],
          pricing: { known: false }
        }]
      }
    },
    reviewer: {
      id: 'smoke-file-verifier',
      command: process.execPath,
      args: [fileURLToPath(new URL('./verify-codex-smoke.mjs', import.meta.url))],
      timeoutSeconds: 30
    }
  }
});

try {
  const contract = {
    title: 'Real Codex CLI smoke',
    objective: values.objective,
    workspace,
    scope: ['answer.txt'],
    checks: [{
      name: 'answer-file',
      executable: process.execPath,
      args: ['-e', "const fs=require('node:fs');if(fs.readFileSync('answer.txt','utf8').trim()!=='CODEX_E2E_OK')process.exit(1)"],
      timeoutSeconds: 10
    }],
    timeoutSeconds,
    maxAttempts: 1,
    execution: {
      executorId: 'codex',
      connectionId: 'local',
      providerId: 'codex',
      modelId: values.model,
      reasoningEffort: values.reasoning
    }
  };
  const created = runtime.service.createTask(contract, {
    operationId: `codex-e2e-${randomUUID()}`,
    actor: 'local-operator'
  });
  const deadline = Date.now() + timeoutSeconds * 1000 + 15000;
  let view;
  while (Date.now() < deadline) {
    view = runtime.service.getTaskView(created.id);
    if (['needs_review', 'failed', 'unknown', 'waiting_stop', 'expired', 'cancelled'].includes(view.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  view = runtime.service.getTaskView(created.id);
  assert.equal(view.currentAttempt?.stop?.confirmed, true, 'Codex must leave confirmed process-exit evidence');
  assert.equal(view.state, 'needs_review', `unexpected Codex terminal state: ${view.state}`);
  const reviewed = await runtime.semanticReviews.reviewTask(created.id, {
    operationId: `codex-e2e-review-${randomUUID()}`,
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    actor: 'smoke-independent-verifier'
  });
  assert.equal(reviewed.review.verdict, 'passed');
  assert.equal(reviewed.review.independent, true);
  const accepted = runtime.service.acceptTask(created.id, {
    operationId: `codex-e2e-accept-${randomUUID()}`,
    expectedRevision: reviewed.task.revision,
    expectedAttemptId: view.currentAttempt.id,
    actor: 'local-operator'
  });
  const finalView = runtime.service.getTaskView(created.id);
  const summary = {
    host: 'codex',
    model: values.model,
    taskId: created.id,
    state: finalView.state,
    accepted: accepted.state === 'accepted',
    attempt: view.currentAttempt?.id ?? null,
    attemptState: view.currentAttempt?.state ?? null,
    result: finalView.result ?? null,
    stop: finalView.currentAttempt?.stop ?? null,
    checks: (finalView.checks ?? []).map((check) => ({ id: check.id, status: check.status, exitCode: check.exitCode ?? null })),
    semanticReview: {
      ok: reviewed.semanticReview.ok,
      verdict: reviewed.review.verdict,
      independent: reviewed.review.independent,
      reviewer: reviewed.review.reviewer,
      summary: reviewed.review.summary
    },
    workspace
  };
  console.log(JSON.stringify(summary, null, 2));
  assert.equal(finalView.state, 'accepted', 'reviewed Codex output must be accepted');
} finally {
  await runtime.close({ drain: false, timeoutMs: 3000 });
  if (!values.keep) fs.rmSync(root, { recursive: true, force: true });
}
