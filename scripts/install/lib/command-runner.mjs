import { spawnSync } from 'node:child_process';
import { WbxError } from '../../../src/util.mjs';

/**
 * Default command runner used by real CLI invocations. Tests inject their own
 * runner with the same async signature instead of touching real service
 * managers.
 */
export async function defaultCommandRunner(command, args = [], { allowFailure = false, cwd, timeoutMs = 30000 } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    shell: false
  });
  if (result.error) {
    if (allowFailure) {
      return { command, args, code: 127, stdout: result.stdout ?? '', stderr: result.error.message, error: result.error.message };
    }
    throw new WbxError('SERVICE_COMMAND_FAILED', `Could not start ${command}: ${result.error.message}`, { status: 500 });
  }
  const code = typeof result.status === 'number' ? result.status : 1;
  const output = {
    command,
    args,
    code,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? ''
  };
  if (code !== 0 && !allowFailure) {
    const detail = (output.stderr || output.stdout || '').trim().split(/\r?\n/).slice(-6).join('\n');
    throw new WbxError(
      'SERVICE_COMMAND_FAILED',
      `${command} ${args.join(' ')} exited with ${code}${detail ? `: ${detail}` : ''}`,
      { status: 500, details: output }
    );
  }
  return output;
}

export async function runCommandList(commands, runner) {
  const results = [];
  for (const item of commands) {
    const result = await runner(item.command, item.args, { allowFailure: Boolean(item.allowFailure), step: item.step });
    const normalized = result ?? { code: 0, stdout: '', stderr: '' };
    if (!item.allowFailure && normalized.code !== undefined && normalized.code !== 0) {
      throw new WbxError('SERVICE_COMMAND_FAILED', `${item.command} exited with ${normalized.code}`, { status: 500, details: normalized });
    }
    results.push({ step: item.step, command: item.command, args: item.args, code: normalized.code, stdout: normalized.stdout ?? '', stderr: normalized.stderr ?? '' });
  }
  return results;
}
