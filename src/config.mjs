import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WbxError, assert, assertString, isPlainObject, parseJson } from './util.mjs';

export const CONFIG_VERSION = 1;

const DEFAULTS = {
  version: CONFIG_VERSION,
  server: { host: '127.0.0.1', port: 18765, readOnly: false },
  dataDir: './data',
  maxConcurrent: 1,
  queue: { pollIntervalMs: 250, leaseSeconds: 180 },
  workspaceRoots: ['.'],
  workspace: {
    exclude: ['.git', 'node_modules', 'dist', 'coverage', '.next', '.cache'],
    maxScanFiles: 20000,
    maxFileBytes: 8 * 1024 * 1024,
    maxArtifactBytes: 64 * 1024 * 1024
  },
  auth: { token: null, tokenFile: 'token' },
  executors: {},
  logging: { level: 'info', file: 'logs/wbx.log', rotateBytes: 8388608 },
  automation: { enabled: false, armed: false, mode: 'per_task_confirmed' },
  reviewer: null,
  reportAuth: null,
  limits: { bodyBytes: 2 * 1024 * 1024, outputBytes: 1024 * 1024, maxAttempts: 8, taskTimeoutSeconds: 86400 }
};

export function loadConfig({ configPath = null, env = process.env, overrides = {}, cwd = process.cwd(), logger = null } = {}) {
  let fileConfig = {};
  let configDir = cwd;
  if (configPath) {
    const absolute = path.resolve(cwd, configPath);
    configDir = path.dirname(absolute);
    if (!fs.existsSync(absolute)) {
      throw new WbxError('CONFIG_NOT_FOUND', `Configuration file not found: ${absolute}`, { status: 400 });
    }
    fileConfig = parseConfigFile(absolute);
  }
  const merged = mergeConfig(deepClone(DEFAULTS), fileConfig, env, overrides);
  validateConfig(merged);
  const baseDir = configDir;
  const dataDir = path.resolve(baseDir, merged.dataDir);
  const workspaceRoots = (merged.workspaceRoots ?? ['.']).map((root) => path.resolve(baseDir, root));
  const loggingFile = merged.logging.file ? path.resolve(baseDir, merged.logging.file) : null;
  const executors = normalizeExecutors(merged.executors ?? {}, baseDir);
  const reviewer = normalizeReviewerConfig(merged.reviewer);
  const token = resolveToken(merged, dataDir, env);
  const config = {
    ...merged,
    configPath,
    configDir: baseDir,
    dataDir,
    workspaceRoots,
    executors,
    reviewer,
    logging: { ...merged.logging, file: loggingFile },
    auth: { ...merged.auth, token: token.value },
    tokenSource: token.source
  };
  delete config.auth.tokenSource;
  return { config, token: token.value, tokenSource: token.source };
}

function parseConfigFile(absolute) {
  let text;
  try {
    text = fs.readFileSync(absolute, 'utf8');
  } catch (error) {
    throw new WbxError('CONFIG_READ_FAILED', `Could not read configuration: ${error.message}`, { status: 400 });
  }
  const parsed = parseJson(text.replace(/^\uFEFF/, ''));
  if (!isPlainObject(parsed)) {
    throw new WbxError('CONFIG_INVALID', 'Configuration root must be a JSON object', { status: 400 });
  }
  return parsed;
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function mergeConfig(base, fileConfig, env, overrides) {
  const merged = deepMerge(base, expandEnv(fileConfig, env));
  if (env.WBX_HOST) merged.server.host = env.WBX_HOST;
  if (env.WBX_PORT) merged.server.port = Number(env.WBX_PORT);
  if (env.WBX_READ_ONLY !== undefined) {
    const flag = String(env.WBX_READ_ONLY).trim().toLowerCase();
    assert(['1', 'true', 'yes', 'on', '0', 'false', 'no', 'off'].includes(flag), 'CONFIG_INVALID', 'WBX_READ_ONLY must be true/false');
    merged.server.readOnly = ['1', 'true', 'yes', 'on'].includes(flag);
  }
  if (env.WBX_DATA_DIR) merged.dataDir = env.WBX_DATA_DIR;
  if (env.WBX_MAX_CONCURRENT) merged.maxConcurrent = Number(env.WBX_MAX_CONCURRENT);
  if (env.WBX_LOG_LEVEL) merged.logging.level = env.WBX_LOG_LEVEL;
  return deepMerge(merged, overrides ?? {});
}

function deepMerge(base, extra) {
  if (!isPlainObject(extra)) return extra;
  const output = isPlainObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(extra)) {
    if (isPlainObject(value) && isPlainObject(output[key])) output[key] = deepMerge(output[key], value);
    else output[key] = value;
  }
  return output;
}

