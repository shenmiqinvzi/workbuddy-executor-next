import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestEnv } from './helpers.mjs';
import { runCommandCheck, sanitizedEnvironment, validateStopEvidence, buildSpawnSpec } from '../src/core/checks.mjs';

test('command checks run in the workspace, capture output, and honor cwd "."', async (t) => {
  const { runtime, workspace } = createTestEnv(t, { startScheduler: false });
  const passed = await runCommandCheck({
    name: 'echo', executable: process.execPath, args: ['-e', "console.log('check-output')"],
    cwd: '.', timeoutSeconds: 5, inputs: ['**']
  }, { workspace, guard: runtime.guard });
  assert.equal(passed.status, 'passed');
  assert.equal(passed.exitCode, 0);
  assert.match(passed.output, /check-output/);
  assert.match(passed.inputDigest, /^[a-f0-9]{64}$/);
  const failed = await runCommandCheck({
    name: 'exit-3', executable: process.execPath, args: ['-e', 'process.exit(3)'],
    cwd: '.', timeoutSeconds: 5, inputs: ['**']
  }, { workspace, guard: runtime.guard });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exitCode, 3);
});

test('command check timeout kills the child and returns checker_error', async (t) => {
  const { runtime, workspace } = createTestEnv(t, { startScheduler: false });
  const started = Date.now();
  const result = await runCommandCheck({
    name: 'timeout', executable: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'],
    cwd: '.', timeoutSeconds: 0.2, inputs: ['**']
  }, { workspace, guard: runtime.guard });
  assert.equal(result.status, 'checker_error');
  assert.match(result.output, /timed out/);
  assert.equal(Date.now() - started < 5000, true);
});

test('check environment drops secret-like variables but keeps an explicit allowlist', () => {
  const previous = {
    WBX_TEST_SECRET: process.env.WBX_TEST_SECRET,
    MY_API_KEY: process.env.MY_API_KEY,
    WBX_HOME: process.env.WBX_HOME
  };
  process.env.WBX_TEST_SECRET = 'do-not-leak';
  process.env.MY_API_KEY = 'do-not-leak';
  process.env.WBX_HOME = 'C:\\fixture-home';
  try {
    const env = sanitizedEnvironment({ WBX_CHECK_NAME: 'fixture', WBX_TASK_ID: 'task-fixture' });
    assert.equal('WBX_TEST_SECRET' in env, false);
    assert.equal('MY_API_KEY' in env, false);
    assert.equal(env.WBX_HOME, 'C:\\fixture-home');
    assert.equal(env.WBX_CHECK_NAME, 'fixture');
    assert.equal(env.WBX_TASK_ID, 'task-fixture');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('stop evidence is validated by executor type and source', () => {
  const at = new Date().toISOString();
  assert.equal(validateStopEvidence({ confirmed: true, source: 'process_exit', at }, 'process').ok, true);
  assert.equal(validateStopEvidence({ confirmed: true, source: 'native_idle', at }, 'codex').ok, false);
  assert.equal(validateStopEvidence({ confirmed: true, source: 'native_idle', at }, 'workbuddy').ok, true);
  assert.equal(validateStopEvidence({ confirmed: true, source: 'dsh_terminal_event', at }, 'dsh').ok, false);
  assert.equal(validateStopEvidence({ confirmed: true, source: 'dsh_terminal_event', at, rawType: 'turn/end' }, 'dsh').ok, true);
  assert.equal(validateStopEvidence({ confirmed: false, source: 'process_exit', at }, 'process').ok, false);
});

test('Windows batch spawn spec routes through cmd.exe with verbatim quoting', () => {
  const spec = buildSpawnSpec('C:\\tools\\fixture.cmd', ['arg with space', 'plain'], 'win32');
  assert.match(spec.executable, /cmd\.exe$/i);
  assert.deepEqual(spec.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.match(spec.args[3], /fixture\.cmd/);
});
