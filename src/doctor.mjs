import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { modelCatalog } from './config.mjs';

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 13;

export function runDoctor(runtime) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  const version = process.versions.node.split('.').map(Number);
  if (version[0] > MIN_NODE_MAJOR || (version[0] === MIN_NODE_MAJOR && version[1] >= MIN_NODE_MINOR)) {
    add('node_version', 'pass', `Node ${process.version} satisfies >=22.13.0`);
  } else {
    add('node_version', 'fail', `Node ${process.version} does not satisfy >=22.13.0`);
  }
  add('platform', 'pass', `${process.platform}/${process.arch}`);
  try {
    fs.mkdirSync(runtime.config.dataDir, { recursive: true });
    const probe = path.join(runtime.config.dataDir, `.doctor-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.rmSync(probe, { force: true });
    add('data_dir_writable', 'pass', runtime.config.dataDir);
  } catch (error) {
    add('data_dir_writable', 'fail', error.message);
  }
  try {
    const result = runtime.db.integrity();
    add('database_integrity', result.length === 1 && result[0] === 'ok' ? 'pass' : 'fail', result.join('; '));
  } catch (error) {
    add('database_integrity', 'fail', error.message);
  }
  for (const root of runtime.config.workspaceRoots) {
    if (!fs.existsSync(root)) add(`workspace_root:${root}`, 'fail', 'does not exist');
    else if (!fs.statSync(root).isDirectory()) add(`workspace_root:${root}`, 'fail', 'not a directory');
    else add(`workspace_root:${root}`, 'pass', 'directory exists');
  }
  for (const executor of Object.values(runtime.config.executors)) {
    if (!executor.enabled) {
      add(`executor:${executor.executorId}`, 'warn', 'disabled in configuration');
      continue;
    }
    if (executor.models.length === 0) {
      add(`executor:${executor.executorId}:models`, 'warn', 'no models are configured; this executor cannot be selected');
    }
    if (executor.type === 'http-bridge') {
      add(`executor:${executor.executorId}:bridge`, 'warn', `endpoint configured: ${executor.endpoint}; reachability is checked by the bridge owner`);
      continue;
    }
    if (executor.type === 'local') {
      add(`executor:${executor.executorId}:demo`, 'warn', 'local demo executor is enabled; results are marked demo=true');
      continue;
    }
    const resolved = resolveCommand(executor.command);
    if (resolved) add(`executor:${executor.executorId}:command`, 'pass', resolved);
    else add(`executor:${executor.executorId}:command`, 'warn', `command not found on PATH: ${executor.command}`);
  }
  if (modelCatalog(runtime.config).length === 0) {
    add('model_catalog', 'warn', 'No model is configured. Create tasks only after configuring and explicitly selecting a model.');
  } else {
    add('model_catalog', 'pass', `${modelCatalog(runtime.config).length} model choice(s)`);
  }
  const failures = checks.filter((check) => check.status === 'fail');
  return {
    ok: failures.length === 0,
    generatedAt: new Date().toISOString(),
    platform: { node: process.version, platform: process.platform, arch: process.arch },
    configPath: runtime.config.configPath,
    dataDir: runtime.config.dataDir,
    checks,
    summary: {
      pass: checks.filter((check) => check.status === 'pass').length,
      warn: checks.filter((check) => check.status === 'warn').length,
      fail: failures.length
    }
  };
}

export function resolveCommand(command) {
  if (typeof command !== 'string' || !command) return null;
  const hasSeparator = command.includes('/') || command.includes('\\');
  if (path.isAbsolute(command) || hasSeparator) {
    return fs.existsSync(command) ? path.resolve(command) : null;
  }
  const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  for (const directory of pathEntries) {
    for (const extension of extensions) {
      const candidate = path.join(directory, process.platform === 'win32' ? `${command}${extension}` : command);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Continue probing PATH.
      }
    }
  }
  return null;
}

export function doctorExitCode(result) {
  return result.ok ? 0 : 1;
}

export function spawnDoctorGit(runtime) {
  try {
    const result = spawnSync('git', ['-C', runtime.config.configDir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', windowsHide: true });
    return result.status === 0 && result.stdout.trim() === 'true';
  } catch {
    return false;
  }
}
