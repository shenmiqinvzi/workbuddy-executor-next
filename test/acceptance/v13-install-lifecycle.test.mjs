// V13 install/upgrade lifecycle acceptance — LOCAL D/S evidence only.
//
// These tests provide Development (D) and local Stub/fixture (S) evidence for the
// locally automatable parts of docs/parity/ACCEPTANCE_CRITERIA.md V13:
//   fresh Windows temp-user layout, service install/control/uninstall with a
//   fake command runner, config/skill backup-restore, SQLite history retention,
//   no replay of old/active tasks after upgrade/restart/rollback, MCP config
//   merges, release staging manifests, and product Skill install lifecycle.
//
// They deliberately do NOT touch the real user profile, Task Scheduler, Windows
// services (schtasks/icacls are only recorded through a fake runner), or any
// live gateway. Real service registration and real OS reboot / relaunch, real
// cross-machine upgrade proof and replay against a real external agent are
// release (R) evidence and remain BLOCKED — see docs/parity/ACCEPTANCE_CRITERIA.md.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { baseConfig } from '../helpers.mjs';
import {
  createFixture,
  openRuntime,
  contractFor,
  passingCheck,
  demoExecutor,
  waitForReview,
  waitForState,
  sleep
} from './helpers.mjs';

import {
  installService,
  uninstallService,
  controlService,
  statusService,
  resolveServiceLayout
} from '../../scripts/install/service-core.mjs';
import {
  upgradeConfig,
  backupConfig,
  listConfigBackups,
  restoreConfig
} from '../../scripts/upgrade/config-store.mjs';
import {
  backupDatabase,
  listDatabaseBackups,
  restoreDatabase,
  verifyDatabaseFile,
  databasePathFor
} from '../../scripts/migrate/sqlite-backup.mjs';
import {
  CODEX_START,
  CODEX_END,
  configureJsonMcp,
  configureCodexMcp,
  defaultMcpEntry
} from '../../scripts/mcp/config-core.mjs';
import {
  createReleaseManifest,
  verifyReleaseDirectory,
  MANIFEST_FILE,
  CHECKSUM_FILE
} from '../../scripts/package/release-manifest.mjs';
import {
  installSkills,
  uninstallSkills,
  restoreSkills,
  MANIFEST_FILENAME
} from '../../scripts/skills/skill-installer.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const EVIDENCE = 'V13 [D/S local only; R BLOCKED]';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function codeIs(...codes) {
  return (error) => codes.includes(error?.code);
}

function makeTempRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  assert.ok(root.startsWith(os.tmpdir()), 'fixture root must live under os.tmpdir()');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Isolated Windows-shaped environment. Never points at the real user profile. */
function makeWinEnv(root) {
  const home = path.join(root, 'user-home');
  fs.mkdirSync(home, { recursive: true });
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('WBX_')) continue;
    env[key] = value;
  }
  env.USERPROFILE = home;
  env.HOME = home;
  env.APPDATA = path.join(home, 'AppData', 'Roaming');
  env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  env.USERNAME = 'v13-fixture-user';
  env.USERDOMAIN = 'V13FIXTURE';
  fs.mkdirSync(env.APPDATA, { recursive: true });
  fs.mkdirSync(env.LOCALAPPDATA, { recursive: true });
  return env;
}

function createFakeRunner() {
  const calls = [];
  const runner = (command, args, options = {}) => {
    calls.push({ command, args: [...args], allowFailure: Boolean(options.allowFailure), step: options.step });
    return { command, args: [...args], code: 0, stdout: 'fixture-ok', stderr: '' };
  };
  return { calls, runner };
}

function listFiles(dir, prefix = '') {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

function snapshotTree(dir) {
  const snap = new Map();
  for (const rel of listFiles(dir)) {
    snap.set(rel, sha256(fs.readFileSync(path.join(dir, rel))));
  }
  return snap;
}

function snapshotFiles(files) {
  const snap = new Map();
  for (const file of files) {
    const st = fs.statSync(file);
    const bytes = fs.readFileSync(file);
    snap.set(file, { sha256: sha256(bytes), size: bytes.length, mtimeMs: st.mtimeMs });
  }
  return snap;
}

function assertFilesUnchanged(snap, label) {
  for (const [file, before] of snap) {
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.length, before.size, `${label}: size of ${path.basename(file)} changed`);
    assert.equal(sha256(bytes), before.sha256, `${label}: content of ${path.basename(file)} changed`);
    assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs, `${label}: mtime of ${path.basename(file)} changed`);
  }
}

function treeContainsText(dir, text) {
  for (const rel of listFiles(dir)) {
    try {
      if (fs.readFileSync(path.join(dir, rel), 'utf8').includes(text)) return true;
    } catch {
      // binary/no decoding — skip
    }
  }
  return false;
}

/** Pre-existing user config, token and data (UTF-8 content). */
function writeUserConfig(root, overrides = {}) {
  const workspace = path.join(root, 'workspace');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const tokenPath = path.join(dataDir, 'token');
  fs.writeFileSync(tokenPath, 'fixture-token-legacy-not-a-secret-0001\n', { encoding: 'utf8', mode: 0o600 });
  const config = baseConfig(root, {
    server: { host: '127.0.0.1', port: 19001 },
    dataDir: './data',
    workspaceRoots: ['./workspace'],
    ...overrides
  });
  const configPath = path.join(root, 'wbx.config.json');
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return { configPath, config, dataDir, tokenPath, workspace };
}

/** Legacy user Skill directory + a pre-existing legacy Skill backup file. */
function seedLegacySkill(root) {
  const skillPath = path.join(root, 'user-skills', 'wbx-gateway', 'SKILL.md');
  const backupPath = path.join(root, 'user-skill-backups', 'SKILL.md.old');
  fs.mkdirSync(path.dirname(skillPath), { recursive: true });
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  fs.writeFileSync(skillPath, '# legacy gateway skill - 旧版技能\n旧内容保留\n', 'utf8');
  fs.writeFileSync(backupPath, '# legacy gateway skill backup - 旧备份\n', 'utf8');
  return { skillPath, backupPath };
}

function approveIndependently(service, taskId, view, operationId) {
  return service.createManualReview(taskId, {
    operationId,
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    verdict: 'passed',
    summary: 'Independent QA review confirmed the changed file and check evidence.',
    reviewer: 'v13-independent-reviewer',
    independent: true,
    reviewerIndependentVerified: true,
    actor: 'qa-reviewer'
  });
}

async function runTaskToAccepted(service, workspace, title, operationPrefix) {
  const contract = contractFor(workspace, {
    title,
    objective: `${title} acceptance fixture`,
    checks: [passingCheck()]
  });
  const created = service.createTask(contract, { operationId: `${operationPrefix}-create`, actor: 'qa' });
  let view = await waitForReview(service, created.id, { timeoutMs: 8000 });
  const review = approveIndependently(service, created.id, view, `${operationPrefix}-review`);
  view = review.task;
  const accepted = service.acceptTask(created.id, {
    operationId: `${operationPrefix}-accept`,
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    actor: 'qa'
  });
  assert.equal(accepted.state, 'accepted', `${title} must reach the accepted terminal state`);
  return accepted;
}

// ---------------------------------------------------------------------------
// 1. Windows user-level service lifecycle with a fake system command runner
// ---------------------------------------------------------------------------

