import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG_VERSION, loadConfig } from '../../src/config.mjs';
import { WbxError } from '../../src/util.mjs';
import {
  atomicWriteFile,
  chmodBestEffort,
  deepClone,
  ensureDir,
  filesEqual,
  isPlainObject,
  readJsonFile,
  sha256,
  uniqueId
} from './lib/safe-fs.mjs';

const BACKUP_KIND = 'wbx-config-backup';
const BACKUP_SCHEMA_VERSION = 1;

// Mirror of the public configuration schema accepted by src/config.mjs. This is
// only used for additive v0 -> current migration; user values always win.
const SCHEMA_DEFAULTS = {
  version: CONFIG_VERSION,
  server: { host: '127.0.0.1', port: 18765 },
  dataDir: './data',
  maxConcurrent: 1,
  queue: { pollIntervalMs: 250, leaseSeconds: 180 },
  workspaceRoots: ['.'],
  workspace: {
    exclude: ['.git', 'node_modules', 'dist', 'coverage', '.next', '.cache'],
    maxScanFiles: 20000,
    maxFileBytes: 8 * 1024 * 1024
  },
  auth: { token: null, tokenFile: 'token' },
  executors: {},
  logging: { level: 'info', file: 'logs/wbx.log', rotateBytes: 8388608 },
  automation: { enabled: false, armed: false, mode: 'per_task_confirmed' },
  limits: { bodyBytes: 2 * 1024 * 1024, outputBytes: 1024 * 1024, maxAttempts: 8, taskTimeoutSeconds: 86400 }
};

export function createDefaultConfig() {
  const config = deepClone(SCHEMA_DEFAULTS);
  config.workspace.exclude = [...new Set([...config.workspace.exclude, 'data'])];
  delete config.auth.token;
  config.executors = {
    demo: {
      type: 'local',
      enabled: true,
      enableDemoExecutor: true,
      writeFile: 'demo-output.txt',
      content: 'demo output from workbuddy-executor-next\n',
      models: [{
        id: 'demo-model',
        label: 'Local deterministic demo (not a real model)',
        reasoningEfforts: ['none'],
        pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD', notes: 'Local fixture only.' }
      }]
    }
  };
  return config;
}

export function defaultBackupRoot(configPath) {
  return path.join(path.dirname(path.resolve(configPath)), '.wbx-backups', 'config');
}

function validationEnv() {
  const env = { ...process.env };
  for (const key of ['WBX_HOST', 'WBX_PORT', 'WBX_DATA_DIR', 'WBX_MAX_CONCURRENT', 'WBX_LOG_LEVEL', 'WBX_TOKEN']) {
    delete env[key];
  }
  return env;
}

/**
 * Validate candidate JSON with the real runtime loader in an isolated probe
 * directory. A dummy inline token prevents the loader from generating a token.
 */
export function validateConfigContent(content, { label = 'configuration' } = {}) {
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-config-probe-'));
  const probePath = path.join(probeDir, 'wbx.config.json');
  try {
    fs.writeFileSync(probePath, content, { encoding: 'utf8', mode: 0o600 });
    return loadConfig({
      configPath: probePath,
      env: validationEnv(),
      overrides: { auth: { token: 'wbx-config-validation-placeholder' } }
    });
  } catch (error) {
    if (error instanceof WbxError) throw error;
    throw new WbxError('CONFIG_INVALID', `Invalid ${label}: ${error.message}`, { status: 400 });
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
}

function serializeConfig(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function assertObject(value, message) {
  if (!isPlainObject(value)) {
    throw new WbxError('CONFIG_INVALID', message, { status: 400 });
  }
}

function recordDefaultPaths(value, prefix, added) {
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      added.push(prefix);
      return;
    }
    for (const [key, item] of entries) recordDefaultPaths(item, `${prefix}.${key}`, added);
    return;
  }
  added.push(prefix);
}

