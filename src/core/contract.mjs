import { WbxError, assert, assertArray, assertInteger, assertPlainObject, assertString, canonicalJson, isPlainObject, randomId, sha256 } from '../util.mjs';

export const CONTRACT_SCHEMA_VERSION = 1;

const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/;
const SCOPE_SEGMENT_PATTERN = /^[^<>:"|?*\u0000-\u001f]+$/;

export function normalizeScopePattern(raw, name = 'scope') {
  assertString(raw, name, { min: 1, max: 1024 });
  let value = raw.replaceAll('\\', '/');
  assert(!value.includes('\u0000'), 'SCOPE_VIOLATION', `${name} contains a NUL byte`);
  assert(!value.startsWith('/'), 'SCOPE_VIOLATION', `${name} must be relative: ${raw}`);
  assert(!/^[A-Za-z]:/.test(value), 'SCOPE_VIOLATION', `${name} must not contain a drive letter: ${raw}`);
  assert(!value.startsWith('//'), 'SCOPE_VIOLATION', `${name} must not be a UNC path: ${raw}`);
  assert(!value.endsWith('/'), 'SCOPE_VIOLATION', `${name} must not end with a slash: ${raw}`);
  if (value === '**') return value;
  const wildcardAt = value.indexOf('*');
  if (wildcardAt >= 0) {
    assert(value.endsWith('/**') && value.indexOf('*') === value.length - 2, 'SCOPE_VIOLATION', `${name} only supports a trailing /** wildcard: ${raw}`);
    value = value.slice(0, -3);
    assert(value.length > 0, 'SCOPE_VIOLATION', `${name} is empty before /**`);
  }
  const segments = value.split('/');
  for (const segment of segments) {
    assert(segment.length > 0 && segment !== '.' && segment !== '..', 'SCOPE_VIOLATION', `${name} contains an empty or traversal segment: ${raw}`);
    assert(SCOPE_SEGMENT_PATTERN.test(segment), 'SCOPE_VIOLATION', `${name} contains an unsupported character: ${raw}`);
    assert(!segment.includes('*'), 'SCOPE_VIOLATION', `${name} contains a wildcard in a non-terminal segment: ${raw}`);
  }
  return wildcardAt >= 0 ? `${value}/**` : value;
}

export function scopeMatches(pattern, relativePath) {
  const rel = relativePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (pattern === '**') return true;
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -3);
    return rel === prefix || rel.startsWith(`${prefix}/`);
  }
  return rel === pattern;
}

export function normalizeCheck(raw, index) {
  const name = `checks[${index}]`;
  assertPlainObject(raw, name);
  assertString(raw.name, `${name}.name`, { min: 1, max: 80 });
  assertString(raw.executable, `${name}.executable`, { min: 1, max: 260 });
  assert(!raw.executable.includes('\u0000'), 'VALIDATION_FAILED', `${name}.executable contains a NUL byte`);
  const args = raw.args === undefined ? [] : raw.args;
  assertArray(args, `${name}.args`, { max: 64 });
  args.forEach((arg, i) => assertString(arg, `${name}.args[${i}]`, { max: 4096 }));
  const cwd = raw.cwd === undefined ? '.' : raw.cwd;
  assertString(cwd, `${name}.cwd`, { min: 1, max: 512 });
  const normalizedCwd = cwd.replaceAll('\\', '/');
  assert(normalizedCwd === '.' || (!normalizedCwd.startsWith('/') && !/^[A-Za-z]:/.test(normalizedCwd) && !normalizedCwd.split('/').includes('..') && !normalizedCwd.includes('\u0000')), 'SCOPE_VIOLATION', `${name}.cwd must be a relative path inside the workspace`);
  const timeoutSeconds = raw.timeoutSeconds === undefined ? 120 : raw.timeoutSeconds;
  assertInteger(timeoutSeconds, `${name}.timeoutSeconds`, { min: 1, max: 3600 });
  const inputsRaw = raw.inputs === undefined ? null : raw.inputs;
  if (inputsRaw !== null) {
    assertArray(inputsRaw, `${name}.inputs`, { max: 100 });
    assert(inputsRaw.length > 0, 'VALIDATION_FAILED', `${name}.inputs must be non-empty when supplied`);
  }
  return {
    name: raw.name,
    executable: raw.executable,
    args: [...args],
    cwd: normalizedCwd,
    timeoutSeconds,
    inputs: inputsRaw === null ? null : [...new Set(inputsRaw.map((input, i) => normalizeScopePattern(input, `${name}.inputs[${i}]`)))].sort()
  };
}

export function normalizeExecution(raw) {
  assertPlainObject(raw, 'execution');
  const output = {};
  for (const key of ['executorId', 'connectionId', 'providerId', 'modelId', 'reasoningEffort']) {
    output[key] = assertString(raw[key], `execution.${key}`, { min: 1, max: 160 });
  }
  return output;
}

export function normalizeCollaboration(raw) {
  if (raw === undefined || raw === null) return null;
  assertPlainObject(raw, 'collaboration');
  const output = {};
  if (raw.planId !== undefined || raw.expectedPlanRevision !== undefined) {
    assertString(raw.planId, 'collaboration.planId', { min: 1, max: 128 });
    assertInteger(raw.expectedPlanRevision, 'collaboration.expectedPlanRevision', { min: 0, max: 1_000_000 });
    output.planId = raw.planId;
    output.expectedPlanRevision = raw.expectedPlanRevision;
  }
  if (raw.sessionId !== undefined) output.sessionId = assertString(raw.sessionId, 'collaboration.sessionId', { min: 1, max: 256 });
  if (raw.hostId !== undefined) output.hostId = assertString(raw.hostId, 'collaboration.hostId', { min: 1, max: 256 });
  return Object.keys(output).length ? output : null;
}

