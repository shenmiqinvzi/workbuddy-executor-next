#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../../src/config.mjs';
import { openDatabase } from '../../src/db/database.mjs';
import { WbxError } from '../../src/util.mjs';
import { atomicWriteFile, chmodBestEffort, ensureDir, isPlainObject, readJsonFile, sha256File, uniqueId } from '../upgrade/lib/safe-fs.mjs';

const BACKUP_KIND = 'wbx-sqlite-backup';
const BACKUP_SCHEMA_VERSION = 1;
const DATABASE_FILE = 'tasks.sqlite';

export function defaultDatabaseBackupRoot(dataDir) {
  return path.join(path.resolve(dataDir), 'backups', 'sqlite');
}

export function databasePathFor(dataDir) {
  return path.join(path.resolve(dataDir), DATABASE_FILE);
}

export function verifyDatabaseFile(file) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
    const rows = db.prepare('PRAGMA integrity_check').all();
    const messages = rows.map((row) => String(Object.values(row)[0]));
    return { ok: messages.length === 1 && messages[0] === 'ok', messages };
  } catch (error) {
    throw new WbxError('DATABASE_INVALID', `Could not read SQLite database ${file}: ${error.message}`, { status: 400 });
  } finally {
    try { db?.close(); } catch { /* preserve original error */ }
  }
}

function assertNoActiveGateway(dataDir) {
  const lockPath = path.join(path.resolve(dataDir), 'runtime.lock');
  if (!fs.existsSync(lockPath)) return;
  let lock = null;
  try {
    const text = fs.readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, '');
    lock = JSON.parse(text);
  } catch {
    return;
  }
  if (!isPlainObject(lock)) return;
  if (lock.hostname !== os.hostname()) return;
  const pid = lock.pid;
  if (!Number.isInteger(pid) || pid <= 0) return;
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (error) {
    alive = error?.code === 'EPERM';
  }
  if (alive) {
    throw new WbxError(
      'RUNTIME_LOCKED',
      `Gateway pid ${pid} is using ${dataDir}. Stop the service before restoring SQLite.`,
      { status: 409, details: { lockPath, pid } }
    );
  }
}