function mergeMissing(defaults, current, prefix = '', added = []) {
  const output = deepClone(current);
  for (const [key, defaultValue] of Object.entries(defaults)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    if (!(key in output)) {
      output[key] = deepClone(defaultValue);
      recordDefaultPaths(defaultValue, keyPath, added);
    } else if (isPlainObject(defaultValue) && isPlainObject(output[key])) {
      output[key] = mergeMissing(defaultValue, output[key], keyPath, added).value;
    }
  }
  return { value: output, added };
}

export function ensureConfigDirectory(configPath) {
  return ensureDir(path.dirname(path.resolve(configPath)), { mode: 0o700 });
}

export function initConfig({
  configPath,
  force = false,
  now = new Date(),
  backupRoot = null,
  config = null
} = {}) {
  if (!configPath) throw new WbxError('CONFIG_PATH_REQUIRED', 'configPath is required', { status: 400 });
  const target = path.resolve(configPath);
  ensureConfigDirectory(target);
  const existed = fs.existsSync(target);
  if (existed && !force) {
    throw new WbxError('CONFIG_EXISTS', `Configuration already exists: ${target}. Use force to replace it.`, { status: 409 });
  }

  const candidate = config ?? createDefaultConfig();
  assertObject(candidate, 'Configuration root must be a JSON object');
  const serialized = serializeConfig(candidate);
  validateConfigContent(serialized, { label: 'default configuration' });

  let backup = null;
  if (existed && force) {
    backup = backupConfig({ configPath: target, backupRoot, label: 'pre-init-force', now });
  }

  atomicWriteFile(target, serialized, { mode: 0o600 });
  chmodBestEffort(target, 0o600);
  const loaded = loadConfig({
    configPath: target,
    env: validationEnv(),
    overrides: { auth: { token: 'wbx-config-validation-placeholder' } }
  });
  // validateConfigContent uses an isolated probe file, so its resolved dataDir
  // is not the real one. Resolve against the installed config path.
  ensureDir(loaded.config.dataDir, { mode: 0o700 });
  return {
    configPath: target,
    created: true,
    replaced: existed,
    backup,
    dataDir: loaded.config.dataDir,
    config: loaded.config.version
  };
}

function readConfigForUpgrade(configPath) {
  const target = path.resolve(configPath);
  if (!fs.existsSync(target)) {
    throw new WbxError('CONFIG_NOT_FOUND', `Configuration file not found: ${target}`, { status: 404 });
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new WbxError('CONFIG_INVALID', `Could not parse configuration ${target}: ${error.message}`, { status: 400 });
  }
  assertObject(parsed, 'Configuration root must be a JSON object');
  return parsed;
}

function versionOf(config) {
  if (config.version === undefined || config.version === null) return 0;
  if (!Number.isInteger(config.version) || config.version < 0) {
    throw new WbxError('CONFIG_VERSION_UNSUPPORTED', `Unsupported configuration version: ${String(config.version)}`, { status: 400 });
  }
  return config.version;
}

