import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildInstallPlan,
  checkGatewayHealth,
  controlService,
  installService,
  resolveServiceLayout,
  statusService,
  uninstallService
} from '../scripts/install/service-core.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(ROOT, 'bin', 'wbx.mjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-installer-service-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeRunner() {
  const calls = [];
  const runner = async (command, args, options) => {
    calls.push({ command, args, options });
    return { command, args, code: 0, stdout: '', stderr: '' };
  };
  runner.calls = calls;
  return runner;
}

function writeConfig(root) {
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dataDir, 'token'), 'fixture-token-not-a-real-secret', { mode: 0o600 });
  const configPath = path.join(root, 'wbx.config.json');
  const config = {
    version: 1,
    server: { host: '127.0.0.1', port: 18765 },
    dataDir,
    workspaceRoots: ['.'],
    auth: { tokenFile: 'token' },
    executors: {}
  };
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return { configPath, dataDir, tokenPath: path.join(dataDir, 'token'), config };
}

function winEnv(root) {
  return {
    ...process.env,
    USERPROFILE: path.join(root, 'home'),
    HOME: path.join(root, 'home'),
    APPDATA: path.join(root, 'appdata'),
    USERNAME: 'wbx-test-user',
    USERDOMAIN: 'WBX-NO-REAL-DOMAIN'
  };
}

test('install plans render platform-native registrations without executing managers', () => {
  const config = { server: { host: '127.0.0.1', port: 18765 } };
  const common = {
    config,
    nodePath: '/opt/node/bin/node',
    entryPath: '/opt/wbx/bin/wbx.mjs',
    dataDir: '/opt/wbx/data'
  };

  const linuxLayout = resolveServiceLayout({
    platform: 'linux',
    env: { HOME: '/home/wbxtest' },
    configPath: '/home/wbxtest/wbx.config.json'
  });
  const linux = buildInstallPlan({
    platform: 'linux',
    layout: linuxLayout,
    configPath: '/home/wbxtest/wbx.config.json',
    ...common
  });
  assert.match(linux.files[0].path, /[\\/]systemd[\\/]user[\\/]wbx-gateway\.service$/);
  assert.match(linux.files[0].content, /ExecStart=.*"serve" "--config"/);
  assert.match(linux.files[0].content, /WantedBy=default\.target/);
  assert.deepEqual(linux.serviceCommands.map((item) => item.args), [
    ['--user', 'daemon-reload'],
    ['--user', 'enable', '--now', 'wbx-gateway.service']
  ]);
  assert.ok(linux.posixPermissions.some((item) => item.path === '/home/wbxtest/wbx.config.json' && item.mode === 0o600));

  const macLayout = resolveServiceLayout({
    platform: 'darwin',
    env: { HOME: '/Users/wbxtest' },
    configPath: '/Users/wbxtest/wbx.config.json'
  });
  const mac = buildInstallPlan({
    platform: 'darwin',
    layout: macLayout,
    configPath: '/Users/wbxtest/wbx.config.json',
    uid: 501,
    ...common
  });
  assert.match(mac.files[0].path, /[\\/]Library[\\/]LaunchAgents[\\/]com\.wbx\.gateway\.plist$/);
  assert.match(mac.files[0].content, /<key>Label<\/key>\s*<string>com\.wbx\.gateway<\/string>/);
  assert.match(mac.files[0].content, /<string>serve<\/string>/);
  assert.deepEqual(mac.serviceCommands, [
    { step: 'service-register-start', command: 'launchctl', args: ['bootstrap', 'gui/501', macLayout.serviceFile], allowFailure: false }
  ]);

  const winEnvFixture = {
    ...process.env,
    USERPROFILE: 'C:\\Users\\wbxtest',
    APPDATA: 'C:\\Users\\wbxtest\\AppData\\Roaming',
    USERNAME: 'wbxtest',
    USERDOMAIN: 'WBXTEST'
  };
  const winLayout = resolveServiceLayout({
    platform: 'win32',
    env: winEnvFixture,
    configPath: 'C:\\Users\\wbxtest\\wbx.config.json'
  });
  const win = buildInstallPlan({
    platform: 'win32',
    layout: winLayout,
    configPath: 'C:\\Users\\wbxtest\\wbx.config.json',
    ...common,
    dataDir: 'C:\\Users\\wbxtest\\wbx-data',
    tokenFile: 'C:\\Users\\wbxtest\\wbx-data\\token',
    env: winEnvFixture
  });
  assert.match(win.files[0].path, /[\\/]wbx-gateway\.cmd$/);
  assert.match(win.files[0].content, /serve --config/);
  assert.equal(win.serviceCommands[0].command, 'schtasks.exe');
  assert.ok(win.serviceCommands[0].args.includes('ONLOGON'));
  assert.ok(win.permissionCommands.some((item) => item.command === 'icacls.exe' && item.args.includes('WBXTEST\\wbxtest:F')));
});