test(`${EVIDENCE}: Windows service install is idempotent, dry-run writes nothing, and uninstall removes only managed files`, {
  skip: process.platform !== 'win32'
}, async (t) => {
  const root = makeTempRoot(t, 'wbx-v13-service-');
  const env = makeWinEnv(root);
  const { configPath, dataDir, tokenPath } = writeUserConfig(root);
  const historyFile = path.join(dataDir, 'history.marker');
  fs.writeFileSync(historyFile, '历史任务-中文-保留\n', 'utf8');
  const { skillPath, backupPath } = seedLegacySkill(root);

  const layout = resolveServiceLayout({ platform: 'win32', env, configPath, dataDir });
  assert.equal(layout.stateDir, path.join(env.APPDATA, 'wbx-gateway'));
  assert.ok(layout.stateDir.startsWith(root), 'service state must stay inside the temp root');
  assert.ok(layout.configPath.startsWith(root));

  const userSnapshot = snapshotFiles([configPath, tokenPath, historyFile, skillPath, backupPath]);

  // --- dry-run: plans commands, writes nothing, runs nothing
  const dryRun = createFakeRunner();
  const planned = await installService({
    platform: 'win32', env, configPath, dataDir, dryRun: true, runner: dryRun.runner
  });
  assert.equal(planned.status, 'planned');
  assert.equal(planned.dryRun, true);
  assert.equal(planned.changed, false);
  assert.ok(planned.commands.length > 0, 'dry-run must still report the planned commands');
  assert.equal(dryRun.calls.length, 0, 'dry-run must not execute any system command');
  assert.equal(fs.existsSync(layout.stateDir), false, 'dry-run must not create the service state dir');
  assert.deepEqual(listFiles(root).filter((rel) => rel.startsWith('user-home/')), [], 'dry-run must not create the user home');

  // --- real install through the fake runner
  const installRunner = createFakeRunner();
  const installed = await installService({
    platform: 'win32', env, configPath, dataDir, runner: installRunner.runner, now: new Date('2026-01-01T00:00:00Z')
  });
  assert.equal(installed.status, 'installed');
  assert.equal(installed.changed, true);
  assert.equal(installed.installed, true);
  assert.equal(installed.serviceName, 'wbx-gateway');
  assert.equal(installed.commandResults.length, installed.commands.length);
  for (const call of installRunner.calls) {
    const base = path.basename(call.command).toLowerCase();
    assert.ok(base === 'icacls.exe' || base === 'icacls' || base === 'schtasks.exe' || base === 'schtasks',
      `unexpected system command executed: ${call.command}`);
  }
  const createCall = installRunner.calls.find((call) => call.args[0] === '/Create');
  assert.ok(createCall, 'service registration must be planned through schtasks /Create');
  assert.equal(createCall.command.toLowerCase().includes('schtasks'), true);
  assert.deepEqual(createCall.args.slice(0, 3), ['/Create', '/TN', 'wbx-gateway']);
  assert.ok(createCall.args.includes('/SC'));
  assert.ok(createCall.args.includes('ONLOGON'));
  assert.equal(createCall.args.find((arg) => arg.startsWith('cmd.exe')), `cmd.exe /d /c ""${layout.serviceFile}""`);
  assert.ok(installRunner.calls.some((call) => call.args[0] === '/Run' && call.args[1] === '/TN'));
  const icaclsCalls = installRunner.calls.filter((call) => /icacls/i.test(call.command));
  assert.ok(icaclsCalls.length > 0, 'permission hardening commands must be issued');
  const icaclsArgs = icaclsCalls.flatMap((call) => call.args);
  assert.ok(icaclsArgs.includes(configPath), 'config file must be in the permission commands');
  assert.ok(icaclsArgs.includes(tokenPath), 'token file must be in the permission commands');
  assert.equal(fs.existsSync(layout.serviceFile), true, 'launcher must exist after install');
  assert.equal(fs.existsSync(layout.markerPath), true, 'service marker must exist after install');
  assert.equal(fs.existsSync(layout.logDir), true, 'log dir must exist after install');
  const marker = JSON.parse(fs.readFileSync(layout.markerPath, 'utf8'));
  assert.equal(marker.kind, 'wbx-gateway-service');
  assert.equal(marker.schemaVersion, 1);
  assert.equal(marker.configPath, configPath);
  assert.equal(marker.dataDir, dataDir);
  assert.equal(marker.tokenFile, tokenPath);

  // --- repeated install is idempotent: no writes, no commands
  const installedTree = snapshotTree(layout.stateDir);
  const userAfterInstall = snapshotFiles([configPath, tokenPath, historyFile, skillPath, backupPath]);
  assertFilesUnchanged(userAfterInstall, 'after service install');
  const repeatRunner = createFakeRunner();
  const again = await installService({ platform: 'win32', env, configPath, dataDir, runner: repeatRunner.runner });
  assert.equal(again.status, 'already-installed');
  assert.equal(again.changed, false);
  assert.deepEqual(again.commands, []);
  assert.equal(repeatRunner.calls.length, 0, 'repeated install must not run any command');
  assert.deepEqual(snapshotTree(layout.stateDir), installedTree, 'repeated install must not rewrite service files');

  // --- status query (health check stubbed: no real network)
  const statusRunner = createFakeRunner();
  const status = await statusService({
    platform: 'win32', env, layout, configPath, runner: statusRunner.runner,
    healthCheck: async () => ({ ok: false, error: 'fixture-network-disabled' })
  });
  assert.equal(status.installed, true);
  assert.equal(status.registered, true);
  assert.equal(status.healthy, false);
  assert.equal(statusRunner.calls.length, 1);
  assert.deepEqual(statusRunner.calls[0].args.slice(0, 3), ['/Query', '/TN', 'wbx-gateway']);

  // --- control: dry-run plans only, real stop/start go through the runner
  const controlDryRunner = createFakeRunner();
  const controlDry = await controlService({
    action: 'stop', platform: 'win32', env, layout, dryRun: true, runner: controlDryRunner.runner
  });
  assert.equal(controlDry.status, 'planned');
  assert.equal(controlDry.dryRun, true);
  assert.equal(controlDryRunner.calls.length, 0);

  const stopRunner = createFakeRunner();
  const stopped = await controlService({ action: 'stop', platform: 'win32', env, layout, runner: stopRunner.runner });
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.changed, true);
  assert.equal(stopRunner.calls.length, 1);
  assert.deepEqual(stopRunner.calls[0].args.slice(0, 3), ['/End', '/TN', 'wbx-gateway']);

  const startRunner = createFakeRunner();
  const started = await controlService({ action: 'start', platform: 'win32', env, layout, runner: startRunner.runner });
  assert.equal(started.status, 'started');
  assert.deepEqual(startRunner.calls[0].args.slice(0, 3), ['/Run', '/TN', 'wbx-gateway']);

  // --- uninstall without force is refused before any command or removal
  const refuseRunner = createFakeRunner();
  await assert.rejects(
    () => uninstallService({ platform: 'win32', env, layout, runner: refuseRunner.runner }),
    codeIs('UNINSTALL_CONFIRMATION_REQUIRED')
  );
  assert.equal(refuseRunner.calls.length, 0);
  assert.equal(fs.existsSync(layout.markerPath), true);
  assert.equal(fs.existsSync(layout.serviceFile), true);

  // --- extra artifacts: log file, unmanaged file next to the launcher, unmanaged state file
  fs.writeFileSync(layout.stdoutPath, 'gateway log line - 日志\n', 'utf8');
  const operatorNote = path.join(layout.stateDir, 'operator-notes.txt');
  fs.writeFileSync(operatorNote, '未托管文件-请勿覆盖\n', 'utf8');
  const gatewayLog = layout.stdoutPath;

  const uninstallDryRunner = createFakeRunner();
  const managedBeforeUninstall = snapshotFiles([layout.markerPath, layout.serviceFile]);
  const beforeUninstall = snapshotFiles([
    configPath, tokenPath, historyFile, skillPath, backupPath, operatorNote, gatewayLog
  ]);
  const uninstallDry = await uninstallService({
    platform: 'win32', env, layout, dryRun: true, runner: uninstallDryRunner.runner
  });
  assert.equal(uninstallDry.status, 'planned');
  assert.equal(uninstallDry.dryRun, true);
  assert.equal(uninstallDryRunner.calls.length, 0, 'uninstall dry-run must not run commands');
  assertFilesUnchanged(beforeUninstall, 'after uninstall dry-run');
  assertFilesUnchanged(managedBeforeUninstall, 'after uninstall dry-run');

  // --- real uninstall: only launcher + marker are removed
  const uninstallRunner = createFakeRunner();
  const uninstalled = await uninstallService({
    platform: 'win32', env, layout, force: true, runner: uninstallRunner.runner
  });
  assert.equal(uninstalled.status, 'uninstalled');
  assert.equal(uninstalled.changed, true);
  assert.equal(uninstalled.commandResults.length >= 1, true);
  const ending = uninstallRunner.calls.find((call) => call.args[0] === '/End');
  const deleting = uninstallRunner.calls.find((call) => call.args[0] === '/Delete');
  assert.ok(ending, 'uninstall must stop the task first');
  assert.ok(deleting, 'uninstall must delete the task registration');
  assert.deepEqual(deleting.args.slice(0, 4), ['/Delete', '/TN', 'wbx-gateway', '/F']);
  assert.deepEqual(uninstalled.removed.sort(), [layout.markerPath, layout.serviceFile].sort());

  assert.equal(fs.existsSync(layout.serviceFile), false, 'managed launcher must be removed');
  assert.equal(fs.existsSync(layout.markerPath), false, 'managed marker must be removed');
  assert.equal(fs.existsSync(operatorNote), true, 'unmanaged state file must be preserved');
  assert.equal(fs.readFileSync(operatorNote, 'utf8'), '未托管文件-请勿覆盖\n');
  assert.equal(fs.existsSync(gatewayLog), true, 'gateway log must be preserved');
  assert.deepEqual(listFiles(layout.stateDir).sort(), ['logs/gateway.log', 'operator-notes.txt'],
    'uninstall must leave only unmanaged files in the service state dir');
  assertFilesUnchanged(beforeUninstall, 'after uninstall');

  // --- after uninstall, control requires an installed service, status reports not installed
  const postControlRunner = createFakeRunner();
  await assert.rejects(
    () => controlService({ action: 'start', platform: 'win32', env, layout, runner: postControlRunner.runner }),
    codeIs('SERVICE_NOT_INSTALLED')
  );
  assert.equal(postControlRunner.calls.length, 0);
  const postStatusRunner = createFakeRunner();
  const postStatus = await statusService({
    platform: 'win32', env, layout, runner: postStatusRunner.runner,
    healthCheck: async () => ({ ok: false, error: 'fixture-network-disabled' })
  });
  assert.equal(postStatus.installed, false);
  assert.equal(postStatus.healthy, false);

  // Legacy Skill + backup and user data still intact after the whole lifecycle.
  assertFilesUnchanged(userSnapshot, 'after service uninstall');
});