export function backupDatabase({
  dataDir = null,
  source = null,
  backupRoot = null,
  label = null,
  now = new Date(),
  dryRun = false
} = {}) {
  const dbDir = dataDir ? path.resolve(dataDir) : (source ? path.dirname(path.resolve(source)) : null);
  if (!dbDir) throw new WbxError('DATA_DIR_REQUIRED', 'dataDir or source is required', { status: 400 });
  const sourceDb = source ? path.resolve(source) : databasePathFor(dbDir);
  if (!fs.existsSync(sourceDb)) {
    throw new WbxError('DATABASE_NOT_FOUND', `SQLite database not found: ${sourceDb}`, { status: 404 });
  }
  const root = path.resolve(backupRoot ?? defaultDatabaseBackupRoot(dbDir));
  const id = uniqueId(now);
  const backupDir = path.join(root, id);
  const dest = path.join(backupDir, DATABASE_FILE);
  if (dryRun) {
    return { id, backupDir, databaseFile: dest, source: sourceDb, dryRun: true };
  }

  ensureDir(root, { mode: 0o700 });
  fs.mkdirSync(backupDir, { mode: 0o700 });
  let db = null;
  try {
    db = openDatabase(sourceDb);
    const sourceIntegrity = db.integrity();
    if (!(sourceIntegrity.length === 1 && sourceIntegrity[0] === 'ok')) {
      throw new WbxError('DATABASE_CORRUPT', `Source SQLite integrity_check failed: ${sourceIntegrity.join('; ')}`, { status: 500 });
    }
    // Reuse the runtime's WAL-aware VACUUM INTO implementation; a raw file
    // copy of a live tasks.sqlite is not a consistent backup.
    db.backup(dest);
  } finally {
    try { db?.close(); } catch { /* preserve original error */ }
  }
  chmodBestEffort(dest, 0o600);
  const verification = verifyDatabaseFile(dest);
  if (!verification.ok) {
    fs.rmSync(backupDir, { recursive: true, force: true });
    throw new WbxError('DATABASE_BACKUP_CORRUPT', `Backup integrity_check failed: ${verification.messages.join('; ')}`, { status: 500 });
  }
  const metadata = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    kind: BACKUP_KIND,
    id,
    createdAt: now.toISOString(),
    label,
    sourceDatabase: sourceDb,
    fileName: DATABASE_FILE,
    bytes: fs.statSync(dest).size,
    sha256: sha256File(dest),
    integrity: 'ok'
  };
  try {
    atomicWriteFile(path.join(backupDir, 'backup.json'), `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* preserve original error */ }
    throw error;
  }
  return { id, backupDir, databaseFile: dest, metadata };
}

function readDatabaseBackupMetadata(backupDir) {
  const metadataPath = path.join(backupDir, 'backup.json');
  if (!fs.existsSync(metadataPath)) {
    throw new WbxError('DATABASE_BACKUP_INVALID', `Backup metadata is missing: ${metadataPath}`, { status: 400 });
  }
  let metadata;
  try {
    metadata = readJsonFile(metadataPath);
  } catch (error) {
    throw new WbxError('DATABASE_BACKUP_INVALID', error.message, { status: 400 });
  }
  if (!isPlainObject(metadata) || metadata.kind !== BACKUP_KIND || metadata.fileName !== DATABASE_FILE) {
    throw new WbxError('DATABASE_BACKUP_INVALID', `Not a wbx SQLite backup: ${backupDir}`, { status: 400 });
  }
  const databaseFile = path.join(backupDir, DATABASE_FILE);
  if (!fs.existsSync(databaseFile)) {
    throw new WbxError('DATABASE_BACKUP_INVALID', `Backup database is missing: ${databaseFile}`, { status: 404 });
  }
  const actual = sha256File(databaseFile);
  if (typeof metadata.sha256 !== 'string' || actual !== metadata.sha256) {
    throw new WbxError('DATABASE_BACKUP_CORRUPT', `Backup checksum mismatch: ${databaseFile}`, { status: 400 });
  }
  const verification = verifyDatabaseFile(databaseFile);
  if (!verification.ok) {
    throw new WbxError('DATABASE_BACKUP_CORRUPT', `Backup integrity_check failed: ${verification.messages.join('; ')}`, { status: 400 });
  }
  return { metadata, databaseFile, metadataPath };
}

export function listDatabaseBackups({ dataDir = null, backupRoot = null } = {}) {
  const root = path.resolve(backupRoot ?? defaultDatabaseBackupRoot(dataDir));
  if (!fs.existsSync(root)) return [];
  const entries = [];
  for (const name of fs.readdirSync(root)) {
    const dir = path.join(root, name);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      const { metadata } = readDatabaseBackupMetadata(dir);
      entries.push({ ...metadata, backupDir: dir });
    } catch {
      // Ignore foreign or incomplete directories while listing.
    }
  }
  return entries.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(b.id).localeCompare(String(a.id)));
}

export function resolveDatabaseBackup({ dataDir = null, backupRoot = null, ref = null } = {}) {
  if (!dataDir && !backupRoot) throw new WbxError('DATA_DIR_REQUIRED', 'dataDir or backupRoot is required', { status: 400 });
  const root = path.resolve(backupRoot ?? defaultDatabaseBackupRoot(dataDir));
  if (ref) {
    const direct = path.resolve(ref);
    if (fs.existsSync(direct)) return direct;
    const underRoot = path.join(root, ref);
    if (fs.existsSync(underRoot)) return underRoot;
    throw new WbxError('DATABASE_BACKUP_NOT_FOUND', `SQLite backup not found: ${ref}`, { status: 404 });
  }
  if (!fs.existsSync(root)) {
    throw new WbxError('DATABASE_BACKUP_NOT_FOUND', `No SQLite backups found under ${root}`, { status: 404 });
  }
  const entries = fs.readdirSync(root)
    .map((name) => path.join(root, name))
    .filter((dir) => {
      try { return fs.statSync(dir).isDirectory(); } catch { return false; }
    })
    .map((dir) => {
      try { return { dir, createdAt: String(readDatabaseBackupMetadata(dir).metadata.createdAt ?? '') }; }
      catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.dir.localeCompare(a.dir));
  if (entries.length === 0) {
    throw new WbxError('DATABASE_BACKUP_NOT_FOUND', `No valid SQLite backups found under ${root}`, { status: 404 });
  }
  return entries[0].dir;
}

export function restoreDatabase({
  dataDir,
  backupRoot = null,
  ref = null,
  force = false,
  dryRun = false,
  now = new Date()
} = {}) {
  if (!dataDir) throw new WbxError('DATA_DIR_REQUIRED', 'dataDir is required', { status: 400 });
  const dir = path.resolve(dataDir);
  const target = databasePathFor(dir);
  assertNoActiveGateway(dir);
  const sourceDir = resolveDatabaseBackup({ dataDir: dir, backupRoot, ref });
  const { metadata, databaseFile } = readDatabaseBackupMetadata(sourceDir);
  if (!fs.existsSync(target)) {
    if (!dryRun) {
      ensureDir(dir, { mode: 0o700 });
      const tmp = path.join(dir, `.${DATABASE_FILE}.restore.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
      fs.copyFileSync(databaseFile, tmp);
      const fd = fs.openSync(tmp, 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      chmodBestEffort(tmp, 0o600);
      fs.renameSync(tmp, target);
      const verification = verifyDatabaseFile(target);
      if (!verification.ok) throw new WbxError('DATABASE_RESTORE_FAILED', `Restored database integrity_check failed: ${verification.messages.join('; ')}`, { status: 500 });
    }
    return { dataDir: dir, target, changed: true, dryRun, restoredFrom: metadata.id, preRestoreBackup: null, overwritten: false };
  }
  if (!dryRun && !force) {
    throw new WbxError('RESTORE_CONFIRMATION_REQUIRED', `Restoring replaces ${target}; pass force: true to confirm`, { status: 409 });
  }
  if (dryRun) {
    return {
      dataDir: dir,
      target,
      changed: true,
      dryRun: true,
      restoredFrom: metadata.id,
      preRestoreBackup: null,
      overwritten: true,
      wouldBackupCurrent: true
    };
  }

  // Save the current database before touching it. This backup also uses
  // VACUUM INTO, so a rollback of the restore is possible.
  const preRestoreBackup = backupDatabase({ dataDir: dir, backupRoot, label: 'pre-restore', now });
  const tmp = path.join(dir, `.${DATABASE_FILE}.restore.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.copyFileSync(databaseFile, tmp);
  const fd = fs.openSync(tmp, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  chmodBestEffort(tmp, 0o600);

  // With no live gateway (verified above), stale WAL/SHM/journal sidecars from
  // the old database must not be replayed against the restored main file.
  for (const suffix of ['-wal', '-shm', '-journal']) fs.rmSync(`${target}${suffix}`, { force: true });
  fs.renameSync(tmp, target);
  chmodBestEffort(target, 0o600);
  const verification = verifyDatabaseFile(target);
  if (!verification.ok) {
    throw new WbxError('DATABASE_RESTORE_FAILED', `Restored database integrity_check failed: ${verification.messages.join('; ')}`, { status: 500 });
  }
  return {
    dataDir: dir,
    target,
    changed: true,
    dryRun: false,
    restoredFrom: metadata.id,
    backup: { id: metadata.id, backupDir: sourceDir, metadata },
    preRestoreBackup,
    overwritten: true
  };
}

export function rollbackDatabase({
  dataDir,
  backupRoot = null,
  backupId = null,
  force = false,
  dryRun = false,
  now = new Date()
} = {}) {
  if (!force && !dryRun) {
    throw new WbxError('ROLLBACK_CONFIRMATION_REQUIRED', 'SQLite rollback replaces the active database; pass force: true to confirm', { status: 409 });
  }
  return restoreDatabase({ dataDir, backupRoot, ref: backupId, force: true, dryRun, now });
}

export { BACKUP_KIND, DATABASE_FILE };

function usage() {
  return `Usage: node scripts/migrate/sqlite-backup.mjs <command> [options]

Commands:
  backup    Snapshot tasks.sqlite with VACUUM INTO plus checksum metadata
  list      List valid SQLite snapshots
  verify    Verify snapshot checksum and PRAGMA integrity_check
  restore   Replace tasks.sqlite from a named/latest snapshot (needs --force)
  rollback  Restore the latest or --backup snapshot (needs --force)

Options:
  --data-dir <dir>       Gateway data directory
  --config <path>        Resolve dataDir from config instead of --data-dir
  --backup-root <dir>    Snapshot root (default <dataDir>/backups/sqlite)
  --backup <id|path>     Snapshot id or directory (default latest)
  --label <text>         Backup label
  --force                Confirm replacement of an existing database
  --dry-run              Print the plan without writing
  --json                 Machine-readable output
`;
}

function resolveCliDataDir(values) {
  if (values['data-dir']) return path.resolve(values['data-dir']);
  if (values.config) {
    const configCwd = path.dirname(path.resolve(values.config));
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!key.startsWith('WBX_')) env[key] = value;
    }
    const loaded = loadConfig({
      configPath: path.resolve(values.config),
      cwd: configCwd,
      env,
      overrides: { auth: { token: 'wbx-sqlite-cli-placeholder' } }
    });
    return loaded.config.dataDir;
  }
  throw new WbxError('DATA_DIR_REQUIRED', 'Pass --data-dir <dir> or --config <path>', { status: 400 });
}

function printSqliteResult(result, jsonMode) {
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (Array.isArray(result.backups)) {
    if (result.backups.length === 0) process.stdout.write('no backups\n');
    for (const item of result.backups) {
      process.stdout.write(`${item.id}  ${item.createdAt}  ${item.label ?? '-'}  ${item.bytes} bytes  ${item.sha256}\n`);
    }
    return;
  }
  if (result.action) process.stdout.write(`action: ${result.action}\n`);
  if (result.id) process.stdout.write(`backup: ${result.id}\n`);
  if (result.databaseFile) process.stdout.write(`database: ${result.databaseFile}\n`);
  if (result.changed !== undefined) process.stdout.write(`changed: ${result.changed}\n`);
  if (result.dryRun) process.stdout.write('dry-run: no files changed\n');
  if (result.restoredFrom) process.stdout.write(`restored from: ${result.restoredFrom}\n`);
  if (result.preRestoreBackup?.id) process.stdout.write(`pre-restore backup: ${result.preRestoreBackup.id}\n`);
  if (result.message) process.stdout.write(`${result.message}\n`);
}

async function cliMain() {
  const [action, ...rest] = process.argv.slice(2);
  if (!action || action === '--help' || action === '-h' || action === 'help') {
    process.stdout.write(usage());
    return;
  }
  if (!['backup', 'list', 'verify', 'restore', 'rollback'].includes(action)) {
    throw new WbxError('UNKNOWN_COMMAND', `Unknown command: ${action}`, { status: 400 });
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      'data-dir': { type: 'string' },
      config: { type: 'string' },
      'backup-root': { type: 'string' },
      backup: { type: 'string' },
      label: { type: 'string' },
      force: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }
    },
    strict: true,
    allowPositionals: false
  });
  const dataDir = resolveCliDataDir(values);
  const backupRoot = values['backup-root'] ? path.resolve(values['backup-root']) : defaultDatabaseBackupRoot(dataDir);
  const now = new Date();
  let result;
  if (action === 'backup') {
    result = { action, ...backupDatabase({ dataDir, backupRoot, label: values.label ?? null, now, dryRun: values['dry-run'] }) };
  } else if (action === 'list') {
    result = { action, dataDir, backupRoot, backups: listDatabaseBackups({ dataDir, backupRoot }) };
  } else if (action === 'verify') {
    const backupDir = resolveDatabaseBackup({ dataDir, backupRoot, ref: values.backup ?? null });
    const { metadata, databaseFile } = readDatabaseBackupMetadata(backupDir);
    result = { action, id: metadata.id, backupDir, databaseFile, metadata, message: 'checksum and integrity: ok' };
  } else if (action === 'restore') {
    result = {
      action,
      ...restoreDatabase({ dataDir, backupRoot, ref: values.backup ?? null, force: values.force, dryRun: values['dry-run'], now })
    };
  } else {
    result = {
      action,
      ...rollbackDatabase({ dataDir, backupRoot, backupId: values.backup ?? null, force: values.force, dryRun: values['dry-run'], now })
    };
  }
  printSqliteResult(result, values.json);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  cliMain().catch((error) => {
    const payload = { ok: false, code: error.code ?? 'SQLITE_CLI_FAILED', message: error.message };
    if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else process.stderr.write(`${payload.code}: ${payload.message}\n`);
    process.exitCode = 1;
  });
}
