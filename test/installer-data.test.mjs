import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db/database.mjs';
import {
  backupDatabase,
  databasePathFor,
  defaultDatabaseBackupRoot,
  listDatabaseBackups,
  restoreDatabase,
  rollbackDatabase,
  verifyDatabaseFile
} from '../scripts/migrate/sqlite-backup.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'migrate', 'sqlite-backup.mjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-installer-sqlite-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function insertMarker(dataDir, value) {
  const db = openDatabase(databasePathFor(dataDir));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS wbx_installer_marker (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL)');
    db.run('INSERT INTO wbx_installer_marker (value) VALUES (?)', value);
  } finally {
    db.close();
  }
}

function readMarkers(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT value FROM wbx_installer_marker ORDER BY id').all().map((row) => row.value);
  } finally {
    db.close();
  }
}

test('SQLite backup uses runtime VACUUM INTO semantics, verifies integrity/checksum, and lists only valid snapshots', (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  insertMarker(dataDir, 'one');
  const first = backupDatabase({ dataDir, label: 'snapshot-one', now: new Date('2026-07-01T00:00:00.000Z') });
  assert.equal(first.metadata.kind, 'wbx-sqlite-backup');
  assert.equal(first.metadata.label, 'snapshot-one');
  assert.equal(first.metadata.integrity, 'ok');
  assert.equal(first.metadata.fileName, 'tasks.sqlite');
  assert.equal(first.metadata.sha256.length, 64);
  assert.equal(first.metadata.bytes, fs.statSync(first.databaseFile).size);
  assert.equal(fs.existsSync(path.join(first.backupDir, 'backup.json')), true);
  assert.equal(verifyDatabaseFile(first.databaseFile).ok, true);
  assert.deepEqual(readMarkers(first.databaseFile), ['one']);
  assert.equal(fs.existsSync(path.join(first.backupDir, 'tasks.sqlite-wal')), false);

  const second = backupDatabase({ dataDir, label: 'snapshot-two', now: new Date('2026-07-02T00:00:00.000Z') });
  assert.notEqual(second.id, first.id);
  assert.deepEqual(readMarkers(second.databaseFile), ['one']);

  const listed = listDatabaseBackups({ dataDir });
  assert.deepEqual(listed.map((item) => item.id), [second.id, first.id]);
  assert.equal(listed[0].backupDir, second.backupDir);

  const scriptBackup = backupDatabase({ dataDir, label: 'script', now: new Date('2026-07-03T00:00:00.000Z') });
  fs.appendFileSync(path.join(scriptBackup.backupDir, 'tasks.sqlite'), Buffer.from('not sqlite'));
  const afterCorruption = listDatabaseBackups({ dataDir });
  assert.equal(afterCorruption.some((item) => item.id === scriptBackup.id), false);
  assert.equal(afterCorruption.length, 2);
});

