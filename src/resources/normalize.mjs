import { canEnforceHardCostCap } from './pricing.mjs';
import { isoFromMs, opaqueRef, parseTimeMs, safeId, sanitizeCode, sanitizeError, sanitizeRecord, sanitizeText } from './sanitize.mjs';

const DIMENSION_BY_UNIT = new Map();
DIMENSION_BY_UNIT.set('token', { dimension: 'tokens', unit: 'tokens' });
DIMENSION_BY_UNIT.set('tokens', { dimension: 'tokens', unit: 'tokens' });
DIMENSION_BY_UNIT.set('credit', { dimension: 'credits', unit: 'credits' });
DIMENSION_BY_UNIT.set('credits', { dimension: 'credits', unit: 'credits' });

export function classifyUnit(unit) {
  if (typeof unit !== 'string') return null;
  const text = unit.trim();
  if (!text) return null;
  const mapped = DIMENSION_BY_UNIT.get(text.toLowerCase());
  if (mapped) return mapped;
  if (/^[A-Za-z]{3}$/.test(text)) return { dimension: 'currency', unit: text.toUpperCase() };
  return null;
}

export function makeSourceDescriptor(kind, { executorId = null, connectionId = null, providerId = null, modelId = null, label = null, providerKind = null } = {}) {
  const type = kind === 'quota' ? 'executor-quota' : kind === 'credit' ? 'credit-balance' : 'capacity';
  const source = {
    type,
    label: sanitizeText(label ?? `${kind}:${executorId ?? 'shared'}`, 120) ?? type
  };
  if (executorId !== null && executorId !== undefined) source.executorId = safeId(executorId, 'executor');
  if (connectionId !== null && connectionId !== undefined) source.connectionId = safeId(connectionId, 'connection');
  if (providerId !== null && providerId !== undefined) source.providerId = safeId(providerId, 'provider');
  if (modelId !== null && modelId !== undefined) source.modelId = safeId(modelId, 'model');
  if (providerKind) source.providerKind = sanitizeCode(providerKind, 'source');
  return source;
}

