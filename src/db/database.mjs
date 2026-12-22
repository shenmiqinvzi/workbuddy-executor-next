import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WbxError } from '../util.mjs';

const MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        contract_json TEXT NOT NULL,
        contract_hash TEXT NOT NULL,
        revision INTEGER NOT NULL,
        state TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL,
        selection_json TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        deadline_at TEXT NOT NULL,
        result_json TEXT,
        error_json TEXT,
        stop_json TEXT,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        cancel_reason TEXT,
        accepted_review_id TEXT,
        lease_owner TEXT,
        lease_expires_at TEXT,
        last_operation_id TEXT,
        resume_attempt_id TEXT,
        resume_input_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state, created_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_lease ON tasks(lease_owner, lease_expires_at);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        actor TEXT NOT NULL,
        attempt_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(task_id, seq),
        FOREIGN KEY(task_id) REFERENCES tasks(id)
      );

      CREATE INDEX IF NOT EXISTS idx_events_task_id ON events(task_id, id);

      CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        number INTEGER NOT NULL,
        state TEXT NOT NULL,
        selection_json TEXT NOT NULL,
        external_id TEXT,
        session_id TEXT,
        workspace_path TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        heartbeat_at TEXT,
        result_json TEXT,
        error_json TEXT,
        stop_json TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(task_id, number),
        FOREIGN KEY(task_id) REFERENCES tasks(id)
      );

      CREATE INDEX IF NOT EXISTS idx_attempts_task ON attempts(task_id, number);

      CREATE TABLE IF NOT EXISTS operations (
        operation_id TEXT PRIMARY KEY,
        task_id TEXT,
        kind TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_operations_task ON operations(task_id);

      CREATE TABLE IF NOT EXISTS reviews (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        verdict TEXT NOT NULL CHECK (verdict IN ('passed', 'failed', 'manual_required')),
        summary TEXT NOT NULL,
        reviewer TEXT NOT NULL,
        independent INTEGER NOT NULL,
        checks_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES tasks(id),
        FOREIGN KEY(attempt_id) REFERENCES attempts(id)
      );

      CREATE INDEX IF NOT EXISTS idx_reviews_task ON reviews(task_id, created_at);

      CREATE TABLE IF NOT EXISTS check_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'unknown', 'not_applicable', 'checker_error')),
        exit_code INTEGER,
        duration_ms INTEGER NOT NULL,
        output TEXT NOT NULL,
        created_at TEXT NOT NULL,
        evidence_hash TEXT NOT NULL,
        input_digest TEXT,
        FOREIGN KEY(task_id) REFERENCES tasks(id),
        FOREIGN KEY(attempt_id) REFERENCES attempts(id)
      );

      CREATE INDEX IF NOT EXISTS idx_checks_attempt ON check_runs(attempt_id, name);

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES tasks(id),
        FOREIGN KEY(attempt_id) REFERENCES attempts(id)
      );

      CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id, created_at);

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        task_id TEXT,
        detail_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_task ON audit_log(task_id, id);

      CREATE TABLE IF NOT EXISTS plans (
        plan_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        task_id TEXT,
        consumed_at TEXT,
        PRIMARY KEY(plan_id, revision),
        UNIQUE(task_id)
      );
    `
  },
  {
    version: 2,
    sql: `
      ALTER TABLE tasks ADD COLUMN pending_status TEXT;
      ALTER TABLE tasks ADD COLUMN pending_error_json TEXT;
    `
  }
];

export class WbxDatabase {
  constructor(file) {
    this.file = file;
    this.inTransaction = false;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (file !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }
    this.migrate();
  }

  migrate() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`);
    const applied = new Set(this.all('SELECT version FROM schema_migrations').map((row) => row.version));
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      this.transaction(() => {
        this.db.exec(migration.sql);
        this.run('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)', migration.version, new Date().toISOString());
      });
    }
  }

  run(sql, ...params) {
    return this.db.prepare(sql).run(...params);
  }

  get(sql, ...params) {
    return this.db.prepare(sql).get(...params) ?? null;
  }

  all(sql, ...params) {
    return this.db.prepare(sql).all(...params);
  }

  exec(sql) {
    this.db.exec(sql);
  }

  transaction(fn) {
    if (this.inTransaction) return fn();
    this.inTransaction = true;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Preserve the original error.
      }
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  backup(destination) {
    if (this.file === ':memory:') {
      throw new WbxError('BACKUP_UNSUPPORTED', 'In-memory databases cannot be backed up with this method', { status: 400 });
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    this.db.exec(`VACUUM INTO '${destination.replaceAll("'", "''")}'`);
    return destination;
  }

  integrity() {
    return this.all('PRAGMA integrity_check').map((row) => Object.values(row)[0]);
  }

  close() {
    this.db.close();
  }
}

export function openDatabase(file) {
  return new WbxDatabase(file);
}