test('SQLite backup refuses missing databases, and restore/rollback require force plus a stopped runtime', (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  assert.throws(
    () => backupDatabase({ dataDir }),
    (error) => error.code === 'DATABASE_NOT_FOUND'
  );

  insertMarker(dataDir, 'one');
  const baseline = backupDatabase({ dataDir, label: 'baseline', now: new Date('2026-07-04T00:00:00.000Z') });
  insertMarker(dataDir, 'two');
  const live = databasePathFor(dataDir);
  const backupsBefore = listDatabaseBackups({ dataDir }).length;

  assert.throws(
    () => restoreDatabase({ dataDir, ref: baseline.id }),
    (error) => error.code === 'RESTORE_CONFIRMATION_REQUIRED'
  );
  assert.deepEqual(readMarkers(live), ['one', 'two']);
  assert.equal(listDatabaseBackups({ dataDir }).length, backupsBefore);

  assert.throws(
    () => rollbackDatabase({ dataDir }),
    (error) => error.code === 'ROLLBACK_CONFIRMATION_REQUIRED'
  );
  assert.deepEqual(readMarkers(live), ['one', 'two']);

  const dry = restoreDatabase({ dataDir, ref: baseline.id, dryRun: true, now: new Date('2026-07-05T00:00:00.000Z') });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.wouldBackupCurrent, true);
  assert.deepEqual(readMarkers(live), ['one', 'two']);
  assert.equal(listDatabaseBackups({ dataDir }).length, backupsBefore);

  const lockPath = path.join(dataDir, 'runtime.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, hostname: os.hostname() }));
  assert.throws(
    () => restoreDatabase({ dataDir, ref: baseline.id, force: true }),
    (error) => error.code === 'RUNTIME_LOCKED'
  );
  assert.throws(
    () => restoreDatabase({ dataDir, ref: baseline.id, dryRun: true }),
    (error) => error.code === 'RUNTIME_LOCKED'
  );
  assert.deepEqual(readMarkers(live), ['one', 'two']);
  fs.rmSync(lockPath);

  // A malformed lock is ignored, matching the runtime's stale-lock cleanup.
  fs.writeFileSync(lockPath, '{not json');
  const restored = restoreDatabase({ dataDir, ref: baseline.id, force: true, now: new Date('2026-07-06T00:00:00.000Z') });
  assert.equal(restored.changed, true);
  assert.equal(restored.restoredFrom, baseline.id);
  assert.equal(restored.overwritten, true);
  assert.equal(restored.preRestoreBackup.metadata.label, 'pre-restore');
  assert.deepEqual(readMarkers(live), ['one']);
  assert.deepEqual(readMarkers(restored.preRestoreBackup.databaseFile), ['one', 'two']);
  assert.equal(listDatabaseBackups({ dataDir }).length, backupsBefore + 1);

  insertMarker(dataDir, 'three');
  const beforeRollbackCount = listDatabaseBackups({ dataDir }).length;
  assert.throws(
    () => rollbackDatabase({ dataDir, backupId: baseline.id }),
    (error) => error.code === 'ROLLBACK_CONFIRMATION_REQUIRED'
  );
  assert.deepEqual(readMarkers(live), ['one', 'three']);

  const rolledBack = rollbackDatabase({ dataDir, backupId: baseline.id, force: true, now: new Date('2026-07-07T00:00:00.000Z') });
  assert.equal(rolledBack.restoredFrom, baseline.id);
  assert.deepEqual(readMarkers(live), ['one']);
  assert.deepEqual(readMarkers(rolledBack.preRestoreBackup.databaseFile), ['one', 'three']);
  assert.equal(listDatabaseBackups({ dataDir }).length, beforeRollbackCount + 1);

  // A tampered snapshot is rejected before any pre-restore backup or database replacement.
  insertMarker(dataDir, 'four');
  const tampered = backupDatabase({ dataDir, label: 'tampered', now: new Date('2026-07-08T00:00:00.000Z') });
  fs.appendFileSync(tampered.databaseFile, Buffer.from('corrupt'));
  const countBeforeTamperedRestore = listDatabaseBackups({ dataDir }).length;
  const liveBytes = fs.readFileSync(live);
  assert.throws(
    () => restoreDatabase({ dataDir, ref: tampered.id, force: true }),
    (error) => error.code === 'DATABASE_BACKUP_CORRUPT'
  );
  assert.deepEqual(fs.readFileSync(live), liveBytes);
  assert.deepEqual(readMarkers(live), ['one', 'four']);
  assert.equal(listDatabaseBackups({ dataDir }).length, countBeforeTamperedRestore);

  // With the newest valid snapshot being the pre-restore copy of ['one', 'three'], default rollback chooses it.
  const snapshotRoot = defaultDatabaseBackupRoot(dataDir);
  assert.equal(fs.existsSync(snapshotRoot), true);
  const latestValid = listDatabaseBackups({ dataDir })[0];
  const latestBytes = readMarkers(latestValid.backupDir ? path.join(latestValid.backupDir, 'tasks.sqlite') : '');
  assert.ok(latestBytes.includes('three'));

  const notDb = path.join(root, 'not.sqlite');
  fs.writeFileSync(notDb, 'not a sqlite database');
  assert.throws(
    () => verifyDatabaseFile(notDb),
    (error) => error.code === 'DATABASE_INVALID'
  );
});

test('SQLite CLI backup/list/verify use --data-dir only and emit machine-readable JSON', (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  insertMarker(dataDir, 'cli');

  const backupRun = spawnSync(process.execPath, [CLI, 'backup', '--data-dir', dataDir, '--label', 'cli-backup', '--json'], {
    cwd: ROOT,
    encoding: 'utf8'
  });
  assert.equal(backupRun.status, 0, backupRun.stderr);
  const backup = JSON.parse(backupRun.stdout);
  assert.equal(backup.action, 'backup');
  assert.equal(backup.metadata.label, 'cli-backup');
  assert.equal(backup.metadata.integrity, 'ok');
  assert.equal(fs.existsSync(backup.databaseFile), true);

  const listRun = spawnSync(process.execPath, [CLI, 'list', '--data-dir', dataDir, '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(listRun.status, 0, listRun.stderr);
  const list = JSON.parse(listRun.stdout);
  assert.equal(list.action, 'list');
  assert.ok(list.backups.some((item) => item.id === backup.id));

  const verifyRun = spawnSync(process.execPath, [CLI, 'verify', '--data-dir', dataDir, '--backup', backup.id, '--json'], {
    cwd: ROOT,
    encoding: 'utf8'
  });
  assert.equal(verifyRun.status, 0, verifyRun.stderr);
  const verified = JSON.parse(verifyRun.stdout);
  assert.equal(verified.action, 'verify');
  assert.equal(verified.id, backup.id);
  assert.match(verified.message, /checksum and integrity: ok/);

  const missingDataDir = spawnSync(process.execPath, [CLI, 'list', '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(missingDataDir.status, 1);
  assert.equal(JSON.parse(missingDataDir.stdout).code, 'DATA_DIR_REQUIRED');
});
