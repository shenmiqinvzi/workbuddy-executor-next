export { Executor } from './base.mjs';
export { HttpBridgeExecutor } from './http-bridge.mjs';
export { LocalDemoExecutor } from './local.mjs';
export { ProcessExecutor } from './process.mjs';
export { NativeAdapter, NATIVE_PROTOCOL, resolveExecutable } from './native-common.mjs';
export { CodexExecutor } from './codex.mjs';
export { WorkBuddyExecutor } from './workbuddy.mjs';
export { DshExecutor } from './dsh.mjs';

import { HttpBridgeExecutor } from './http-bridge.mjs';
import { LocalDemoExecutor } from './local.mjs';
import { ProcessExecutor } from './process.mjs';
import { CodexExecutor } from './codex.mjs';
import { WorkBuddyExecutor } from './workbuddy.mjs';
import { DshExecutor } from './dsh.mjs';
import { WbxError } from '../util.mjs';

export function createExecutors(config, { logger, guard }) {
  const executors = new Map();
  for (const [id, executorConfig] of Object.entries(config.executors ?? {})) {
    if (executorConfig.enabled === false) continue;
    const options = { id, config: executorConfig, logger, guard };
    let executor;
    switch (executorConfig.type) {
      case 'process':
        executor = new ProcessExecutor(options);
        break;
      case 'http-bridge':
        executor = new HttpBridgeExecutor(options);
        break;
      case 'local':
        executor = new LocalDemoExecutor(options);
        break;
      case 'codex':
        executor = new CodexExecutor(options);
        break;
      case 'workbuddy':
        executor = new WorkBuddyExecutor(options);
        break;
      case 'dsh':
        executor = new DshExecutor(options);
        break;
      default:
        throw new WbxError('EXECUTOR_TYPE_UNKNOWN', `Unknown executor type "${executorConfig.type}" for "${id}"`, { status: 500 });
    }
    executors.set(id, executor);
  }
  return executors;
}