function gatewayLogHash() {
  return sha256(Buffer.from('gateway log line - 日志\n', 'utf8'));
}
function installedStateHash(value) {
  return value;
}

// ---------------------------------------------------------------------------
// 2. Windows service install must not overwrite an unmanaged launcher
// ---------------------------------------------------------------------------

test(`${EVIDENCE}: Windows service install refuses to overwrite an unmanaged launcher`, {
  skip: process.platform !== 'win32'
}, async (t) => {
  const root = makeTempRoot(t, 'wbx-v13-service-conflict-');
  const env = makeWinEnv(root);
  const { configPath, dataDir } = writeUserConfig(root);
  const layout = resolveServiceLayout({ platform: 'win32', env, configPath, dataDir });
  fs.mkdirSync(layout.stateDir, { recursive: true });
  fs.mkdirSync(layout.logDir, { recursive: true });
  const foreignLauncher = '@echo off\r\necho user managed launcher 中文\r\n';
  fs.writeFileSync(layout.serviceFile, foreignLauncher, 'utf8');

  const { calls, runner } = createFakeRunner();
  await assert.rejects(
    () => installService({ platform: 'win32', env, configPath, dataDir, runner }),
    codeIs('SERVICE_FILE_EXISTS')
  );
  assert.equal(calls.length, 0, 'conflict must be detected before any system command runs');
  assert.equal(fs.readFileSync(layout.serviceFile, 'utf8'), foreignLauncher, 'unmanaged launcher must stay untouched');
  assert.equal(fs.existsSync(layout.markerPath), false, 'conflict must not create a service marker');
});

// ---------------------------------------------------------------------------
// 3. Config upgrade / backup / rollback keeps config, history and legacy Skill
// ---------------------------------------------------------------------------

test(`${EVIDENCE}: config upgrade is dry-run safe and idempotent, and force restore returns the old config without touching user data`, async (t) => {
  const root = makeTempRoot(t, 'wbx-v13-config-');
  const { configPath, dataDir } = writeUserConfig(root);
  const historyFile = path.join(dataDir, 'history.marker');
  fs.writeFileSync(historyFile, '历史任务-中文-保留\n', 'utf8');
  const { skillPath, backupPath } = seedLegacySkill(root);

  const rawV1 = fs.readFileSync(configPath);
  const legacyConfig = JSON.parse(rawV1.toString('utf8'));
  delete legacyConfig.version;
  legacyConfig.extensionPoint = { note: '旧配置-中文-保留' };
  legacyConfig.historyNote = ['历史记录-保留'];
  const legacyRaw = Buffer.from(`${JSON.stringify(legacyConfig, null, 2)}\n`, 'utf8');
  fs.writeFileSync(configPath, legacyRaw);

  const userSnapshot = snapshotFiles([configPath, historyFile, skillPath, backupPath]);

  // --- dry-run: zero writes, no backup
  const planned = upgradeConfig({ configPath, dryRun: true, now: new Date('2026-01-01T00:00:00Z') });
  assert.equal(planned.changed, true);
  assert.equal(planned.dryRun, true);
  assert.equal(planned.fromVersion, 0);
  assert.equal(planned.toVersion, 1);
  assert.equal(planned.backup, null);
  assert.ok(planned.addedKeys.length > 0);
  assert.deepEqual(fs.readFileSync(configPath), legacyRaw, 'upgrade dry-run must not modify the config');
  assert.equal(listConfigBackups({ configPath }).length, 0, 'upgrade dry-run must not create backups');

  // --- real upgrade: backs up exact old bytes, adds only missing defaults + version
  const upgraded = upgradeConfig({ configPath, now: new Date('2026-01-01T00:00:01Z') });
  assert.equal(upgraded.changed, true);
  assert.equal(upgraded.dryRun, false);
  assert.equal(upgraded.fromVersion, 0);
  assert.equal(upgraded.toVersion, 1);
  assert.ok(upgraded.backup);
  assert.equal(upgraded.backup.metadata.kind, 'wbx-config-backup');
  assert.equal(upgraded.backup.metadata.label, 'pre-upgrade');
  assert.equal(upgraded.backup.metadata.sha256, sha256(legacyRaw));
  assert.deepEqual(fs.readFileSync(path.join(upgraded.backup.backupDir, 'config.json')), legacyRaw);
  const upgradedConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(upgradedConfig.version, 1);
  assert.equal(upgradedConfig.extensionPoint.note, '旧配置-中文-保留');
  assert.deepEqual(upgradedConfig.historyNote, ['历史记录-保留']);
  assert.equal(listConfigBackups({ configPath }).length, 1);

  // --- second upgrade is a no-op
  const again = upgradeConfig({ configPath, now: new Date('2026-01-01T00:00:01Z') });
  assert.equal(again.changed, false);
  assert.equal(again.backup, null);
  assert.equal(again.fromVersion, 1);
  assert.equal(listConfigBackups({ configPath }).length, 1);

  // --- a newer config version is refused before any write
  const newerPath = path.join(root, 'future.config.json');
  const newerRaw = Buffer.from(`${JSON.stringify({ ...upgradedConfig, version: 99 }, null, 2)}\n`, 'utf8');
  fs.writeFileSync(newerPath, newerRaw);
  assert.throws(() => upgradeConfig({ configPath: newerPath }), codeIs('CONFIG_VERSION_NEWER'));
  assert.deepEqual(fs.readFileSync(newerPath), newerRaw);

  // --- user edits config afterwards; snapshot current version
  const edited = { ...upgradedConfig, userEdits: '用户改动-中文' };
  const editedRaw = Buffer.from(`${JSON.stringify(edited, null, 2)}\n`, 'utf8');
  fs.writeFileSync(configPath, editedRaw);
  const snapshot = backupConfig({ configPath, label: 'v13-snapshot', now: new Date('2026-01-01T00:00:02Z') });
  assert.equal(snapshot.metadata.label, 'v13-snapshot');
  assert.equal(listConfigBackups({ configPath }).length, 2);

  // restoring identical bytes is a no-op (no force needed, no new backup)
  const noOpRestore = restoreConfig({ configPath, ref: snapshot.id });
  assert.equal(noOpRestore.changed, false);
  assert.equal(noOpRestore.overwritten, false);
  assert.deepEqual(fs.readFileSync(configPath), editedRaw);
  assert.equal(listConfigBackups({ configPath }).length, 2);

  // the user edits the config again; the snapshot now differs from the active config
  const editedAgain = { ...edited, userEdits: '第二版用户改动-中文' };
  const editedAgainRaw = Buffer.from(`${JSON.stringify(editedAgain, null, 2)}\n`, 'utf8');
  fs.writeFileSync(configPath, editedAgainRaw);

  // --- restore over a differing active config needs force, and a refusal writes nothing
  assert.throws(
    () => restoreConfig({ configPath, ref: snapshot.id }),
    codeIs('CONFIG_EXISTS')
  );
  assert.deepEqual(fs.readFileSync(configPath), editedAgainRaw, 'refused restore must not touch the config');
  assert.equal(listConfigBackups({ configPath }).length, 2, 'refused restore must not create a backup');

  const restoredUser = restoreConfig({
    configPath, ref: snapshot.id, force: true, now: new Date('2026-01-01T00:00:03Z')
  });
  assert.equal(restoredUser.changed, true);
  assert.equal(restoredUser.overwritten, true);
  assert.equal(restoredUser.restoredFrom, snapshot.id);
  assert.equal(restoredUser.preRestoreBackup.metadata.label, 'pre-restore');
  assert.deepEqual(
    fs.readFileSync(path.join(restoredUser.preRestoreBackup.backupDir, 'config.json')),
    editedAgainRaw
  );
  const restoredRaw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(restoredRaw.userEdits, '用户改动-中文');
  assert.equal(JSON.stringify(restoredRaw), JSON.stringify(edited));
  assert.equal(listConfigBackups({ configPath }).length, 3);

  // --- roll back to the pre-upgrade config bytes (v0/unversioned)
  assert.throws(
    () => restoreConfig({ configPath, ref: upgraded.backup.id }),
    codeIs('CONFIG_EXISTS')
  );
  const rolledBack = restoreConfig({
    configPath, ref: upgraded.backup.id, force: true, now: new Date('2026-01-01T00:00:04Z')
  });
  assert.equal(rolledBack.changed, true);
  assert.equal(rolledBack.restoredFrom, upgraded.backup.id);
  assert.deepEqual(fs.readFileSync(configPath), legacyRaw, 'rollback must restore the exact legacy config bytes');
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).version, undefined);
  assert.equal(listConfigBackups({ configPath }).length, 4);

  // --- re-upgrade after rollback preserves the old config's extension data
  const reUpgraded = upgradeConfig({ configPath, now: new Date('2026-01-01T00:00:05Z') });
  assert.equal(reUpgraded.changed, true);
  const reUpgradedConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(reUpgradedConfig.version, 1);
  assert.equal(reUpgradedConfig.extensionPoint.note, '旧配置-中文-保留');
  assert.deepEqual(reUpgradedConfig.historyNote, ['历史记录-保留']);
  assert.equal(listConfigBackups({ configPath }).length, 5);

  // Legacy Skill files and history marker untouched (only the config file changed).
  const after = snapshotFiles([historyFile, skillPath, backupPath]);
  assert.deepEqual([...after.keys()], [...userSnapshot.keys()].filter((file) => file !== configPath));
  assertFilesUnchanged(after, 'config lifecycle');
});