function expandEnv(value, env) {
  if (typeof value === 'string') {
    return value
      .replaceAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => env[name] ?? '')
      .replaceAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, name) => env[name] ?? '');
  }
  if (Array.isArray(value)) return value.map((item) => expandEnv(item, env));
  if (isPlainObject(value)) {
    const result = {};
    for (const [key, item] of Object.entries(value)) result[key] = expandEnv(item, env);
    return result;
  }
  return value;
}

function validateConfig(config) {
  assert(config.version === CONFIG_VERSION, 'CONFIG_INVALID', `Unsupported configuration version: ${config.version}`);
  assert(isPlainObject(config.server), 'CONFIG_INVALID', 'server must be an object');
  assertString(config.server.host, 'server.host', { min: 1, max: 255 });
  assert(Number.isInteger(config.server.port) && config.server.port >= 0 && config.server.port <= 65535, 'CONFIG_INVALID', 'server.port must be an integer between 0 and 65535');
  assert(typeof config.server.readOnly === 'boolean', 'CONFIG_INVALID', 'server.readOnly must be a boolean');
  assert(Number.isInteger(config.maxConcurrent) && config.maxConcurrent >= 1 && config.maxConcurrent <= 64, 'CONFIG_INVALID', 'maxConcurrent must be between 1 and 64');
  assert(Array.isArray(config.workspaceRoots) && config.workspaceRoots.length > 0, 'CONFIG_INVALID', 'workspaceRoots must contain at least one path');
  assert(Number.isInteger(config.queue.leaseSeconds) && config.queue.leaseSeconds >= 10, 'CONFIG_INVALID', 'queue.leaseSeconds must be at least 10');
  assert(Number.isInteger(config.queue.pollIntervalMs) && config.queue.pollIntervalMs >= 20, 'CONFIG_INVALID', 'queue.pollIntervalMs must be at least 20');
  assert(['debug', 'info', 'warn', 'error', 'silent'].includes(config.logging.level), 'CONFIG_INVALID', 'logging.level is invalid');
  assert(isPlainObject(config.executors), 'CONFIG_INVALID', 'executors must be an object');
  assert(config.automation.mode === 'per_task_confirmed', 'CONFIG_INVALID', 'Only per_task_confirmed automation mode is supported');
}

