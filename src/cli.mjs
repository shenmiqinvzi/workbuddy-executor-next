import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createRuntime } from './runtime.mjs';
import { createHttpApp } from './gateway/http-server.mjs';
import { attachMcp } from './gateway/mcp.mjs';
import { runDoctor } from './doctor.mjs';
import { modelCatalog } from './config.mjs';
import { WbxError, randomId, sleep } from './util.mjs';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const HELP = `workbuddy-executor-next ${VERSION}

Usage: wbx <command> [options]

Commands:
  init                 Create a starter configuration and data directory
  serve                Start the HTTP gateway and web workbench
  workbench            Start the gateway and open the workbench in a browser
  mcp                  Run the MCP server over stdio
  doctor               Check runtime, database, workspace and executor readiness
  models               List configured executor/model choices and pricing
  quota                Query configured quota adapters
  stats                Show task, attempt and check statistics
  task list            List tasks
  task show <id>       Show one task
  task create          Create a task (requires explicit model selection and --confirm)
  task cancel <id>     Request cancellation
  task rework <id>     Queue another attempt
  task resume <id>     Resume a task waiting for input
  task accept <id>     Accept a task after review and checks
  task export <id>     Export a redacted task record
  plan register        Register a plan revision before DSH dispatch
  version              Print the version

Global options:
  --config <path>      Configuration file (default: ./wbx.config.json if present)
  --json               Print machine-readable JSON where supported
`;

export async function runCli(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(HELP);
    return 0;
  }
  if (command === 'version' || command === '--version' || command === '-v') {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (command === 'init') return cmdInit(rest);
  if (command === 'serve') return cmdServe(rest, { open: false });
  if (command === 'workbench') return cmdServe(rest, { open: true });
  if (command === 'mcp') return cmdMcp(rest);
  if (command === 'doctor') return cmdDoctor(rest);
  if (command === 'models') return cmdModels(rest);
  if (command === 'quota') return cmdQuota(rest);
  if (command === 'stats') return cmdStats(rest);
  if (command === 'task') return cmdTask(rest);
  if (command === 'plan') return cmdPlan(rest);
  process.stderr.write(`Unknown command: ${command}\n\n${HELP}`);
  return 2;
}

function baseOptions(extra = {}) {
  return {
    config: { type: 'string' },
    json: { type: 'boolean', default: false },
    ...extra
  };
}

function parse(commandArgs, options) {
  return parseArgs({ args: commandArgs, options, allowPositionals: true, strict: false }).values;
}

function configPathOf(values) {
  if (values.config) return values.config;
  const candidate = path.resolve(process.cwd(), 'wbx.config.json');
  return fs.existsSync(candidate) ? candidate : null;
}

async function cmdInit(args) {
  const values = parse(args, {
    config: { type: 'string' },
    dir: { type: 'string' },
    force: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false }
  });
  const targetDir = path.resolve(values.dir ?? process.cwd());
  const configPath = values.config ? path.resolve(values.config) : path.join(targetDir, 'wbx.config.json');
  if (fs.existsSync(configPath) && !values.force) {
    throw new WbxError('CONFIG_EXISTS', `Configuration already exists: ${configPath}. Use --force to replace it.`, { status: 409 });
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const sample = {
    version: 1,
    server: { host: '127.0.0.1', port: 18765 },
    dataDir: './data',
    maxConcurrent: 1,
    queue: { pollIntervalMs: 250, leaseSeconds: 180 },
    workspaceRoots: ['.'],
    workspace: { exclude: ['.git', 'node_modules', 'dist', 'coverage', 'data'], maxScanFiles: 20000, maxFileBytes: 8388608 },
    logging: { level: 'info', file: 'logs/wbx.log' },
    auth: { tokenFile: 'token' },
    executors: {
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
      },
      codex: {
        type: 'codex',
        enabled: false,
        command: 'codex',
        args: ['exec', '--json', '--full-auto', '-'],
        models: []
      },
      workbuddy: {
        type: 'http-bridge',
        enabled: false,
        endpoint: 'http://127.0.0.1:8787/run',
        cancelEndpoint: 'http://127.0.0.1:8787/cancel',
        quotaEndpoint: 'http://127.0.0.1:8787/quota',
        connectionId: 'workbuddy-local',
        models: [{
          id: 'workbuddy-default',
          label: 'WorkBuddy bridge default (configure the bridge mapping)',
          reasoningEfforts: ['default'],
          pricing: { known: false, notes: 'Pricing is unknown until the bridge reports it.' }
        }]
      },
      dsh: {
        type: 'http-bridge',
        enabled: false,
        endpoint: 'http://127.0.0.1:8788/run',
        cancelEndpoint: 'http://127.0.0.1:8788/cancel',
        quotaEndpoint: 'http://127.0.0.1:8788/quota',
        connectionId: 'dsh-local',
        models: [{
          id: 'dsh-default',
          label: 'DSH bridge default (configure the bridge mapping)',
          reasoningEfforts: ['default'],
          pricing: { known: false, notes: 'Pricing is unknown until the bridge reports it.' }
        }]
      }
    }
  };
  fs.writeFileSync(configPath, `${JSON.stringify(sample, null, 2)}\n`, 'utf8');
  fs.mkdirSync(path.join(targetDir, 'data'), { recursive: true });
  const result = { ok: true, configPath, next: ['Review the executor/model catalog.', 'Run: wbx doctor --config ' + configPath, 'Run: wbx serve --config ' + configPath] };
  if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    process.stdout.write(`Created ${configPath}\n`);
    process.stdout.write(`Next:\n  1. Review executors and model pricing in the configuration.\n  2. wbx doctor --config "${configPath}"\n  3. wbx serve --config "${configPath}"\n`);
    process.stdout.write('The demo executor is enabled only for local verification; its results are marked demo=true.\n');
  }
  return 0;
}

