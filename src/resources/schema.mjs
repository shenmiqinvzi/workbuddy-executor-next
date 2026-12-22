import { WbxError } from '../util.mjs';

/**
 * Scheduler-active task states used by the runtime capacity calculation.
 * Queued work and completed attempts awaiting review are deliberately not
 * counted as occupied worker capacity.
 */
export const ACTIVE_TASK_STATES = Object.freeze(['running', 'waiting_stop', 'waiting_input', 'unknown']);

const RESOURCE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS resource_raw (
    id TEXT PRIMARY KEY,
    source_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    origin TEXT NOT NULL,
    observed_at TEXT,
    captured_at TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    error_json TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_resource_raw_source
    ON resource_raw(source_key, created_at);

  CREATE TABLE IF NOT EXISTS resource_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    source_key TEXT NOT NULL,
    source_json TEXT NOT NULL,
    origin TEXT NOT NULL,
    dimension TEXT NOT NULL,
    value_kind TEXT NOT NULL,
    unit TEXT,
    amount REAL,
    remaining REAL,
    limit_value REAL,
    used REAL,
    available REAL,
    known INTEGER NOT NULL,
    availability TEXT NOT NULL,
    exhausted INTEGER NOT NULL DEFAULT 0,
    scope TEXT NOT NULL,
    scope_ref TEXT NOT NULL,
    shared INTEGER NOT NULL DEFAULT 0,
    observed_at TEXT,
    captured_at TEXT NOT NULL,
    captured_ms INTEGER NOT NULL,
    fetched_at TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    stale INTEGER NOT NULL DEFAULT 0,
    ttl_ms INTEGER NOT NULL,
    raw_provenance_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    capabilities_json TEXT NOT NULL,
    error_json TEXT,
    note TEXT,
    accepted INTEGER NOT NULL DEFAULT 1,
    superseded INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_resource_snapshots_source
    ON resource_snapshots(source_key, captured_ms, sequence, id);

  CREATE INDEX IF NOT EXISTS idx_resource_snapshots_kind
    ON resource_snapshots(kind, dimension, captured_ms);

  CREATE TABLE IF NOT EXISTS resource_latest (
    source_key TEXT PRIMARY KEY,
    snapshot_id INTEGER NOT NULL,
    captured_ms INTEGER NOT NULL,
    sequence INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_resource_latest_snapshot
    ON resource_latest(snapshot_id);

  CREATE TABLE IF NOT EXISTS resource_source_state (
    source_key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    origin TEXT NOT NULL,
    last_attempt_at TEXT,
    last_success_at TEXT,
    last_error_at TEXT,
    last_status TEXT NOT NULL,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    backoff_ms INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    next_attempt_ms INTEGER,
    last_snapshot_id INTEGER,
    last_known_snapshot_id INTEGER,
    last_error_json TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS resource_collection_errors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    attempted_at TEXT NOT NULL,
    captured_at TEXT NOT NULL,
    code TEXT NOT NULL,
    message TEXT NOT NULL,
    retry_after_ms INTEGER,
    raw_provenance_id TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_resource_errors_source
    ON resource_collection_errors(source_key, id);

  -- Task-level usage attribution. One row is one attempt: the (task_id, attempt_id)
  -- pair is the idempotency boundary, so retries and duplicate submissions never
  -- double-count. Unknown values are stored as NULL and never as zero.
  CREATE TABLE IF NOT EXISTS task_usage_attribution (
    idempotency_key TEXT PRIMARY KEY,
    request_digest TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    executor_id TEXT NOT NULL,
    connection_id TEXT,
    provider_id TEXT,
    model_id TEXT NOT NULL,
    reasoning_effort TEXT,
    result_status TEXT NOT NULL,
    attempt_state TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    token_status TEXT NOT NULL,
    token_reason TEXT,
    input_price_per_million REAL,
    output_price_per_million REAL,
    pricing_currency TEXT,
    pricing_known INTEGER NOT NULL DEFAULT 0,
    cost_status TEXT NOT NULL,
    cost_amount REAL,
    cost_currency TEXT,
    cost_reason TEXT,
    reported_cost_amount REAL,
    reported_cost_currency TEXT,
    raw_usage_json TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'tokens',
    UNIQUE(task_id, attempt_id)
  );

  CREATE INDEX IF NOT EXISTS idx_task_usage_model
    ON task_usage_attribution(executor_id, provider_id, model_id, reasoning_effort);
  CREATE INDEX IF NOT EXISTS idx_task_usage_recorded
    ON task_usage_attribution(recorded_at, idempotency_key);

  -- Verifiable local quota-admission references. These record the policy and
  -- price-policy digests plus the latest observed quota snapshot (when present);
  -- they are not provider purchase, reservation, or charge receipts.
  CREATE TABLE IF NOT EXISTS task_quota_admission_refs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    attempt_id TEXT,
    stage TEXT NOT NULL,
    created_at TEXT NOT NULL,
    evaluated_at TEXT NOT NULL,
    observed_at TEXT,
    snapshot_id INTEGER,
    snapshot_source_key TEXT,
    snapshot_digest TEXT,
    policy_digest TEXT NOT NULL,
    price_policy_digest TEXT NOT NULL,
    ref_digest TEXT NOT NULL,
    allowed INTEGER NOT NULL DEFAULT 1,
    blocked_code TEXT,
    ref_json TEXT NOT NULL,
    UNIQUE(task_id, attempt_id, stage)
  );

  CREATE INDEX IF NOT EXISTS idx_quota_admission_task
    ON task_quota_admission_refs(task_id, created_at, id);
`;

/**
 * Additive schema for the resource observation subsystem. It intentionally
 * lives outside the core migrations so the existing TaskStore database module
 * and task data remain untouched.
 */
export function ensureResourceSchema(db) {
  if (!db || typeof db.exec !== 'function') {
    throw new WbxError('RESOURCE_DB_REQUIRED', 'Resource observations require a database handle with exec/run/get/all methods', { status: 500 });
  }
  if (typeof db.run !== 'function' || typeof db.get !== 'function' || typeof db.all !== 'function') {
    throw new WbxError('RESOURCE_DB_REQUIRED', 'Resource observations require a database handle with exec/run/get/all methods', { status: 500 });
  }
  db.exec(RESOURCE_SCHEMA_SQL);
}
