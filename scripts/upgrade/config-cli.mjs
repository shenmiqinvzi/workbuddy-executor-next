#!/usr/bin/env node
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import {
  backupConfig,
  initConfig,
  listConfigBackups,
  restoreConfig,
  rollbackConfig,
  upgradeConfig
} from './config-store.mjs';

const COMMON = {
  config: { type: 'string' },
  'backup-root': { type: 'string' },
  json: { type: 'boolean', default: false }
};

const COMMANDS = {
  init: {
    force: { type: 'boolean', default: false }
  },
  upgrade: {
    'dry-run': { type: 'boolean', default: false },
    'no-backup': { type: 'boolean', default: false }
  },
  backup: {
    label: { type: 'string' }
  },
  list: {},
  restore: {
    backup: { type: 'string' },
    force: { type: 'boolean', default: false }
  },
  rollback: {
    backup: { type: 'string' },
    force: { type: 'boolean', default: false }
  }
};

function usage() {
  return `Usage: node scripts/upgrade/config-cli.mjs <command> --config <path> [options]

Commands:
  init      Create a v1 config (never replaces an existing file without --force)
  upgrade   Add missing schema defaults to unversioned/v0 config (idempotent)
  backup    Store a checksummed copy under <config dir>/.wbx-backups/config
  list      List available config backups
  restore   Restore a backup (requires --force when replacing a different file)
  rollback  Restore the latest or --backup <id> snapshot (requires --force)

Common options:
  --config <path>       Config file (required)
  --backup-root <dir>   Override backup root
  --json                Machine-readable output
`;
}

function requireConfig(values) {
  if (!values.config) throw new Error('--config <path> is required');
  return path.resolve(values.config);
}

function printResult(result, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (result.configPath) process.stdout.write(`config: ${result.configPath}\n`);
  if (result.action) process.stdout.write(`action: ${result.action}\n`);
  if (result.changed !== undefined) process.stdout.write(`changed: ${result.changed}\n`);
  if (result.dryRun) process.stdout.write('dry-run: no files changed\n');
  if (result.backup?.id) process.stdout.write(`backup: ${result.backup.id}\n`);
  if (result.backups) {
    if (result.backups.length === 0) process.stdout.write('no backups\n');
    for (const item of result.backups) {
      process.stdout.write(`${item.id}  ${item.createdAt}  ${item.label ?? '-'}  ${item.sha256}\n`);
    }
  }
  if (result.addedKeys?.length) process.stdout.write(`added keys: ${result.addedKeys.join(', ')}\n`);
  if (result.restoredFrom) process.stdout.write(`restored from: ${result.restoredFrom}\n`);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(usage());
    return;
  }
  const spec = COMMANDS[command];
  if (!spec) throw new Error(`Unknown command: ${command}`);
  const { values } = parseArgs({
    args: rest,
    options: { ...COMMON, ...spec },
    strict: true,
    allowPositionals: false
  });
  const configPath = requireConfig(values);
  const backupRoot = values['backup-root'] ? path.resolve(values['backup-root']) : undefined;
  const now = new Date();
  let result;
  if (command === 'init') {
    result = { action: 'init', ...initConfig({ configPath, force: values.force, backupRoot, now }) };
  } else if (command === 'upgrade') {
    result = { action: 'upgrade', ...upgradeConfig({ configPath, dryRun: values['dry-run'], backup: !values['no-backup'], backupRoot, now }) };
  } else if (command === 'backup') {
    result = { action: 'backup', ...backupConfig({ configPath, backupRoot, label: values.label ?? null, now }) };
  } else if (command === 'list') {
    result = { action: 'list', configPath, backups: listConfigBackups({ configPath, backupRoot }) };
  } else if (command === 'restore') {
    result = {
      action: 'restore',
      ...restoreConfig({ configPath, backupRoot, ref: values.backup ?? null, force: values.force, now })
    };
  } else if (command === 'rollback') {
    result = {
      action: 'rollback',
      ...rollbackConfig({ configPath, backupRoot, backupId: values.backup ?? null, force: values.force, now })
    };
  }
  printResult(result, values.json);
}

main().catch((error) => {
  const payload = { ok: false, code: error.code ?? 'CONFIG_CLI_FAILED', message: error.message };
  if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  else process.stderr.write(`${payload.code}: ${payload.message}\n`);
  process.exitCode = 1;
});