export function normalizePolicy(raw) {
  if (raw === undefined || raw === null) raw = {};
  assertPlainObject(raw, 'policy');
  const selectionMode = raw.selectionMode ?? 'user_choice';
  assert(selectionMode === 'user_choice', 'MODEL_POLICY_BLOCKED', 'Only explicit user_choice selection is supported');
  const requireFree = raw.requireFree ?? false;
  assert(typeof requireFree === 'boolean', 'VALIDATION_FAILED', 'policy.requireFree must be a boolean');
  const allowedModels = raw.allowedModels ?? [];
  assertArray(allowedModels, 'policy.allowedModels', { max: 100 });
  allowedModels.forEach((model, i) => assertString(model, `policy.allowedModels[${i}]`, { min: 1, max: 256 }));
  return {
    selectionMode,
    requireFree,
    allowedModels: [...new Set(allowedModels)].sort()
  };
}

export function buildContract(input, { now = new Date().toISOString(), workspacePath = null } = {}) {
  assertPlainObject(input, 'contract');
  const taskId = input.taskId === undefined ? randomId('task') : assertString(input.taskId, 'taskId', { min: 3, max: 128, pattern: TASK_ID_PATTERN });
  const title = assertString(input.title, 'title', { min: 1, max: 120 });
  const objective = assertString(input.objective, 'objective', { min: 1, max: 100000 });
  const workspaceRaw = input.workspace;
  let workspace = workspaceRaw;
  if (isPlainObject(workspaceRaw)) workspace = workspaceRaw.path;
  assertString(workspace, 'workspace', { min: 1, max: 1024 });
  if (workspacePath !== null) workspace = workspacePath;
  const scopeRaw = input.scope;
  assertArray(scopeRaw, 'scope', { max: 200 });
  assert(scopeRaw.length > 0, 'VALIDATION_FAILED', 'scope must contain at least one path pattern');
  const scope = [...new Set(scopeRaw.map((item, i) => normalizeScopePattern(item, `scope[${i}]`)))].sort();
  const checksRaw = input.checks === undefined ? [] : input.checks;
  assertArray(checksRaw, 'checks', { max: 32 });
  const checks = checksRaw.map((check, index) => normalizeCheck(check, index));
  const names = new Set();
  for (const check of checks) {
    assert(!names.has(check.name), 'VALIDATION_FAILED', `Duplicate check name: ${check.name}`);
    names.add(check.name);
    if (check.inputs === null) check.inputs = [...scope];
  }
  checks.sort((a, b) => a.name.localeCompare(b.name));
  const timeoutSeconds = input.timeoutSeconds === undefined ? 3600 : input.timeoutSeconds;
  assertInteger(timeoutSeconds, 'timeoutSeconds', { min: 1, max: 86400 });
  const maxAttempts = input.maxAttempts === undefined ? 3 : input.maxAttempts;
  assertInteger(maxAttempts, 'maxAttempts', { min: 1, max: 8 });
  const execution = normalizeExecution(input.execution);
  const collaboration = normalizeCollaboration(input.collaboration);
  const policy = normalizePolicy(input.policy);
  const createdAt = input.createdAt === undefined ? now : input.createdAt;
  const createdDate = new Date(createdAt);
  assert(!Number.isNaN(createdDate.getTime()), 'VALIDATION_FAILED', 'createdAt must be a valid timestamp');
  let metadata = input.metadata ?? {};
  assertPlainObject(metadata, 'metadata');
  assert(Buffer.byteLength(JSON.stringify(metadata), 'utf8') <= 16 * 1024, 'VALIDATION_FAILED', 'metadata is too large');
  metadata = JSON.parse(JSON.stringify(metadata));
  const contract = {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    taskId,
    title,
    objective,
    workspace,
    scope,
    checks,
    timeoutSeconds,
    maxAttempts,
    execution,
    collaboration,
    policy,
    createdAt: createdDate.toISOString(),
    metadata
  };
  assert(Buffer.byteLength(canonicalJson(contract), 'utf8') <= 1024 * 1024, 'VALIDATION_FAILED', 'Normalized contract exceeds 1 MiB');
  return deepFreeze(contract);
}

export function contractHash(contract) {
  return sha256(canonicalJson(contract));
}

export function agreementVersion(hash) {
  return `av1-${hash.slice(0, 32)}`;
}

export function verifyContractIntegrity(contractJson, storedHash) {
  let contract;
  try {
    contract = JSON.parse(contractJson);
  } catch {
    throw new WbxError('INTEGRITY_FAILURE', 'Stored task contract is not valid JSON', { status: 500 });
  }
  const actual = contractHash(contract);
  if (actual !== storedHash) {
    throw new WbxError('INTEGRITY_FAILURE', 'Stored task contract hash does not match its content', {
      status: 500,
      details: { expected: storedHash, actual }
    });
  }
  return contract;
}

export function contractView(contract, hash) {
  return {
    ...contract,
    contractHash: hash,
    agreementVersion: agreementVersion(hash)
  };
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