// ---------------------------------------------------------------------------
// 4. SQLite history survives backup/restore and version switches
// ---------------------------------------------------------------------------

test(`${EVIDENCE}: SQLite backup/restore keeps accepted history and requires force before replacing the live database`, async (t) => {
  const fixture = createFixture(t, { prefix: 'wbx-v13-sqlite-', overrides: { executors: { demo: demoExecutor() } } });
  const { root, workspace, configPath, runtime } = fixture;
  const dataDir = path.join(root, 'data');
  const dbFile = databasePathFor(dataDir);

  // task A: accepted history
  const first = await runTaskToAccepted(runtime.service, workspace, 'V13 history task A', 'v13-sqlite-a');
  const firstEvents = runtime.service.listEvents(first.id).events.map((event) => event.id);
  const firstAttemptId = first.currentAttempt.id;
  await runtime.close({ drain: false, timeoutMs: 1000 });

  assert.equal(fs.existsSync(dbFile), true, 'SQLite database must exist in the temp data dir');
  assert.equal(verifyDatabaseFile(dbFile).ok, true);

  // --- backup dry-run: no dirs, no files
  const dryBackup = backupDatabase({ dataDir, dryRun: true, now: new Date('2026-01-01T00:00:00Z') });
  assert.equal(dryBackup.dryRun, true);
  assert.equal(fs.existsSync(dryBackup.backupDir), false, 'backup dry-run must not create the backup directory');
  assert.deepEqual(listDatabaseBackups({ dataDir }), []);

  // --- real backup: consistent snapshot + checksum + integrity
  const backup = backupDatabase({ dataDir, label: 'v13-history-a', now: new Date('2026-01-01T00:00:01Z') });
  assert.equal(backup.metadata.kind, 'wbx-sqlite-backup');
  assert.equal(backup.metadata.label, 'v13-history-a');
  assert.equal(backup.metadata.integrity, 'ok');
  assert.equal(backup.metadata.sha256, sha256(fs.readFileSync(backup.databaseFile)));
  assert.equal(verifyDatabaseFile(backup.databaseFile).ok, true);
  assert.equal(listDatabaseBackups({ dataDir }).length, 1);
  assert.equal(listDatabaseBackups({ dataDir })[0].id, backup.id);

  // --- restart: accepted history is still intact
  const reopened = openRuntime(t, { configPath, startScheduler: true });
  const afterRestart = reopened.service.getTaskView(first.id);
  assert.equal(afterRestart.state, 'accepted');
  assert.equal(afterRestart.currentAttempt.id, firstAttemptId);
  assert.deepEqual(reopened.service.listEvents(first.id).events.map((event) => event.id), firstEvents);
  assert.equal(reopened.service.listAttempts(first.id).length, 1);

  // second accepted task after the snapshot: must disappear after restore
  const second = await runTaskToAccepted(reopened.service, workspace, 'V13 history task B', 'v13-sqlite-b');
  await reopened.close({ drain: false, timeoutMs: 1000 });

  const hashBeforeRestore = sha256(fs.readFileSync(dbFile));

  // --- restore dry-run: reports the change, touches nothing
  const dryRestore = restoreDatabase({
    dataDir, ref: backup.id, dryRun: true, now: new Date('2026-01-01T00:00:02Z')
  });
  assert.equal(dryRestore.dryRun, true);
  assert.equal(dryRestore.changed, true);
  assert.equal(dryRestore.overwritten, true);
  assert.equal(dryRestore.wouldBackupCurrent, true);
  assert.equal(sha256(fs.readFileSync(dbFile)), hashBeforeRestore, 'restore dry-run must not replace the database');
  assert.equal(listDatabaseBackups({ dataDir }).length, 1, 'restore dry-run must not create a pre-restore backup');

  // --- restore without force is refused before writing
  assert.throws(
    () => restoreDatabase({ dataDir, ref: backup.id }),
    codeIs('RESTORE_CONFIRMATION_REQUIRED')
  );
  assert.equal(sha256(fs.readFileSync(dbFile)), hashBeforeRestore, 'refused restore must not touch the database');
  assert.equal(listDatabaseBackups({ dataDir }).length, 1);

  // --- forced restore: pre-restore backup keeps task B, live db equals snapshot
  const restored = restoreDatabase({
    dataDir, ref: backup.id, force: true, now: new Date('2026-01-01T00:00:03Z')
  });
  assert.equal(restored.changed, true);
  assert.equal(restored.overwritten, true);
  assert.equal(restored.restoredFrom, backup.id);
  assert.equal(restored.preRestoreBackup.metadata.label, 'pre-restore');
  assert.equal(verifyDatabaseFile(dbFile).ok, true);
  assert.equal(sha256(fs.readFileSync(dbFile)), backup.metadata.sha256, 'restored db bytes must match the snapshot');
  assert.equal(listDatabaseBackups({ dataDir }).length, 2);

  const preDb = new DatabaseSync(restored.preRestoreBackup.databaseFile, { readOnly: true });
  try {
    assert.ok(preDb.prepare('SELECT id FROM tasks WHERE id = ?').get(second.id), 'pre-restore backup must retain the newer task');
    assert.ok(preDb.prepare('SELECT id FROM tasks WHERE id = ?').get(first.id), 'pre-restore backup must retain the old task');
  } finally {
    preDb.close();
  }

  const liveDb = new DatabaseSync(dbFile, { readOnly: true });
  try {
    assert.ok(liveDb.prepare('SELECT id FROM tasks WHERE id = ?').get(first.id), 'snapshot must contain task A');
    assert.equal(liveDb.prepare('SELECT id FROM tasks WHERE id = ?').get(second.id), undefined, 'snapshot must not contain task B');
  } finally {
    liveDb.close();
  }

  // --- reopening after restore: task A history preserved, task B gone, no replay
  const reopenedAfterRestore = openRuntime(t, { configPath, startScheduler: true });
  const survived = reopenedAfterRestore.service.getTaskView(first.id);
  assert.equal(survived.state, 'accepted');
  assert.equal(survived.currentAttempt.id, firstAttemptId);
  assert.deepEqual(reopenedAfterRestore.service.listEvents(first.id).events.map((event) => event.id), firstEvents);
  assert.equal(reopenedAfterRestore.service.listAttempts(first.id).length, 1);
  assert.equal(reopenedAfterRestore.service.listTasks({ limit: 100 }).tasks.some((task) => task.id === second.id), false);
  await sleep(300);
  assert.equal(reopenedAfterRestore.service.listAttempts(first.id).length, 1, 'restored task must not be re-executed');
  await reopenedAfterRestore.close({ drain: false, timeoutMs: 1000 });
});