export function upgradeConfig({
  configPath,
  dryRun = false,
  backup = true,
  now = new Date(),
  backupRoot = null
} = {}) {
  if (!configPath) throw new WbxError('CONFIG_PATH_REQUIRED', 'configPath is required', { status: 400 });
  const target = path.resolve(configPath);
  const parsed = readConfigForUpgrade(target);
  const fromVersion = versionOf(parsed);
  if (fromVersion > CONFIG_VERSION) {
    throw new WbxError(
      'CONFIG_VERSION_NEWER',
      `Configuration version ${fromVersion} is newer than supported version ${CONFIG_VERSION}`,
      { status: 409 }
    );
  }
  if (fromVersion < CONFIG_VERSION && fromVersion !== 0) {
    throw new WbxError('CONFIG_VERSION_UNSUPPORTED', `No migration path from configuration version ${fromVersion}`, { status: 400 });
  }

  if (fromVersion === CONFIG_VERSION) {
    validateConfigContent(fs.readFileSync(target), { label: 'configuration' });
    return {
      configPath: target,
      changed: false,
      dryRun,
      fromVersion,
      toVersion: CONFIG_VERSION,
      addedKeys: [],
      backup: null
    };
  }

  // v0/unversioned -> current: add only missing schema defaults and stamp the
  // version. Existing arrays, values and unknown extension keys stay untouched.
  const migrated = mergeMissing(SCHEMA_DEFAULTS, parsed);
  migrated.value.version = CONFIG_VERSION;
  const addedKeys = [...new Set([...migrated.added, 'version'])];
  const serialized = serializeConfig(migrated.value);
  validateConfigContent(serialized, { label: 'upgraded configuration' });

  if (dryRun) {
    return {
      configPath: target,
      changed: true,
      dryRun: true,
      fromVersion,
      toVersion: CONFIG_VERSION,
      addedKeys,
      backup: null
    };
  }

  const backupInfo = backup
    ? backupConfig({ configPath: target, backupRoot, label: 'pre-upgrade', now })
    : null;
  atomicWriteFile(target, serialized, { mode: 0o600 });
  return {
    configPath: target,
    changed: true,
    dryRun: false,
    fromVersion,
    toVersion: CONFIG_VERSION,
    addedKeys,
    backup: backupInfo
  };
}

export function backupConfig({
  configPath,
  backupRoot = null,
  label = null,
  now = new Date()
} = {}) {
  if (!configPath) throw new WbxError('CONFIG_PATH_REQUIRED', 'configPath is required', { status: 400 });
  const source = path.resolve(configPath);
  if (!fs.existsSync(source)) {
    throw new WbxError('CONFIG_NOT_FOUND', `Configuration file not found: ${source}`, { status: 404 });
  }
  const root = path.resolve(backupRoot ?? defaultBackupRoot(source));
  ensureDir(root, { mode: 0o700 });
  const id = uniqueId(now);
  const backupDir = path.join(root, id);
  fs.mkdirSync(backupDir, { mode: 0o700 });
  const bytes = fs.readFileSync(source);
  const payload = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    kind: BACKUP_KIND,
    id,
    createdAt: now.toISOString(),
    label,
    sourceConfigPath: source,
    fileName: 'config.json',
    bytes: bytes.length,
    sha256: sha256(bytes)
  };
  try {
    atomicWriteFile(path.join(backupDir, payload.fileName), bytes, { mode: 0o600 });
    atomicWriteFile(path.join(backupDir, 'backup.json'), serializeConfig(payload), { mode: 0o600 });
  } catch (error) {
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* preserve original error */ }
    throw error;
  }
  return { id, backupDir, metadataPath: path.join(backupDir, 'backup.json'), metadata: payload };
}

function readBackupMetadata(backupDir) {
  const metadataPath = path.join(backupDir, 'backup.json');
  if (!fs.existsSync(metadataPath)) {
    throw new WbxError('CONFIG_BACKUP_INVALID', `Backup metadata is missing: ${metadataPath}`, { status: 400 });
  }
  let metadata;
  try {
    metadata = readJsonFile(metadataPath);
  } catch (error) {
    throw new WbxError('CONFIG_BACKUP_INVALID', error.message, { status: 400 });
  }
  if (!isPlainObject(metadata) || metadata.kind !== BACKUP_KIND || typeof metadata.fileName !== 'string') {
    throw new WbxError('CONFIG_BACKUP_INVALID', `Not a wbx config backup: ${backupDir}`, { status: 400 });
  }
  const fileName = path.basename(metadata.fileName);
  if (fileName !== metadata.fileName || fileName.length === 0) {
    throw new WbxError('CONFIG_BACKUP_INVALID', `Backup file name is invalid: ${String(metadata.fileName)}`, { status: 400 });
  }
  const configFile = path.join(backupDir, fileName);
  if (!fs.existsSync(configFile)) {
    throw new WbxError('CONFIG_BACKUP_INVALID', `Backup payload is missing: ${configFile}`, { status: 404 });
  }
  const bytes = fs.readFileSync(configFile);
  if (typeof metadata.sha256 !== 'string' || sha256(bytes) !== metadata.sha256) {
    throw new WbxError('CONFIG_BACKUP_CORRUPT', `Backup checksum mismatch: ${configFile}`, { status: 400 });
  }
  return { metadata, configFile, metadataPath, bytes };
}

