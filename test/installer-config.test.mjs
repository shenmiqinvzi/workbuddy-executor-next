import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  backupConfig,
  initConfig,
  listConfigBackups,
  restoreConfig,
  rollbackConfig,
  upgradeConfig
} from '../scripts/upgrade/config-store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'upgrade', 'config-cli.mjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-installer-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function validConfig(dataDir, port, extra = {}) {
  return {
    version: 1,
    server: { host: '127.0.0.1', port },
    dataDir,
    workspaceRoots: ['.'],
    auth: { token: 'fixture-inline-token-not-a-real-secret' },
    executors: {},
    ...extra
  };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

test('config init creates a usable v1 config, never overwrites by accident, and force backs up first', (t) => {
  const root = tempDir(t);
  const configPath = path.join(root, 'config', 'wbx.config.json');

  const created = initConfig({ configPath, now: new Date('2026-03-01T00:00:00.000Z') });
  assert.equal(created.created, true);
  assert.equal(created.replaced, false);
  assert.equal(created.backup, null);
  assert.equal(created.config, 1);
  const initialBytes = fs.readFileSync(configPath);
  const initial = JSON.parse(initialBytes.toString('utf8'));
  assert.equal(initial.version, 1);
  assert.equal(initial.auth.tokenFile, 'token');
  assert.equal(initial.executors.demo.type, 'local');
  assert.equal(initial.executors.demo.enableDemoExecutor, true);
  assert.equal(fs.existsSync(created.dataDir), true);
  assert.equal(fs.existsSync(path.join(created.dataDir, 'token')), false);

  assert.throws(
    () => initConfig({ configPath }),
    (error) => error.code === 'CONFIG_EXISTS' && /already exists/.test(error.message)
  );
  assert.deepEqual(fs.readFileSync(configPath), initialBytes);
  assert.equal(listConfigBackups({ configPath }).length, 0);

  const replacement = validConfig(path.join(root, 'second-data'), 19001);
  const forced = initConfig({ configPath, force: true, config: replacement, now: new Date('2026-03-02T00:00:00.000Z') });
  assert.equal(forced.created, true);
  assert.equal(forced.replaced, true);
  assert.equal(forced.backup.metadata.label, 'pre-init-force');
  assert.equal(forced.backup.metadata.sha256.length, 64);
  assert.deepEqual(fs.readFileSync(path.join(forced.backup.backupDir, 'config.json')), initialBytes);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), replacement);
  assert.equal(fs.existsSync(forced.dataDir), true);

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(forced.dataDir).mode & 0o777, 0o700);
  }

  assert.throws(
    () => initConfig({ configPath: path.join(root, 'bad.json'), config: [] }),
    (error) => error.code === 'CONFIG_INVALID'
  );
});