// ---------------------------------------------------------------------------
// 5. Upgrade / restart / rollback never replays an old task or an interrupted attempt
// ---------------------------------------------------------------------------

test(`${EVIDENCE}: upgrade, restart, stop-confirmation and rollback never replay an interrupted attempt`, async (t) => {
  const fixture = createFixture(t, {
    prefix: 'wbx-v13-replay-',
    overrides: { maxConcurrent: 1, executors: { demo: demoExecutor({ delayMs: 5000 }) } }
  });
  const { root, workspace, configPath, runtime } = fixture;
  const dataDir = path.join(root, 'data');
  const historyFile = path.join(dataDir, 'history.marker');
  fs.writeFileSync(historyFile, '历史任务-中文-保留\n', 'utf8');
  const { skillPath, backupPath } = seedLegacySkill(root);

  const contract = contractFor(workspace, { title: 'V13 replay guard', checks: [passingCheck()] });
  const created = runtime.service.createTask(contract, { operationId: 'v13-replay-create', actor: 'qa' });
  const running = await waitForState(runtime.service, created.id, 'running', { timeoutMs: 8000 });
  const attemptId = running.currentAttempt.id;
  const attemptNumber = running.currentAttempt.number;
  const deadlineAt = running.deadlineAt;
  const eventsBefore = runtime.service.listEvents(created.id).events.map((event) => event.id);
  await runtime.close({ drain: false, timeoutMs: 1000 });

  // --- turn the fixture config into the legacy unversioned shape, then upgrade it
  const rawV1 = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const legacyConfig = { ...rawV1, extensionPoint: { note: '旧配置-中文-保留' } };
  delete legacyConfig.version;
  fs.writeFileSync(configPath, `${JSON.stringify(legacyConfig, null, 2)}\n`, 'utf8');
  const upgraded = upgradeConfig({ configPath, now: new Date('2026-01-01T00:00:00Z') });
  assert.equal(upgraded.changed, true);
  assert.equal(upgraded.fromVersion, 0);
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).extensionPoint.note, '旧配置-中文-保留');

  // --- restart after upgrade: the interrupted attempt becomes unknown, with no replay
  const recoveredRuntime = openRuntime(t, { configPath, startScheduler: true });
  const recovered = await waitForState(recoveredRuntime.service, created.id, 'unknown', { timeoutMs: 8000 });
  assert.equal(recovered.currentAttempt.id, attemptId);
  assert.equal(recovered.currentAttempt.number, attemptNumber);
  assert.equal(recovered.deadlineAt, deadlineAt);
  assert.equal(recovered.stopConfirmed, false);
  const eventsAfterRecovery = recoveredRuntime.service.listEvents(created.id).events.map((event) => event.id);
  assert.deepEqual(eventsAfterRecovery.slice(0, eventsBefore.length), eventsBefore, 'recovery must only append events');
  await sleep(300);
  assert.equal(recoveredRuntime.service.getTaskView(created.id).currentAttempt.id, attemptId, 'recovery must not re-dispatch');
  assert.equal(recoveredRuntime.service.listAttempts(created.id).length, 1);

  // --- explicit stop evidence is required before the task closes
  const confirmed = await recoveredRuntime.service.confirmStop(created.id, {
    attemptId,
    stopEvidence: {
      confirmed: true,
      source: 'local_terminal',
      at: new Date().toISOString(),
      taskId: created.id,
      attemptId
    },
    actor: 'qa'
  });
  assert.equal(confirmed.state, 'failed');
  assert.equal(confirmed.stopConfirmed, true);
  assert.equal(confirmed.currentAttempt.state, 'failed');
  assert.equal(confirmed.currentAttempt.error.code, 'OUTCOME_UNKNOWN');
  const eventIdsAfterStop = recoveredRuntime.service.listEvents(created.id).events.map((event) => event.id);
  await recoveredRuntime.close({ drain: false, timeoutMs: 1000 });

  // --- snapshot config + database, then roll back both
  const configSnapshot = backupConfig({ configPath, label: 'v13-before-rollback', now: new Date('2026-01-01T00:00:01Z') });
  const dbSnapshot = backupDatabase({ dataDir, label: 'v13-before-rollback', now: new Date('2026-01-01T00:00:01Z') });
  assert.equal(configSnapshot.metadata.kind, 'wbx-config-backup');
  assert.equal(dbSnapshot.metadata.integrity, 'ok');

  restoreConfig({ configPath, ref: upgraded.backup.id, force: true, now: new Date('2026-01-01T00:00:02Z') });
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).version, undefined, 'config rollback returns to the pre-upgrade bytes');
  const restoredDb = restoreDatabase({
    dataDir, ref: dbSnapshot.id, force: true, now: new Date('2026-01-01T00:00:03Z')
  });
  assert.equal(restoredDb.changed, true);
  assert.equal(restoredDb.overwritten, true);
  assert.equal(restoredDb.preRestoreBackup.metadata.label, 'pre-restore');

  // --- restart after rollback: failed/stopped task stays failed, no replay
  const rollbackRuntime = openRuntime(t, { configPath, startScheduler: true });
  const afterRollback = rollbackRuntime.service.getTaskView(created.id);
  assert.equal(afterRollback.state, 'failed');
  assert.equal(afterRollback.stopConfirmed, true);
  assert.equal(afterRollback.currentAttempt.id, attemptId);
  assert.equal(afterRollback.currentAttempt.error.code, 'OUTCOME_UNKNOWN');
  const eventsAfterRollback = rollbackRuntime.service.listEvents(created.id).events.map((event) => event.id);
  assert.deepEqual(eventsAfterRollback.slice(0, eventIdsAfterStop.length), eventIdsAfterStop);
  await sleep(300);
  assert.equal(rollbackRuntime.service.getTaskView(created.id).state, 'failed', 'rollback restart must not replay the old task');
  assert.equal(rollbackRuntime.service.listAttempts(created.id).length, 1);
  await rollbackRuntime.close({ drain: false, timeoutMs: 1000 });

  // --- upgrade again and restart: still no replay, history intact
  const reUpgraded = upgradeConfig({ configPath, now: new Date('2026-01-01T00:00:04Z') });
  assert.equal(reUpgraded.changed, true);
  assert.equal(reUpgraded.fromVersion, 0);
  const finalRuntime = openRuntime(t, { configPath, startScheduler: true });
  const finalView = finalRuntime.service.getTaskView(created.id);
  assert.equal(finalView.state, 'failed');
  assert.equal(finalView.currentAttempt.id, attemptId);
  const finalEvents = finalRuntime.service.listEvents(created.id).events.map((event) => event.id);
  assert.deepEqual(finalEvents.slice(0, eventsAfterRollback.length), eventsAfterRollback);
  await sleep(300);
  assert.equal(finalRuntime.service.getTaskView(created.id).state, 'failed', 're-upgrade restart must not replay the old task');
  assert.equal(finalRuntime.service.listAttempts(created.id).length, 1);
  await finalRuntime.close({ drain: false, timeoutMs: 1000 });

  assert.equal(listConfigBackups({ configPath }).length, 4, 'pre-upgrade, snapshot, pre-restore, second pre-upgrade');
  assertFilesUnchanged(snapshotFiles([historyFile, skillPath, backupPath]), 'upgrade/restart/rollback');
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).extensionPoint.note, '旧配置-中文-保留');
});

