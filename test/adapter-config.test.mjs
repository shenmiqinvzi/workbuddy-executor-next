import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, publicConfig, normalizeReviewerConfig } from '../src/config.mjs';
import { createExecutors, CodexExecutor, WorkBuddyExecutor, DshExecutor } from '../src/executors/index.mjs';
import { createNullLogger } from '../src/logger.mjs';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-adapter-config-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best effort */ }
  });
  return dir;
}

function loadFixture(t, overrides = {}) {
  const dir = makeTempDir(t);
  const defaults = {
    dataDir: './data',
    workspaceRoots: [dir],
    workspace: { exclude: ['.git'], maxScanFiles: 50, maxFileBytes: 1024 * 1024 },
    logging: { level: 'silent' },
    executors: {
      codex: {
        type: 'codex',
        providerId: 'openai',
        connectionId: 'local',
        command: process.execPath,
        args: ['exec'],
        models: [{ id: 'gpt-5', providerId: 'openai', reasoningEfforts: ['low', 'high'] }]
      },
      workbuddy: {
        type: 'workbuddy',
        providerId: 'wb-provider',
        connectionId: 'local',
        transport: 'endpoint',
        endpoint: 'http://127.0.0.1:19991/execute',
        probeEndpoint: 'http://127.0.0.1:19991/probe',
        cancelEndpoint: 'http://127.0.0.1:19991/cancel',
        quotaEndpoint: 'http://127.0.0.1:19991/quota',
        timeoutSeconds: 12,
        headers: { 'x-fixture': 'yes' },
        env: { WBX_SESSION_ID: 'sess_bound' },
        models: [{ id: 'wb-model', providerId: 'wb-provider' }]
      },
      dsh: {
        type: 'dsh',
        providerId: 'dsh-provider',
        connectionId: 'local',
        command: process.execPath,
        args: ['agent', '--json'],
        inputMode: 'json',
        jsonLines: true,
        models: [{ id: 'dsh-model', providerId: 'dsh-provider' }]
      }
    },
    reviewer: {
      id: 'fixture-reviewer',
      command: 'fixture-reviewer',
      args: ['--protocol', 'wbx-reviewer/1'],
      env: { REVIEWER_FLAG: '1' },
      timeoutSeconds: 9,
      maxOutputBytes: 4096,
      maxSnapshotFiles: 33,
      maxSnapshotBytes: 8192
    }
  };
  const merged = {
    ...defaults,
    ...overrides,
    executors: { ...defaults.executors, ...(overrides.executors ?? {}) },
    reviewer: overrides.reviewer === undefined ? defaults.reviewer : overrides.reviewer
  };
  const { config } = loadConfig({ cwd: dir, env: { WBX_TOKEN: 'fixture-token' }, overrides: merged });
  return { dir, config };
}

test('config normalization registers native adapters and reviewer without fallback or host verification claims', (t) => {
  const { config } = loadFixture(t);
  assert.equal(config.executors.codex.type, 'codex');
  assert.equal(config.executors.codex.transport, 'command');
  assert.deepEqual(config.executors.codex.models.map((model) => model.id), ['gpt-5']);
  assert.equal(config.executors.workbuddy.transport, 'endpoint');
  assert.equal(config.executors.workbuddy.endpoint, 'http://127.0.0.1:19991/execute');
  assert.equal(config.executors.workbuddy.probeEndpoint, 'http://127.0.0.1:19991/probe');
  assert.equal(config.executors.workbuddy.cancelEndpoint, 'http://127.0.0.1:19991/cancel');
  assert.equal(config.executors.workbuddy.quotaEndpoint, 'http://127.0.0.1:19991/quota');
  assert.equal(config.executors.workbuddy.timeoutSeconds, 12);
  assert.deepEqual(config.executors.workbuddy.headers, { 'x-fixture': 'yes' });
  assert.equal(config.executors.dsh.transport, 'command');
  assert.equal(config.executors.dsh.inputMode, 'json');
  assert.equal(config.executors.dsh.jsonLines, true);

  assert.equal(config.reviewer.id, 'fixture-reviewer');
  assert.equal(config.reviewer.timeoutSeconds, 9);
  assert.equal(config.reviewer.maxOutputBytes, 4096);
  assert.equal(config.reviewer.maxSnapshotFiles, 33);
  assert.equal(config.reviewer.maxSnapshotBytes, 8192);
  const published = publicConfig(config);
  assert.equal(published.reviewer.maxSnapshotBytes, 8192);
  assert.equal('env' in published.reviewer, false);

  const executors = createExecutors(config, { logger: createNullLogger(), guard: {} });
  assert.equal(executors instanceof Map, true);
  assert.equal(executors.get('codex') instanceof CodexExecutor, true);
  assert.equal(executors.get('workbuddy') instanceof WorkBuddyExecutor, true);
  assert.equal(executors.get('dsh') instanceof DshExecutor, true);
  assert.equal(executors.get('codex').availability().probed, false);
  assert.equal(executors.get('workbuddy').availability().hostVerified, false);
  assert.equal(executors.get('workbuddy').getCapabilities().nativeUiAutomation, false);
  assert.equal(executors.get('workbuddy').getCapabilities().hostVerified, false);
  assert.equal(executors.get('dsh').getCapabilities().session.noDefaultSelection, true);
  assert.equal(executors.get('codex').getCapabilities().codex.hostVerified, false);
  assert.equal(executors.get('codex').getCapabilities().modelSelection.fallbackAllowed, false);
});

