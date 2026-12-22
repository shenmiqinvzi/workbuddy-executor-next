import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WbxError, asWbxError, isPlainObject, randomId, sha256, sleep } from '../util.mjs';
import { modelCatalog } from '../config.mjs';
import { normalizeCheck } from '../core/contract.mjs';
import { initCompatSchema } from './schema.mjs';
import {
  assertLegacyOutput,
  legacyBinding,
  legacyModel,
  legacyProvider,
  legacyRun,
  legacyStatusView
} from './mapping.mjs';

const LEGACY_CHECK_SCRIPT = fileURLToPath(new URL('./legacy-check.mjs', import.meta.url));
const WAIT_TERMINAL = new Set(['completed', 'blocked', 'failed', 'cancelled', 'uncertain']);
const SERVICES = new WeakMap();

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function optionalString(value, name, max = 4000) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new WbxError('VALIDATION_FAILED', `${name} must be a string`, { status: 400 });
  }
  if (value.length > max) {
    throw new WbxError('VALIDATION_FAILED', `${name} must be at most ${max} characters`, { status: 400 });
  }
  return value;
}

function requireString(value, name, max = 4000) {
  const result = optionalString(value, name, max);
  if (!result || result.length === 0) {
    throw new WbxError('VALIDATION_FAILED', `${name} must be a non-empty string`, { status: 400 });
  }
  return result;
}

function serializeEvidence(value) {
  if (value === undefined) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify(String(value));
  }
}

function objectiveWithConstraints(objective, constraints) {
  let output = objective;
  if (Array.isArray(constraints) && constraints.length > 0) {
    output += `\n\nConstraints:\n${constraints.map((item) => `- ${String(item)}`).join('\n')}`;
  } else if (typeof constraints === 'string' && constraints.length > 0) {
    output += `\n\nConstraints:\n${constraints}`;
  }
  return output;
}

function shellCheck(index, command) {
  const name = `acceptance-${index + 1}`;
  if (process.platform === 'win32') {
    return normalizeCheck({
      name,
      executable: process.env.ComSpec ?? 'cmd.exe',
      args: ['/d', '/s', '/c', command],
      cwd: '.',
      timeoutSeconds: 300
    }, index);
  }
  return normalizeCheck({
    name,
    executable: '/bin/sh',
    args: ['-c', command],
    cwd: '.',
    timeoutSeconds: 300
  }, index);
}

function normalizeAcceptanceChecks(commands, startIndex = 0) {
  if (commands === undefined || commands === null) return [];
  if (!Array.isArray(commands)) {
    throw new WbxError('VALIDATION_FAILED', 'acceptanceCommands must be an array', { status: 400 });
  }
  const checks = [];
  commands.forEach((item, index) => {
    if (typeof item === 'string') {
      if (item.length === 0) {
        throw new WbxError('VALIDATION_FAILED', `acceptanceCommands[${index}] must not be empty`, { status: 400 });
      }
      checks.push(shellCheck(startIndex + index, item));
    } else if (isPlainObject(item)) {
      const raw = { ...item, name: item.name ?? `acceptance-${startIndex + index + 1}` };
      checks.push(normalizeCheck(raw, startIndex + index));
    } else {
      throw new WbxError('VALIDATION_FAILED', `acceptanceCommands[${index}] must be a string or check object`, { status: 400 });
    }
  });
  return checks;
}

export class LegacyService {
  constructor(runtime, { now = () => new Date() } = {}) {
    if (!runtime?.service || !runtime?.db || !runtime?.config || !runtime?.guard) {
      throw new WbxError('COMPAT_RUNTIME_INVALID', 'Legacy compatibility requires an initialized runtime', { status: 500 });
    }
    this.runtime = runtime;
    this.service = runtime.service;
    this.db = runtime.db;
    this.config = runtime.config;
    this.guard = runtime.guard;
    this.now = now;
    this.schemaVersion = initCompatSchema(this.db);
  }

  _executorType(executorId) {
    return this.config.executors[executorId]?.type ?? null;
  }

  _runtimeSource(executorId) {
    const type = this._executorType(executorId);
    return type ? `compat_${type}` : 'compat_unknown';
  }

  _providerRecords() {
    const rows = modelCatalog(this.config);
    return Object.values(this.config.executors).map((executor) => {
      const models = rows.filter((row) => row.executorId === executor.executorId);
      return {
        executorId: executor.executorId,
        type: executor.type,
        providerId: executor.providerId ?? executor.executorId,
        enabled: executor.enabled !== false,
        models
      };
    });
  }