function normalizeExecutors(executors, baseDir) {
  const output = {};
  for (const [executorId, raw] of Object.entries(executors)) {
    assert(isPlainObject(raw), 'CONFIG_INVALID', `executors.${executorId} must be an object`);
    const type = raw.type ?? 'process';
    assert(['codex', 'process', 'http-bridge', 'local', 'workbuddy', 'dsh'].includes(type), 'CONFIG_INVALID', `executors.${executorId}.type is unsupported: ${type}`);
    const providerId = raw.providerId ?? executorId;
    const connectionId = raw.connectionId ?? (type === 'local' ? 'local' : type === 'http-bridge' ? 'bridge' : 'local');
    const models = (raw.models ?? []).map((model, index) => normalizeModel(model, executorId, providerId, index));
    const executor = {
      ...raw,
      executorId,
      type,
      providerId,
      connectionId,
      enabled: raw.enabled !== false,
      models,
      cwd: raw.cwd ? path.resolve(baseDir, raw.cwd) : null
    };
    if (type === 'http-bridge') {
      assert(typeof raw.endpoint === 'string' && raw.endpoint.length > 0, 'CONFIG_INVALID', `executors.${executorId}.endpoint is required for http-bridge`);
      executor.endpoint = raw.endpoint;
      executor.timeoutSeconds = raw.timeoutSeconds ?? 3600;
    }
    const nativeType = type === 'codex' || type === 'workbuddy' || type === 'dsh';
    if (nativeType) {
      normalizeNativeExecutor(raw, executor, executorId, baseDir);
    }
    if (type === 'codex' || type === 'process' || type === 'workbuddy' || type === 'dsh') {
      if (!nativeType || executor.transport === 'command') {
        assert(typeof raw.command === 'string' && raw.command.length > 0, 'CONFIG_INVALID', `executors.${executorId}.command is required for ${type}`);
        executor.command = raw.command;
        executor.args = Array.isArray(raw.args) ? raw.args : [];
      }
    }
    if (type === 'local') {
      assert(raw.enableDemoExecutor === true, 'CONFIG_INVALID', `executors.${executorId}: the local demo executor requires enableDemoExecutor=true`);
    }
    output[executorId] = executor;
  }
  return output;
}

function isHttpUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeNativeExecutor(raw, executor, executorId, baseDir) {
  const transport = raw.transport ?? (raw.endpoint ? 'endpoint' : 'command');
  assert(['command', 'endpoint'].includes(transport), 'CONFIG_INVALID', `executors.${executorId}.transport must be command or endpoint`);
  executor.transport = transport;
  executor.args = Array.isArray(raw.args) ? raw.args : [];
  assert(executor.args.every((item) => typeof item === 'string'), 'CONFIG_INVALID', `executors.${executorId}.args must contain only strings`);
  if (raw.timeoutSeconds !== undefined) {
    assert(Number.isFinite(raw.timeoutSeconds) && raw.timeoutSeconds > 0 && raw.timeoutSeconds <= 86400, 'CONFIG_INVALID', `executors.${executorId}.timeoutSeconds must be a positive finite number no greater than 86400`);
    executor.timeoutSeconds = raw.timeoutSeconds;
  } else {
    executor.timeoutSeconds = 3600;
  }
  if (raw.headers !== undefined) {
    assert(isPlainObject(raw.headers) && Object.values(raw.headers).every((value) => typeof value === 'string'), 'CONFIG_INVALID', `executors.${executorId}.headers must map strings to strings`);
    executor.headers = { ...raw.headers };
  }
  if (raw.env !== undefined) {
    assert(isPlainObject(raw.env) && Object.values(raw.env).every((value) => typeof value === 'string'), 'CONFIG_INVALID', `executors.${executorId}.env must map strings to strings`);
    executor.env = { ...raw.env };
  }
  if (raw.inputMode !== undefined) {
    assert(['prompt', 'json', 'none'].includes(raw.inputMode), 'CONFIG_INVALID', `executors.${executorId}.inputMode must be prompt, json or none`);
    executor.inputMode = raw.inputMode;
  }
  if (raw.jsonLines !== undefined) {
    assert(typeof raw.jsonLines === 'boolean', 'CONFIG_INVALID', `executors.${executorId}.jsonLines must be a boolean`);
    executor.jsonLines = raw.jsonLines;
  }
  if (raw.endpoint !== undefined && raw.endpoint !== null) {
    assert(isHttpUrl(raw.endpoint), 'CONFIG_INVALID', `executors.${executorId}.endpoint must be an http(s) URL`);
  }
  if (transport === 'endpoint') {
    assert(isHttpUrl(raw.endpoint), 'CONFIG_INVALID', `executors.${executorId}.endpoint must be an http(s) URL for endpoint transport`);
    executor.endpoint = raw.endpoint;
    executor.command = raw.command ?? null;
  } else {
    assert(typeof raw.command === 'string' && raw.command.length > 0, 'CONFIG_INVALID', `executors.${executorId}.command is required for command transport`);
    executor.command = raw.command;
  }
  for (const field of ['cancelEndpoint', 'probeEndpoint', 'quotaEndpoint']) {
    if (raw[field] !== undefined && raw[field] !== null) {
      assert(isHttpUrl(raw[field]), 'CONFIG_INVALID', `executors.${executorId}.${field} must be an http(s) URL`);
      executor[field] = raw[field];
    }
  }
  if (raw.cwd !== undefined && raw.cwd !== null) {
    assert(typeof raw.cwd === 'string' && raw.cwd.length > 0, 'CONFIG_INVALID', `executors.${executorId}.cwd must be a non-empty path`);
    executor.cwd = path.resolve(baseDir, raw.cwd);
  }
}