test('config validation rejects malformed reviewer and native adapter options', () => {
  const invalidReviewer = [
    [{ timeoutSeconds: 0 }, 'timeoutSeconds'],
    [{ timeoutSeconds: 86401 }, 'timeoutSeconds'],
    [{ maxOutputBytes: 512 }, 'maxOutputBytes'],
    [{ maxOutputBytes: 1024 * 1024 * 1024 }, 'maxOutputBytes'],
    [{ maxSnapshotFiles: 0 }, 'maxSnapshotFiles'],
    [{ maxSnapshotFiles: 20001 }, 'maxSnapshotFiles'],
    [{ maxSnapshotBytes: 512 }, 'maxSnapshotBytes'],
    [{ maxSnapshotBytes: 2 * 1024 * 1024 * 1024 }, 'maxSnapshotBytes'],
    [{ args: ['ok', 42] }, 'args'],
    [{ env: { FLAG: 1 } }, 'env']
  ];
  for (const [payload, label] of invalidReviewer) {
    assert.throws(
      () => normalizeReviewerConfig({ command: 'reviewer-bin', ...payload }),
      (error) => error.code === 'CONFIG_INVALID' && error.message.includes('reviewer'),
      label
    );
  }
  assert.equal(normalizeReviewerConfig(undefined), null);
  assert.equal(normalizeReviewerConfig({}).id, 'independent-semantic-reviewer');
  assert.equal(normalizeReviewerConfig({}).maxSnapshotBytes, 64 * 1024 * 1024);

  const configs = [
    [{ reviewer: { timeoutSeconds: -1 } }, 'reviewer.timeoutSeconds'],
    [{ reviewer: { maxSnapshotBytes: 1024 * 1024 * 1024 + 1 } }, 'reviewer.maxSnapshotBytes'],
    [{ executors: { workbuddy: { type: 'workbuddy', transport: 'endpoint', endpoint: 'ftp://127.0.0.1/execute', models: [] } } }, 'endpoint'],
    [{ executors: { workbuddy: { type: 'workbuddy', transport: 'endpoint', models: [] } } }, 'endpoint'],
    [{ executors: { dsh: { type: 'dsh', transport: 'command', models: [] } } }, 'dsh.command'],
    [{ executors: { codex: { type: 'codex', transport: 'command', command: 'codex', headers: { x: 1 }, models: [] } } }, 'headers'],
    [{ executors: { codex: { type: 'codex', transport: 'command', command: 'codex', args: ['--ok', 2], models: [] } } }, 'args'],
    [{ executors: { codex: { type: 'codex', transport: 'other', command: 'codex', models: [] } } }, 'transport']
  ];
  for (const [overrides, label] of configs) {
    assert.throws(
      () => loadFixture({ after() {} }, overrides),
      (error) => error.code === 'CONFIG_INVALID',
      label
    );
  }
});