async function cmdServe(args, { open }) {
  const values = parse(args, {
    ...baseOptions(),
    host: { type: 'string' },
    port: { type: 'string' },
    'data-dir': { type: 'string' },
    'no-scheduler': { type: 'boolean', default: false }
  });
  const overrides = {};
  if (values.host) overrides.server = { ...(overrides.server ?? {}), host: values.host };
  if (values.port !== undefined) overrides.server = { ...(overrides.server ?? {}), port: Number(values.port) };
  if (values['data-dir']) overrides.dataDir = values['data-dir'];
  const runtime = createRuntime({ configPath: configPathOf(values), overrides, startScheduler: !values['no-scheduler'] });
  const app = createHttpApp(runtime);
  let url;
  try {
    url = await app.listen();
  } catch (error) {
    await runtime.close({ drain: false });
    throw error;
  }
  process.stderr.write(`WorkBuddy Executor Next ${VERSION}\n`);
  process.stderr.write(`Workbench: ${url}/\n`);
  process.stderr.write(`API:       ${url}/workbench/v1\n`);
  process.stderr.write(`Token:     ${runtime.tokenSource}\n`);
  process.stderr.write('The browser receives an HttpOnly local session cookie; API clients use Authorization: Bearer <token>.\n');
  if (open) openBrowser(url);
  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    process.stderr.write(`\nShutting down (${signal})...\n`);
    try { await app.close(); } catch { /* ignore */ }
    await runtime.close({ drain: true, timeoutMs: 5000 });
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return new Promise(() => {});
}

async function cmdMcp(args) {
  const values = parse(args, baseOptions());
  const runtime = createRuntime({ configPath: configPathOf(values), startScheduler: true });
  const server = attachMcp({ runtime });
  await new Promise((resolve) => {
    process.stdin.on('end', resolve);
    process.stdin.on('close', resolve);
    process.on('SIGINT', resolve);
    process.on('SIGTERM', resolve);
  });
  server.close();
  await runtime.close({ drain: true, timeoutMs: 5000 });
  return 0;
}

async function cmdDoctor(args) {
  const values = parse(args, baseOptions());
  const runtime = createRuntime({ configPath: configPathOf(values), startScheduler: false, acquireLock: false });
  try {
    const result = runDoctor(runtime);
    if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else {
      process.stdout.write(`Doctor: ${result.ok ? 'OK' : 'FAILED'} (pass=${result.summary.pass} warn=${result.summary.warn} fail=${result.summary.fail})\n`);
      for (const check of result.checks) process.stdout.write(`  [${check.status}] ${check.name}: ${check.detail}\n`);
    }
    return result.ok ? 0 : 1;
  } finally {
    await runtime.close({ drain: false });
  }
}