  _resolveProvider(name) {
    const requested = typeof name === 'string' && name.length > 0 ? name : null;
    let executor = null;
    if (requested) {
      if (this.config.executors[requested]) {
        executor = this.config.executors[requested];
      } else {
        const byType = Object.values(this.config.executors).filter((item) => item.type === requested);
        if (byType.length > 1) {
          throw new WbxError('PROVIDER_AMBIGUOUS', `Multiple executors are configured for provider type ${requested}; use an executor id`, {
            status: 400,
            details: { executors: byType.map((item) => item.executorId) }
          });
        }
        if (byType.length === 1) {
          executor = byType[0];
        } else if (requested === 'workbuddy' || requested === 'agent_hub') {
          const all = Object.values(this.config.executors);
          if (all.length === 1) executor = all[0];
        }
      }
    } else {
      const byType = Object.values(this.config.executors).filter((item) => item.type === 'workbuddy');
      if (byType.length === 1) executor = byType[0];
      else {
        const all = Object.values(this.config.executors);
        if (all.length === 1) executor = all[0];
      }
    }
    if (!executor) {
      throw new WbxError('PROVIDER_NOT_FOUND', `No configured executor matches provider: ${requested ?? '(default)'}`, { status: 404 });
    }
    const label = requested ?? executor.executorId;
    return {
      requested: label,
      executorId: executor.executorId,
      executor,
      providerId: executor.providerId ?? executor.executorId,
      type: executor.type,
      runtimeSource: `compat_${executor.type}`,
      nativeHost: false
    };
  }

  _catalogRows(executorId) {
    return modelCatalog(this.config).filter((row) => row.executorId === executorId);
  }

  _findModel(executorId, model) {
    if (typeof model !== 'string' || model.length === 0) return null;
    const rows = this._catalogRows(executorId);
    const exact = rows.filter((row) => row.modelId === model || `${row.providerId}/${row.modelId}` === model);
    const candidates = exact.length > 0 ? exact : rows.filter((row) => row.label === model);
    const distinct = new Map(candidates.map((row) => [row.modelId, row]));
    if (distinct.size > 1) {
      throw new WbxError('MODEL_AMBIGUOUS', `Model selector is ambiguous: ${model}`, {
        status: 400,
        details: { matches: [...distinct.keys()] }
      });
    }
    return candidates[0] ?? null;
  }

  _binding(provider, workspace) {
    return this.db.get('SELECT * FROM legacy_workspace_bindings WHERE provider = ? AND workspace = ?', provider, workspace) ?? null;
  }

  _bindingBySession(provider, sessionId) {
    return this.db.get('SELECT * FROM legacy_workspace_bindings WHERE provider = ? AND session_id = ?', provider, sessionId) ?? null;
  }

  _newSessionId(provider, workspace) {
    return `compat_${sha256(`${provider}\0${workspace}`).slice(0, 24)}`;
  }

  _metaFromRow(row, view) {
    return {
      provider: row.provider,
      executorId: view.execution.executorId,
      providerType: this._executorType(view.execution.executorId),
      runtimeSource: this._runtimeSource(view.execution.executorId),
      output: row.output,
      sessionId: row.session_id,
      modelId: row.model_id,
      legacy: true
    };
  }

  _metaForView(view) {
    const row = this.db.get('SELECT * FROM legacy_runs WHERE task_id = ?', view.id);
    if (row) return this._metaFromRow(row, view);
    return {
      provider: view.execution.executorId,
      executorId: view.execution.executorId,
      providerType: this._executorType(view.execution.executorId),
      runtimeSource: this._runtimeSource(view.execution.executorId),
      output: 'text',
      sessionId: view.currentAttempt?.sessionId ?? null,
      modelId: view.execution.modelId,
      legacy: false
    };
  }

  health() {
    const stats = this.service.getStats();
    return {
      ok: true,
      status: 'ok',
      name: 'workbuddy-executor-compat',
      mode: 'legacy',
      compatibility: true,
      nativeHost: false,
      instanceId: this.runtime.instanceId,
      startedAt: this.runtime.startedAt,
      uptimeSeconds: Math.max(0, Math.floor((this.now().getTime() - new Date(this.runtime.startedAt).getTime()) / 1000)),
      providers: Object.keys(this.config.executors).length,
      stats,
      quota: { known: false, remaining: null, unit: null, source: 'unavailable' },
      schemaVersion: this.schemaVersion
    };
  }

  providers() {
    return {
      providers: this._providerRecords().map((executor) => ({
        ...legacyProvider(executor),
        runtimeSource: `compat_${executor.type}`
      })),
      nativeHost: false
    };
  }

  provider(name) {
    const resolved = this._resolveProvider(name);
    const records = this._providerRecords();
    const record = records.find((item) => item.executorId === resolved.executorId);
    return {
      ...legacyProvider(record),
      id: resolved.requested,
      requestedId: resolved.requested,
      executorId: resolved.executorId,
      type: resolved.type,
      providerId: resolved.providerId,
      runtimeSource: resolved.runtimeSource,
      nativeHost: false
    };
  }