export function normalizeReviewerConfig(raw) {
  if (raw === undefined || raw === null) return null;
  assert(isPlainObject(raw), 'CONFIG_INVALID', 'reviewer must be an object');
  const id = raw.id ?? 'independent-semantic-reviewer';
  assertString(id, 'reviewer.id', { min: 1, max: 120 });
  const command = raw.command ?? null;
  if (command !== null) assertString(command, 'reviewer.command', { min: 1, max: 1024 });
  const args = raw.args ?? [];
  assert(Array.isArray(args) && args.every((item) => typeof item === 'string'), 'CONFIG_INVALID', 'reviewer.args must be an array of strings');
  const env = raw.env ?? {};
  assert(isPlainObject(env) && Object.values(env).every((value) => typeof value === 'string'), 'CONFIG_INVALID', 'reviewer.env must map strings to strings');
  const timeoutSeconds = raw.timeoutSeconds ?? 300;
  assert(Number.isFinite(timeoutSeconds) && timeoutSeconds > 0 && timeoutSeconds <= 86400, 'CONFIG_INVALID', 'reviewer.timeoutSeconds must be a positive finite number no greater than 86400');
  const maxOutputBytes = raw.maxOutputBytes ?? 1024 * 1024;
  assert(Number.isInteger(maxOutputBytes) && maxOutputBytes >= 1024 && maxOutputBytes <= 64 * 1024 * 1024, 'CONFIG_INVALID', 'reviewer.maxOutputBytes must be an integer between 1024 and 67108864');
  const maxSnapshotFiles = raw.maxSnapshotFiles ?? 500;
  assert(Number.isInteger(maxSnapshotFiles) && maxSnapshotFiles >= 1 && maxSnapshotFiles <= 20000, 'CONFIG_INVALID', 'reviewer.maxSnapshotFiles must be an integer between 1 and 20000');
  const maxSnapshotBytes = raw.maxSnapshotBytes ?? 64 * 1024 * 1024;
  assert(Number.isInteger(maxSnapshotBytes) && maxSnapshotBytes >= 1024 && maxSnapshotBytes <= 1024 * 1024 * 1024, 'CONFIG_INVALID', 'reviewer.maxSnapshotBytes must be an integer between 1024 and 1073741824');
  return {
    ...raw,
    id,
    command,
    args: [...args],
    env: { ...env },
    timeoutSeconds,
    maxOutputBytes,
    maxSnapshotFiles,
    maxSnapshotBytes
  };
}