// ---------------------------------------------------------------------------
// 6. MCP JSON / Codex config merge: idempotent, backed up, unmanaged entries kept
// ---------------------------------------------------------------------------

test(`${EVIDENCE}: MCP JSON and Codex config merges are idempotent, backed up, and never overwrite unmanaged entries`, async (t) => {
  const root = makeTempRoot(t, 'wbx-v13-mcp-');
  const repoConfigPath = path.join(root, 'wbx.config.json');
  const entry = defaultMcpEntry({ configPath: repoConfigPath, entryPath: path.join(REPO_ROOT, 'bin', 'wbx.mjs') });
  assert.equal(entry.command, path.resolve(process.execPath));
  assert.deepEqual(entry.args.slice(1), ['mcp', '--config', repoConfigPath]);

  // ---------- JSON client (e.g. Claude/Cursor style mcp.json)
  const jsonDir = path.join(root, 'json-client');
  const jsonPath = path.join(jsonDir, 'mcp.json');
  fs.mkdirSync(jsonDir, { recursive: true });
  const jsonOriginal = `${JSON.stringify({
    theme: '深色',
    mcpServers: { 'user-server': { command: 'user-tool', args: ['保留', '参数'] } },
    notes: ['原有配置']
  }, null, 2)}\n`;
  fs.writeFileSync(jsonPath, jsonOriginal, 'utf8');
  const jsonTree = snapshotTree(jsonDir);

  const jsonDry = configureJsonMcp({ targetPath: jsonPath, entry, dryRun: true, now: new Date('2026-01-01T00:00:00Z') });
  assert.equal(jsonDry.status, 'planned');
  assert.equal(jsonDry.changed, true);
  assert.equal(jsonDry.dryRun, true);
  assert.deepEqual(jsonDry.backup, { planned: true });
  assert.equal(fs.readFileSync(jsonPath, 'utf8'), jsonOriginal, 'MCP dry-run must not write');
  assert.deepEqual(snapshotTree(jsonDir), jsonTree, 'MCP dry-run must not create backups or other files');

  const jsonApplied = configureJsonMcp({ targetPath: jsonPath, entry, now: new Date('2026-01-01T00:00:01Z') });
  assert.equal(jsonApplied.status, 'updated');
  assert.equal(jsonApplied.changed, true);
  assert.ok(jsonApplied.backup, 'an existing MCP config must be backed up before change');
  assert.equal(jsonApplied.backup.metadata.kind, 'wbx-mcp-config-backup');
  assert.equal(jsonApplied.backup.metadata.client, 'json');
  assert.equal(jsonApplied.backup.files[0].fileName, 'mcp.json');
  assert.equal(fs.readFileSync(path.join(jsonApplied.backup.backupDir, 'mcp.json'), 'utf8'), jsonOriginal);
  const jsonParsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.deepEqual(jsonParsed.mcpServers['user-server'], { command: 'user-tool', args: ['保留', '参数'] });
  assert.equal(jsonParsed.theme, '深色');
  assert.deepEqual(jsonParsed.notes, ['原有配置']);
  assert.deepEqual(jsonParsed.mcpServers['workbuddy-executor-next'], entry);

  const jsonBytes = fs.readFileSync(jsonPath);
  const jsonAgain = configureJsonMcp({ targetPath: jsonPath, entry, now: new Date('2026-01-01T00:00:02Z') });
  assert.equal(jsonAgain.status, 'unchanged');
  assert.equal(jsonAgain.changed, false);
  assert.equal(jsonAgain.backup, null);
  assert.deepEqual(fs.readFileSync(jsonPath), jsonBytes, 'second merge must be byte-identical');

  const conflictingEntry = { ...entry, args: [...entry.args, '--conflict'] };
  assert.throws(
    () => configureJsonMcp({ targetPath: jsonPath, entry: conflictingEntry }),
    codeIs('MCP_ENTRY_EXISTS')
  );
  assert.deepEqual(fs.readFileSync(jsonPath), jsonBytes, 'conflicting entry must not be overwritten without force');
  const jsonForced = configureJsonMcp({
    targetPath: jsonPath, entry: conflictingEntry, force: true, now: new Date('2026-01-01T00:00:03Z')
  });
  assert.equal(jsonForced.status, 'updated');
  const jsonForcedParsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.deepEqual(jsonForcedParsed.mcpServers['workbuddy-executor-next'], conflictingEntry);
  assert.deepEqual(jsonForcedParsed.mcpServers['user-server'], { command: 'user-tool', args: ['保留', '参数'] });

  // invalid JSON is never overwritten
  const invalidPath = path.join(root, 'invalid.json');
  const invalidText = '{ "mcpServers": { 未托管: }\n';
  fs.writeFileSync(invalidPath, invalidText, 'utf8');
  assert.throws(() => configureJsonMcp({ targetPath: invalidPath, entry }), codeIs('MCP_CONFIG_INVALID'));
  assert.equal(fs.readFileSync(invalidPath, 'utf8'), invalidText);

  // ---------- Codex CLI config.toml
  const codexDir = path.join(root, 'codex');
  const codexPath = path.join(codexDir, 'config.toml');
  fs.mkdirSync(codexDir, { recursive: true });
  const codexOriginal = '# 用户配置-中文\nmodel = "保留模型"\n\n[mcp_servers.other]\ncommand = "other-tool"\nargs = []\n';
  fs.writeFileSync(codexPath, codexOriginal, 'utf8');
  const codexArgs = [path.resolve(path.join(REPO_ROOT, 'bin', 'wbx.mjs')), 'mcp', '--config', repoConfigPath];
  const codexTree = snapshotTree(codexDir);

  const codexDry = configureCodexMcp({ targetPath: codexPath, args: codexArgs, dryRun: true, now: new Date('2026-01-01T00:00:00Z') });
  assert.equal(codexDry.status, 'planned');
  assert.equal(codexDry.dryRun, true);
  assert.deepEqual(codexDry.backup, { planned: true });
  assert.ok(codexDry.content.includes(CODEX_START) && codexDry.content.includes(CODEX_END));
  assert.equal(fs.readFileSync(codexPath, 'utf8'), codexOriginal, 'Codex dry-run must not write');
  assert.deepEqual(snapshotTree(codexDir), codexTree);

  const codexApplied = configureCodexMcp({ targetPath: codexPath, args: codexArgs, now: new Date('2026-01-01T00:00:01Z') });
  assert.equal(codexApplied.status, 'updated');
  assert.ok(codexApplied.backup);
  assert.equal(codexApplied.backup.metadata.kind, 'wbx-mcp-config-backup');
  assert.equal(codexApplied.backup.metadata.client, 'codex');
  assert.equal(fs.readFileSync(path.join(codexApplied.backup.backupDir, 'config.toml'), 'utf8'), codexOriginal);
  const codexText = fs.readFileSync(codexPath, 'utf8');
  assert.ok(codexText.includes('# 用户配置-中文'));
  assert.ok(codexText.includes('model = "保留模型"'));
  assert.ok(codexText.includes('[mcp_servers.other]'));
  assert.equal(codexText.split(CODEX_START).length - 1, 1, 'exactly one managed block');
  assert.equal(codexText.split(CODEX_END).length - 1, 1);
  assert.ok(codexText.includes('[mcp_servers.workbuddy-executor-next]'));
  const otherTable = codexText.slice(codexText.indexOf('[mcp_servers.other]'));
  assert.ok(otherTable.includes('command = "other-tool"'));

  const codexAgain = configureCodexMcp({ targetPath: codexPath, args: codexArgs, now: new Date('2026-01-01T00:00:02Z') });
  assert.equal(codexAgain.status, 'unchanged');
  assert.equal(codexAgain.changed, false);
  assert.equal(codexAgain.backup, null);
  assert.equal(fs.readFileSync(codexPath, 'utf8'), codexText, 'second Codex merge must be byte-identical');

  // update only the marked managed block when args change
  const codexUpdated = configureCodexMcp({
    targetPath: codexPath, args: [...codexArgs, '--new'], now: new Date('2026-01-01T00:00:03Z')
  });
  assert.equal(codexUpdated.status, 'updated');
  const codexText2 = fs.readFileSync(codexPath, 'utf8');
  assert.equal(codexText2.split(CODEX_START).length - 1, 1, 'args update must not duplicate the managed block');
  assert.ok(codexText2.includes('"--new"'));
  assert.ok(codexText2.includes('# 用户配置-中文'));
  assert.ok(codexText2.includes('[mcp_servers.other]'));
  assert.equal(codexText2.includes('model = "保留模型"'), true);

  // unmanaged table with the managed server name is refused, file unchanged
  const unmanagedCodexPath = path.join(root, 'codex-unmanaged.toml');
  const unmanagedCodex = '[mcp_servers.workbuddy-executor-next]\ncommand = "user-managed"\nargs = []\n';
  fs.writeFileSync(unmanagedCodexPath, unmanagedCodex, 'utf8');
  assert.throws(
    () => configureCodexMcp({ targetPath: unmanagedCodexPath, args: codexArgs }),
    codeIs('MCP_ENTRY_EXISTS')
  );
  assert.equal(fs.readFileSync(unmanagedCodexPath, 'utf8'), unmanagedCodex, 'unmanaged Codex table must not be overwritten');

  // multiple managed blocks are corruption and are refused
  const multiCodexPath = path.join(root, 'codex-multi.toml');
  const block = `${CODEX_START}\n[mcp_servers.workbuddy-executor-next]\ncommand = "x"\nargs = []\n${CODEX_END}\n`;
  fs.writeFileSync(multiCodexPath, `${block}${block}`, 'utf8');
  assert.throws(
    () => configureCodexMcp({ targetPath: multiCodexPath, args: codexArgs }),
    codeIs('MCP_CONFIG_INVALID')
  );
});