async function cmdModels(args) {
  const values = parse(args, baseOptions());
  const runtime = createRuntime({ configPath: configPathOf(values), startScheduler: false, acquireLock: false });
  try {
    const models = modelCatalog(runtime.config);
    if (values.json) process.stdout.write(`${JSON.stringify({ models }, null, 2)}\n`);
    else if (models.length === 0) process.stdout.write('No models are configured.\n');
    else {
      process.stdout.write('EXECUTOR / CONNECTION / PROVIDER / MODEL / REASONING / PRICING\n');
      for (const model of models) {
        const pricing = model.pricing.known
          ? `${model.pricing.inputPerMillion}/${model.pricing.outputPerMillion} ${model.pricing.currency} per 1M tokens`
          : 'unknown';
        process.stdout.write(`${model.executorId} / ${model.connectionId} / ${model.providerId} / ${model.modelId} / ${model.reasoningEfforts.join(',') || 'any'} / ${pricing}\n`);
      }
    }
    return 0;
  } finally {
    await runtime.close({ drain: false });
  }
}

async function cmdQuota(args) {
  const values = parse(args, baseOptions());
  const runtime = createRuntime({ configPath: configPathOf(values), startScheduler: false, acquireLock: false });
  try {
    const results = [];
    for (const [executorId, executor] of runtime.executors) results.push({ executorId, ...(await executor.quota()) });
    const output = { known: false, remaining: null, unit: null, sources: results };
    if (values.json) process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    else {
      process.stdout.write('Quota is unknown unless an adapter reports a numeric value; unknown is not zero.\n');
      for (const item of results) process.stdout.write(`  ${item.executorId}: ${item.known ? `${item.remaining} ${item.unit ?? ''}` : 'unknown'}${item.note ? ` (${item.note})` : ''}\n`);
    }
    return 0;
  } finally {
    await runtime.close({ drain: false });
  }
}

async function cmdStats(args) {
  const values = parse(args, baseOptions());
  const runtime = createRuntime({ configPath: configPathOf(values), startScheduler: false, acquireLock: false });
  try {
    const stats = runtime.service.getStats();
    if (values.json) process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
    else process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
    return 0;
  } finally {
    await runtime.close({ drain: false });
  }
}

async function cmdTask(args) {
  const [sub, ...rest] = args;
  if (!sub) {
    process.stderr.write('Usage: wbx task <list|show|create|cancel|rework|resume|accept|export> [options]\n');
    return 2;
  }
  if (sub === 'list') return taskList(rest);
  if (sub === 'show') return taskShow(rest);
  if (sub === 'create') return taskCreate(rest);
  if (sub === 'cancel') return taskAction(rest, 'cancel');
  if (sub === 'rework') return taskAction(rest, 'rework');
  if (sub === 'resume') return taskAction(rest, 'resume');
  if (sub === 'accept') return taskAction(rest, 'accept');
  if (sub === 'export') return taskExport(rest);
  process.stderr.write(`Unknown task subcommand: ${sub}\n`);
  return 2;
}

async function taskList(args) {
  const values = parse(args, { ...baseOptions(), state: { type: 'string' }, executor: { type: 'string' }, limit: { type: 'string' }, offset: { type: 'string' } });
  const runtime = createRuntime({ configPath: configPathOf(values), startScheduler: false, acquireLock: false });
  try {
    const result = runtime.service.listTasks({ state: values.state ?? null, executorId: values.executor ?? null, limit: Number(values.limit ?? 100), offset: Number(values.offset ?? 0) });
    if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else {
      for (const task of result.tasks) process.stdout.write(`${task.id}  ${task.state}  rev=${task.revision}  attempts=${task.attemptCount}/${task.maxAttempts}  ${task.title}\n`);
      process.stdout.write(`Total: ${result.total}\n`);
    }
    return 0;
  } finally {
    await runtime.close({ drain: false });
  }
}

async function taskShow(args) {
  const values = parse(args, baseOptions());
  const taskId = parseArgs({ args, options: baseOptions(), allowPositionals: true, strict: false }).positionals[0];
  if (!taskId) throw new WbxError('VALIDATION_FAILED', 'Task id is required');
  const runtime = createRuntime({ configPath: configPathOf(values), startScheduler: false, acquireLock: false });
  try {
    const view = runtime.service.getTaskView(taskId);
    process.stdout.write(`${JSON.stringify(view, null, 2)}\n`);
    return 0;
  } finally {
    await runtime.close({ drain: false });
  }
}