test('Windows user service install/status/uninstall use only fake manager calls in a temp profile', { skip: process.platform !== 'win32' }, async (t) => {
  const root = tempDir(t);
  const env = winEnv(root);
  const fixture = writeConfig(root);
  const runner = fakeRunner();

  const planned = await installService({
    platform: 'win32',
    env,
    configPath: fixture.configPath,
    nodePath: process.execPath,
    entryPath: ENTRY,
    dryRun: true,
    runner
  });
  assert.equal(planned.status, 'planned');
  assert.equal(planned.changed, false);
  assert.equal(runner.calls.length, 0);
  assert.ok(planned.commands.some((item) => item.command === 'schtasks.exe'));
  assert.ok(planned.commands.some((item) => item.command === 'icacls.exe'));
  assert.equal(fs.existsSync(planned.layout.serviceFile), false);
  assert.equal(fs.existsSync(planned.layout.markerPath), false);

  const configBefore = fs.readFileSync(fixture.configPath);
  const tokenBefore = fs.readFileSync(fixture.tokenPath);
  fs.mkdirSync(planned.layout.logDir, { recursive: true });
  fs.writeFileSync(path.join(planned.layout.logDir, 'unrelated.log'), 'keep me');

  const installed = await installService({
    platform: 'win32',
    env,
    configPath: fixture.configPath,
    nodePath: process.execPath,
    entryPath: ENTRY,
    runner,
    now: new Date('2026-01-02T03:04:05.000Z')
  });
  assert.equal(installed.status, 'installed');
  assert.equal(installed.changed, true);
  assert.equal(runner.calls.length, installed.commands.length);
  assert.ok(runner.calls.every((call) => call.command === 'icacls.exe' || call.command === 'schtasks.exe'));
  assert.ok(runner.calls.some((call) => call.command === 'icacls.exe' && call.args.includes(fixture.configPath)));
  assert.ok(runner.calls.some((call) => call.command === 'icacls.exe' && call.args.includes(fixture.tokenPath)));
  assert.match(fs.readFileSync(installed.layout.serviceFile, 'utf8'), /serve --config/);
  const marker = JSON.parse(fs.readFileSync(installed.layout.markerPath, 'utf8'));
  assert.equal(marker.kind, 'wbx-gateway-service');
  assert.equal(marker.configPath, fixture.configPath);
  assert.equal(marker.platform, 'win32');
  assert.deepEqual(fs.readFileSync(fixture.configPath), configBefore);
  assert.deepEqual(fs.readFileSync(fixture.tokenPath), tokenBefore);

  const callsBeforeRepeat = runner.calls.length;
  const repeated = await installService({
    platform: 'win32',
    env,
    configPath: fixture.configPath,
    nodePath: process.execPath,
    entryPath: ENTRY,
    runner
  });
  assert.equal(repeated.status, 'already-installed');
  assert.equal(repeated.changed, false);
  assert.equal(runner.calls.length, callsBeforeRepeat);

  const status = await statusService({
    platform: 'win32',
    env,
    layout: installed.layout,
    runner,
    healthCheck: async () => ({ ok: true, status: 200, url: 'http://127.0.0.1:18765/health', body: { ok: true } }),
    configPath: fixture.configPath
  });
  assert.equal(status.installed, true);
  assert.equal(status.registered, true);
  assert.equal(status.healthy, true);

  const stopped = await controlService({ action: 'stop', platform: 'win32', env, runner });
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.changed, true);
  assert.ok(runner.calls.some((call) => call.command === 'schtasks.exe' && call.args.includes('/End')));

  await assert.rejects(
    uninstallService({ platform: 'win32', env, runner }),
    (error) => error.code === 'UNINSTALL_CONFIRMATION_REQUIRED'
  );
  assert.equal(fs.existsSync(installed.layout.serviceFile), true);
  assert.equal(fs.existsSync(installed.layout.markerPath), true);

  const removed = await uninstallService({ platform: 'win32', env, runner, force: true });
  assert.equal(removed.status, 'uninstalled');
  assert.equal(fs.existsSync(installed.layout.serviceFile), false);
  assert.equal(fs.existsSync(installed.layout.markerPath), false);
  assert.deepEqual(fs.readFileSync(fixture.configPath), configBefore);
  assert.deepEqual(fs.readFileSync(fixture.tokenPath), tokenBefore);
  assert.equal(fs.readFileSync(path.join(installed.layout.logDir, 'unrelated.log'), 'utf8'), 'keep me');

  await assert.rejects(
    controlService({ action: 'start', platform: 'win32', env, runner }),
    (error) => error.code === 'SERVICE_NOT_INSTALLED'
  );

  const cli = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'install', 'service-cli.mjs'), 'install', '--config', fixture.configPath, '--dry-run', '--json'], {
    cwd: ROOT,
    env,
    encoding: 'utf8'
  });
  assert.equal(cli.status, 0, cli.stderr);
  const cliResult = JSON.parse(cli.stdout);
  assert.equal(cliResult.status, 'planned');
  assert.equal(cliResult.dryRun, true);
  assert.ok(cliResult.layout.markerPath.startsWith(path.join(root, 'appdata')));
  assert.equal(fs.existsSync(cliResult.layout.markerPath), false);
});

