import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { WbxError, assert, canonicalJson, isPlainObject, sha256, truncate } from '../util.mjs';

const SECRET_ENV = /(token|secret|password|passwd|authorization|api[-_]?key|cookie|credential)/i;
const SAFE_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'WBX_HOME'
]);

export function sanitizedEnvironment(extra = {}) {
  const output = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (!SAFE_ENV_KEYS.has(key.toUpperCase())) continue;
    if (SECRET_ENV.test(key)) continue;
    output[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    output[key] = String(value);
  }
  return output;
}

export async function runCommandCheck(check, { workspace, guard, timeoutMs = check.timeoutSeconds * 1000, signal = null, logger = null, extraEnv = {} } = {}) {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  if (signal?.aborted) {
    return finishCheck({ check, startedAt, started, status: 'checker_error', exitCode: null, output: 'check aborted before start', inputDigest: null });
  }
  let cwd;
  try {
    if (!guard) throw new WbxError('INTERNAL_ERROR', 'WorkspaceGuard is required to run checks');
    cwd = (check.cwd ?? '.') === '.'
      ? workspace
      : guard.resolveInside(workspace, check.cwd, { name: 'check.cwd', mustExist: true });
    if (!fs.statSync(cwd).isDirectory()) throw new WbxError('VALIDATION_FAILED', `Check cwd is not a directory: ${check.cwd}`);
  } catch (error) {
    return finishCheck({ check, startedAt, started, status: 'checker_error', exitCode: null, output: `cwd validation failed: ${error.message}`, inputDigest: null });
  }

  let inputDigest = null;
  try {
    const before = guard.snapshot(workspace, check.inputs?.length ? check.inputs : ['**']);
    inputDigest = before.digest;
  } catch (error) {
    return finishCheck({ check, startedAt, started, status: 'checker_error', exitCode: null, output: `input snapshot failed: ${error.message}`, inputDigest: null });
  }

  const env = sanitizedEnvironment({ ...extraEnv, WBX_CHECK_NAME: check.name, WBX_WORKSPACE: workspace });
  const spec = buildSpawnSpec(check.executable, check.args ?? [], process.platform);
  const outputLimit = 1024 * 1024;

  return await new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let child;
    let timer;
    let forceTimer;

    const done = (status, exitCode, errorText = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      signal?.removeEventListener('abort', onAbort);
      const combined = [stdout, stderr, errorText].filter(Boolean).join(stderr && stdout ? '\n' : '');
      const result = finishCheck({ check, startedAt, started, status, exitCode, output: truncate(combined, 200000), inputDigest });
      if (status === 'checker_error') {
        logger?.warn?.('checker_error', { check: check.name, output: result.output.slice(0, 500) });
      }
      resolve(result);
    };

    const onAbort = () => {
      aborted = true;
      killTree(child).finally(() => done('checker_error', null, 'check aborted'));
    };

    try {
      child = spawn(spec.executable, spec.args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      done('checker_error', null, `spawn failed: ${error.message}`);
      return;
    }

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < outputLimit) stdout += chunk.slice(0, outputLimit - stdout.length);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < outputLimit) stderr += chunk.slice(0, outputLimit - stderr.length);
    });
    child.on('error', (error) => done('checker_error', null, `process error: ${error.message}`));
    child.on('close', (code) => {
      if (timedOut) return;
      if (aborted) return;
      if (code === 0) done('passed', 0);
      else done('failed', Number.isInteger(code) ? code : null);
    });
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child).finally(() => done('checker_error', null, `check timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }
  });
}

function finishCheck({ check, startedAt, started, status, exitCode, output, inputDigest }) {
  const finishedAt = new Date().toISOString();
  const result = {
    name: check.name,
    status,
    exitCode,
    durationMs: Date.now() - started,
    output,
    inputDigest,
    startedAt,
    finishedAt
  };
  result.evidenceHash = sha256(canonicalJson({ name: result.name, status, exitCode, output, inputDigest, startedAt, finishedAt }));
  return result;
}

export function buildSpawnSpec(executable, args, platform = process.platform) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
    const command = [executable, ...args].map(quoteCmdArg).join(' ');
    return {
      executable: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${command}"`],
      windowsVerbatimArguments: true
    };
  }
  return { executable, args, windowsVerbatimArguments: false };
}