// ---------------------------------------------------------------------------
// 7. Release staging manifest: version switch, idempotent, never overwrites output
// ---------------------------------------------------------------------------

test(`${EVIDENCE}: release staging honors the package version, is idempotent, and never overwrites foreign output`, async (t) => {
  const root = makeTempRoot(t, 'wbx-v13-release-');
  const source = path.join(root, 'package-root');
  fs.mkdirSync(path.join(source, 'src'), { recursive: true });
  fs.mkdirSync(path.join(source, 'skills', 'wbx-gateway'), { recursive: true });
  const writePackage = (version) => fs.writeFileSync(
    path.join(source, 'package.json'),
    `${JSON.stringify({ name: 'wbx-v13-release-fixture', version }, null, 2)}\n`,
    'utf8'
  );
  writePackage('1.2.3');
  fs.writeFileSync(path.join(source, 'src', 'index.mjs'), 'export const release = "v1";\n', 'utf8');
  fs.writeFileSync(path.join(source, 'skills', 'wbx-gateway', 'SKILL.md'), '# 打包内 Skill-中文\n', 'utf8');
  const include = ['package.json', 'src', 'skills'];

  const outDir = path.join(root, 'release-1.2.3');

  // dry-run: full plan, zero writes
  const planned = createReleaseManifest({ root: source, outDir, include, dryRun: true });
  assert.equal(planned.status, 'planned');
  assert.equal(planned.changed, true);
  assert.equal(planned.dryRun, true);
  assert.equal(planned.manifest.version, '1.2.3');
  assert.equal(planned.manifest.name, 'wbx-v13-release-fixture');
  assert.ok(planned.manifest.files.some((item) => item.path === 'skills/wbx-gateway/SKILL.md'));
  assert.equal(fs.existsSync(outDir), false, 'release dry-run must not create the staging directory');

  const staged = createReleaseManifest({ root: source, outDir, include });
  assert.equal(staged.status, 'staged');
  assert.equal(staged.changed, true);
  assert.equal(staged.manifest.version, '1.2.3');
  assert.equal(fs.existsSync(staged.manifestPath), true);
  assert.equal(path.basename(staged.manifestPath), MANIFEST_FILE);
  assert.equal(path.basename(staged.checksumPath), CHECKSUM_FILE);
  assert.equal(staged.fileCount, staged.manifest.files.length);
  assert.equal(staged.manifest.files.some((item) => item.path === MANIFEST_FILE), false, 'manifest must not include itself');
  const verified = verifyReleaseDirectory(outDir);
  assert.equal(verified.ok, true, `verify errors: ${verified.errors.join('; ')}`);
  assert.equal(verified.checkedFiles, staged.fileCount);
  const manifestOnDisk = JSON.parse(fs.readFileSync(staged.manifestPath, 'utf8'));
  assert.equal(manifestOnDisk.version, '1.2.3');
  assert.equal(
    manifestOnDisk.files.find((item) => item.path === 'package.json').sha256,
    sha256(fs.readFileSync(path.join(source, 'package.json')))
  );

  // repeated staging with identical inputs is a no-op
  const again = createReleaseManifest({ root: source, outDir, include });
  assert.equal(again.status, 'unchanged');
  assert.equal(again.changed, false);

  // version switch: new package version stages to a fresh dir; the old dir is untouched
  const oldTree = snapshotTree(outDir);
  writePackage('1.3.0');
  fs.writeFileSync(path.join(source, 'src', 'index.mjs'), 'export const release = "v2";\n', 'utf8');
  const nextOut = path.join(root, 'release-1.3.0');
  const nextStaged = createReleaseManifest({ root: source, outDir: nextOut, include });
  assert.equal(nextStaged.status, 'staged');
  assert.equal(nextStaged.manifest.version, '1.3.0');
  assert.equal(verifyReleaseDirectory(nextOut).ok, true);
  assert.deepEqual(snapshotTree(outDir), oldTree, 'old staged release must stay unchanged');
  assert.equal(JSON.parse(fs.readFileSync(staged.manifestPath, 'utf8')).version, '1.2.3');

  // staging the new version into the old non-empty dir is refused (no overwrite)
  assert.throws(
    () => createReleaseManifest({ root: source, outDir, include }),
    codeIs('OUTPUT_NOT_EMPTY')
  );
  assert.deepEqual(snapshotTree(outDir), oldTree, 'refused staging must not touch the old release dir');

  // foreign/unmanaged file in the output directory is never overwritten
  const foreignOut = path.join(root, 'release-foreign');
  fs.mkdirSync(foreignOut, { recursive: true });
  const foreignNote = path.join(foreignOut, 'operator-note.txt');
  fs.writeFileSync(foreignNote, '未托管文件-请勿覆盖\n', 'utf8');
  assert.throws(
    () => createReleaseManifest({ root: source, outDir: foreignOut, include }),
    codeIs('OUTPUT_NOT_EMPTY')
  );
  assert.equal(fs.readFileSync(foreignNote, 'utf8'), '未托管文件-请勿覆盖\n');
  assert.deepEqual(listFiles(foreignOut), ['operator-note.txt'], 'refused staging must not add files to a foreign output dir');
});

// ---------------------------------------------------------------------------
// 8. Product Skill install / upgrade / backup / restore / uninstall lifecycle
// ---------------------------------------------------------------------------