test('install refuses an unowned registration file and preserves all owned config on force reinstall', { skip: process.platform !== 'win32' }, async (t) => {
  const root = tempDir(t);
  const env = winEnv(root);
  const fixture = writeConfig(root);
  const layout = resolveServiceLayout({ platform: 'win32', env, configPath: fixture.configPath });
  fs.mkdirSync(layout.stateDir, { recursive: true });
  fs.writeFileSync(layout.serviceFile, 'foreign launcher\r\n');

  await assert.rejects(
    installService({ platform: 'win32', env, configPath: fixture.configPath, nodePath: process.execPath, entryPath: ENTRY, runner: fakeRunner(), force: true }),
    (error) => error.code === 'SERVICE_FILE_EXISTS'
  );
  assert.equal(fs.readFileSync(layout.serviceFile, 'utf8'), 'foreign launcher\r\n');
  assert.equal(fs.existsSync(layout.markerPath), false);

  fs.rmSync(layout.serviceFile);
  const runner = fakeRunner();
  const first = await installService({ platform: 'win32', env, configPath: fixture.configPath, nodePath: process.execPath, entryPath: ENTRY, runner, now: new Date('2026-02-01T00:00:00.000Z') });
  const configBefore = fs.readFileSync(fixture.configPath);
  const markerBefore = JSON.parse(fs.readFileSync(layout.markerPath, 'utf8'));
  assert.equal(first.status, 'installed');

  const second = await installService({ platform: 'win32', env, configPath: fixture.configPath, nodePath: process.execPath, entryPath: ENTRY, runner, force: true, now: new Date('2026-02-02T00:00:00.000Z') });
  assert.equal(second.status, 'reinstalled');
  assert.ok(second.commands.some((item) => item.command === 'schtasks.exe' && item.args.includes('/Delete')));
  assert.deepEqual(fs.readFileSync(fixture.configPath), configBefore);
  assert.equal(JSON.parse(fs.readFileSync(layout.markerPath, 'utf8')).installedAt, '2026-02-02T00:00:00.000Z');
  assert.notEqual(markerBefore.installedAt, '2026-02-02T00:00:00.000Z');
});

test('health check hits loopback /health and reports HTTP or body failures', async () => {
  const requests = [];
  const okFetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  const healthy = await checkGatewayHealth({ host: '0.0.0.0', port: 18765, fetchImpl: okFetch });
  assert.equal(healthy.ok, true);
  assert.equal(healthy.status, 200);
  assert.equal(healthy.url, 'http://127.0.0.1:18765/health');
  assert.equal(requests[0].options.method, 'GET');

  const unhealthyBody = await checkGatewayHealth({
    host: '::1',
    port: 19000,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: false }) })
  });
  assert.equal(unhealthyBody.ok, false);
  assert.equal(unhealthyBody.url, 'http://[::1]:19000/health');

  const httpFailure = await checkGatewayHealth({
    host: '127.0.0.1',
    port: 18765,
    fetchImpl: async () => ({ ok: false, status: 503, text: async () => 'down' })
  });
  assert.equal(httpFailure.ok, false);
  assert.equal(httpFailure.status, 503);

  const networkFailure = await checkGatewayHealth({
    host: '127.0.0.1',
    port: 18765,
    fetchImpl: async () => { throw new Error('connection refused fixture'); }
  });
  assert.equal(networkFailure.ok, false);
  assert.match(networkFailure.error, /connection refused fixture/);
});