test('config upgrade is additive, preserves user values and unknown keys, validates before write, and is idempotent', (t) => {
  const root = tempDir(t);
  const configPath = path.join(root, 'wbx.config.json');
  const dataDir = path.join(root, 'data');
  const v0 = {
    server: { port: 19001 },
    dataDir,
    workspaceRoots: ['workspace-a'],
    auth: { token: 'inline-test-token' },
    executors: { custom: { type: 'local', enabled: false, enableDemoExecutor: true, models: [{ id: 'fixture' }] } },
    workspace: { exclude: ['custom-exclude'] },
    extensionPoint: { kept: true }
  };
  writeJson(configPath, v0);
  const originalBytes = fs.readFileSync(configPath);

  const plan = upgradeConfig({ configPath, dryRun: true, now: new Date('2026-04-01T00:00:00.000Z') });
  assert.equal(plan.changed, true);
  assert.equal(plan.fromVersion, 0);
  assert.equal(plan.toVersion, 1);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.backup, null);
  assert.ok(plan.addedKeys.includes('version'));
  assert.ok(plan.addedKeys.includes('queue.pollIntervalMs'));
  assert.deepEqual(fs.readFileSync(configPath), originalBytes);
  assert.equal(listConfigBackups({ configPath }).length, 0);

  const upgraded = upgradeConfig({ configPath, now: new Date('2026-04-02T00:00:00.000Z') });
  assert.equal(upgraded.changed, true);
  assert.equal(upgraded.fromVersion, 0);
  assert.equal(upgraded.toVersion, 1);
  assert.equal(upgraded.backup.metadata.label, 'pre-upgrade');
  assert.deepEqual(fs.readFileSync(path.join(upgraded.backup.backupDir, 'config.json')), originalBytes);
  const result = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(result.version, 1);
  assert.equal(result.server.port, 19001);
  assert.deepEqual(result.workspaceRoots, ['workspace-a']);
  assert.deepEqual(result.workspace.exclude, ['custom-exclude']);
  assert.deepEqual(result.extensionPoint, { kept: true });
  assert.equal(result.auth.token, 'inline-test-token');
  assert.equal(result.queue.pollIntervalMs, 250);
  assert.equal(result.limits.maxAttempts, 8);
  assert.deepEqual(result.executors, v0.executors);

  const upgradedBytes = fs.readFileSync(configPath);
  const backupsBefore = listConfigBackups({ configPath }).length;
  const again = upgradeConfig({ configPath });
  assert.equal(again.changed, false);
  assert.equal(again.fromVersion, 1);
  assert.deepEqual(again.addedKeys, []);
  assert.equal(again.backup, null);
  assert.deepEqual(fs.readFileSync(configPath), upgradedBytes);
  assert.equal(listConfigBackups({ configPath }).length, backupsBefore);

  const newerPath = path.join(root, 'newer.json');
  const newer = { ...validConfig(dataDir, 19001), version: 2 };
  writeJson(newerPath, newer);
  const newerBytes = fs.readFileSync(newerPath);
  assert.throws(
    () => upgradeConfig({ configPath: newerPath }),
    (error) => error.code === 'CONFIG_VERSION_NEWER'
  );
  assert.deepEqual(fs.readFileSync(newerPath), newerBytes);

  const invalidPath = path.join(root, 'invalid.json');
  writeJson(invalidPath, { version: 1, dataDir, server: { port: 'not-a-port' }, auth: { token: 'x' } });
  const invalidBytes = fs.readFileSync(invalidPath);
  assert.throws(
    () => upgradeConfig({ configPath: invalidPath }),
    (error) => error.code === 'CONFIG_INVALID'
  );
  assert.deepEqual(fs.readFileSync(invalidPath), invalidBytes);
});

