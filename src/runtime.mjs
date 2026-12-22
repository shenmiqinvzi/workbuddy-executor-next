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
    const executors = createExecutors({ config, logger: log, guard });
    const scheduler = new Scheduler({ service, executors, config, guard, logger: log });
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
      instanceId: randomId('instance'),
      startedAt: new Date().toISOString(),
      lockPath: lock?.path ?? null,
      schedulerStarted: false,
      closed: false,
      start() {
        if (this.closed) throw new WbxError('RUNTIME_CLOSED', 'Runtime is closed', { status: 500 });
        if (!this.schedulerStarted) {
          this.service.recoverInterrupted({ all: true });
          this.scheduler.start();
          this.schedulerStarted = true;
        }
        return this;
      },
      async close({ drain = true, timeoutMs = 10000 } = {}) {
        if (this.closed) return;
        this.closed = true;
        try {
          await this.scheduler.stop({ drain, timeoutMs });
        } finally {
          try { this.db.close(); } catch { /* ignore */ }
          if (lock) releaseInstanceLock(lock);
        }
      },
      publicConfig: () => publicConfig(config)
    };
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