test(`${EVIDENCE}: Skill install/upgrade/uninstall/restore preserves unmanaged files and restores from an explicit backup`, async (t) => {
  const root = makeTempRoot(t, 'wbx-v13-skill-');
  const sourceDir = path.join(root, 'package-skill');
  fs.mkdirSync(path.join(sourceDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'SKILL.md'), '# wbx-gateway skill v2 - 中文\n\npackaged skill body\n', 'utf8');
  fs.writeFileSync(path.join(sourceDir, 'scripts', 'helpers.py'), 'print("打包脚本-中文")\n', 'utf8');

  // "existing old Skill" = an installed legacy Skill directory + backup of the legacy Skill
  const targetDir = path.join(root, 'installed-skills', 'wbx-gateway');
  const backupDir = path.join(root, 'skill-backups');
  fs.mkdirSync(targetDir, { recursive: true });
  const legacySkillPath = path.join(targetDir, 'SKILL.md');
  const legacyNotesPath = path.join(targetDir, 'legacy-notes.md');
  const legacyBackupPath = path.join(root, 'user-skill-backups', 'SKILL.md.old');
  fs.mkdirSync(path.dirname(legacyBackupPath), { recursive: true });
  fs.writeFileSync(legacySkillPath, '# legacy skill - 旧版技能\n旧内容保留\n', 'utf8');
  fs.writeFileSync(legacyNotesPath, '旧版技能备注-保留\n', 'utf8');
  fs.writeFileSync(legacyBackupPath, '# legacy skill backup - 旧备份\n', 'utf8');
  const legacySnapshot = snapshotFiles([legacySkillPath, legacyNotesPath, legacyBackupPath]);

  // --- dry-run: detects the unmanaged conflict, writes nothing, no backup dir
  const planned = installSkills({
    sourceDir, targetDir, backupDir, dryRun: true, now: new Date('2026-01-01T00:00:00Z')
  });
  assert.equal(planned.dryRun, true);
  assert.equal(planned.ok, false);
  assert.equal(planned.status, 'conflict');
  assert.ok(planned.conflicts.some((conflict) => conflict.path === 'SKILL.md' && conflict.reason === 'unmanaged-file'));
  assert.equal(fs.existsSync(backupDir), false, 'skill dry-run must not create the backup directory');
  assert.equal(fs.existsSync(path.join(targetDir, MANIFEST_FILENAME)), false, 'skill dry-run must not write a manifest');
  assertFilesUnchanged(legacySnapshot, 'skill install dry-run');

  // --- without force: the unmanaged legacy SKILL.md is never overwritten
  assert.throws(
    () => installSkills({ sourceDir, targetDir, backupDir, now: new Date('2026-01-01T00:00:00Z') }),
    codeIs('INSTALL_CONFLICT')
  );
  assert.equal(fs.readFileSync(legacySkillPath, 'utf8'), '# legacy skill - 旧版技能\n旧内容保留\n');
  assert.equal(fs.existsSync(path.join(targetDir, MANIFEST_FILENAME)), false);
  assert.equal(fs.existsSync(backupDir), false);

  // --- force upgrade: full backup first, then managed files + manifest are written
  const installed = installSkills({
    sourceDir, targetDir, backupDir, force: true, now: new Date('2026-01-01T00:00:01Z')
  });
  assert.equal(installed.ok, true);
  assert.equal(installed.status, 'installed');
  assert.equal(installed.operation, 'install');
  assert.equal(installed.changed, true);
  assert.ok(installed.files.replaced.includes('SKILL.md'));
  assert.ok(installed.files.created.includes('scripts/helpers.py'));
  assert.ok(installed.backup, 'force replacement must create a backup record');
  assert.equal(installed.backup.operation, 'install');
  assert.equal(fs.readFileSync(path.join(targetDir, 'SKILL.md'), 'utf8'), '# wbx-gateway skill v2 - 中文\n\npackaged skill body\n');
  assert.equal(fs.existsSync(path.join(targetDir, MANIFEST_FILENAME)), true);
  assert.equal(fs.readFileSync(legacyNotesPath, 'utf8'), '旧版技能备注-保留\n', 'unmanaged legacy notes must survive the force install');
  assert.equal(treeContainsText(backupDir, '旧版技能'), true, 'install backup must retain the legacy Skill bytes');
  assert.equal(fs.readFileSync(legacyBackupPath, 'utf8'), '# legacy skill backup - 旧备份\n');

  // --- repeated install is idempotent (byte-identical tree, no extra backups)
  const targetTree = snapshotTree(targetDir);
  const backupTree = snapshotTree(backupDir);
  const repeated = installSkills({ sourceDir, targetDir, backupDir, now: new Date('2026-01-01T00:00:01Z') });
  assert.equal(repeated.status, 'unchanged');
  assert.equal(repeated.changed, false);
  assert.deepEqual(snapshotTree(targetDir), targetTree, 'repeated skill install must not rewrite managed files');
  assert.deepEqual(snapshotTree(backupDir), backupTree, 'repeated skill install must not create backups');

  // --- unmanaged file added by the user after install is never overwritten or deleted
  const userNotePath = path.join(targetDir, 'notes.txt');
  fs.writeFileSync(userNotePath, '未托管备注-安装后新增\n', 'utf8');
  const withNote = installSkills({ sourceDir, targetDir, backupDir });
  assert.equal(withNote.status, 'unchanged');
  assert.equal(fs.readFileSync(userNotePath, 'utf8'), '未托管备注-安装后新增\n');

  // --- uninstall dry-run: planned only, nothing removed
  const beforeUninstallTree = snapshotTree(targetDir);
  const uninstallDry = uninstallSkills({ targetDir, backupDir, dryRun: true });
  assert.equal(uninstallDry.dryRun, true);
  assert.equal(uninstallDry.ok, true);
  assert.equal(uninstallDry.status, 'planned');
  assert.deepEqual(snapshotTree(targetDir), beforeUninstallTree, 'uninstall dry-run must not delete anything');

  // --- real uninstall: only managed files + manifest are removed
  const uninstalled = uninstallSkills({
    targetDir, backupDir, now: new Date('2026-01-01T00:00:02Z')
  });
  assert.equal(uninstalled.status, 'uninstalled');
  assert.equal(uninstalled.ok, true);
  assert.ok(uninstalled.files.deleted.includes('SKILL.md'));
  assert.ok(uninstalled.files.deleted.includes('scripts/helpers.py'));
  assert.equal(uninstalled.backup.operation, 'uninstall');
  assert.equal(fs.existsSync(path.join(targetDir, 'SKILL.md')), false);
  assert.equal(fs.existsSync(path.join(targetDir, 'scripts', 'helpers.py')), false);
  assert.equal(fs.existsSync(path.join(targetDir, MANIFEST_FILENAME)), false);
  assert.equal(fs.readFileSync(userNotePath, 'utf8'), '未托管备注-安装后新增\n', 'unmanaged user note must survive uninstall');
  assert.equal(fs.readFileSync(legacyNotesPath, 'utf8'), '旧版技能备注-保留\n', 'legacy unmanaged notes must survive uninstall');

  // --- restore dry-run: planned only
  const afterUninstallTree = snapshotTree(targetDir);
  const restoreDry = restoreSkills({
    targetDir, backupDir, backupId: uninstalled.backup.id, dryRun: true
  });
  assert.equal(restoreDry.dryRun, true);
  assert.equal(restoreDry.ok, true);
  assert.deepEqual(snapshotTree(targetDir), afterUninstallTree, 'restore dry-run must not modify the target');

  // --- real restore from the explicit uninstall backup
  const restored = restoreSkills({ targetDir, backupDir, backupId: uninstalled.backup.id });
  assert.equal(restored.status, 'restored');
  assert.equal(restored.ok, true);
  assert.equal(restored.backupId, uninstalled.backup.id);
  assert.equal(restored.operation, 'uninstall');
  assert.ok(restored.files.restored.includes('SKILL.md'));
  assert.ok(restored.files.restored.includes('scripts/helpers.py'));
  assert.equal(fs.readFileSync(path.join(targetDir, 'SKILL.md'), 'utf8'), '# wbx-gateway skill v2 - 中文\n\npackaged skill body\n');
  assert.equal(fs.existsSync(path.join(targetDir, MANIFEST_FILENAME)), true, 'uninstall backup restore brings the manifest back');
  assert.equal(fs.readFileSync(userNotePath, 'utf8'), '未托管备注-安装后新增\n', 'unmanaged user note must survive restore');
  assert.equal(fs.readFileSync(legacyNotesPath, 'utf8'), '旧版技能备注-保留\n');

  // legacy backup file outside the managed target was never touched
  assert.equal(fs.readFileSync(legacyBackupPath, 'utf8'), '# legacy skill backup - 旧备份\n');
});
