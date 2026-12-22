import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CODEX_END,
  CODEX_START,
  DEFAULT_PACKAGE_ENTRY,
  configureCodexMcp,
  configureJsonMcp,
  createDshMcpBundle,
  defaultMcpEntry,
  resolveClientConfigPath
} from '../scripts/mcp/config-core.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'mcp', 'configure.mjs');
const ENTRY = path.join(ROOT, 'bin', 'wbx.mjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-installer-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function backupDirs(root) {
  const dir = path.join(root, '.wbx-backups', 'mcp');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function makeEntry(configPath, command = process.execPath) {
  return defaultMcpEntry({ nodePath: command, entryPath: ENTRY, configPath });
}

test('JSON MCP merge preserves unrelated data and formatting, backs up, is idempotent, and needs force for conflicts', (t) => {
  const root = tempDir(t);
  const targetPath = path.join(root, 'mcp.json');
  const gatewayConfig = path.join(root, 'wbx.config.json');
  const entry = makeEntry(gatewayConfig);
  const originalObject = {
    theme: 'dark',
    mcpServers: {
      other: { command: 'other-mcp', args: ['serve'], env: { KEEP: 'yes' } }
    }
  };
  const original = `\uFEFF${JSON.stringify(originalObject, null, 2).replace(/\n/g, '\r\n')}\r\n`;
  fs.writeFileSync(targetPath, original);

  const first = configureJsonMcp({
    targetPath,
    rootKey: 'mcpServers',
    serverName: 'workbuddy-executor-next',
    entry,
    client: 'cursor',
    now: new Date('2026-06-01T00:00:00.000Z')
  });
  assert.equal(first.status, 'updated');
  assert.equal(first.changed, true);
  assert.equal(first.backup.metadata.kind, 'wbx-mcp-config-backup');
  assert.equal(first.backup.metadata.files[0].sha256.length, 64);
  assert.equal(fs.readFileSync(path.join(first.backup.backupDir, 'mcp.json'), 'utf8'), original);
  const updatedText = fs.readFileSync(targetPath, 'utf8');
  assert.equal(updatedText.charCodeAt(0), 0xFEFF);
  assert.ok(updatedText.includes('\r\n'));
  assert.equal(updatedText.replace(/\r\n/g, '').includes('\n'), false);
  assert.equal(updatedText.endsWith('\r\n'), true);
  const updated = JSON.parse(updatedText.replace(/^\uFEFF/, ''));
  assert.equal(updated.theme, 'dark');
  assert.deepEqual(updated.mcpServers.other, originalObject.mcpServers.other);
  assert.deepEqual(updated.mcpServers['workbuddy-executor-next'], entry);
  assert.equal(backupDirs(root).length, 1);

  const repeated = configureJsonMcp({ targetPath, entry });
  assert.equal(repeated.status, 'unchanged');
  assert.equal(repeated.changed, false);
  assert.equal(repeated.backup, null);
  assert.equal(fs.readFileSync(targetPath, 'utf8'), updatedText);
  assert.equal(backupDirs(root).length, 1);

  const conflictingEntry = { command: entry.command, args: [...entry.args, '--extra'] };
  assert.throws(
    () => configureJsonMcp({ targetPath, entry: conflictingEntry }),
    (error) => error.code === 'MCP_ENTRY_EXISTS'
  );
  assert.equal(fs.readFileSync(targetPath, 'utf8'), updatedText);
  assert.equal(backupDirs(root).length, 1);

  const dry = configureJsonMcp({ targetPath, serverName: 'dry-run-fixture', entry, dryRun: true });
  assert.equal(dry.status, 'planned');
  assert.equal(dry.changed, true);
  assert.equal(fs.readFileSync(targetPath, 'utf8'), updatedText);
  assert.equal(backupDirs(root).length, 1);

  const forced = configureJsonMcp({
    targetPath,
    entry: conflictingEntry,
    force: true,
    now: new Date('2026-06-02T00:00:00.000Z')
  });
  assert.equal(forced.status, 'updated');
  assert.equal(forced.backup.id.length > 0, true);
  const afterForce = JSON.parse(fs.readFileSync(targetPath, 'utf8').replace(/^\uFEFF/, ''));
  assert.deepEqual(afterForce.mcpServers['workbuddy-executor-next'], conflictingEntry);
  assert.deepEqual(afterForce.mcpServers.other, originalObject.mcpServers.other);
  assert.equal(fs.readFileSync(path.join(forced.backup.backupDir, 'mcp.json'), 'utf8'), updatedText);
  assert.equal(backupDirs(root).length, 2);

  const fresh = path.join(root, 'nested', 'fresh.json');
  const dryFresh = configureJsonMcp({ targetPath: fresh, entry, dryRun: true });
  assert.equal(dryFresh.status, 'planned');
  assert.equal(fs.existsSync(fresh), false);
  assert.equal(fs.existsSync(path.dirname(fresh)), false);
  const created = configureJsonMcp({ targetPath: fresh, entry, rootKey: 'servers' });
  assert.equal(created.status, 'updated');
  assert.equal(created.backup, null);
  assert.deepEqual(JSON.parse(fs.readFileSync(fresh, 'utf8')), { servers: { 'workbuddy-executor-next': entry } });
  if (process.platform !== 'win32') assert.equal(fs.statSync(fresh).mode & 0o777, 0o600);
});

test('JSON MCP refuses malformed or non-object targets without side effects', (t) => {
  const root = tempDir(t);
  const entry = makeEntry(path.join(root, 'wbx.config.json'));
  const malformed = path.join(root, 'malformed.json');
  fs.writeFileSync(malformed, '{ "mcpServers": { ');
  assert.throws(
    () => configureJsonMcp({ targetPath: malformed, entry, force: true }),
    (error) => error.code === 'MCP_CONFIG_INVALID'
  );
  assert.equal(fs.readFileSync(malformed, 'utf8'), '{ "mcpServers": { ');
  assert.equal(backupDirs(root).length, 0);

  const arrayFile = path.join(root, 'array.json');
  fs.writeFileSync(arrayFile, '[]\n');
  assert.throws(
    () => configureJsonMcp({ targetPath: arrayFile, entry }),
    (error) => error.code === 'MCP_CONFIG_INVALID'
  );
  assert.equal(fs.readFileSync(arrayFile, 'utf8'), '[]\n');

  const wrongServers = path.join(root, 'wrong-servers.json');
  fs.writeFileSync(wrongServers, '{"mcpServers":[]}\n');
  assert.throws(
    () => configureJsonMcp({ targetPath: wrongServers, entry }),
    (error) => error.code === 'MCP_CONFIG_INVALID'
  );
  assert.equal(fs.readFileSync(wrongServers, 'utf8'), '{"mcpServers":[]}\n');

  const badServerName = path.join(root, 'bad-name.json');
  assert.throws(
    () => configureJsonMcp({ targetPath: badServerName, entry, serverName: 'bad name!' }),
    (error) => error.code === 'INVALID_SERVER_NAME'
  );
  assert.equal(fs.existsSync(badServerName), false);
});

test('Codex MCP helper owns one marked block, preserves surrounding TOML, backs up, and refuses unmanaged collisions', (t) => {
  const root = tempDir(t);
  const targetPath = path.join(root, 'codex', 'config.toml');
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const original = `model = "gpt-test"\r\n\r\n[mcp_servers.other]\r\ncommand = "other-mcp"\r\nargs = ["serve"]\r\n`;
  fs.writeFileSync(targetPath, original);
  const gatewayConfig = path.join(root, 'wbx.config.json');
  const command = process.execPath;
  const args = makeEntry(gatewayConfig).args;

  const first = configureCodexMcp({
    targetPath,
    serverName: 'workbuddy-executor-next',
    command,
    args,
    now: new Date('2026-06-03T00:00:00.000Z')
  });
  assert.equal(first.status, 'updated');
  assert.equal(first.client, 'codex');
  assert.equal(first.backup.metadata.client, 'codex');
  assert.equal(fs.readFileSync(path.join(first.backup.backupDir, 'config.toml'), 'utf8'), original);
  const text = fs.readFileSync(targetPath, 'utf8');
  assert.ok(text.startsWith('model = "gpt-test"\r\n\r\n[mcp_servers.other]\r\n'));
  assert.equal(text.split(CODEX_START).length - 1, 1);
  assert.equal(text.split(CODEX_END).length - 1, 1);
  assert.ok(text.includes('[mcp_servers.workbuddy-executor-next]'));
  assert.ok(text.includes(`command = ${JSON.stringify(path.resolve(command))}`));
  assert.ok(!text.replace(/\r\n/g, '').includes('\n'));

  const repeated = configureCodexMcp({ targetPath, serverName: 'workbuddy-executor-next', command, args });
  assert.equal(repeated.status, 'unchanged');
  assert.equal(repeated.changed, false);
  assert.equal(fs.readFileSync(targetPath, 'utf8'), text);
  assert.equal(backupDirs(path.dirname(targetPath)).length, 1);

  const changedArgs = [...args, '--changed'];
  const changed = configureCodexMcp({
    targetPath,
    serverName: 'workbuddy-executor-next',
    command,
    args: changedArgs,
    now: new Date('2026-06-04T00:00:00.000Z')
  });
  assert.equal(changed.status, 'updated');
  const changedText = fs.readFileSync(targetPath, 'utf8');
  assert.equal(changedText.split(CODEX_START).length - 1, 1);
  assert.ok(changedText.includes('--changed'));
  assert.ok(changedText.startsWith('model = "gpt-test"\r\n\r\n[mcp_servers.other]\r\n'));
  assert.equal(fs.readFileSync(path.join(changed.backup.backupDir, 'config.toml'), 'utf8'), text);

  const unmanaged = path.join(root, 'unmanaged.toml');
  const unmanagedText = 'model = "x"\n\n[mcp_servers."workbuddy-executor-next"]\ncommand = "manual"\n';
  fs.writeFileSync(unmanaged, unmanagedText);
  assert.throws(
    () => configureCodexMcp({ targetPath: unmanaged, serverName: 'workbuddy-executor-next', command, args }),
    (error) => error.code === 'MCP_ENTRY_EXISTS'
  );
  assert.equal(fs.readFileSync(unmanaged, 'utf8'), unmanagedText);

  const fresh = path.join(root, 'fresh', 'config.toml');
  const planned = configureCodexMcp({ targetPath: fresh, serverName: 'workbuddy-executor-next', command, args, dryRun: true });
  assert.equal(planned.status, 'planned');
  assert.equal(fs.existsSync(fresh), false);
  assert.ok(planned.content.includes(CODEX_START));
});

test('DSH MCP bundle generation is installable, conflict-safe, idempotent, and dry-run leaves no files', (t) => {
  const root = tempDir(t);
  const outDir = path.join(root, 'wbx-gateway-dsh-mcp');
  const command = process.execPath;
  const args = makeEntry(path.join(root, 'wbx.config.json')).args;

  const planned = createDshMcpBundle({ outDir, serverName: 'wbx-gateway', command, args, dryRun: true });
  assert.equal(planned.status, 'planned');
  assert.deepEqual(planned.files.map((file) => path.basename(file)).sort(), ['cordis.patch.yml', 'package.json']);
  assert.equal(fs.existsSync(outDir), false);

  const first = createDshMcpBundle({ outDir, serverName: 'wbx-gateway', command, args, now: new Date('2026-06-05T00:00:00.000Z') });
  assert.equal(first.status, 'updated');
  assert.equal(first.client, 'dsh');
  const pkg = JSON.parse(fs.readFileSync(path.join(outDir, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'wbx-gateway-dsh-mcp');
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, 'module');
  assert.deepEqual(pkg.dsh, { bundle: { patch: './cordis.patch.yml' } });
  const patch = fs.readFileSync(path.join(outDir, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /^- insert:/);
  assert.match(patch, /id: wbx-gateway-mcp/);
  assert.match(patch, /name: '@deepseek-ai\/dsh-mcp-client'/);
  assert.match(patch, /serverName: "wbx-gateway"/);
  assert.match(patch, /transport: stdio/);
  assert.match(patch, new RegExp(`command: ${JSON.stringify(path.resolve(command)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.ok(patch.includes(`          - ${JSON.stringify(ENTRY)}`));
  assert.equal(first.backup, null);

  const repeated = createDshMcpBundle({ outDir, serverName: 'wbx-gateway', command, args });
  assert.equal(repeated.status, 'unchanged');
  assert.equal(repeated.changed, false);
  assert.equal(fs.readFileSync(path.join(outDir, 'cordis.patch.yml'), 'utf8'), patch);

  fs.writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify({ ...pkg, description: 'foreign edit' }, null, 2)}\n`);
  assert.throws(
    () => createDshMcpBundle({ outDir, serverName: 'wbx-gateway', command, args }),
    (error) => error.code === 'DSH_BUNDLE_EXISTS'
  );

  const replaced = createDshMcpBundle({
    outDir,
    serverName: 'wbx-gateway',
    command,
    args,
    force: true,
    now: new Date('2026-06-06T00:00:00.000Z')
  });
  assert.equal(replaced.status, 'updated');
  assert.ok(replaced.backup);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outDir, 'package.json'), 'utf8')), pkg);

  assert.throws(
    () => createDshMcpBundle({ outDir: path.join(root, 'invalid'), serverName: 'this-name-is-definitely-longer-than-32-characters', command, args }),
    (error) => error.code === 'INVALID_SERVER_NAME'
  );
});

