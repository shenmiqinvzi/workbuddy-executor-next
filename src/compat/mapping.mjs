import { WbxError } from '../util.mjs';

export const LEGACY_OUTPUTS = ['text', 'json', 'artifacts'];
export const LEGACY_TERMINAL_STATUSES = new Set(['completed', 'blocked', 'failed', 'cancelled', 'cancel_requested', 'uncertain']);

function parseMaybeJson(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export function legacyOutput(view, output = 'text') {
  const mode = LEGACY_OUTPUTS.includes(output) ? output : 'text';
  const raw = view?.result ?? null;
  const artifacts = Array.isArray(view?.artifacts)
    ? view.artifacts.map((artifact, index) => ({
        index,
        id: artifact.id ?? null,
        name: artifact.name ?? null,
        path: artifact.path ?? null,
        sha256: artifact.sha256 ?? null,
        size: artifact.size ?? null,
        createdAt: artifact.createdAt ?? null
      }))
    : [];

  let text = null;
  if (typeof raw === 'string') text = raw;
  else if (raw && typeof raw.text === 'string') text = raw.text;
  else if (raw && typeof raw.message === 'string') text = raw.message;
  else if (raw !== null && raw !== undefined) {
    try { text = JSON.stringify(raw); } catch { text = null; }
  }

  let json;
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.prototype.hasOwnProperty.call(raw, 'json')) {
    json = raw.json;
  } else if (mode === 'json') {
    json = parseMaybeJson(raw);
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.prototype.hasOwnProperty.call(raw, 'json')) {
    json = raw.json;
  }

  let error = null;
  if (mode === 'text') {
    if (typeof text !== 'string' || text.length === 0) error = 'Legacy text output is missing or empty';
  } else if (mode === 'json') {
    if (json === undefined || json === null) error = 'Legacy JSON output is missing or not valid JSON';
    else {
      try {
        if (JSON.stringify(json) === undefined) error = 'Legacy JSON output is not serializable';
      } catch {
        error = 'Legacy JSON output is not serializable';
      }
    }
  } else if (mode === 'artifacts') {
    if (artifacts.length === 0) error = 'Legacy artifacts output is empty';
  }

  return {
    ok: error === null,
    mode,
    error,
    text,
    json,
    artifacts
  };
}

export function mapLegacyStatus(view, { outputOk = true, enforceOutput = true } = {}) {
  const reviewFor = () => {
    if (view.latestReview?.verdict === 'failed') return 'failed';
    if (view.latestReview?.verdict === 'passed') return 'passed';
    return 'pending';
  };
  switch (view.state) {
    case 'queued':
      return { status: 'queued', review: null, holdsCapacity: false };
    case 'running':
      return { status: view.cancelRequested ? 'cancel_requested' : 'running', review: null, holdsCapacity: true };
    case 'waiting_input':
      return { status: 'blocked', review: null, holdsCapacity: true };
    case 'waiting_stop':
      return { status: view.cancelRequested ? 'cancel_requested' : 'blocked', review: null, holdsCapacity: true };
    case 'unknown':
      return { status: 'uncertain', review: null, holdsCapacity: true };
    case 'needs_review':
      if (enforceOutput && !outputOk) {
        return { status: 'failed', review: 'failed', holdsCapacity: false };
      }
      return { status: 'completed', review: reviewFor(), holdsCapacity: false };
    case 'accepted':
      return { status: 'completed', review: 'accepted', holdsCapacity: false };
    case 'cancelled':
      return { status: 'cancelled', review: null, holdsCapacity: false };
    case 'failed':
    case 'expired':
      return { status: 'failed', review: null, holdsCapacity: false };
    default:
      return { status: 'uncertain', review: null, holdsCapacity: true };
  }
}

export function legacyRun(view, meta = {}) {
  const output = LEGACY_OUTPUTS.includes(meta.output) ? meta.output : 'text';
  const outputInfo = legacyOutput(view, output);
  const enforceOutput = meta.legacy !== false;
  const statusInfo = mapLegacyStatus(view, { outputOk: outputInfo.ok, enforceOutput });
  const invalidOutput = enforceOutput && view.state === 'needs_review' && !outputInfo.ok;
  const result = outputInfo.ok
    ? {
        text: outputInfo.text,
        ...(outputInfo.json !== undefined ? { json: outputInfo.json } : {}),
        artifacts: outputInfo.artifacts
      }
    : null;
  const error = invalidOutput
    ? { code: 'INVALID_OUTPUT', message: outputInfo.error }
    : (view.error ?? null);

  return {
    id: view.id,
    provider: meta.provider ?? view.execution?.executorId ?? null,
    executorId: meta.executorId ?? view.execution?.executorId ?? null,
    providerType: meta.providerType ?? null,
    workspace: view.workspace,
    status: statusInfo.status,
    review: statusInfo.review,
    providerTaskId: null,
    attemptId: view.currentAttempt?.id ?? null,
    sessionId: meta.sessionId ?? null,
    runtimeSource: meta.runtimeSource ?? null,
    nativeHost: false,
    output,
    model: view.execution?.modelId ?? meta.modelId ?? null,
    title: view.title,
    result,
    error,
    holdsCapacity: statusInfo.holdsCapacity,
    stopConfirmed: Boolean(view.stopConfirmed),
    allowedActions: view.allowedActions ?? [],
    usage: { credits: null, source: 'unavailable' },
    createdAt: view.createdAt,
    updatedAt: view.updatedAt
  };
}

export function legacyStatusView(view, meta = {}) {
  const run = legacyRun(view, meta);
  return {
    taskId: view.id,
    attemptId: run.attemptId,
    sessionId: run.sessionId,
    businessState: run.status,
    displayState: run.status,
    review: run.review,
    remoteStopped: Boolean(view.stopConfirmed),
    stopConfirmed: Boolean(view.stopConfirmed),
    allowedActions: run.allowedActions,
    lastObservedAt: view.updatedAt,
    holdsCapacity: run.holdsCapacity,
    result: run.result,
    error: run.error,
    run
  };
}

export function legacyModel(row, currentModel = null) {
  return {
    id: row.modelId,
    modelId: row.modelId,
    provider: row.providerId,
    providerId: row.providerId,
    executorId: row.executorId,
    label: row.label,
    contextWindow: row.contextWindow ?? null,
    capabilities: row.capabilities ?? {},
    reasoningEfforts: row.reasoningEfforts ?? [],
    pricing: row.pricing ?? { known: false },
    free: row.free ?? null,
    selected: currentModel ? row.modelId === currentModel : false
  };
}

export function legacyProvider(executor) {
  return {
    id: executor.executorId,
    type: executor.type,
    providerId: executor.providerId ?? executor.executorId,
    name: executor.executorId,
    available: Boolean(executor.enabled),
    nativeHost: false,
    models: executor.models?.length ?? 0,
    modelIds: (executor.models ?? []).map((model) => model.id ?? model.modelId).filter(Boolean),
    usage: { credits: null, source: 'unavailable' }
  };
}

export function legacyBinding(row) {
  return {
    provider: row.provider,
    workspace: row.workspace,
    sessionId: row.session_id,
    model: row.model_id ?? null,
    title: row.title ?? null,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    nativeHost: false
  };
}

export function assertLegacyOutput(output) {
  if (!LEGACY_OUTPUTS.includes(output)) {
    throw new WbxError('VALIDATION_FAILED', `output must be one of: ${LEGACY_OUTPUTS.join(', ')}`, {
      status: 400,
      details: { allowed: LEGACY_OUTPUTS }
    });
  }
  return output;
}
