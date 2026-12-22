import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, baseConfig, contractFor } from './helpers.mjs';
import { createRuntime } from '../src/runtime.mjs';

const createNullLogger = () => ({ info() {}, warn() {}, error() {}, debug() {} });

test('state survives a runtime restart and interrupted work is recovered as unknown', async (t) => {
  const root = makeTempDir();
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const config = baseConfig(root);
  const configPath = path.join(root, 'wbx.config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

  const first = createRuntime({ configPath, startScheduler: false, logger: createNullLogger() });
  const created = first.service.createTask(contractFor(workspace), { operationId: 'op-restart', actor: 'test' });
  const claim = first.service.claimNextTask('worker-fixture', 30);
  assert.equal(claim.task.id, created.id);
  assert.equal(claim.attempt.state, 'running');
  await first.close({ drain: false });
  assert.equal(fs.existsSync(path.join(root, 'data', 'tasks.sqlite')), true);

  const second = createRuntime({ configPath, startScheduler: false, logger: createNullLogger() });
  t.after(async () => {
    await second.close({ drain: false });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const beforeStart = second.service.getTaskView(created.id);
  assert.equal(beforeStart.state, 'running');
  second.start();
  const recovered = second.service.getTaskView(created.id);
  assert.equal(recovered.state, 'unknown');
  assert.equal(recovered.currentAttempt.state, 'unknown');
  assert.equal(recovered.currentAttempt.error.code, 'OUTCOME_UNKNOWN');
  assert.equal(recovered.stopConfirmed, false);
  assert.equal(recovered.allowedActions.includes('confirm_stop'), true);
  const events = second.service.listEvents(created.id, { limit: 100 }).events;
  assert.equal(events.some((event) => event.type === 'task.recovered_unknown'), true);
  const exported = second.service.exportTask(created.id);
  assert.equal(exported.attempts.length, 1);
  assert.equal(exported.attempts[0].state, 'unknown');
  const stopped = await second.service.confirmStop(created.id, {
    attemptId: recovered.currentAttempt.id,
    stopEvidence: { confirmed: true, source: 'not_running', at: new Date().toISOString(), note: 'test recovery' },
    actor: 'test'
  });
  assert.equal(stopped.state, 'failed');
  assert.equal(stopped.stopConfirmed, true);
  assert.equal(stopped.allowedActions.includes('rework'), true);
  assert.equal(stopped.currentAttempt.error.code, 'OUTCOME_UNKNOWN');
});