function normalizeModel(model, executorId, providerId, index) {
  assert(isPlainObject(model), 'CONFIG_INVALID', `executors.${executorId}.models[${index}] must be an object`);
  assertString(model.id, `executors.${executorId}.models[${index}].id`, { min: 1, max: 160 });
  const pricingRaw = isPlainObject(model.pricing) ? model.pricing : {};
  const pricing = {
    known: pricingRaw.known === true,
    inputPerMillion: pricingRaw.known === true && Number.isFinite(pricingRaw.inputPerMillion) ? pricingRaw.inputPerMillion : null,
    outputPerMillion: pricingRaw.known === true && Number.isFinite(pricingRaw.outputPerMillion) ? pricingRaw.outputPerMillion : null,
    currency: pricingRaw.known === true && typeof pricingRaw.currency === 'string' ? pricingRaw.currency : null,
    notes: typeof pricingRaw.notes === 'string' ? pricingRaw.notes : null
  };
  if (pricing.known) {
    assert(pricing.inputPerMillion !== null && pricing.inputPerMillion >= 0, 'CONFIG_INVALID', `Model ${model.id} has known pricing without a valid inputPerMillion`);
    assert(pricing.outputPerMillion !== null && pricing.outputPerMillion >= 0, 'CONFIG_INVALID', `Model ${model.id} has known pricing without a valid outputPerMillion`);
    assert(pricing.currency, 'CONFIG_INVALID', `Model ${model.id} has known pricing without a currency`);
  }
  const free = pricing.known && pricing.inputPerMillion === 0 && pricing.outputPerMillion === 0;
  const reasoningEfforts = Array.isArray(model.reasoningEfforts)
    ? [...new Set(model.reasoningEfforts.filter((item) => typeof item === 'string' && item.length > 0))]
    : [];
  return {
    ...model,
    id: model.id,
    label: model.label ?? model.id,
    providerId: model.providerId ?? providerId,
    reasoningEfforts,
    pricing,
    free,
    contextWindow: Number.isFinite(model.contextWindow) ? model.contextWindow : null
  };
}

