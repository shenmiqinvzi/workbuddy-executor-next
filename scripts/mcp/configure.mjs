#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { WbxError } from '../../src/util.mjs';
import {
  DEFAULT_PACKAGE_ENTRY,
  DEFAULT_SERVER_NAME,
  configureCodexMcp,
  configureJsonMcp,
  createDshMcpBundle,
  defaultMcpEntry,
  resolveClientConfigPath
} from './config-core.mjs';

const CLIENTS = ['json', 'vscode', 'cursor', 'claude', 'codex', 'dsh'];

function usage() {
  return `Usage: node scripts/mcp/configure.mjs --client <client> --gateway-config <path> [options]

Clients:
  json     Generic JSON file using mcpServers (requires --client-config)
  vscode   VS Code .vscode/mcp.json (servers + type: stdio)
  cursor   Cursor mcp.json (mcpServers)
  claude   Claude Desktop config (mcpServers, platform default path)
  codex    Codex CLI config.toml (one marked [mcp_servers.<name>] block)
  dsh      DeepSeek Harness plugin bundle with cordis.patch.yml (--plugin-dir)

Options:
  --client-config <path>   Target JSON/TOML file; defaults exist for vscode/cursor/claude/codex
  --plugin-dir <dir>       dsh: output bundle dir (default ./wbx-gateway-dsh-mcp)
  --gateway-config <path>  Gateway config (default $WBX_CONFIG or ./wbx.config.json)
  --server-name <name>     MCP server namespace (default ${DEFAULT_SERVER_NAME}; dsh max 32 chars)
  --node <path>            Node executable (default current node)
  --entry <path>           Gateway entry (default packaged bin/wbx.mjs)
  --root-key <key>         json only: mcpServers or servers (default mcpServers)
  --force                  Replace a conflicting server entry or generated bundle files
  --dry-run                Print the plan without writing backups/configs
  --backup-root <dir>      Override backup root (.wbx-backups/mcp next to target by default)
  --json                   Machine-readable result

The helper never rewrites unrelated JSON keys, Codex TOML content, or DSH files.
JSONC comments are not parsed; strict JSON targets only.
`;
}

function output(result, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  process.stdout.write(`status: ${result.status}\n`);
  process.stdout.write(`client: ${result.client}\n`);
  process.stdout.write(`target: ${result.targetPath}\n`);
  process.stdout.write(`server: ${result.serverName}\n`);
  if (result.rootKey) process.stdout.write(`root key: ${result.rootKey}\n`);
  if (result.dryRun) process.stdout.write('dry-run: no files or backups changed\n');
  if (result.backup?.id) process.stdout.write(`backup: ${result.backup.backupDir}\n`);
  else if (result.backup?.planned) process.stdout.write('backup: would be created before writing\n');
  if (result.entry) process.stdout.write(`entry: ${JSON.stringify(result.entry)}\n`);
  if (result.files) {
    for (const file of result.files) process.stdout.write(`file: ${file}\n`);
  }
  if (!result.dryRun && result.backup?.backupDir) process.stdout.write('restore: copy the backed-up original over the target if needed\n');
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      client: { type: 'string' },
      'client-config': { type: 'string' },
      'plugin-dir': { type: 'string' },
      'gateway-config': { type: 'string' },
      'server-name': { type: 'string', default: DEFAULT_SERVER_NAME },
      node: { type: 'string' },
      entry: { type: 'string' },
      'root-key': { type: 'string' },
      force: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      'backup-root': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    },
    strict: true,
    allowPositionals: false
  });
  if (values.help) {
    process.stdout.write(usage());
    return;
  }
  const client = values.client;
  if (!client || !CLIENTS.includes(client)) throw new WbxError('CLIENT_REQUIRED', `--client must be one of: ${CLIENTS.join(', ')}`, { status: 400 });
  const gatewayConfig = path.resolve(values['gateway-config'] || process.env.WBX_CONFIG || 'wbx.config.json');
  if (!fs.existsSync(gatewayConfig)) throw new WbxError('CONFIG_NOT_FOUND', `Gateway config not found: ${gatewayConfig}`, { status: 404 });
  const nodePath = path.resolve(values.node || process.execPath);
  const entryPath = path.resolve(values.entry || DEFAULT_PACKAGE_ENTRY);
  if (!fs.existsSync(entryPath)) throw new WbxError('ENTRY_NOT_FOUND', `Gateway entry not found: ${entryPath}`, { status: 404 });

  if (client === 'dsh') {
    const entry = defaultMcpEntry({ nodePath, entryPath, configPath: gatewayConfig, client: 'json' });
    const outDir = path.resolve(values['plugin-dir'] || 'wbx-gateway-dsh-mcp');
    const result = createDshMcpBundle({
      outDir,
      serverName: values['server-name'],
      command: entry.command,
      args: entry.args,
      force: values.force,
      dryRun: values['dry-run'],
      backupRoot: values['backup-root'] ? path.resolve(values['backup-root']) : null
    });
    output({ ...result, entry }, values.json);
    return;
  }

  const targetPath = values['client-config'] ? path.resolve(values['client-config']) : resolveClientConfigPath({ client, env: process.env, platform: process.platform });
  if (!targetPath) throw new WbxError('CLIENT_CONFIG_REQUIRED', `--client-config is required for --client ${client}`, { status: 400 });
  const entry = defaultMcpEntry({ nodePath, entryPath, configPath: gatewayConfig, client });
  if (client === 'codex') {
    const result = configureCodexMcp({
      targetPath,
      serverName: values['server-name'],
      command: entry.command,
      args: entry.args,
      dryRun: values['dry-run'],
      backupRoot: values['backup-root'] ? path.resolve(values['backup-root']) : null
    });
    output({ ...result, entry }, values.json);
    return;
  }
  const rootKey = values['root-key'] || (client === 'vscode' ? 'servers' : 'mcpServers');
  if (client !== 'json' && values['root-key']) {
    throw new WbxError('ROOT_KEY_UNSUPPORTED', '--root-key is only valid for --client json', { status: 400 });
  }
  const result = configureJsonMcp({
    targetPath,
    rootKey,
    serverName: values['server-name'],
    entry,
    client,
    force: values.force,
    dryRun: values['dry-run'],
    backupRoot: values['backup-root'] ? path.resolve(values['backup-root']) : null
  });
  output({ ...result, entry }, values.json);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    const payload = { ok: false, code: error.code ?? 'MCP_CONFIG_FAILED', message: error.message };
    if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else process.stderr.write(`${payload.code}: ${payload.message}\n`);
    process.exitCode = 1;
  });
}