test('config backup, restore, rollback preserve exact bytes and require force to replace different content', (t) => {
  const root = tempDir(t);
  const configPath = path.join(root, 'wbx.config.json');
  const dataDir = path.join(root, 'data');
  const configA = validConfig(dataDir, 19001);
  writeJson(configPath, configA);
  const bytesA = fs.readFileSync(configPath);

  const snapshot = backupConfig({ configPath, label: 'snapshot-a', now: new Date('2026-05-01T00:00:00.000Z') });
  assert.equal(snapshot.metadata.kind, 'wbx-config-backup');
  assert.equal(snapshot.metadata.label, 'snapshot-a');
  assert.equal(snapshot.metadata.sha256.length, 64);
  assert.deepEqual(fs.readFileSync(path.join(snapshot.backupDir, 'config.json')), bytesA);
  assert.equal(listConfigBackups({ configPath })[0].id, snapshot.id);

  const configB = validConfig(dataDir, 19002);
  writeJson(configPath, configB);
  const bytesB = fs.readFileSync(configPath);
  assert.throws(
    () => restoreConfig({ configPath, ref: snapshot.id, now: new Date('2026-05-02T00:00:00.000Z') }),
    (error) => error.code === 'CONFIG_EXISTS'
  );
  assert.deepEqual(fs.readFileSync(configPath), bytesB);

  const restored = restoreConfig({ configPath, ref: snapshot.id, force: true, now: new Date('2026-05-03T00:00:00.000Z') });
  assert.equal(restored.changed, true);
  assert.equal(restored.restoredFrom, snapshot.id);
  assert.equal(restored.overwritten, true);
  assert.equal(restored.preRestoreBackup.metadata.label, 'pre-restore');
  assert.deepEqual(fs.readFileSync(path.join(restored.preRestoreBackup.backupDir, 'config.json')), bytesB);
  assert.deepEqual(fs.readFileSync(configPath), bytesA);

  const noChange = restoreConfig({ configPath, ref: snapshot.id });
  assert.equal(noChange.changed, false);
  assert.equal(noChange.backup, null);
  assert.equal(noChange.preRestoreBackup, null);

  // Corrupt one backup copy and prove the checksum gate runs before replacing the target.
  const corrupt = backupConfig({ configPath, label: 'to-corrupt' });
  const corruptFile = path.join(corrupt.backupDir, 'config.json');
  fs.writeFileSync(corruptFile, Buffer.concat([fs.readFileSync(corruptFile), Buffer.from('\n')]));
  assert.throws(
    () => restoreConfig({ configPath, ref: corrupt.id, force: true }),
    (error) => error.code === 'CONFIG_BACKUP_CORRUPT'
  );
  assert.deepEqual(fs.readFileSync(configPath), bytesA);

  // Moving forward to a modified config then rolling back to a named snapshot.
  writeJson(configPath, configB);
  const backupsBeforeRollback = listConfigBackups({ configPath }).length;
  assert.throws(
    () => rollbackConfig({ configPath }),
    (error) => error.code === 'ROLLBACK_CONFIRMATION_REQUIRED'
  );
  assert.deepEqual(fs.readFileSync(configPath), bytesB);
  assert.equal(listConfigBackups({ configPath }).length, backupsBeforeRollback);

  const rolledBack = rollbackConfig({ configPath, backupId: snapshot.id, force: true, now: new Date('2026-05-04T00:00:00.000Z') });
  assert.equal(rolledBack.changed, true);
  assert.equal(rolledBack.restoredFrom, snapshot.id);
  assert.deepEqual(fs.readFileSync(configPath), bytesA);

  const list = listConfigBackups({ configPath });
  assert.ok(list.some((item) => item.label === 'pre-restore'));
  assert.ok(list.some((item) => item.label === 'snapshot-a'));
  assert.ok(list.every((item) => fs.existsSync(path.join(item.backupDir, 'backup.json'))));

  // Latest rollback is supported too; it restores the newest pre-restore snapshot.
  const latest = list[0];
  assert.equal(latest.label, 'pre-restore');
  const bytesLatest = fs.readFileSync(path.join(latest.backupDir, 'config.json'));
  writeJson(configPath, validConfig(dataDir, 19099));
  const latestRollback = rollbackConfig({ configPath, force: true, now: new Date('2026-05-05T00:00:00.000Z') });
  assert.equal(latestRollback.restoredFrom, latest.id);
  assert.deepEqual(fs.readFileSync(configPath), bytesLatest);
});

test('config-cli init emits JSON and a second invocation returns a structured error without overwriting', (t) => {
  const root = tempDir(t);
  const configPath = path.join(root, 'cli', 'wbx.config.json');

  const first = spawnSync(process.execPath, [CLI, 'init', '--config', configPath, '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  const created = JSON.parse(first.stdout);
  assert.equal(created.action, 'init');
  assert.equal(created.created, true);
  assert.equal(created.config, 1);
  const before = fs.readFileSync(configPath);

  const second = spawnSync(process.execPath, [CLI, 'init', '--config', configPath, '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(second.status, 1);
  const error = JSON.parse(second.stdout);
  assert.equal(error.ok, false);
  assert.equal(error.code, 'CONFIG_EXISTS');
  assert.deepEqual(fs.readFileSync(configPath), before);
});