test('client config paths and VS Code stdio entries are platform-aware and use the package bin by default', () => {
  assert.equal(DEFAULT_PACKAGE_ENTRY, ENTRY);
  const home = path.join(os.tmpdir(), 'wbx-mcp-home-fixture');
  const cwd = path.join(home, 'project');
  assert.equal(resolveClientConfigPath({ client: 'cursor', home }), path.join(home, '.cursor', 'mcp.json'));
  assert.equal(resolveClientConfigPath({ client: 'vscode', home, cwd }), path.join(cwd, '.vscode', 'mcp.json'));
  assert.equal(resolveClientConfigPath({ client: 'codex', home, env: { CODEX_HOME: '/custom/codex-home' } }), path.join('/custom/codex-home', 'config.toml'));
  assert.equal(resolveClientConfigPath({ client: 'codex', home }), path.join(home, '.codex', 'config.toml'));

  const windowsClaude = resolveClientConfigPath({
    client: 'claude',
    platform: 'win32',
    home: 'C:\\Users\\fixture',
    env: { APPDATA: 'C:\\Users\\fixture\\AppData\\Roaming' }
  });
  assert.equal(windowsClaude, path.win32.join('C:\\Users\\fixture\\AppData\\Roaming', 'Claude', 'claude_desktop_config.json'));

  const macClaude = resolveClientConfigPath({
    client: 'claude',
    platform: 'darwin',
    home: '/Users/fixture',
    env: {}
  });
  assert.equal(macClaude, path.posix.join('/Users/fixture/Library/Application Support', 'Claude', 'claude_desktop_config.json'));

  const linuxClaude = resolveClientConfigPath({
    client: 'claude',
    platform: 'linux',
    home: '/home/fixture',
    env: { XDG_CONFIG_HOME: '/home/fixture/.xdg' }
  });
  assert.equal(linuxClaude, path.posix.join('/home/fixture/.xdg', 'Claude', 'claude_desktop_config.json'));
  assert.equal(resolveClientConfigPath({ client: 'dsh', home }), null);
  assert.equal(resolveClientConfigPath({ client: 'json', home }), null);

  const generic = defaultMcpEntry({ nodePath: process.execPath, entryPath: ENTRY, configPath: '/tmp/wbx config.json' });
  assert.equal(generic.command, path.resolve(process.execPath));
  assert.deepEqual(generic.args.slice(0, 2), [ENTRY, 'mcp']);
  assert.equal(generic.type, undefined);
  const vscode = defaultMcpEntry({ nodePath: process.execPath, entryPath: ENTRY, configPath: '/tmp/wbx config.json', client: 'vscode' });
  assert.equal(vscode.type, 'stdio');
  assert.deepEqual(vscode.args, generic.args);
  assert.throws(
    () => defaultMcpEntry({ nodePath: process.execPath, entryPath: ENTRY }),
    (error) => error.code === 'CONFIG_REQUIRED'
  );
});

