import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, publicConfig } from './config.mjs';
import { createLogger } from './logger.mjs';
import { openDatabase } from './db/database.mjs';
import { WorkspaceGuard } from './core/workspace.mjs';
import { TaskService } from './core/task-service.mjs';
import { Scheduler } from './core/scheduler.mjs';
import { createExecutors } from './executors/index.mjs';
import { createPlanService } from './plans/service.mjs';
import { createResourceService } from './resources/service.mjs';
import { createSemanticReviewer } from './core/reviewer.mjs';
import { createSemanticReviewService } from './core/semantic-review-service.mjs';
import { createReportAuthenticator } from './core/report-auth.mjs';
import { RecoveryService } from './recovery/index.mjs';
import { WbxError, randomId } from './util.mjs';

export function createRuntime({ configPath = null, cwd = process.cwd(), env = process.env, overrides = {}, startScheduler = true, acquireLock = true, logger = null } = {}) {
  const loaded = loadConfig({ configPath, cwd, env, overrides });
  const { config, token, tokenSource } = loaded;
  const log = logger ?? createLogger({ level: config.logging.level, file: config.logging.file, base: { component: 'runtime' } });
  const lock = acquireLock ? acquireInstanceLock(config.dataDir) : null;
  let db;
  try {
    db = openDatabase(path.join(config.dataDir, 'tasks.sqlite'));
    const guard = new WorkspaceGuard({
      roots: config.workspaceRoots,
      // The runtime's SQLite database, WAL/SHM files and lock file are
      // internal state, not task artifacts. Exclude their directory even when
      // the operator chose a non-default dataDir name inside a workspace.
      exclude: [...new Set([...(config.workspace.exclude ?? []), path.basename(config.dataDir)])],
      maxScanFiles: config.workspace.maxScanFiles,
      maxFileBytes: config.workspace.maxFileBytes,
      allowSymlinks: config.workspace.allowSymlinks === true,
      logger: log
    });
    const service = new TaskService({ db, config, guard, logger: log });
    const executors = createExecutors(config, { logger: log, guard });
    // Report authentication is opt-in. Never generate an ephemeral key that
    // an external executor could not possibly share; a requested-but-incomplete
    // configuration fails startup instead.
    const reportAuthRequested = Boolean(
      (config.reportAuth && typeof config.reportAuth === 'object' && Object.keys(config.reportAuth).length > 0)
      || env.WBX_REPORT_SECRET
      || env.WBX_REPORT_KEY_ID
    );
    const reportAuth = reportAuthRequested
      ? createReportAuthenticator(config, { env, generateIfMissing: false })
      : null;
    const scheduler = new Scheduler({ service, executors, config, guard, logger: log, reportAuth });
    const reviewer = createSemanticReviewer({ config, logger: log, guard, adapters: executors });
    const semanticReviews = createSemanticReviewService({ taskService: service, reviewer, logger: log });
    const resources = createResourceService({ db, executors, config, logger: log, guard });
    const recovery = new RecoveryService({ db, taskService: service });
    const runtime = {
      config,
      token,
      tokenSource,
      logger: log,
      db,
      guard,
      service,
      executors,
      scheduler,
      reviewer,
      semanticReviews,
      resources,
      recovery,
      reportAuth,
      planService: null,
      readOnly: config.server.readOnly === true,
      instanceId: randomId('instance'),
      startedAt: new Date().toISOString(),
      lockPath: lock?.path ?? null,
      schedulerStarted: false,
      closed: false,
      start() {
        if (this.closed) throw new WbxError('RUNTIME_CLOSED', 'Runtime is closed', { status: 500 });
        // Read-only mode intentionally performs no startup recovery, scheduling,
        // plan advancement or background resource collection.
        if (this.readOnly) return this;
        if (!this.schedulerStarted) {
          this.service.recoverInterrupted({ all: true });
          this.scheduler.start();
          this.planService.startAutoAdvance();
          if (this.config.resources?.enabled === true) this.resources.start();
          this.schedulerStarted = true;
        }
        return this;
      },
      async close({ drain = true, timeoutMs = 10000 } = {}) {
        if (this.closed) return;
        this.closed = true;
        try {
          this.planService?.close();
          await this.resources.stop();
          await this.scheduler.stop({ drain, timeoutMs });
        } finally {
          try { this.db.close(); } catch { /* ignore */ }
          if (lock) releaseInstanceLock(lock);
        }
      },
      publicConfig: () => {
        const view = publicConfig(config);
        if (reportAuth) {
          view.reportAuth = {
            configured: true,
            requireEnvelope: reportAuth.requireEnvelope,
            windowSeconds: reportAuth.windowSeconds,
            futureSkewSeconds: reportAuth.futureSkewSeconds
          };
        }
        return view;
      }
    };
    runtime.planService = createPlanService(runtime);
    if (startScheduler) runtime.start();
    return runtime;
  } catch (error) {
    try { db?.close(); } catch { /* ignore */ }
    if (lock) releaseInstanceLock(lock);
    throw error;
  }
}

export function acquireInstanceLock(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, 'runtime.lock');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      const payload = { pid: process.pid, hostname: os.hostname(), startedAt: new Date().toISOString(), token: randomId('lock') };
      fs.writeFileSync(fd, JSON.stringify(payload));
      fs.closeSync(fd);
      return { path: lockPath, payload };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const existing = readLock(lockPath);
      if (existing && existing.hostname === os.hostname() && isProcessAlive(existing.pid)) {
        throw new WbxError('INSTANCE_LOCKED', `Another instance holds ${lockPath} (pid ${existing.pid})`, { status: 409 });
      }
      try { fs.rmSync(lockPath, { force: true }); } catch { /* ignore */ }
    }
  }
  throw new WbxError('INSTANCE_LOCKED', `Could not acquire ${lockPath}`, { status: 409 });
}

function readLock(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return null;
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function releaseInstanceLock(lock) {
  try {
    const existing = readLock(lock.path);
    if (existing?.token === lock.payload.token) fs.rmSync(lock.path, { force: true });
  } catch {
    // Best effort release.
  }
}