function quoteCmdArg(value) {
  const text = String(value);
  if (!/[\s"&|<>^()%!]/.test(text)) return text;
  return `"${text.replaceAll('"', '\\"')}"`;
}

export async function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve();
      }, 3000);
      killer.on('close', () => { clearTimeout(timer); resolve(); });
      killer.on('error', () => {
        clearTimeout(timer);
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve();
      });
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

const STOP_SOURCES = {
  codex: new Set(['process_exit', 'not_dispatched', 'not_running']),
  process: new Set(['process_exit', 'not_dispatched', 'not_running']),
  workbuddy: new Set(['native_idle', 'not_dispatched', 'not_running']),
  dsh: new Set(['dsh_terminal_event', 'not_dispatched', 'not_running']),
  'http-bridge': new Set(['native_idle', 'not_dispatched', 'remote_terminal', 'not_running']),
  local: new Set(['process_exit', 'local_terminal', 'not_dispatched', 'not_running'])
};

export function validateStopEvidence(
  evidence,
  executorType,
  { now = Date.now(), taskId = null, attemptId = null, sessionId = null, requireIdentity = false } = {}
) {
  if (!isPlainObject(evidence)) return { ok: false, reason: 'missing_stop_evidence' };
  if (evidence.confirmed !== true) return { ok: false, reason: 'not_confirmed' };
  const source = evidence.source;
  const allowed = STOP_SOURCES[executorType] ?? new Set();
  if (!allowed.has(source)) return { ok: false, reason: `unexpected_source:${source}` };
  const atRaw = evidence.at ?? evidence.nativeStoppedAt;
  const at = new Date(atRaw);
  if (!atRaw || Number.isNaN(at.getTime())) return { ok: false, reason: 'invalid_timestamp' };
  if (at.getTime() > now + 5 * 60 * 1000) return { ok: false, reason: 'timestamp_in_future' };
  // A stop observation is only evidence for the execution it names. Mismatches
  // are rejected whenever both sides identify an execution, even for callers
  // that do not opt into the stricter binding requirement below.
  if (taskId && evidence.taskId !== undefined && evidence.taskId !== taskId) return { ok: false, reason: 'task_identity_mismatch' };
  if (attemptId && evidence.attemptId !== undefined && evidence.attemptId !== attemptId) return { ok: false, reason: 'attempt_identity_mismatch' };
  if (sessionId && evidence.sessionId !== undefined && evidence.sessionId !== sessionId) return { ok: false, reason: 'session_identity_mismatch' };
  if (requireIdentity) {
    const terminalSources = new Set(['process_exit', 'native_idle', 'dsh_terminal_event', 'remote_terminal', 'local_terminal']);
    const disproofSources = new Set(['not_dispatched', 'not_running']);
    if (terminalSources.has(source) || disproofSources.has(source)) {
      if (!taskId || evidence.taskId !== taskId) return { ok: false, reason: 'task_identity_required' };
      // A terminal observation names an execution attempt. A "never ran"
      // proof may legitimately have no attempt at all (for example a queued
      // task cancelled before dispatch); when an attempt exists, bind it.
      if (terminalSources.has(source) || attemptId) {
        if (!attemptId || evidence.attemptId !== attemptId) return { ok: false, reason: 'attempt_identity_required' };
      } else if (evidence.attemptId !== undefined && evidence.attemptId !== null) {
        return { ok: false, reason: 'attempt_identity_mismatch' };
      }
    }
    if (source === 'dsh_terminal_event' && (!sessionId || evidence.sessionId !== sessionId)) {
      return { ok: false, reason: 'session_identity_required' };
    }
    if (source === 'native_idle' && executorType === 'workbuddy') {
      if (typeof evidence.sessionId !== 'string' || evidence.sessionId.length === 0) return { ok: false, reason: 'session_identity_required' };
      if (sessionId && evidence.sessionId !== sessionId) return { ok: false, reason: 'session_identity_mismatch' };
    }
  }
  if (executorType === 'dsh' && source === 'dsh_terminal_event') {
    if (!['turn/end', 'agent/inbox/spliced'].includes(evidence.rawType)) {
      return { ok: false, reason: 'unexpected_dsh_terminal_event' };
    }
  }
  return { ok: true, source, at: at.toISOString() };
}

export function assertStopEvidence(evidence, executorType, options) {
  const result = validateStopEvidence(evidence, executorType, options);
  if (!result.ok) {
    throw new WbxError('STOP_UNCONFIRMED', `Executor stop is not confirmed (${result.reason})`, {
      status: 409,
      details: { reason: result.reason }
    });
  }
  return result;
}