async function taskCreate(args) {
  const values = parse(args, {
    ...baseOptions(),
    file: { type: 'string' },
    title: { type: 'string' },
    objective: { type: 'string' },
    workspace: { type: 'string' },
    scope: { type: 'string', multiple: true },
    executor: { type: 'string' },
    connection: { type: 'string' },
    provider: { type: 'string' },
    model: { type: 'string' },
    reasoning: { type: 'string' },
    'max-attempts': { type: 'string' },
    timeout: { type: 'string' },
    'operation-id': { type: 'string' },
    confirm: { type: 'boolean', default: false },
    wait: { type: 'boolean', default: false },
    'wait-seconds': { type: 'string' },
    'check-json': { type: 'string' },
    'plan-id': { type: 'string' },
    'plan-revision': { type: 'string' },
    'session-id': { type: 'string' }
  });
  const parsed = parseArgs({ args, options: {}, allowPositionals: true, strict: false });
  let contract;
  if (values.file) {
    const fileText = fs.readFileSync(path.resolve(values.file), 'utf8').replace(/^\uFEFF/, '');
    contract = JSON.parse(fileText);
  } else {
    if (!values.title || !values.objective || !values.workspace) throw new WbxError('VALIDATION_FAILED', 'Provide --file or --title, --objective and --workspace');
    const selectionKeys = ['executor', 'connection', 'provider', 'model', 'reasoning'];
    if (selectionKeys.some((key) => !values[key])) {
      const runtime = createRuntime({ configPath: configPathOf(values), startScheduler: false, acquireLock: false });
      try {
        const models = modelCatalog(runtime.config);
        process.stderr.write('Choose a model explicitly; no default is selected. Available choices:\n');
        for (const model of models) process.stderr.write(`  --executor ${model.executorId} --connection ${model.connectionId} --provider ${model.providerId} --model ${model.modelId} --reasoning ${model.reasoningEfforts[0] ?? 'default'}  pricing=${model.pricing.known ? 'known' : 'unknown'}\n`);
      } finally { await runtime.close({ drain: false }); }
      throw new WbxError('MODEL_SELECTION_REQUIRED', 'Explicit --executor/--connection/--provider/--model/--reasoning are required');
    }
    contract = {
      title: values.title,
      objective: values.objective,
      workspace: values.workspace,
      scope: values.scope?.length ? values.scope : ['**'],
      execution: { executorId: values.executor, connectionId: values.connection, providerId: values.provider, modelId: values.model, reasoningEffort: values.reasoning },
      ...(values['max-attempts'] ? { maxAttempts: Number(values['max-attempts']) } : {}),
      ...(values.timeout ? { timeoutSeconds: Number(values.timeout) } : {}),
      ...(values['check-json'] ? { checks: JSON.parse(values['check-json']) } : {}),
      ...(values['plan-id'] ? { collaboration: { planId: values['plan-id'], expectedPlanRevision: Number(values['plan-revision'] ?? 0), ...(values['session-id'] ? { sessionId: values['session-id'] } : {}) } } : {})
    };
  }
  if (!values.confirm) {
    const runtime = createRuntime({ configPath: configPathOf(values), startScheduler: false, acquireLock: false });
    try {
      const models = modelCatalog(runtime.config);
      const selected = models.find((model) => model.executorId === contract.execution?.executorId && model.modelId === contract.execution?.modelId);
      process.stderr.write('Confirmation required before dispatch. Selected model:\n');
      process.stderr.write(`${JSON.stringify(selected ?? contract.execution ?? null, null, 2)}\n`);
      process.stderr.write('Pricing marked known=false is unknown, not free. Re-run with --confirm to confirm this exact selection.\n');
    } finally { await runtime.close({ drain: false }); }
    throw new WbxError('CONFIRMATION_REQUIRED', 'Re-run with --confirm after reviewing the selected model and pricing');
  }
  const runtime = createRuntime({ configPath: configPathOf(values), startScheduler: values.wait, acquireLock: values.wait });
  try {
    const operationId = values['operation-id'] ?? randomId('op');
    const view = runtime.service.createTask(contract, { operationId, actor: 'cli' });
    if (!values.wait) {
      process.stdout.write(`${JSON.stringify(view, null, 2)}\n`);
      return 0;
    }
    const deadline = Date.now() + Number(values['wait-seconds'] ?? 30) * 1000;
    let latest = view;
    while (Date.now() < deadline) {
      latest = runtime.service.getTaskView(view.id);
      const reviewReady = latest.latestReview && latest.latestReview.attemptId === latest.currentAttempt?.id;
      if (['accepted', 'cancelled', 'failed', 'expired', 'unknown'].includes(latest.state)) break;
      if (latest.state === 'needs_review' && reviewReady) break;
      await sleep(150);
    }
    process.stdout.write(`${JSON.stringify(latest, null, 2)}\n`);
    return 0;
  } finally {
    await runtime.close({ drain: true, timeoutMs: 5000 });
  }
}