  models(name, query = {}) {
    const resolved = this._resolveProvider(name);
    let binding = null;
    if (query.sessionId) {
      binding = this._bindingBySession(resolved.requested, String(query.sessionId));
      if (!binding) {
        throw new WbxError('SESSION_NOT_VERIFIED', 'sessionId is not bound to this provider', { status: 400 });
      }
      if (query.workspace) {
        const workspace = this.guard.resolveWorkspace(String(query.workspace));
        if (workspace !== binding.workspace) {
          throw new WbxError('SESSION_WORKSPACE_MISMATCH', 'sessionId is bound to a different workspace', { status: 409 });
        }
      }
    }
    const rows = this._catalogRows(resolved.executorId);
    return {
      provider: resolved.requested,
      executorId: resolved.executorId,
      providerType: resolved.type,
      runtimeSource: resolved.runtimeSource,
      nativeHost: false,
      models: rows.map((row) => legacyModel(row, binding?.model_id ?? null))
    };
  }

  workspaces(name) {
    const resolved = this._resolveProvider(name);
    const rows = this.db.all('SELECT * FROM legacy_workspace_bindings WHERE provider = ? ORDER BY updated_at DESC', resolved.requested);
    return {
      provider: resolved.requested,
      executorId: resolved.executorId,
      providerType: resolved.type,
      nativeHost: false,
      workspaces: rows.map(legacyBinding)
    };
  }

