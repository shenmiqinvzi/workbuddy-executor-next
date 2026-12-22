import { HttpBridgeExecutor } from './http-bridge.mjs';
import { LocalDemoExecutor } from './local.mjs';
import { ProcessExecutor } from './process.mjs';

export function createExecutors({ config, logger = null, guard = null }) {
  const executors = new Map();
  for (const executorConfig of Object.values(config.executors)) {
    if (!executorConfig.enabled) continue;
    let executor;
    if (executorConfig.type === 'http-bridge') executor = new HttpBridgeExecutor({ config: executorConfig, logger, guard });
    else if (executorConfig.type === 'local') executor = new LocalDemoExecutor({ config: executorConfig, logger, guard });
    else executor = new ProcessExecutor({ config: executorConfig, logger, guard });
    executors.set(executorConfig.executorId, executor);
  }
  return executors;
}

export { HttpBridgeExecutor, LocalDemoExecutor, ProcessExecutor };