function resolveToken(config, dataDir, env) {
  if (env.WBX_TOKEN) return { value: env.WBX_TOKEN, source: 'env:WBX_TOKEN' };
  if (typeof config.auth?.token === 'string' && config.auth.token.length > 0) {
    return { value: config.auth.token, source: 'config' };
  }
  const tokenFile = path.resolve(dataDir, config.auth?.tokenFile ?? 'token');
  if (fs.existsSync(tokenFile)) {
    const value = fs.readFileSync(tokenFile, 'utf8').trim();
    if (value) return { value, source: tokenFile };
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const value = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(tokenFile, `${value}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tokenFile, 0o600);
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
  return { value, source: tokenFile };
}

export function modelCatalog(config) {
  const rows = [];
  for (const executor of Object.values(config.executors)) {
    for (const model of executor.models) {
      rows.push({
        executorId: executor.executorId,
        executorType: executor.type,
        connectionId: executor.connectionId,
        providerId: model.providerId,
        modelId: model.id,
        label: model.label,
        reasoningEfforts: model.reasoningEfforts,
        pricing: model.pricing,
        free: model.free,
        contextWindow: model.contextWindow,
        capabilities: model.capabilities ?? {},
        executorEnabled: executor.enabled
      });
    }
  }
  return rows.sort((a, b) => `${a.executorId}/${a.modelId}`.localeCompare(`${b.executorId}/${b.modelId}`));
}

export function resolveSelection(config, selection) {
  assert(isPlainObject(selection), 'VALIDATION_FAILED', 'execution selection is required');
  const required = ['executorId', 'connectionId', 'providerId', 'modelId', 'reasoningEffort'];
  for (const key of required) assertString(selection[key], `execution.${key}`, { min: 1, max: 160 });
  const executor = config.executors[selection.executorId];
  if (!executor) {
    throw new WbxError('MODEL_UNVERIFIED', `Executor is not configured: ${selection.executorId}`, { status: 400 });
  }
  if (!executor.enabled) {
    throw new WbxError('EXECUTOR_UNAVAILABLE', `Executor is disabled: ${selection.executorId}`, { status: 503 });
  }
  if (executor.connectionId !== selection.connectionId) {
    throw new WbxError('MODEL_UNVERIFIED', `Connection mismatch for executor ${selection.executorId}`, { status: 400 });
  }
  const model = executor.models.find((item) => item.id === selection.modelId);
  if (!model) {
    throw new WbxError('MODEL_UNVERIFIED', `Model is not present in the configured catalog: ${selection.modelId}`, { status: 400 });
  }
  if (model.providerId !== selection.providerId) {
    throw new WbxError('MODEL_UNVERIFIED', `Provider mismatch for model ${selection.modelId}`, { status: 400 });
  }
  if (model.reasoningEfforts.length > 0 && !model.reasoningEfforts.includes(selection.reasoningEffort)) {
    throw new WbxError('MODEL_UNVERIFIED', `Reasoning effort ${selection.reasoningEffort} is not advertised for ${selection.modelId}`, {
      status: 400,
      details: { supported: model.reasoningEfforts }
    });
  }
  return { executor, model };
}

export function effectivePolicy(policy = {}) {
  const merged = {
    selectionMode: 'user_choice',
    requireFree: false,
    allowedModels: [],
    ...(isPlainObject(policy) ? policy : {})
  };
  if (merged.selectionMode !== 'user_choice') {
    throw new WbxError('MODEL_POLICY_BLOCKED', 'Only explicit user_choice selection is supported', { status: 400 });
  }
  if (!Array.isArray(merged.allowedModels)) {
    throw new WbxError('MODEL_POLICY_BLOCKED', 'policy.allowedModels must be an array', { status: 400 });
  }
  return merged;
}

export function enforceModelPolicy(selection, model, policy) {
  const effective = effectivePolicy(policy);
  if (effective.requireFree && model.free !== true) {
    throw new WbxError('MODEL_POLICY_BLOCKED', `Policy requires a verified zero-price model; ${model.id} is not verified as free`, { status: 400 });
  }
  if (effective.allowedModels.length > 0) {
    const qualified = `${model.providerId}/${model.id}`;
    const allowed = effective.allowedModels.includes(qualified) || effective.allowedModels.includes(model.id);
    if (!allowed) {
      throw new WbxError('MODEL_POLICY_BLOCKED', `Model ${qualified} is not in policy.allowedModels`, { status: 400 });
    }
  }
  return effective;
}

export function publicConfig(config) {
  return {
    version: config.version,
    server: config.server,
    dataDir: config.dataDir,
    maxConcurrent: config.maxConcurrent,
    workspaceRoots: config.workspaceRoots,
    workspace: config.workspace,
    logging: { level: config.logging.level },
    automation: config.automation,
    reportAuth: config.reportAuth ? {
      configured: true,
      requireEnvelope: config.reportAuth.requireEnvelope === true || config.reportAuth.strict === true,
      windowSeconds: config.reportAuth.windowSeconds ?? 300,
      futureSkewSeconds: config.reportAuth.futureSkewSeconds ?? 0
    } : null,
    reviewer: config.reviewer ? {
      id: config.reviewer.id,
      command: config.reviewer.command,
      timeoutSeconds: config.reviewer.timeoutSeconds,
      maxOutputBytes: config.reviewer.maxOutputBytes,
      maxSnapshotFiles: config.reviewer.maxSnapshotFiles,
      maxSnapshotBytes: config.reviewer.maxSnapshotBytes
    } : null,
    executors: Object.fromEntries(Object.entries(config.executors).map(([id, executor]) => [id, {
      type: executor.type,
      enabled: executor.enabled,
      providerId: executor.providerId,
      connectionId: executor.connectionId,
      transport: executor.transport ?? null,
      endpoint: executor.endpoint ?? null,
      command: executor.command ?? null,
      models: executor.models.map((model) => model.id)
    }])),
    platform: { node: process.version, platform: process.platform, arch: process.arch, hostname: os.hostname() }
  };
}
