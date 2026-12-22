import { WbxError, randomId } from '../util.mjs';
import { ensureResourceSchema, ACTIVE_TASK_STATES } from './schema.mjs';
import {
  isoFromMs,
  parseTimeMs,
  safeId,
  sanitizeError,
  sanitizeJson,
  sanitizeRecord,
  sanitizeText
} from './sanitize.mjs';
import { makeSourceDescriptor, normalizeObservation } from './normalize.mjs';
import {
  calculateKnownModelCost,
  canEnforceHardCostCap as capabilityAllowsHardCostCap,
  hardCostCapDecision as hardCapDecisionFor,
  requireHardCostCap as assertHardCostCap
} from './pricing.mjs';

const DEFAULT_OPTIONS = Object.freeze({
  pollIntervalMs: 30_000,
  ttlMs: 60_000,
  quotaTtlMs: 60_000,
  creditTtlMs: 300_000,
  capacityTtlMs: 15_000,
  timeoutMs: 8_000,
  backoffBaseMs: 1_000,
  backoffMaxMs: 60_000
});

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function readOptions(config, overrides = {}) {
  const configured = config?.resources ?? config?.resourceMonitor ?? config?.resource_observations ?? {};
  const direct = {
    pollIntervalMs: overrides.pollIntervalMs,
    ttlMs: overrides.ttlMs,
    quotaTtlMs: overrides.quotaTtlMs,
    creditTtlMs: overrides.creditTtlMs,
    capacityTtlMs: overrides.capacityTtlMs,
    timeoutMs: overrides.timeoutMs,
    backoffBaseMs: overrides.backoffBaseMs,
    backoffMaxMs: overrides.backoffMaxMs
  };
  const nested = overrides.options && typeof overrides.options === 'object' ? overrides.options : {};
  const merged = { ...configured, ...nested, ...Object.fromEntries(Object.entries(direct).filter(([, value]) => value !== undefined)) };
  const ttlMs = positiveInt(merged.ttlMs, DEFAULT_OPTIONS.ttlMs);
  const backoffBaseMs = positiveInt(merged.backoffBaseMs, DEFAULT_OPTIONS.backoffBaseMs);
  const backoffMaxMs = Math.max(backoffBaseMs, positiveInt(merged.backoffMaxMs, DEFAULT_OPTIONS.backoffMaxMs));
  return {
    pollIntervalMs: Math.max(10, positiveInt(merged.pollIntervalMs ?? merged.pollMs ?? merged.intervalMs, DEFAULT_OPTIONS.pollIntervalMs)),
    ttlMs,
    quotaTtlMs: positiveInt(merged.quotaTtlMs, ttlMs),
    creditTtlMs: positiveInt(merged.creditTtlMs, Math.max(ttlMs, DEFAULT_OPTIONS.creditTtlMs)),
    capacityTtlMs: positiveInt(merged.capacityTtlMs, Math.min(ttlMs, DEFAULT_OPTIONS.capacityTtlMs)),
    timeoutMs: Math.max(1, positiveInt(merged.timeoutMs ?? merged.requestTimeoutMs, DEFAULT_OPTIONS.timeoutMs)),
    backoffBaseMs,
    backoffMaxMs
  };
}

function normalizeProviderMap(value) {
  const map = new Map();
  if (!value) return map;
  if (value instanceof Map) {
    for (const [key, provider] of value) if (typeof provider === 'function') map.set(String(key), provider);
    return map;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === 'object' && typeof item.provider === 'function' && item.id !== undefined) {
        map.set(String(item.id), item.provider);
      }
    }
    return map;
  }
  if (typeof value === 'object') {
    for (const [key, provider] of Object.entries(value)) if (typeof provider === 'function') map.set(key, provider);
  }
  return map;
}

function normalizeExecutors(executors) {
  if (executors instanceof Map) return new Map(executors);
  if (executors && typeof executors === 'object') return new Map(Object.entries(executors));
  return new Map();
}

function endpointAllowed(endpoint, executorConfig) {
  if (typeof endpoint !== 'string' || endpoint.length === 0) return { allowed: false, url: null };
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    return { allowed: false, url: null };
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return { allowed: false, url: null };
  if (parsed.username || parsed.password) return { allowed: false, url: null };
  const host = parsed.hostname.toLowerCase();
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (loopback) return { allowed: true, url: parsed };
  const configuredEndpoint = executorConfig?.endpoint ?? executorConfig?.cancelEndpoint ?? null;
  if (typeof configuredEndpoint === 'string') {
    try {
      const configured = new URL(configuredEndpoint);
      if (configured.protocol === parsed.protocol && configured.origin === parsed.origin) {
        return { allowed: true, url: parsed };
      }
    } catch {
      // Fall through to deny.
    }
  }
  return { allowed: false, url: null };
}