async function taskAction(args, kind) {
  const values = parse(args, {
    ...baseOptions(),
    revision: { type: 'string' },
    attempt: { type: 'string' },
    reason: { type: 'string' },
    input: { type: 'string' },
    'operation-id': { type: 'string' },
    review: { type: 'string' }
  });
  const taskId = parseArgs({ args, options: {}, allowPositionals: true, strict: false }).positionals[0];
  if (!taskId) throw new WbxError('VALIDATION_FAILED', 'Task id is required');
  if (values.revision === undefined) throw new WbxError('VALIDATION_FAILED', '--revision is required');
  const runtime = createRuntime({ configPath: configPathOf(values), startScheduler: false, acquireLock: false });
  try {
    const operationId = values['operation-id'] ?? randomId('op');
    const common = { operationId, expectedRevision: Number(values.revision), expectedAttemptId: values.attempt ?? null, actor: 'cli' };
    let result;
    if (kind === 'cancel') result = runtime.service.requestCancel(taskId, { ...common, reason: values.reason ?? 'cancelled_by_cli' });
    else if (kind === 'rework') result = runtime.service.requestRework(taskId, { ...common, reason: values.reason ?? 'rework_requested' });
    else if (kind === 'resume') result = runtime.service.resumeTask(taskId, { ...common, input: values.input === undefined ? null : values.input });
    else if (kind === 'accept') result = runtime.service.acceptTask(taskId, { ...common, reviewId: values.review ?? null });
    else throw new WbxError('VALIDATION_FAILED', `Unknown action: ${kind}`);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } finally {
    await runtime.close({ drain: false });
  }
}

async function taskExport(args) {
  const values = parse(args, baseOptions());
  const taskId = parseArgs({ args, options: {}, allowPositionals: true, strict: false }).positionals[0];
  if (!taskId) throw new WbxError('VALIDATION_FAILED', 'Task id is required');
  const runtime = createRuntime({ configPath: configPathOf(values), startScheduler: false, acquireLock: false });
  try {
    process.stdout.write(`${JSON.stringify(runtime.service.exportTask(taskId), null, 2)}\n`);
    return 0;
  } finally {
    await runtime.close({ drain: false });
  }
}

async function cmdPlan(args) {
  const [sub, ...rest] = args;
  if (sub !== 'register') {
    process.stderr.write('Usage: wbx plan register --plan-id ID --revision N\n');
    return 2;
  }
  const values = parse(rest, { ...baseOptions(), 'plan-id': { type: 'string' }, revision: { type: 'string' } });
  if (!values['plan-id'] || values.revision === undefined) throw new WbxError('VALIDATION_FAILED', '--plan-id and --revision are required');
  const runtime = createRuntime({ configPath: configPathOf(values), startScheduler: false, acquireLock: false });
  try {
    process.stdout.write(`${JSON.stringify(runtime.service.registerPlan({ planId: values['plan-id'], revision: Number(values.revision), actor: 'cli' }), null, 2)}\n`);
    return 0;
  } finally {
    await runtime.close({ drain: false });
  }
}

function openBrowser(url) {
  try {
    let command;
    let args;
    if (process.platform === 'win32') { command = 'cmd'; args = ['/c', 'start', '', url]; }
    else if (process.platform === 'darwin') { command = 'open'; args = [url]; }
    else { command = 'xdg-open'; args = [url]; }
    import('node:child_process').then(({ spawn }) => {
      const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
      child.on('error', () => {});
      child.unref();
    });
  } catch {
    // The URL is printed to stderr; opening a browser is best effort.
  }
}
