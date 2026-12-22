#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import {
  SERVICE_NAME,
  checkGatewayHealth,
  controlService,
  installService,
  statusService,
  uninstallService
} from './service-core.mjs';

const BASE_OPTIONS = {
  config: { type: 'string' },
  'dry-run': { type: 'boolean', default: false },
  force: { type: 'boolean', default: false },
  json: { type: 'boolean', default: false },
  'health-timeout-ms': { type: 'string' },
  'health-wait-ms': { type: 'string' }
};

function usage() {
  return `Usage: node scripts/install/service-cli.mjs <command> [options]

Commands:
  install    Register a user-level gateway service (Task Scheduler / systemd --user / LaunchAgent)
  status     Query the service manager and HTTP /health
  uninstall  Remove only the owned service registration and marker (preserves config/data/logs)
  start      Start the installed user service
  stop       Stop the installed user service
  restart    Restart the installed user service

Options:
  --config <path>          Gateway config (default: $WBX_CONFIG or ./wbx.config.json)
  --dry-run                Print the command/file plan without touching the system
  --force                  install: replace owned files/reinstall; uninstall: confirm removal
  --health-timeout-ms <n>  Per-probe HTTP timeout (default 3000)
  --health-wait-ms <n>     status: poll /health until healthy or timeout (default 0 = one probe)
  --json                   Machine-readable output

Platform commands are platform-native: schtasks.exe on Windows, systemctl --user on Linux,
launchctl gui/<uid> on macOS. Only the current OS plan is executed by this CLI.`;
}

function defaultConfigPath() {
  return path.resolve(process.env.WBX_CONFIG || 'wbx.config.json');
}

function formatCommand(item) {
  const args = (item.args ?? []).map((arg) => (/[\s"]/.test(arg) ? JSON.stringify(arg) : arg)).join(' ');
  return `${item.step ?? 'command'}: ${item.command}${args ? ` ${args}` : ''}`;
}

function printPlan(result) {
  process.stdout.write(`service: ${result.serviceName ?? SERVICE_NAME}\n`);
  process.stdout.write(`platform: ${result.platform}\n`);
  process.stdout.write(`status: ${result.status}\n`);
  if (result.dryRun) process.stdout.write('dry-run: no files, services, or profiles were changed\n');
  const plan = result.plan;
  if (plan) {
    if (plan.layout?.serviceFile) process.stdout.write(`service file: ${plan.layout.serviceFile}\n`);
    if (plan.layout?.markerPath) process.stdout.write(`marker: ${plan.layout.markerPath}\n`);
    if (plan.files?.length) {
      for (const file of plan.files) process.stdout.write(`write (${file.mode.toString(8)}): ${file.path}\n`);
    }
    if (plan.removePaths?.length) {
      for (const item of plan.removePaths) process.stdout.write(`remove owned file: ${item}\n`);
    }
    for (const item of plan.commands ?? []) process.stdout.write(`  ${formatCommand(item)}\n`);
  } else if (result.commands?.length) {
    for (const item of result.commands) process.stdout.write(`  ${formatCommand(item)}\n`);
  }
  if (result.removed?.length) {
    for (const item of result.removed) process.stdout.write(`removed: ${item}\n`);
  }
  if (result.preserved?.length) process.stdout.write(`preserved: ${result.preserved.join(', ')}\n`);
}

function printStatus(result) {
  process.stdout.write(`${result.serviceName} (${result.platform})\n`);
  process.stdout.write(`installed marker: ${result.installed ? 'yes' : 'no'}\n`);
  process.stdout.write(`registered: ${result.registered ? 'yes' : 'no'} (${result.managerState})\n`);
  process.stdout.write(`health: ${result.health?.ok ? 'ok' : 'unhealthy'}${result.health?.url ? ` ${result.health.url}` : ''}${result.health?.error ? ` (${result.health.error})` : ''}\n`);
  if (result.configPath) process.stdout.write(`config: ${result.configPath}\n`);
  if (result.health?.ok && result.health?.status) process.stdout.write(`http status: ${result.health.status}\n`);
}

function parseNumber(value, fallback, name) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative number`);
  return parsed;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(usage());
    return;
  }
  if (!['install', 'status', 'uninstall', 'start', 'stop', 'restart'].includes(command)) {
    throw new Error(`Unknown command: ${command}`);
  }
  const { values } = parseArgs({ args: rest, options: BASE_OPTIONS, strict: true, allowPositionals: false });
  const timeoutMs = parseNumber(values['health-timeout-ms'], 3000, '--health-timeout-ms');
  const waitMs = parseNumber(values['health-wait-ms'], 0, '--health-wait-ms');

  if (command === 'install') {
    const configPath = values.config ? path.resolve(values.config) : defaultConfigPath();
    const result = await installService({ configPath, dryRun: values['dry-run'], force: values.force });
    if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else printPlan(result);
    return;
  }
  if (command === 'status') {
    let configPath = values.config ? path.resolve(values.config) : null;
    if (!configPath) {
      const candidate = defaultConfigPath();
      if (fs.existsSync(candidate)) configPath = candidate;
    }
    let result = await statusService({ configPath, timeoutMs });
    if (waitMs > 0 && !result.health?.ok) {
      const deadline = Date.now() + waitMs;
      while (!result.health?.ok && Date.now() < deadline) {
        await sleep(Math.min(250, Math.max(0, deadline - Date.now())));
        result = await statusService({ configPath, timeoutMs });
      }
    }
    if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else printStatus(result);
    if (waitMs > 0 && !result.health?.ok) process.exitCode = 1;
    return;
  }
  if (command === 'uninstall') {
    const result = await uninstallService({ dryRun: values['dry-run'], force: values.force });
    if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else printPlan(result);
    return;
  }
  const result = await controlService({ action: command, dryRun: values['dry-run'] });
  if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else printPlan(result);
}

main().catch((error) => {
  const payload = { ok: false, code: error.code ?? 'SERVICE_CLI_FAILED', message: error.message };
  if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  else process.stderr.write(`${payload.code}: ${payload.message}\n`);
  process.exitCode = 1;
});

export { checkGatewayHealth };
