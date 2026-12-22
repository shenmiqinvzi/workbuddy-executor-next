/**
 * Compatibility-only persistence. Core database migrations stay owned by
 * src/db/database.mjs; these tables are additive and idempotent.
 */
export const COMPAT_SCHEMA_VERSION = 2;

const MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS legacy_workspace_bindings (
        provider TEXT NOT NULL,
        workspace TEXT NOT NULL,
        session_id TEXT NOT NULL,
        model_id TEXT,
        title TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (provider, workspace),
        UNIQUE (provider, session_id)
      );

      CREATE TABLE IF NOT EXISTS legacy_runs (
        task_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        output TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        session_id TEXT,
        model_id TEXT,
        title TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id)
      );

      CREATE INDEX IF NOT EXISTS idx_legacy_runs_provider ON legacy_runs(provider, created_at);
      CREATE INDEX IF NOT EXISTS idx_legacy_runs_idempotency ON legacy_runs(idempotency_key);

      CREATE TABLE IF NOT EXISTS legacy_accept_evidence (
        operation_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        review_id TEXT,
        note TEXT,
        evidence_json TEXT,
        expected_revision INTEGER,
        created_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id)
      );

      CREATE INDEX IF NOT EXISTS idx_legacy_accept_task ON legacy_accept_evidence(task_id);
    `
  },
  {
    version: 2,
    sql: `
      CREATE TABLE IF NOT EXISTS legacy_feedback (
        operation_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        feedback TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id)
      );

      CREATE INDEX IF NOT EXISTS idx_legacy_feedback_task ON legacy_feedback(task_id);
    `
  }
];

export function initCompatSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS compat_schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);
  const applied = new Set(db.all('SELECT version FROM compat_schema_migrations').map((row) => Number(row.version)));
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.run(
        'INSERT INTO compat_schema_migrations(version, applied_at) VALUES (?, ?)',
        migration.version,
        new Date().toISOString()
      );
    });
  }
  return COMPAT_SCHEMA_VERSION;
}