function parseJsonColumn(value) {
  if (value === null || value === undefined) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function numeric(value) {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export class ResourceMonitor {
  constructor({
    db,
    executors = new Map(),
    config = {},
    now = () => new Date(),
    logger = null,
    quotaProviders = null,
    creditProviders = null,
    capacityProvider = null,
    fetchImpl = null,
    ...overrides
  } = {}) {
    this.db = db;
    this.config = config ?? {};
    this.executors = normalizeExecutors(executors);
    this.now = typeof now === 'function' ? now : () => new Date(now);
    this.logger = logger;
    this.options = readOptions(this.config, overrides);
    this.fetchImpl = fetchImpl ?? globalThis.fetch;
    this.quotaProviders = normalizeProviderMap(quotaProviders ?? overrides.options?.quotaProviders);
    this.creditProviders = normalizeProviderMap(creditProviders ?? overrides.options?.creditProviders);
    this.capacityProvider = capacityProvider ?? overrides.options?.capacityProvider ?? null;
    this._inflight = null;
    this._timer = null;
    this._started = false;
    this._sources = null;
    this._collectionCount = 0;
    this._lastCollection = null;
    ensureResourceSchema(db);
  }

  _nowMs() {
    const value = this.now();
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : Date.now();
    const parsed = parseTimeMs(value);
    return parsed === null ? Date.now() : parsed;
  }

  _nowIso() {
    return isoFromMs(this._nowMs());
  }

  _ttlFor(kind) {
    if (kind === 'quota') return this.options.quotaTtlMs;
    if (kind === 'credit') return this.options.creditTtlMs;
    if (kind === 'capacity') return this.options.capacityTtlMs;
    return this.options.ttlMs;
  }

  _executorConfig(executorId, executor) {
    return this.config?.executors?.[executorId] ?? executor?.config ?? {};
  }

  _fetchJsonEndpoint(endpoint, executorConfig, signal) {
    const check = endpointAllowed(endpoint, executorConfig);
    if (!check.allowed) {
      throw new WbxError('RESOURCE_ENDPOINT_NOT_ALLOWED', 'Resource endpoint must be loopback or on the configured connection origin.', { status: 400 });
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new WbxError('RESOURCE_FETCH_UNAVAILABLE', 'No fetch implementation is available for the configured resource endpoint.', { status: 500 });
    }
    const headers = { accept: 'application/json' };
    if (executorConfig?.headers && typeof executorConfig.headers === 'object') {
      for (const [key, value] of Object.entries(executorConfig.headers)) {
        if (key.toLowerCase() === 'authorization') continue;
        if (typeof value === 'string') headers[key] = value;
      }
    }
    return (async () => {
      const response = await this.fetchImpl(check.url.href, { method: 'GET', headers, signal, redirect: 'error' });
      if (!response.ok) {
        throw new WbxError('RESOURCE_HTTP_ERROR', `Resource endpoint returned HTTP ${response.status}`, { status: 502, retryable: true });
      }
      const text = await response.text();
      let json;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        throw new WbxError('RESOURCE_PROTOCOL_ERROR', 'Resource endpoint returned invalid JSON', { status: 502 });
      }
      if (json === null) throw new WbxError('RESOURCE_PROTOCOL_ERROR', 'Resource endpoint returned an empty response', { status: 502 });
      return json;
    })();
  }

  async _invokeWithTimeout(fn, timeoutMs) {
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new WbxError('RESOURCE_TIMEOUT', `Resource collection timed out after ${timeoutMs}ms`, { status: 504, retryable: true }));
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        Promise.resolve().then(() => fn(controller.signal)),
        timeout
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  _getSources() {
    if (this._sources) return this._sources;
    const sources = new Map();
    const configuredExecutors = this.config?.executors ?? {};

    const addSource = (source) => {
      if (!sources.has(source.sourceKey)) sources.set(source.sourceKey, source);
    };

    const usedQuotaProviders = new Set();
    const usedCreditProviders = new Set();

    for (const [executorId, executor] of this.executors) {
      const executorConfig = this._executorConfig(executorId, executor);
      const connectionId = executorConfig.connectionId ?? executor?.connectionId ?? 'local';
      const providerId = executorConfig.providerId ?? executor?.providerId ?? executorId;
      const injectedQuota = this.quotaProviders.get(executorId) ?? null;
      const hasQuotaMethod = typeof executor?.quota === 'function';
      const quotaEndpoint = executor?.quotaEndpoint ?? executorConfig.quotaEndpoint ?? null;
      if (injectedQuota) usedQuotaProviders.add(executorId);
      const quotaOrigin = injectedQuota ? 'injected.quota' : hasQuotaMethod ? 'executor.quota' : quotaEndpoint ? 'executor.quotaEndpoint' : 'unconfigured.quota';
      addSource({
        sourceKey: `quota:${safeId(executorId, 'executor')}`,
        kind: 'quota',
        origin: quotaOrigin,
        executorId,
        connectionId,
        providerId,
        source: makeSourceDescriptor('quota', {
          executorId,
          connectionId,
          providerId,
          label: `executor:${executorId}/quota`,
          providerKind: quotaOrigin
        }),
        invoke: async (signal) => {
          if (injectedQuota) return injectedQuota({ executorId, executor, signal, config: executorConfig });
          if (hasQuotaMethod) return executor.quota();
          if (quotaEndpoint) return this._fetchJsonEndpoint(quotaEndpoint, executorConfig, signal);
          return { known: false, remaining: null, unit: null, source: null, note: 'No quota observation method is configured for this executor.' };
        }
      });

      const injectedCredit = this.creditProviders.get(executorId) ?? null;
      const creditMethod = typeof executor?.creditBalance === 'function'
        ? 'creditBalance'
        : typeof executor?.creditBalances === 'function'
          ? 'creditBalances'
          : typeof executor?.credits === 'function'
            ? 'credits'
            : null;
      const creditEndpoint = executor?.creditEndpoint ?? executorConfig.creditEndpoint ?? null;
      if (injectedCredit) usedCreditProviders.add(executorId);
      if (injectedCredit || creditMethod || creditEndpoint) {
        const creditOrigin = injectedCredit ? 'injected.credit' : creditMethod ? `executor.${creditMethod}` : 'executor.creditEndpoint';
        addSource({
          sourceKey: `credit:${safeId(executorId, 'executor')}`,
          kind: 'credit',
          origin: creditOrigin,
          executorId,
          connectionId,
          providerId,
          source: makeSourceDescriptor('credit', {
            executorId,
            connectionId,
            providerId,
            label: `executor:${executorId}/credits`,
            providerKind: creditOrigin
          }),
          invoke: async (signal) => {
            if (injectedCredit) return injectedCredit({ executorId, executor, signal, config: executorConfig });
            if (creditMethod) return executor[creditMethod]();
            if (creditEndpoint) return this._fetchJsonEndpoint(creditEndpoint, executorConfig, signal);
            return { known: false, remaining: null, unit: 'credits', note: 'No credit observation method is configured for this executor.' };
          }
        });
      }
    }

    for (const [providerId, provider] of this.quotaProviders) {
      if (usedQuotaProviders.has(providerId)) continue;
      const executorConfig = configuredExecutors[providerId] ?? {};
      addSource({
        sourceKey: `quota:${safeId(providerId, 'executor')}`,
        kind: 'quota',
        origin: 'injected.quota',
        executorId: providerId,
        connectionId: executorConfig.connectionId ?? 'custom',
        providerId: executorConfig.providerId ?? providerId,
        source: makeSourceDescriptor('quota', {
          executorId: providerId,
          connectionId: executorConfig.connectionId ?? 'custom',
          providerId: executorConfig.providerId ?? providerId,
          label: `source:${providerId}/quota`,
          providerKind: 'injected.quota'
        }),
        invoke: async (signal) => provider({ executorId: providerId, signal, config: executorConfig })
      });
    }

    for (const [providerId, provider] of this.creditProviders) {
      if (usedCreditProviders.has(providerId)) continue;
      const executorConfig = configuredExecutors[providerId] ?? {};
      addSource({
        sourceKey: `credit:${safeId(providerId, 'executor')}`,
        kind: 'credit',
        origin: 'injected.credit',
        executorId: providerId,
        connectionId: executorConfig.connectionId ?? 'custom',
        providerId: executorConfig.providerId ?? providerId,
        source: makeSourceDescriptor('credit', {
          executorId: providerId,
          connectionId: executorConfig.connectionId ?? 'custom',
          providerId: executorConfig.providerId ?? providerId,
          label: `source:${providerId}/credits`,
          providerKind: 'injected.credit'
        }),
        invoke: async (signal) => provider({ executorId: providerId, signal, config: executorConfig })
      });
    }

    const capacityLabel = this.capacityProvider ? 'capacity:provider' : 'capacity:scheduler-db';
    addSource({
      sourceKey: 'capacity:shared',
      kind: 'capacity',
      origin: this.capacityProvider ? 'capacity.provider' : 'capacity.scheduler-db',
      executorId: null,
      connectionId: null,
      providerId: null,
      source: makeSourceDescriptor('capacity', {
        label: capacityLabel,
        providerKind: this.capacityProvider ? 'injected' : 'scheduler'
      }),
      invoke: async (signal) => {
        if (!this.capacityProvider) return this._readDatabaseCapacity();
        if (typeof this.capacityProvider === 'function') return this.capacityProvider({ signal, config: this.config });
        if (typeof this.capacityProvider.getCapacity === 'function') return this.capacityProvider.getCapacity({ signal, config: this.config });
        if (typeof this.capacityProvider.capacity === 'function') return this.capacityProvider.capacity({ signal, config: this.config });
        throw new WbxError('CAPACITY_PROVIDER_INVALID', 'Injected capacity provider has no callable method.', { status: 500 });
      }
    });

    this._sources = [...sources.values()];
    return this._sources;
  }

  _readDatabaseCapacity() {
    const limit = Number.isFinite(this.config?.maxConcurrent) ? Number(this.config.maxConcurrent) : null;
    const placeholders = ACTIVE_TASK_STATES.map(() => '?').join(', ');
    const usedRow = this.db.get(`SELECT COUNT(*) AS count FROM tasks WHERE state IN (${placeholders})`, ...ACTIVE_TASK_STATES);
    const used = Number(usedRow?.count);
    if (!Number.isFinite(used)) throw new WbxError('CAPACITY_QUERY_FAILED', 'Capacity query did not return a numeric active-task count', { status: 500 });
    let queued = null;
    try {
      const queuedRow = this.db.get("SELECT COUNT(*) AS count FROM tasks WHERE state = 'queued'");
      queued = Number.isFinite(Number(queuedRow?.count)) ? Number(queuedRow.count) : null;
    } catch {
      queued = null;
    }
    return {
      known: limit !== null,
      used,
      limit,
      queued,
      observedAt: this._nowIso(),
      scope: 'shared',
      shared: true,
      note: limit === null ? 'maxConcurrent is unknown; free capacity is unknown, not zero.' : null
    };
  }

  _getState(sourceKey) {
    return this.db.get('SELECT * FROM resource_source_state WHERE source_key = ?', sourceKey) ?? null;
  }

  _updateState(stateKey, source, patch = {}) {
    const current = this._getState(stateKey);
    const nowIso = this._nowIso();
    const merged = {
      kind: current?.kind ?? source.kind,
      origin: current?.origin ?? source.origin,
      last_attempt_at: current?.last_attempt_at ?? null,
      last_success_at: current?.last_success_at ?? null,
      last_error_at: current?.last_error_at ?? null,
      last_status: current?.last_status ?? 'unknown',
      consecutive_failures: current?.consecutive_failures ?? 0,
      backoff_ms: current?.backoff_ms ?? 0,
      next_attempt_at: current?.next_attempt_at ?? null,
      next_attempt_ms: current?.next_attempt_ms ?? null,
      last_snapshot_id: current?.last_snapshot_id ?? null,
      last_known_snapshot_id: current?.last_known_snapshot_id ?? null,
      last_error_json: current?.last_error_json ?? null,
      updated_at: nowIso
    };
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) merged[key] = value;
    }
    if (current) {
      this.db.run(
        `UPDATE resource_source_state SET
          kind = ?, origin = ?, last_attempt_at = ?, last_success_at = ?, last_error_at = ?,
          last_status = ?, consecutive_failures = ?, backoff_ms = ?, next_attempt_at = ?,
          next_attempt_ms = ?, last_snapshot_id = ?, last_known_snapshot_id = ?,
          last_error_json = ?, updated_at = ?
         WHERE source_key = ?`,
        merged.kind, merged.origin, merged.last_attempt_at, merged.last_success_at, merged.last_error_at,
        merged.last_status, merged.consecutive_failures, merged.backoff_ms, merged.next_attempt_at,
        merged.next_attempt_ms, merged.last_snapshot_id, merged.last_known_snapshot_id,
        merged.last_error_json, merged.updated_at, stateKey
      );
    } else {
      this.db.run(
        `INSERT INTO resource_source_state (
          source_key, kind, origin, last_attempt_at, last_success_at, last_error_at, last_status,
          consecutive_failures, backoff_ms, next_attempt_at, next_attempt_ms, last_snapshot_id,
          last_known_snapshot_id, last_error_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        stateKey, merged.kind, merged.origin, merged.last_attempt_at, merged.last_success_at, merged.last_error_at,
        merged.last_status, merged.consecutive_failures, merged.backoff_ms, merged.next_attempt_at,
        merged.next_attempt_ms, merged.last_snapshot_id, merged.last_known_snapshot_id,
        merged.last_error_json, merged.updated_at
      );
    }
  }

  _insertError(source, error, { attemptedAt, capturedAt, retryAfterMs = null, rawProvenanceId = null } = {}) {
    const nowIso = this._nowIso();
    this.db.run(
      `INSERT INTO resource_collection_errors
        (source_key, kind, attempted_at, captured_at, code, message, retry_after_ms, raw_provenance_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      source.sourceKey,
      source.kind,
      attemptedAt ?? nowIso,
      capturedAt ?? nowIso,
      error.code,
      error.message,
      retryAfterMs,
      rawProvenanceId,
      nowIso
    );
  }

  _backoffFor(failures) {
    const base = this.options.backoffBaseMs;
    const max = this.options.backoffMaxMs;
    const exponent = Math.max(0, Math.min(30, failures - 1));
    return Math.min(max, base * (2 ** exponent));
  }

  _persistObservation(source, obs, fetchedMs) {
    const stateKey = source.stateKey ?? source.sourceKey;
    const rawId = randomId('raw');
    const payload = sanitizeJson(obs.payload);
    const errorJson = obs.error ? JSON.stringify(obs.error) : null;
    const capabilitiesJson = JSON.stringify(obs.capabilities ?? { hardCostCap: false });
    const sourceJson = JSON.stringify(obs.source);
    const nowIso = isoFromMs(this._nowMs());
    const staleFlag = obs.stale ? 1 : 0;

    return this.db.transaction(() => {
      const maxRow = this.db.get('SELECT COALESCE(MAX(sequence), 0) AS seq FROM resource_snapshots WHERE source_key = ?', source.sourceKey);
      const autoSequence = Number(maxRow?.seq ?? 0) + 1;
      const sequence = Number.isInteger(obs.providedSequence) ? obs.providedSequence : autoSequence;
      const latest = this.db.get('SELECT snapshot_id, captured_ms, sequence FROM resource_latest WHERE source_key = ?', source.sourceKey);
      const outOfOrder = latest !== null
        && (obs.capturedMs < Number(latest.captured_ms)
          || (obs.capturedMs === Number(latest.captured_ms) && sequence < Number(latest.sequence)));

      this.db.run(
        `INSERT INTO resource_raw
          (id, source_key, kind, origin, observed_at, captured_at, fetched_at, payload_json, payload_hash, error_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        rawId, source.sourceKey, obs.kind, obs.origin, obs.observedAt, obs.capturedAt, obs.fetchedAt,
        payload.json, payload.hash, errorJson, nowIso
      );

      const info = this.db.run(
        `INSERT INTO resource_snapshots (
          kind, source_key, source_json, origin, dimension, value_kind, unit, amount, remaining,
          limit_value, used, available, known, availability, exhausted, scope, scope_ref, shared,
          observed_at, captured_at, captured_ms, fetched_at, sequence, stale, ttl_ms,
          raw_provenance_id, payload_json, capabilities_json, error_json, note, accepted, superseded, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        obs.kind, source.sourceKey, sourceJson, obs.origin, obs.dimension, obs.valueKind, obs.unit,
        obs.amount, obs.remaining, obs.limitValue, obs.used, obs.available, obs.known ? 1 : 0,
        obs.availability, obs.exhausted ? 1 : 0, obs.scope, obs.scopeRef, obs.shared ? 1 : 0,
        obs.observedAt, obs.capturedAt, obs.capturedMs, obs.fetchedAt, sequence,
        outOfOrder ? 1 : staleFlag, obs.ttlMs, rawId, payload.json, capabilitiesJson, errorJson,
        obs.note, outOfOrder ? 0 : 1, outOfOrder ? 1 : 0, nowIso
      );
      const snapshotId = Number(info.lastInsertRowid);

      if (outOfOrder) {
        const error = {
          code: 'STALE_RESPONSE',
          message: 'Response was older than the accepted snapshot by capturedAt/sequence and was not applied.'
        };
        this._insertError(source, error, {
          attemptedAt: nowIso,
          capturedAt: obs.capturedAt,
          rawProvenanceId: rawId
        });
        this._updateState(stateKey, source, {
          last_attempt_at: nowIso,
          last_error_at: nowIso,
          last_status: 'out_of_order',
          last_error_json: JSON.stringify(error),
          updated_at: nowIso
        });
        return {
          status: 'out-of-order',
          sourceKey: source.sourceKey,
          snapshotId,
          latestSnapshotId: Number(latest.snapshot_id),
          capturedAt: obs.capturedAt,
          sequence
        };
      }

      this.db.run(
        'UPDATE resource_snapshots SET superseded = 1 WHERE source_key = ? AND accepted = 1 AND id != ?',
        source.sourceKey,
        snapshotId
      );
      this.db.run(
        `INSERT INTO resource_latest (source_key, snapshot_id, captured_ms, sequence, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(source_key) DO UPDATE SET
           snapshot_id = excluded.snapshot_id,
           captured_ms = excluded.captured_ms,
           sequence = excluded.sequence,
           updated_at = excluded.updated_at`,
        source.sourceKey, snapshotId, obs.capturedMs, sequence, nowIso
      );

      const state = this._getState(stateKey);
      const lastKnownSnapshotId = obs.known ? snapshotId : (state?.last_known_snapshot_id ?? null);
      if (obs.error) {
        this._insertError(source, obs.error, {
          attemptedAt: nowIso,
          capturedAt: obs.capturedAt,
          rawProvenanceId: rawId
        });
      }
      this._updateState(stateKey, source, {
        last_attempt_at: nowIso,
        last_success_at: nowIso,
        last_error_at: obs.error ? nowIso : (state?.last_error_at ?? null),
        last_status: obs.error ? 'error' : obs.known ? 'ok' : 'unknown',
        consecutive_failures: 0,
        backoff_ms: 0,
        next_attempt_at: null,
        next_attempt_ms: null,
        last_snapshot_id: snapshotId,
        last_known_snapshot_id: lastKnownSnapshotId,
        last_error_json: obs.error ? JSON.stringify(obs.error) : null,
        updated_at: nowIso
      });

      return {
        status: 'collected',
        sourceKey: source.sourceKey,
        snapshotId,
        known: obs.known,
        remaining: obs.remaining,
        unit: obs.unit,
        dimension: obs.dimension,
        capturedAt: obs.capturedAt,
        sequence
      };
    });
  }

  _markProviderSuccess(source, nowMs, outcomes) {
    const nowIso = isoFromMs(nowMs);
    const allOutOfOrder = outcomes.length > 0 && outcomes.every((outcome) => outcome.status === 'out-of-order');
    this._updateState(source.sourceKey, source, {
      last_attempt_at: nowIso,
      last_success_at: allOutOfOrder ? undefined : nowIso,
      last_error_at: allOutOfOrder ? nowIso : null,
      last_status: allOutOfOrder ? 'out_of_order' : 'ok',
      consecutive_failures: allOutOfOrder ? undefined : 0,
      backoff_ms: allOutOfOrder ? undefined : 0,
      next_attempt_at: allOutOfOrder ? undefined : null,
      next_attempt_ms: allOutOfOrder ? undefined : null,
      last_error_json: allOutOfOrder
        ? JSON.stringify({ code: 'STALE_RESPONSE', message: 'All responses were older than the accepted snapshot.' })
        : null,
      updated_at: nowIso
    });
  }

  _recordFailure(source, error) {
    const stateKey = source.sourceKey;
    const nowMs = this._nowMs();
    const nowIso = isoFromMs(nowMs);
    const state = this._getState(stateKey);
    const failures = Number(state?.consecutive_failures ?? 0) + 1;
    const backoffMs = this._backoffFor(failures);
    const nextAttemptMs = nowMs + backoffMs;
    const sanitizedError = sanitizeError(error);
    const rawId = randomId('raw');

    this.db.transaction(() => {
      const payload = sanitizeJson({ error: sanitizedError });
      this.db.run(
        `INSERT INTO resource_raw
          (id, source_key, kind, origin, observed_at, captured_at, fetched_at, payload_json, payload_hash, error_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        rawId, source.sourceKey, source.kind, source.origin, null, nowIso, nowIso,
        payload.json, payload.hash, JSON.stringify(sanitizedError), nowIso
      );
      this._insertError(source, sanitizedError, {
        attemptedAt: nowIso,
        capturedAt: nowIso,
        retryAfterMs: backoffMs,
        rawProvenanceId: rawId
      });
      this._updateState(stateKey, source, {
        last_attempt_at: nowIso,
        last_error_at: nowIso,
        last_status: 'error',
        consecutive_failures: failures,
        backoff_ms: backoffMs,
        next_attempt_at: isoFromMs(nextAttemptMs),
        next_attempt_ms: nextAttemptMs,
        last_error_json: JSON.stringify(sanitizedError),
        updated_at: nowIso
      });
      const prefixEnd = source.sourceKey.length + 1;
      this.db.run(
        `UPDATE resource_snapshots SET stale = 1
         WHERE accepted = 1 AND superseded = 0
           AND (source_key = ? OR substr(source_key, 1, ?) = ?)`,
        source.sourceKey,
        prefixEnd,
        `${source.sourceKey}:`
      );
    });

    return {
      status: 'error',
      error: sanitizedError,
      retryAt: isoFromMs(nextAttemptMs),
      consecutiveFailures: failures,
      backoffMs
    };
  }

  async _collectInternal({ force = false } = {}) {
    const startedMs = this._nowMs();
    const startedAt = isoFromMs(startedMs);
    const sources = this._getSources();
    const results = [];
    let collected = 0;
    let failed = 0;
    let skippedBackoff = 0;
    let outOfOrder = 0;

    for (const source of sources) {
      const state = this._getState(source.sourceKey);
      const nowMs = this._nowMs();
      if (!force && state?.next_attempt_ms !== null && state?.next_attempt_ms !== undefined && nowMs < Number(state.next_attempt_ms)) {
        skippedBackoff += 1;
        results.push({
          sourceKey: source.sourceKey,
          kind: source.kind,
          status: 'backoff',
          retryAt: isoFromMs(Number(state.next_attempt_ms))
        });
        continue;
      }
      try {
        const value = await this._invokeWithTimeout((signal) => source.invoke(signal), this.options.timeoutMs);
        const items = Array.isArray(value) ? value : [value];
        if (items.length === 0) {
          items.push({ known: false, remaining: null, unit: null, note: 'Source returned no entries.' });
        }
        const fetchedMs = this._nowMs();
        const outcomes = [];
        for (let index = 0; index < items.length; index += 1) {
          const itemSource = items.length === 1
            ? source
            : {
                ...source,
                sourceKey: `${source.sourceKey}:${index + 1}`,
                stateKey: source.sourceKey,
                baseSourceKey: source.sourceKey
              };
          const normalized = normalizeObservation({
            kind: source.kind,
            sourceKey: itemSource.sourceKey,
            source: itemSource.source,
            origin: itemSource.origin,
            raw: items[index],
            nowMs: fetchedMs,
            defaultTtlMs: this._ttlFor(source.kind)
          });
          const outcome = this._persistObservation(itemSource, normalized, fetchedMs);
          outcomes.push(outcome);
          results.push({ kind: source.kind, ...outcome });
          if (outcome.status === 'out-of-order') outOfOrder += 1;
          else collected += 1;
        }
        if (items.length > 1) this._markProviderSuccess(source, fetchedMs, outcomes);
      } catch (error) {
        failed += 1;
        const outcome = this._recordFailure(source, error);
        results.push({ sourceKey: source.sourceKey, kind: source.kind, ...outcome });
        this.logger?.warn?.('resource collection failed', {
          sourceKey: source.sourceKey,
          kind: source.kind,
          error: outcome.error?.message ?? 'unknown error'
        });
      }
    }

    const finishedMs = this._nowMs();
    const summary = {
      ok: failed === 0 && outOfOrder === 0,
      startedAt,
      finishedAt: isoFromMs(finishedMs),
      durationMs: Math.max(0, finishedMs - startedMs),
      attempts: results.length,
      collected,
      failed,
      skippedBackoff,
      outOfOrder,
      results
    };
    this._collectionCount += 1;
    this._lastCollection = summary;
    return summary;
  }

  collectOnce(options = {}) {
    if (this._inflight) return this._inflight;
    this._inflight = this._collectInternal({ force: options.force === true }).finally(() => {
      this._inflight = null;
    });
    return this._inflight;
  }

  start() {
    if (this._started) return this;
    this._started = true;
    const tick = () => {
      if (!this._started) return;
      this.collectOnce().catch((error) => {
        this.logger?.warn?.('resource collection loop failed', { error: sanitizeText(error?.message ?? String(error), 300) });
      });
    };
    this._timer = setInterval(tick, this.options.pollIntervalMs);
    this._timer.unref?.();
    tick();
    return this;
  }

  async stop() {
    this._started = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    if (this._inflight) {
      try {
        await this._inflight;
      } catch {
        // Collection failures are already recorded; stop remains best effort.
      }
    }
    return this;
  }

  _serializeRow(row, nowMs) {
    const source = parseJsonColumn(row.source_json) ?? { type: row.kind };
    const payloadError = parseJsonColumn(row.error_json);
    const capabilitiesRaw = parseJsonColumn(row.capabilities_json) ?? {};
    const hardCap = capabilitiesRaw?.hardCostCap === true;
    const capturedMs = numeric(row.captured_ms) ?? 0;
    const ttlMs = numeric(row.ttl_ms) ?? this.options.ttlMs;
    const ageMs = Math.max(0, nowMs - capturedMs);
    const stale = row.stale === 1 || nowMs > capturedMs + ttlMs;

    const out = {
      id: row.id,
      kind: row.kind,
      sourceKey: row.source_key,
      source,
      origin: row.origin,
      dimension: row.dimension,
      valueKind: row.value_kind,
      unit: row.unit,
      known: row.known === 1,
      amount: numeric(row.amount),
      remaining: numeric(row.remaining),
      limit: numeric(row.limit_value),
      used: numeric(row.used),
      available: numeric(row.available),
      availability: row.availability,
      exhausted: row.exhausted === 1,
      scope: row.scope,
      scopeRef: row.scope_ref,
      shared: row.shared === 1,
      observedAt: row.observed_at,
      capturedAt: row.captured_at,
      fetchedAt: row.fetched_at,
      stale,
      ttlMs,
      ageMs,
      expiresAt: isoFromMs(capturedMs + ttlMs),
      provenanceId: row.raw_provenance_id,
      hardCapEnforceable: hardCap,
      capabilities: { hardCostCap: hardCap },
      note: row.note,
      error: payloadError,
      accepted: row.accepted === 1,
      superseded: row.superseded === 1
    };

    if (stale) {
      const stateError = parseJsonColumn(row.state_last_error_json);
      if (stateError) out.lastError = stateError;
    }

    if (row.known !== 1 && row.state_last_known_snapshot_id !== null && row.state_last_known_snapshot_id !== undefined && Number(row.state_last_known_snapshot_id) !== Number(row.id)) {
      const lastKnown = this.db.get(
        `SELECT id, captured_ms, captured_at, observed_at, remaining, unit, dimension, value_kind, raw_provenance_id, stale, ttl_ms
         FROM resource_snapshots WHERE id = ?`,
        row.state_last_known_snapshot_id
      );
      if (lastKnown) {
        const lastCapturedMs = numeric(lastKnown.captured_ms) ?? 0;
        const lastTtlMs = numeric(lastKnown.ttl_ms) ?? this.options.ttlMs;
        out.lastKnown = {
          remaining: numeric(lastKnown.remaining),
          unit: lastKnown.unit,
          dimension: lastKnown.dimension,
          valueKind: lastKnown.value_kind,
          observedAt: lastKnown.observed_at,
          capturedAt: lastKnown.captured_at,
          provenanceId: lastKnown.raw_provenance_id,
          stale: lastKnown.stale === 1 || nowMs > lastCapturedMs + lastTtlMs
        };
      }
    }
    return out;
  }

  listQuotas(options = {}) {
    const { includeStale = false } = typeof options === 'boolean' ? { includeStale: options } : options ?? {};
    const nowMs = this._nowMs();
    const rows = this.db.all(
      `SELECT s.*, st.last_error_json AS state_last_error_json, st.last_known_snapshot_id AS state_last_known_snapshot_id
       FROM resource_latest l
       JOIN resource_snapshots s ON s.id = l.snapshot_id
       LEFT JOIN resource_source_state st ON st.source_key = s.source_key
       WHERE s.kind = 'quota'
       ORDER BY s.captured_ms DESC, s.id DESC`
    );
    return rows
      .map((row) => this._serializeRow(row, nowMs))
      .filter((item) => includeStale || !item.stale);
  }

  listCreditBalances(options = {}) {
    const { includeStale = false } = typeof options === 'boolean' ? { includeStale: options } : options ?? {};
    const nowMs = this._nowMs();
    const rows = this.db.all(
      `SELECT s.*, st.last_error_json AS state_last_error_json, st.last_known_snapshot_id AS state_last_known_snapshot_id
       FROM resource_latest l
       JOIN resource_snapshots s ON s.id = l.snapshot_id
       LEFT JOIN resource_source_state st ON st.source_key = s.source_key
       WHERE s.kind = 'credit' OR s.dimension = 'credits'
       ORDER BY s.captured_ms DESC, s.id DESC`
    );
    return rows
      .map((row) => this._serializeRow(row, nowMs))
      .filter((item) => includeStale || !item.stale);
  }

  _unknownCapacity(note) {
    const source = makeSourceDescriptor('capacity', {
      label: this.capacityProvider ? 'capacity:provider' : 'capacity:scheduler-db'
    });
    return {
      id: null,
      kind: 'capacity',
      sourceKey: 'capacity:shared',
      source,
      origin: this.capacityProvider ? 'capacity.provider' : 'capacity.scheduler-db',
      dimension: 'capacity',
      valueKind: 'capacity',
      unit: 'slots',
      known: false,
      amount: null,
      remaining: null,
      limit: null,
      used: null,
      available: null,
      availability: 'unknown',
      exhausted: false,
      scope: 'shared',
      scopeRef: 'shared',
      shared: true,
      observedAt: null,
      capturedAt: null,
      fetchedAt: null,
      stale: false,
      ttlMs: this.options.capacityTtlMs,
      ageMs: null,
      expiresAt: null,
      provenanceId: null,
      hardCapEnforceable: false,
      capabilities: { hardCostCap: false },
      note,
      error: null,
      accepted: true,
      superseded: false
    };
  }

  _capacityFromObservation(obs) {
    return {
      id: null,
      kind: 'capacity',
      sourceKey: 'capacity:shared',
      source: obs.source,
      origin: obs.origin,
      dimension: 'capacity',
      valueKind: 'capacity',
      unit: 'slots',
      known: obs.known,
      amount: obs.amount,
      remaining: obs.remaining,
      limit: obs.limitValue,
      used: obs.used,
      available: obs.available,
      availability: obs.availability,
      exhausted: obs.exhausted,
      scope: 'shared',
      scopeRef: 'shared',
      shared: true,
      observedAt: obs.observedAt,
      capturedAt: obs.capturedAt,
      fetchedAt: obs.fetchedAt,
      stale: obs.stale === true,
      ttlMs: obs.ttlMs,
      ageMs: 0,
      expiresAt: isoFromMs(obs.capturedMs + obs.ttlMs),
      provenanceId: null,
      hardCapEnforceable: false,
      capabilities: { hardCostCap: false },
      note: obs.note,
      error: obs.error,
      accepted: true,
      superseded: false
    };
  }

  getCapacity() {
    const nowMs = this._nowMs();
    if (this.capacityProvider) {
      const row = this.db.get(
        `SELECT s.*, st.last_error_json AS state_last_error_json, st.last_known_snapshot_id AS state_last_known_snapshot_id
         FROM resource_latest l
         JOIN resource_snapshots s ON s.id = l.snapshot_id
         LEFT JOIN resource_source_state st ON st.source_key = s.source_key
         WHERE l.source_key = 'capacity:shared'`
      );
      if (!row) return this._unknownCapacity('Capacity has not been observed; free capacity is unknown, not zero.');
      return this._serializeRow(row, nowMs);
    }
    try {
      const raw = this._readDatabaseCapacity();
      const obs = normalizeObservation({
        kind: 'capacity',
        sourceKey: 'capacity:shared',
        source: makeSourceDescriptor('capacity', {
          label: 'capacity:scheduler-db',
          providerKind: 'scheduler'
        }),
        origin: 'capacity.scheduler-db',
        raw,
        nowMs,
        defaultTtlMs: this.options.capacityTtlMs
      });
      return this._capacityFromObservation(obs);
    } catch {
      return this._unknownCapacity('Capacity storage is unavailable; free capacity is unknown, not zero.');
    }
  }

  listSnapshots({ includeStale = true, includeRejected = true, kind = null, sourceKey = null, limit = 500 } = {}) {
    const nowMs = this._nowMs();
    const clauses = [];
    const params = [];
    if (kind) {
      clauses.push('s.kind = ?');
      params.push(String(kind));
    }
    if (sourceKey) {
      clauses.push('s.source_key = ?');
      params.push(String(sourceKey));
    }
    if (!includeRejected) clauses.push('s.accepted = 1');
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const boundedLimit = Math.max(1, Math.min(5000, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 500));
    const rows = this.db.all(
      `SELECT s.*, st.last_error_json AS state_last_error_json, st.last_known_snapshot_id AS state_last_known_snapshot_id
       FROM resource_snapshots s
       LEFT JOIN resource_source_state st ON st.source_key = s.source_key
       ${where}
       ORDER BY s.captured_ms DESC, s.id DESC
       LIMIT ?`,
      ...params,
      boundedLimit
    );
    return rows
      .map((row) => this._serializeRow(row, nowMs))
      .filter((item) => includeStale || !item.stale);
  }

  listCollectionErrors({ sourceKey = null, limit = 100 } = {}) {
    const boundedLimit = Math.max(1, Math.min(1000, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 100));
    const rows = sourceKey
      ? this.db.all('SELECT * FROM resource_collection_errors WHERE source_key = ? ORDER BY id DESC LIMIT ?', String(sourceKey), boundedLimit)
      : this.db.all('SELECT * FROM resource_collection_errors ORDER BY id DESC LIMIT ?', boundedLimit);
    return rows.map((row) => ({
      id: row.id,
      sourceKey: row.source_key,
      kind: row.kind,
      attemptedAt: row.attempted_at,
      capturedAt: row.captured_at,
      code: row.code,
      message: row.message,
      retryAfterMs: numeric(row.retry_after_ms),
      provenanceId: row.raw_provenance_id
    }));
  }

  stats() {
    const nowMs = this._nowMs();
    const snapshotTotal = Number(this.db.get('SELECT COUNT(*) AS count FROM resource_snapshots')?.count ?? 0);
    const latestTotal = Number(this.db.get('SELECT COUNT(*) AS count FROM resource_latest')?.count ?? 0);
    const errorTotal = Number(this.db.get('SELECT COUNT(*) AS count FROM resource_collection_errors')?.count ?? 0);
    const byKindRows = this.db.all('SELECT kind, COUNT(*) AS count FROM resource_snapshots GROUP BY kind');
    const byKind = Object.fromEntries(byKindRows.map((row) => [row.kind, Number(row.count)]));
    const states = this.db.all('SELECT * FROM resource_source_state');
    const failing = states.filter((state) => Number(state.consecutive_failures) > 0).length;
    const inBackoff = states.filter((state) => state.next_attempt_ms !== null && nowMs < Number(state.next_attempt_ms)).length;
    return {
      started: this._started,
      running: Boolean(this._inflight),
      collecting: Boolean(this._inflight),
      intervalMs: this.options.pollIntervalMs,
      collections: this._collectionCount,
      lastCollection: this._lastCollection,
      snapshots: {
        total: snapshotTotal,
        latest: latestTotal,
        byKind
      },
      sources: {
        total: states.length,
        failing,
        inBackoff
      },
      errors: {
        total: errorTotal
      }
    };
  }

  calculateModelCost({ executorId, modelId, inputTokens, outputTokens } = {}) {
    const models = this.config?.executors?.[executorId]?.models ?? [];
    const model = Array.isArray(models) ? models.find((item) => item?.id === modelId) : null;
    if (!model) {
      return {
        known: false,
        amount: null,
        currency: null,
        unit: 'currency',
        reason: 'Model is not present in the configured catalog.'
      };
    }
    return calculateKnownModelCost({ pricing: model.pricing, inputTokens, outputTokens });
  }

  _capabilitiesForSource(sourceKey) {
    const row = this.db.get(
      `SELECT s.capabilities_json
       FROM resource_latest l JOIN resource_snapshots s ON s.id = l.snapshot_id
       WHERE l.source_key = ?`,
      String(sourceKey)
    );
    return row ? (parseJsonColumn(row.capabilities_json) ?? {}) : {};
  }

  canEnforceHardCostCap(sourceKeyOrCapability) {
    const capability = typeof sourceKeyOrCapability === 'string'
      ? this._capabilitiesForSource(sourceKeyOrCapability)
      : sourceKeyOrCapability;
    return capabilityAllowsHardCostCap(capability);
  }

  hardCostCapDecision(sourceKey, options = {}) {
    return hardCapDecisionFor(this._capabilitiesForSource(sourceKey), options);
  }

  requireHardCostCap(sourceKey, options = {}) {
    return assertHardCostCap(this._capabilitiesForSource(sourceKey), { ...options, sourceKey });
  }
}