export function listConfigBackups({ configPath, backupRoot = null } = {}) {
  if (!configPath) throw new WbxError('CONFIG_PATH_REQUIRED', 'configPath is required', { status: 400 });
  const root = path.resolve(backupRoot ?? defaultBackupRoot(configPath));
  if (!fs.existsSync(root)) return [];
  const entries = [];
  for (const name of fs.readdirSync(root)) {
    const dir = path.join(root, name);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      const { metadata } = readBackupMetadata(dir);
      entries.push({ ...metadata, backupDir: dir });
    } catch {
      // Ignore foreign or incomplete directories while listing.
    }
  }
  return entries.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(b.id).localeCompare(String(a.id)));
}

export function resolveConfigBackup({ configPath, backupRoot = null, ref = null } = {}) {
  if (!configPath) throw new WbxError('CONFIG_PATH_REQUIRED', 'configPath is required', { status: 400 });
  const root = path.resolve(backupRoot ?? defaultBackupRoot(configPath));
  if (ref) {
    const direct = path.resolve(ref);
    if (fs.existsSync(direct)) return direct;
    const underRoot = path.join(root, ref);
    if (fs.existsSync(underRoot)) return underRoot;
    throw new WbxError('CONFIG_BACKUP_NOT_FOUND', `Config backup not found: ${ref}`, { status: 404 });
  }
  const [latest] = listConfigBackups({ configPath, backupRoot: root });
  if (!latest) {
    throw new WbxError('CONFIG_BACKUP_NOT_FOUND', `No config backups found under ${root}`, { status: 404 });
  }
  return latest.backupDir;
}

export function restoreConfig({
  configPath,
  backupDir = null,
  backupRoot = null,
  ref = null,
  force = false,
  now = new Date()
} = {}) {
  if (!configPath) throw new WbxError('CONFIG_PATH_REQUIRED', 'configPath is required', { status: 400 });
  const target = path.resolve(configPath);
  const sourceDir = backupDir
    ? path.resolve(backupDir)
    : resolveConfigBackup({ configPath: target, backupRoot, ref });
  const { metadata, bytes, configFile } = readBackupMetadata(sourceDir);
  validateConfigContent(bytes, { label: 'backup configuration' });

  if (!fs.existsSync(target)) {
    atomicWriteFile(target, bytes, { mode: 0o600 });
    return { configPath: target, changed: true, restoredFrom: metadata.id, backup: null, preRestoreBackup: null, overwritten: false };
  }
  if (filesEqual(target, bytes)) {
    return { configPath: target, changed: false, restoredFrom: metadata.id, backup: null, preRestoreBackup: null, overwritten: false };
  }
  if (!force) {
    throw new WbxError('CONFIG_EXISTS', `Configuration already exists: ${target}. Use force to restore over it.`, { status: 409 });
  }
  const preRestoreBackup = backupConfig({ configPath: target, backupRoot, label: 'pre-restore', now });
  atomicWriteFile(target, bytes, { mode: 0o600 });
  return {
    configPath: target,
    changed: true,
    restoredFrom: metadata.id,
    backup: { id: metadata.id, backupDir: sourceDir, metadata },
    preRestoreBackup,
    overwritten: true
  };
}

export function rollbackConfig({
  configPath,
  backupRoot = null,
  backupId = null,
  force = false,
  now = new Date()
} = {}) {
  if (!force) {
    throw new WbxError('ROLLBACK_CONFIRMATION_REQUIRED', 'Rollback replaces the active configuration; pass force: true to confirm', { status: 409 });
  }
  return restoreConfig({ configPath, backupRoot, ref: backupId, force: true, now });
}

export { SCHEMA_DEFAULTS, BACKUP_KIND };