test('configure CLI edits an explicit JSON target only, emits JSON, and preserves other servers on repeat', (t) => {
  const root = tempDir(t);
  const configPath = path.join(root, 'gateway.json');
  fs.writeFileSync(configPath, '{"version":1}\n');
  const targetPath = path.join(root, 'client.json');
  fs.writeFileSync(targetPath, `${JSON.stringify({ mcpServers: { keep: { command: 'keep', args: [] } }, extra: 1 }, null, 2)}\n`);
  const args = [
    CLI,
    '--client', 'json',
    '--client-config', targetPath,
    '--gateway-config', configPath,
    '--node', process.execPath,
    '--entry', ENTRY,
    '--json'
  ];

  const first = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  const firstResult = JSON.parse(first.stdout);
  assert.equal(firstResult.status, 'updated');
  assert.equal(firstResult.changed, true);
  assert.equal(firstResult.client, 'json');
  assert.ok(firstResult.backup.backupDir.startsWith(root));
  const updated = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
  assert.equal(updated.extra, 1);
  assert.deepEqual(updated.mcpServers.keep, { command: 'keep', args: [] });
  assert.equal(updated.mcpServers['workbuddy-executor-next'].command, path.resolve(process.execPath));
  assert.deepEqual(updated.mcpServers['workbuddy-executor-next'].args, [ENTRY, 'mcp', '--config', configPath]);

  const second = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' });
  assert.equal(second.status, 0, second.stderr);
  const secondResult = JSON.parse(second.stdout);
  assert.equal(secondResult.status, 'unchanged');
  assert.equal(secondResult.backup, null);

  const cliConflict = spawnSync(process.execPath, [
    CLI, '--client', 'json', '--client-config', targetPath, '--gateway-config', configPath,
    '--node', process.execPath, '--entry', ENTRY, '--server-name', 'workbuddy-executor-next', '--json'
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, WBX_TEST_NOOP: '1' }
  });
  // Same command and entry remain idempotent; now prove a different entry reports a structured conflict.
  assert.equal(cliConflict.status, 0, cliConflict.stderr);
  assert.equal(JSON.parse(cliConflict.stdout).status, 'unchanged');

  const otherEntry = path.join(ROOT, 'test', 'installer-mcp.test.mjs');
  const differing = spawnSync(process.execPath, [
    CLI, '--client', 'json', '--client-config', targetPath, '--gateway-config', configPath,
    '--node', process.execPath, '--entry', otherEntry, '--json'
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(differing.status, 1);
  const error = JSON.parse(differing.stdout);
  assert.equal(error.ok, false);
  assert.equal(error.code, 'MCP_ENTRY_EXISTS');
});