function firstFinite(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function normalizeScope(raw, { defaultScope, defaultRef, shared = false }) {
  let kindInput = null;
  let refInput = null;
  if (typeof raw.scope === 'string') kindInput = raw.scope;
  else if (raw.scope && typeof raw.scope === 'object') {
    kindInput = raw.scope.kind ?? raw.scope.type ?? null;
    refInput = raw.scope.ref ?? raw.scope.id ?? null;
  }
  if (!kindInput) kindInput = raw.scopeKind ?? raw.scope_kind ?? null;
  if (!refInput) refInput = raw.scopeRef ?? raw.scope_ref ?? raw.accountRef ?? raw.accountId ?? null;

  const normalized = typeof kindInput === 'string' ? kindInput.trim().toLowerCase().replaceAll('_', '-') : '';
  let scope = defaultScope;
  if (['shared', 'pool', 'gateway-pool', 'account-pool-shared'].includes(normalized)) scope = 'shared';
  else if (['account', 'per-account', 'account-pool', 'per-account-pool'].includes(normalized)) scope = 'per-account';
  else if (['connection', 'per-connection', 'executor', 'conn', 'per-executor'].includes(normalized)) scope = 'per-connection';

  const ref = refInput ?? defaultRef ?? scope;
  const prefix = scope === 'per-account' ? 'acct' : scope === 'per-connection' ? 'conn' : 'shared';
  return {
    scope,
    scopeRef: scope === 'shared' ? 'shared' : opaqueRef(prefix, ref),
    shared: scope === 'shared' || shared === true
  };
}

function normalizeValueKind(raw, dimension) {
  const explicit = typeof raw.valueKind === 'string' ? raw.valueKind.trim().toLowerCase()
    : typeof raw.value_kind === 'string' ? raw.value_kind.trim().toLowerCase() : null;
  if (explicit === 'estimated' || explicit === 'reported') return explicit;
  if (raw.estimated === true || raw.method === 'estimated' || raw.method === 'estimate') return 'estimated';
  if (raw.reported === true || raw.method === 'reported') return 'reported';
  return dimension === 'unknown' ? 'unknown' : 'reported';
}

function mergeNote(...parts) {
  const text = parts.filter((item) => typeof item === 'string' && item.trim() !== '').join('; ');
  return text ? sanitizeText(text, 500) : null;
}

function observationTimes(raw, nowMs) {
  const fetchedMs = nowMs;
  const capturedMs = parseTimeMs(raw.capturedAt ?? raw.captured_at ?? raw.fetchedAt ?? raw.fetched_at) ?? fetchedMs;
  const observedMs = parseTimeMs(raw.observedAt ?? raw.observed_at ?? raw.observed);
  return {
    capturedMs,
    capturedAt: isoFromMs(capturedMs),
    fetchedAt: isoFromMs(fetchedMs),
    observedAt: observedMs === null ? null : isoFromMs(observedMs)
  };
}

function baseObservation({ kind, sourceKey, source, origin, raw, nowMs, defaultTtlMs }) {
  return {
    kind,
    sourceKey,
    source,
    origin,
    dimension: 'unknown',
    valueKind: 'unknown',
    unit: null,
    amount: null,
    remaining: null,
    limitValue: null,
    used: null,
    available: null,
    known: false,
    availability: 'unknown',
    exhausted: false,
    scope: kind === 'capacity' ? 'shared' : kind === 'credit' ? 'per-account' : 'per-connection',
    scopeRef: kind === 'capacity' ? 'shared' : opaqueRef(kind === 'credit' ? 'acct' : 'conn', sourceKey),
    shared: kind === 'capacity',
    observedAt: null,
    capturedAt: null,
    capturedMs: nowMs,
    fetchedAt: isoFromMs(nowMs),
    providedSequence: null,
    stale: raw?.stale === true,
    ttlMs: typeof raw?.ttlMs === 'number' && Number.isFinite(raw.ttlMs) && raw.ttlMs > 0 ? Math.floor(raw.ttlMs) : defaultTtlMs,
    payload: sanitizeRecord(raw),
    capabilities: { hardCostCap: false },
    note: null,
    error: null
  };
}

function normalizeCapacityObservation(ctx, rawObj) {
  const { sourceKey, source, origin, nowMs, raw, defaultTtlMs } = ctx;
  const out = baseObservation(ctx);
  const times = observationTimes(rawObj, nowMs);
  out.observedAt = times.observedAt;
  out.capturedMs = times.capturedMs;
  out.capturedAt = times.capturedAt;
  out.fetchedAt = times.fetchedAt;
  out.unit = 'slots';
  out.dimension = 'capacity';
  out.valueKind = 'capacity';
  out.scope = 'shared';
  out.scopeRef = 'shared';
  out.shared = true;
  out.provenanceSourceKey = sourceKey;
  out.origin = origin;

  const used = firstFinite(rawObj.used, rawObj.active, rawObj.occupied, rawObj.allocated, rawObj.current);
  const limit = firstFinite(rawObj.limit, rawObj.capacity, rawObj.maxConcurrent, rawObj.max, rawObj.slots);
  const explicitAvailable = finiteOrNull(rawObj.available);
  const explicitlyUnknown = rawObj.known === false;
  const known = !explicitlyUnknown && used !== null && limit !== null;
  out.used = used;
  out.limitValue = limit;
  out.known = known;
  out.available = known ? (explicitAvailable !== null ? explicitAvailable : Math.max(0, limit - used)) : null;
  out.remaining = out.available;
  out.amount = out.available;
  out.exhausted = rawObj.exhausted === true || (known && used >= limit);
  out.availability = !known ? 'unknown' : (out.exhausted ? 'exhausted' : 'available');
  out.note = rawObj.known === false
    ? mergeNote(sanitizeText(rawObj.note, 500), 'Capacity is unknown; free capacity is not reported as zero.')
    : sanitizeText(rawObj.note, 500);
  out.error = rawObj.error ? sanitizeError(rawObj.error, 'CAPACITY_ERROR') : null;
  out.providedSequence = Number.isInteger(rawObj.sequence) && rawObj.sequence >= 0 ? rawObj.sequence : null;
  out.payload = sanitizeRecord(rawObj);
  return out;
}

function normalizeQuotaObservation(ctx, rawObj) {
  const { kind, sourceKey, source, origin, nowMs, raw, defaultTtlMs } = ctx;
  const out = baseObservation(ctx);
  const times = observationTimes(rawObj, nowMs);
  out.observedAt = times.observedAt;
  out.capturedMs = times.capturedMs;
  out.capturedAt = times.capturedAt;
  out.fetchedAt = times.fetchedAt;

  const unitClass = classifyUnit(rawObj.unit);
  const candidate = hasOwn(rawObj, 'remaining')
    ? rawObj.remaining
    : hasOwn(rawObj, 'amount')
      ? rawObj.amount
      : hasOwn(rawObj, 'balance')
        ? rawObj.balance
        : hasOwn(rawObj, 'value')
          ? rawObj.value
          : null;
  const remaining = finiteOrNull(candidate);
  const requestedKnown = rawObj.known !== false;
  const known = requestedKnown && remaining !== null && unitClass !== null;

  out.dimension = unitClass?.dimension ?? 'unknown';
  out.unit = unitClass?.unit ?? null;
  out.valueKind = known ? normalizeValueKind(rawObj, out.dimension) : 'unknown';
  out.known = known;
  out.remaining = known ? remaining : null;
  out.amount = known ? remaining : null;
  out.limitValue = firstFinite(rawObj.limit, rawObj.total, rawObj.quota, rawObj.max);
  out.used = firstFinite(rawObj.used, rawObj.consumed);
  out.available = known ? finiteOrNull(rawObj.available) : null;
  const exhausted = rawObj.exhausted === true || rawObj.hitLimit === true || rawObj.capReached === true || rawObj.availability === 'exhausted';
  out.exhausted = exhausted === true;
  out.availability = out.exhausted ? 'exhausted' : known ? 'available' : 'unknown';

  const defaultScope = kind === 'credit' ? 'per-account' : 'per-connection';
  const defaultRef = kind === 'credit'
    ? `account:${sourceKey}`
    : `connection:${source.executorId ?? sourceKey}:${source.connectionId ?? 'default'}`;
  const scope = normalizeScope(rawObj, { defaultScope, defaultRef, shared: rawObj.shared === true });
  out.scope = scope.scope;
  out.scopeRef = scope.scopeRef;
  out.shared = scope.shared;

  const hardCostCap = canEnforceHardCostCap(rawObj);
  out.capabilities = { hardCostCap };
  out.providedSequence = Number.isInteger(rawObj.sequence) && rawObj.sequence >= 0 ? rawObj.sequence : null;
  out.payload = sanitizeRecord(rawObj);
  out.error = rawObj.error ? sanitizeError(rawObj.error, 'RESOURCE_OBSERVATION_ERROR') : null;
  out.origin = origin;
  out.provenanceSourceKey = sourceKey;

  let note = sanitizeText(rawObj.note ?? rawObj.message, 500);
  if (requestedKnown && remaining !== null && unitClass === null) {
    note = mergeNote(note, 'Unit is unknown; the numeric value cannot be classified or compared.');
  } else if (requestedKnown && remaining === null) {
    note = mergeNote(note, 'Remaining value is unknown; it is not treated as zero.');
  }
  out.note = note;
  out.ttlMs = out.ttlMs ?? defaultTtlMs;
  return out;
}

export function normalizeObservation({
  kind,
  sourceKey,
  source,
  origin,
  raw,
  nowMs,
  defaultTtlMs
}) {
  const base = { kind, sourceKey, source, origin, nowMs, raw, defaultTtlMs };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    const out = baseObservation(base);
    out.note = 'Source returned no observation object; the value is unknown.';
    out.capturedAt = isoFromMs(nowMs);
    out.fetchedAt = isoFromMs(nowMs);
    out.capturedMs = nowMs;
    out.payload = sanitizeRecord(raw);
    return out;
  }
  if (kind === 'capacity') return normalizeCapacityObservation(base, raw);
  return normalizeQuotaObservation(base, raw);
}