  bindWorkspace(name, body = {}) {
    if (!isPlainObject(body)) throw new WbxError('VALIDATION_FAILED', 'request body must be a JSON object', { status: 400 });
    const resolved = this._resolveProvider(name);
    const workspace = this.guard.resolveWorkspace(requireString(body.workspace, 'workspace', 1024));
    const requestedSession = optionalString(body.sessionId, 'sessionId', 200);
    const title = optionalString(body.title, 'title', 200);
    const modelSelector = body.model ?? body.modelId ?? null;
    let modelRow = null;
    if (modelSelector !== null && modelSelector !== undefined) {
      modelRow = this._findModel(resolved.executorId, String(modelSelector));
      if (!modelRow) {
        throw new WbxError('MODEL_UNVERIFIED', `Model is not configured for provider ${resolved.requested}: ${modelSelector}`, { status: 400 });
      }
    }

    if (requestedSession) {
      const bySession = this._bindingBySession(resolved.requested, requestedSession);
      if (!bySession) {
        throw new WbxError('SESSION_NOT_VERIFIED', 'A new sessionId cannot be verified without an existing binding for this provider', { status: 400 });
      }
      if (bySession.workspace !== workspace) {
        throw new WbxError('SESSION_WORKSPACE_MISMATCH', 'sessionId is bound to a different workspace', { status: 409 });
      }
    }

    const existing = this._binding(resolved.requested, workspace);
    const now = this.now().toISOString();
    if (existing) {
      if (requestedSession && requestedSession !== existing.session_id) {
        throw new WbxError('SESSION_WORKSPACE_MISMATCH', 'sessionId does not match the workspace binding', { status: 409 });
      }
      const modelId = modelRow ? modelRow.modelId : existing.model_id;
      const nextTitle = title !== null ? title : existing.title;
      this.db.run(
        'UPDATE legacy_workspace_bindings SET model_id = ?, title = ?, revision = revision + 1, updated_at = ? WHERE provider = ? AND workspace = ?',
        modelId, nextTitle, now, resolved.requested, workspace
      );
      return legacyBinding(this._binding(resolved.requested, workspace));
    }

    const sessionId = requestedSession ?? this._newSessionId(resolved.requested, workspace);
    this.db.run(
      `INSERT INTO legacy_workspace_bindings(provider, workspace, session_id, model_id, title, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      resolved.requested, workspace, sessionId, modelRow?.modelId ?? null, title, now, now
    );
    return legacyBinding(this._binding(resolved.requested, workspace));
  }

  _resolveRunWorkspace(resolved, body) {
    if (body.workspace !== undefined && body.workspace !== null) {
      const workspace = this.guard.resolveWorkspace(String(body.workspace));
      const binding = this._binding(resolved.requested, workspace);
      if (body.sessionId) {
        if (!binding) {
          throw new WbxError('SESSION_NOT_VERIFIED', 'sessionId is not bound to this provider/workspace', { status: 400 });
        }
        if (binding.session_id !== String(body.sessionId)) {
          throw new WbxError('SESSION_WORKSPACE_MISMATCH', 'sessionId does not match the workspace binding', { status: 409 });
        }
      }
      return { workspace, binding };
    }
    if (body.sessionId) {
      const binding = this._bindingBySession(resolved.requested, String(body.sessionId));
      if (!binding) {
        throw new WbxError('SESSION_NOT_VERIFIED', 'sessionId is not bound to this provider', { status: 400 });
      }
      return { workspace: binding.workspace, binding };
    }
    const bindings = this.db.all('SELECT * FROM legacy_workspace_bindings WHERE provider = ? ORDER BY updated_at DESC', resolved.requested);
    if (bindings.length === 1) return { workspace: bindings[0].workspace, binding: bindings[0] };
    if (bindings.length > 1) {
      throw new WbxError('WORKSPACE_REQUIRED', 'Multiple workspaces are bound for this provider; specify workspace or sessionId', { status: 400 });
    }
    // Legacy docs: omitting workspace allocates an isolated directory for
    // questions/text and standalone tasks. Use a deterministic directory so a
    // retry with the same idempotency key resolves to the same workspace.
    const key = body.idempotencyKey ?? body.operationId ?? randomId('legacy-auto');
    const safe = sha256(`${resolved.requested}\0${String(key)}`).slice(0, 24);
    const baseRoot = Array.isArray(this.config.workspaceRoots) && this.config.workspaceRoots.length > 0
      ? this.config.workspaceRoots[0]
      : path.join(this.config.dataDir, 'legacy-workspaces');
    const directory = path.join(baseRoot, '.legacy-workspaces', safe);
    fs.mkdirSync(directory, { recursive: true });
    return { workspace: this.guard.resolveWorkspace(directory), binding: null };
  }

  _ensureRunBinding(resolved, workspace, existing, body, modelRow, title) {
    if (existing) {
      if (body.sessionId && existing.session_id !== String(body.sessionId)) {
        throw new WbxError('SESSION_WORKSPACE_MISMATCH', 'sessionId does not match the workspace binding', { status: 409 });
      }
      if (existing.model_id && modelRow && existing.model_id !== modelRow.modelId) {
        throw new WbxError('MODEL_CHANGE_UNSUPPORTED', 'Changing the model requires bindWorkspace; this run will not silently switch models', {
          status: 409,
          details: { boundModel: existing.model_id, requestedModel: modelRow.modelId }
        });
      }
      if (!existing.model_id && modelRow) {
        this.db.run(
          'UPDATE legacy_workspace_bindings SET model_id = ?, updated_at = ? WHERE provider = ? AND workspace = ?',
          modelRow.modelId, this.now().toISOString(), resolved.requested, workspace
        );
      }
      return this._binding(resolved.requested, workspace);
    }
    if (body.sessionId) {
      throw new WbxError('SESSION_NOT_VERIFIED', 'sessionId is not bound to this provider/workspace', { status: 400 });
    }
    const now = this.now().toISOString();
    const sessionId = this._newSessionId(resolved.requested, workspace);
    this.db.run(
      `INSERT INTO legacy_workspace_bindings(provider, workspace, session_id, model_id, title, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      resolved.requested, workspace, sessionId, modelRow?.modelId ?? null, title ?? null, now, now
    );
    return this._binding(resolved.requested, workspace);
  }

  _outputCheck(taskId, output) {
    const dbFile = this.runtime.db.file;
    if (!dbFile || dbFile === ':memory:') return null;
    return {
      name: 'legacy-output-contract',
      executable: process.execPath,
      args: [LEGACY_CHECK_SCRIPT, '--db', dbFile, '--task', taskId, '--output', output],
      cwd: '.',
      timeoutSeconds: 60
    };
  }

  _checksForSubmit(taskId, body, output) {
    const contract = isPlainObject(body.contract) ? body.contract : {};
    const semantic = [
      ...(Array.isArray(body.requiredChecks) ? body.requiredChecks : []),
      ...(Array.isArray(contract.requiredChecks) ? contract.requiredChecks : []),
      ...(Array.isArray(contract.checks) ? contract.checks : []),
      ...(Array.isArray(contract.semanticChecks) ? contract.semanticChecks : [])
    ];
    if (semantic.length > 0) {
      throw new WbxError('UNSUPPORTED_CONTRACT', 'Semantic/native legacy checks cannot be mapped to command checks', {
        status: 400,
        details: { unsupported: 'requiredChecks/semanticChecks' }
      });
    }
    const checks = [];
    const outputCheck = this._outputCheck(taskId, output);
    if (outputCheck) checks.push(outputCheck);
    const commands = body.acceptanceCommands ?? contract.acceptanceCommands;
    checks.push(...normalizeAcceptanceChecks(commands, checks.length));
    return checks;
  }

  submit(providerName, body = {}) {
    if (!isPlainObject(body)) throw new WbxError('VALIDATION_FAILED', 'request body must be a JSON object', { status: 400 });
    if (providerName && body.provider && String(body.provider) !== providerName) {
      throw new WbxError('PROVIDER_MISMATCH', 'provider in route and body do not match', { status: 400 });
    }
    const contract = isPlainObject(body.contract) ? body.contract : {};
    const resolved = this._resolveProvider(providerName ?? body.provider ?? null);
    if (resolved.type === 'dsh') {
      throw new WbxError('DSH_UNSUPPORTED', 'Legacy submit has no plan/revision/session contract for DSH; use the modern task API', { status: 400 });
    }
    if (body.taskId && contract.taskId && String(body.taskId) !== String(contract.taskId)) {
      throw new WbxError('VALIDATION_FAILED', 'taskId in body and contract do not match', { status: 400 });
    }
    const idempotencyKey = requireString(body.idempotencyKey ?? body.operationId, 'idempotencyKey', 200);
    const output = assertLegacyOutput(body.output ?? 'text');
    const operationId = `legacy_run_${sha256(idempotencyKey).slice(0, 40)}`;
    const taskId = body.taskId ?? contract.taskId ?? `legacy_${sha256(operationId).slice(0, 24)}`;
    const objective = requireString(body.objective ?? body.task ?? contract.objective, 'objective', 100000);
    const constraints = body.constraints ?? contract.constraints;
    const requestedTimeout = body.timeoutSeconds ?? contract.timeoutSeconds ?? 1800;
    const timeoutNumber = Number(requestedTimeout);
    if (!Number.isInteger(timeoutNumber) || timeoutNumber < 10 || timeoutNumber > 86400) {
      throw new WbxError('VALIDATION_FAILED', 'timeoutSeconds must be an integer between 10 and 86400', { status: 400 });
    }
    // Legacy WorkBuddy contracts use workspaceId. This surface only has path
    // based workspaces, so an ID must resolve as an existing allowed path;
    // silently allocating an unrelated directory would widen the request.
    const workspaceSelector = body.workspace ?? body.workspaceId ?? contract.workspaceId;
    const sessionId = body.sessionId ?? contract.sessionId;
    const workspaceBody = {
      ...body,
      ...(workspaceSelector !== undefined ? { workspace: workspaceSelector } : {}),
      ...(sessionId !== undefined ? { sessionId } : {})
    };
    const { workspace, binding: existing } = this._resolveRunWorkspace(resolved, workspaceBody);

    let modelRow = null;
    const requestedModel = body.model ?? contract.model;
    if (requestedModel !== undefined && requestedModel !== null) {
      modelRow = this._findModel(resolved.executorId, String(requestedModel));
      if (!modelRow) {
        throw new WbxError('MODEL_UNVERIFIED', `Model is not configured for provider ${resolved.requested}: ${requestedModel}`, { status: 400 });
      }
      if (existing?.model_id && existing.model_id !== modelRow.modelId) {
        throw new WbxError('MODEL_CHANGE_UNSUPPORTED', 'Changing the model requires bindWorkspace', { status: 409 });
      }
    } else if (existing?.model_id) {
      modelRow = this._findModel(resolved.executorId, existing.model_id);
      if (!modelRow) {
        throw new WbxError('MODEL_UNVERIFIED', `Bound model is not configured: ${existing.model_id}`, { status: 400 });
      }
    } else {
      const rows = this._catalogRows(resolved.executorId);
      if (rows.length === 1) modelRow = rows[0];
    }
    if (!modelRow) {
      throw new WbxError('MODEL_REQUIRED', 'model is required; the provider exposes more than one model', { status: 400 });
    }

    const title = body.title ?? contract.title ?? existing?.title ?? null;
    const binding = this._ensureRunBinding(resolved, workspace, existing, workspaceBody, modelRow, title);
    let scope = ['**'];
    if (contract.scope !== undefined) {
      const allowedChanges = contract.scope?.allowedChanges;
      if (!Array.isArray(allowedChanges) || allowedChanges.length === 0) {
        throw new WbxError('UNSUPPORTED_CONTRACT', 'contract.scope.allowedChanges must be a non-empty array of paths', {
          status: 400,
          details: { unsupported: 'contract.scope' }
        });
      }
      scope = allowedChanges.map((item) => String(item));
    } else if (body.scope !== undefined) {
      if (!Array.isArray(body.scope) || body.scope.length === 0) {
        throw new WbxError('VALIDATION_FAILED', 'scope must be a non-empty array', { status: 400 });
      }
      scope = body.scope.map((item) => String(item));
    }
    const selection = {
      executorId: modelRow.executorId,
      connectionId: modelRow.connectionId,
      providerId: modelRow.providerId,
      modelId: modelRow.modelId,
      reasoningEffort: modelRow.reasoningEfforts?.[0] ?? 'none'
    };
    const checks = this._checksForSubmit(taskId, body, output);
    const contractInput = {
      taskId,
      title: title ?? `Legacy run ${taskId}`,
      objective: objectiveWithConstraints(objective, constraints),
      workspace,
      scope,
      execution: selection,
      checks,
      timeoutSeconds: timeoutNumber,
      maxAttempts: body.maxAttempts ?? contract.maxAttempts ?? 3,
      policy: { selectionMode: 'user_choice', requireFree: false, allowedModels: [] },
      metadata: {
        legacy: {
          provider: resolved.requested,
          idempotencyKey,
          output,
          sessionId: binding.session_id,
          modelId: modelRow.modelId,
          nativeHost: false
        }
      }
    };

    let view;
    try {
      view = this.service.createTask(contractInput, { operationId, actor: 'legacy' });
    } catch (error) {
      throw asWbxError(error);
    }

    let row = this.db.get('SELECT * FROM legacy_runs WHERE task_id = ?', view.id);
    if (row) {
      if (row.idempotency_key !== idempotencyKey) {
        throw new WbxError('OPERATION_CONFLICT', 'idempotencyKey is already associated with a different legacy run', { status: 409 });
      }
      return legacyRun(view, this._metaFromRow(row, view));
    }
    const now = this.now().toISOString();
    this.db.run(
      `INSERT INTO legacy_runs(task_id, provider, output, idempotency_key, session_id, model_id, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      view.id, resolved.requested, output, idempotencyKey, binding.session_id, modelRow.modelId, title, now, now
    );
    row = this.db.get('SELECT * FROM legacy_runs WHERE task_id = ?', view.id);
    return legacyRun(view, this._metaFromRow(row, view));
  }

  get(id) {
    const view = this.service.getTaskView(id);
    return legacyRun(view, this._metaForView(view));
  }

  status(id) {
    const view = this.service.getTaskView(id);
    const meta = this._metaForView(view);
    return legacyStatusView(view, meta);
  }

  list(query = {}) {
    const limit = clampInt(query.limit, 1, 100, 100);
    const offset = clampInt(query.offset, 0, 100000, 0);
    const statusFilter = typeof query.status === 'string' && query.status.length > 0 ? query.status : null;
    let provider = null;
    if (query.provider) provider = this._resolveProvider(String(query.provider)).requested;

    let taskIds;
    if (provider) {
      taskIds = this.db.all('SELECT task_id FROM legacy_runs WHERE provider = ? ORDER BY created_at DESC', provider).map((row) => row.task_id);
    } else {
      taskIds = this.db.all('SELECT task_id FROM legacy_runs ORDER BY created_at DESC').map((row) => row.task_id);
    }
    const runs = [];
    for (const taskId of taskIds) {
      let view;
      try {
        view = this.service.getTaskView(taskId);
      } catch {
        continue;
      }
      const run = legacyRun(view, this._metaForView(view));
      if (statusFilter && run.status !== statusFilter) continue;
      runs.push(run);
    }
    return {
      runs: runs.slice(offset, offset + limit),
      total: runs.length,
      limit,
      offset,
      nativeHost: false
    };
  }

  events(id, query = {}) {
    const view = this.service.getTaskView(id);
    const after = clampInt(query.after, 0, Number.MAX_SAFE_INTEGER, 0);
    const limit = clampInt(query.limit, 1, 100, 100);
    const page = this.service.listEvents(id, { after, limit });
    return {
      run: legacyRun(view, this._metaForView(view)),
      events: page.events,
      nextCursor: page.nextCursor,
      nativeHost: false
    };
  }

  async wait(id, query = {}) {
    this.service.getTaskView(id);
    const timeoutSeconds = clampInt(query.timeoutSeconds, 0, 50, 45);
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (true) {
      const run = this.get(id);
      const view = this.service.getTaskView(id);
      // needs_review is written before the shared service finishes running the
      // contract checks. A legacy "completed" run must not be reported until
      // the review for the current attempt exists (or the output contract has
      // already failed), otherwise accept/rework can race the checks.
      const checksStillRunning = run.status === 'completed'
        && view.state === 'needs_review'
        && !view.latestReview
        && run.error?.code !== 'INVALID_OUTPUT';
      if (WAIT_TERMINAL.has(run.status) && !checksStillRunning) return { run, timedOut: false };
      if (Date.now() >= deadline) return { run, timedOut: true };
      await sleep(200);
    }
  }

  cancel(id, body = {}) {
    if (!isPlainObject(body)) throw new WbxError('VALIDATION_FAILED', 'request body must be a JSON object', { status: 400 });
    const view = this.service.getTaskView(id);
    const operationId = typeof body.operationId === 'string' && body.operationId.length > 0
      ? body.operationId
      : typeof body.idempotencyKey === 'string' && body.idempotencyKey.length > 0
        ? `legacy_cancel_${sha256(body.idempotencyKey).slice(0, 40)}`
        : randomId('legacy-cancel');
    const expectedRevision = body.expectedRevision ?? view.revision;
    const expectedAttemptId = body.expectedAttemptId ?? view.currentAttempt?.id ?? null;
    const reason = optionalString(body.reason, 'reason', 4000) ?? 'legacy_cancel';
    const updated = this.service.requestCancel(id, {
      operationId,
      expectedRevision,
      expectedAttemptId,
      reason,
      actor: 'legacy'
    });
    return legacyRun(updated, this._metaForView(updated));
  }

  rework(id, body = {}) {
    if (!isPlainObject(body)) throw new WbxError('VALIDATION_FAILED', 'request body must be a JSON object', { status: 400 });
    const view = this.service.getTaskView(id);
    const feedback = requireString(body.feedback ?? body.note ?? body.reason, 'feedback', 100000);
    if (body.model !== undefined && body.model !== null) {
      const modelRow = this._findModel(view.execution.executorId, String(body.model));
      if (!modelRow) {
        throw new WbxError('MODEL_UNVERIFIED', `Model is not configured: ${body.model}`, { status: 400 });
      }
      if (modelRow.modelId !== view.execution.modelId) {
        throw new WbxError('MODEL_CHANGE_UNSUPPORTED', 'Changing the model on rework is not supported; use the modern task API or submit a new run', {
          status: 409,
          details: { currentModel: view.execution.modelId, requestedModel: modelRow.modelId }
        });
      }
    }
    const operationId = typeof body.operationId === 'string' && body.operationId.length > 0
      ? body.operationId
      : `legacy_rework_${sha256(`${id}\0${feedback}\0${view.revision}`).slice(0, 32)}`;
    const existingFeedback = this.db.get('SELECT * FROM legacy_feedback WHERE operation_id = ?', operationId);
    if (existingFeedback && existingFeedback.task_id !== id) {
      throw new WbxError('OPERATION_CONFLICT', 'operationId is already associated with a different task', { status: 409 });
    }
    const expectedRevision = body.expectedRevision ?? view.revision;
    const expectedAttemptId = body.expectedAttemptId ?? view.currentAttempt?.id ?? null;
    const updated = this.service.requestRework(id, {
      operationId,
      expectedRevision,
      expectedAttemptId,
      reason: feedback.slice(0, 4000),
      actor: 'legacy'
    });
    this.db.run(
      `INSERT INTO legacy_feedback(operation_id, task_id, kind, feedback, created_at)
       VALUES (?, ?, 'rework', ?, ?)
       ON CONFLICT(operation_id) DO UPDATE SET feedback = excluded.feedback, created_at = excluded.created_at`,
      operationId, id, feedback, this.now().toISOString()
    );
    return legacyRun(updated, this._metaForView(updated));
  }

  continueTask(id, body = {}) {
    if (!isPlainObject(body)) throw new WbxError('VALIDATION_FAILED', 'request body must be a JSON object', { status: 400 });
    const view = this.service.getTaskView(id);
    const feedback = requireString(body.feedback ?? body.input ?? body.note, 'feedback', 100000);
    const operationId = typeof body.operationId === 'string' && body.operationId.length > 0
      ? body.operationId
      : `legacy_continue_${sha256(`${id}\0${feedback}\0${view.revision}`).slice(0, 32)}`;
    const expectedRevision = body.expectedRevision ?? view.revision;
    const expectedAttemptId = body.expectedAttemptId ?? view.currentAttempt?.id ?? null;
    let updated;
    if (view.state === 'waiting_input') {
      updated = this.service.resumeTask(id, {
        operationId,
        expectedRevision,
        expectedAttemptId,
        input: feedback,
        actor: 'legacy'
      });
    } else if (view.state === 'needs_review' || view.state === 'failed') {
      updated = this.rework(id, { ...body, feedback, operationId });
    } else {
      throw new WbxError('INVALID_TRANSITION', `Task cannot be continued from ${view.state}`, { status: 409 });
    }
    this.db.run(
      `INSERT INTO legacy_feedback(operation_id, task_id, kind, feedback, created_at)
       VALUES (?, ?, 'continue', ?, ?)
       ON CONFLICT(operation_id) DO UPDATE SET feedback = excluded.feedback, created_at = excluded.created_at`,
      operationId, id, feedback, this.now().toISOString()
    );
    return legacyRun(updated, this._metaForView(updated));
  }

  accept(id, body = {}) {
    if (!isPlainObject(body)) throw new WbxError('VALIDATION_FAILED', 'request body must be a JSON object', { status: 400 });
    const view = this.service.getTaskView(id);
    const note = optionalString(body.note ?? body.summary ?? body.feedback, 'note', 100000) ?? '';
    const evidence = body.evidence;
    const hasEvidence = evidence !== undefined && evidence !== null && !(typeof evidence === 'string' && evidence.length === 0);
    if (note.length === 0 && !hasEvidence) {
      throw new WbxError('EVIDENCE_REQUIRED', 'Legacy acceptance requires a note or evidence', { status: 400 });
    }
    const evidenceJson = serializeEvidence(evidence);
    const baseOperationId = typeof body.operationId === 'string' && body.operationId.length > 0
      ? body.operationId
      : `legacy_accept_${sha256(`${id}\0${note}\0${evidenceJson ?? ''}\0${body.reviewId ?? ''}`).slice(0, 36)}`;
    if (baseOperationId.length > 190) {
      throw new WbxError('VALIDATION_FAILED', 'operationId must be at most 190 characters for legacy acceptance', { status: 400 });
    }

    let marker = this.db.get('SELECT * FROM legacy_accept_evidence WHERE operation_id = ?', baseOperationId);
    if (marker && marker.task_id !== id) {
      throw new WbxError('OPERATION_CONFLICT', 'operationId is already associated with a different task', { status: 409 });
    }
    if (view.state === 'accepted') {
      return legacyRun(view, this._metaForView(view));
    }

    const refresh = () => this.service.getTaskView(id);
    const acceptExisting = (reviewId, current, useProvidedRevision = true) => {
      const accepted = this.service.acceptTask(id, {
        operationId: baseOperationId,
        expectedRevision: useProvidedRevision ? (body.expectedRevision ?? current.revision) : current.revision,
        expectedAttemptId: useProvidedRevision ? (body.expectedAttemptId ?? current.currentAttempt?.id ?? null) : (current.currentAttempt?.id ?? null),
        reviewId,
        actor: 'legacy'
      });
      return legacyRun(accepted, this._metaForView(accepted));
    };

    if (body.reviewId) {
      const current = refresh();
      const reviewId = requireString(body.reviewId, 'reviewId', 200);
      this.db.run(
        `INSERT INTO legacy_accept_evidence(operation_id, task_id, review_id, note, evidence_json, expected_revision, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(operation_id) DO UPDATE SET review_id = excluded.review_id, note = excluded.note,
           evidence_json = excluded.evidence_json, expected_revision = excluded.expected_revision, created_at = excluded.created_at`,
        baseOperationId, id, reviewId, note, evidenceJson, current.revision, this.now().toISOString()
      );
      return acceptExisting(reviewId, current);
    }

    if (marker?.review_id) {
      const current = refresh();
      if (current.state === 'needs_review' && current.latestReview?.id === marker.review_id) {
        return acceptExisting(marker.review_id, current, false);
      }
    }

    const current = refresh();
    const existingReviewId = current.latestReview?.id ?? null;
    if (!existingReviewId) {
      // A note supplied by the legacy client is evidence, not proof that a
      // separate reviewer approved the attempt.  Never synthesize an
      // independent review from caller-controlled text.
      throw new WbxError('CHECKS_INCOMPLETE', 'Legacy acceptance requires an existing independent review for the current attempt', { status: 409 });
    }
    this.db.run(
      `INSERT INTO legacy_accept_evidence(operation_id, task_id, review_id, note, evidence_json, expected_revision, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(operation_id) DO UPDATE SET review_id = excluded.review_id, note = excluded.note,
         evidence_json = excluded.evidence_json, expected_revision = excluded.expected_revision, created_at = excluded.created_at`,
      baseOperationId, id, existingReviewId, note, evidenceJson, current.revision, this.now().toISOString()
    );
    return acceptExisting(existingReviewId, current);
  }

  artifact(id, index) {
    const view = this.service.getTaskView(id);
    const position = Number(index);
    if (!Number.isInteger(position) || position < 0 || position >= view.artifacts.length) {
      throw new WbxError('ARTIFACT_NOT_FOUND', `Artifact index ${index} is not available`, { status: 404 });
    }
    const artifact = view.artifacts[position];
    const filePath = this.guard.resolveInside(view.workspace, artifact.path, { name: 'artifact', mustExist: true });
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      throw new WbxError('ARTIFACT_NOT_FOUND', `Artifact is not a regular file: ${artifact.path}`, { status: 404 });
    }
    return {
      index: position,
      name: artifact.name ?? path.basename(filePath),
      path: filePath,
      size: stat.size,
      sha256: artifact.sha256 ?? null
    };
  }

  reviews(id) {
    const view = this.service.getTaskView(id);
    return {
      run: legacyRun(view, this._metaForView(view)),
      reviews: this.service.listReviews(id)
    };
  }

  getOperation(operationId) {
    const row = this.db.get('SELECT * FROM operations WHERE operation_id = ?', String(operationId));
    if (!row) return { found: false, operationId: String(operationId) };
    let response = null;
    try {
      response = JSON.parse(row.response_json);
    } catch {
      response = null;
    }
    return {
      found: true,
      operationId: row.operation_id,
      taskId: row.task_id,
      kind: row.kind,
      response,
      createdAt: row.created_at
    };
  }

  operationRecovery(operationId) {
    const operation = this.getOperation(operationId);
    if (!operation.found) {
      return { ...operation, recovery: 'unknown', note: 'No completed operation is recorded; do not retry blindly.' };
    }
    let run = null;
    if (operation.taskId) {
      try {
        run = this.get(operation.taskId);
      } catch {
        run = null;
      }
    }
    return { ...operation, recovery: run ? 'observed' : 'unknown', run };
  }
}

export function createLegacyService(runtime, options = {}) {
  return new LegacyService(runtime, options);
}

export function getLegacyService(runtime) {
  let service = SERVICES.get(runtime);
  if (!service) {
    service = new LegacyService(runtime);
    SERVICES.set(runtime, service);
  }
  return service;
}
