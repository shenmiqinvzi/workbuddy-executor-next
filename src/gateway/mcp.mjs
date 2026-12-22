import readline from 'node:readline';
import { WbxError, asWbxError, isPlainObject } from '../util.mjs';
import { modelCatalog } from '../config.mjs';
import { aggregateQuota } from '../core/quota.mjs';

const SERVER_NAME = 'workbuddy-executor-next';
const SERVER_VERSION = '0.1.0';

const TOOLS = [
  {
    name: 'wbx_health',
    description: 'Return gateway health, queue depth and database status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'wbx_list_tasks',
    description: 'List tasks, optionally filtered by state or executor.',
    inputSchema: {
      type: 'object',
      properties: {
        state: { type: 'string' },
        executorId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
        offset: { type: 'integer', minimum: 0 }
      },
      additionalProperties: false
    }
  },
  {
    name: 'wbx_get_task',
    description: 'Get a task, its contract, current attempt, review and allowed actions.',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false }
  },
  {
    name: 'wbx_create_task',
    description: 'Create a task. The caller must supply an explicit model selection; no model is chosen implicitly.',
    inputSchema: {
      type: 'object',
      properties: {
        operationId: { type: 'string' },
        contract: { type: 'object' }
      },
      required: ['operationId', 'contract'],
      additionalProperties: false
    }
  },
  {
    name: 'wbx_cancel_task',
    description: 'Request cancellation. A running task waits for confirmed stop evidence before becoming cancelled.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' }, operationId: { type: 'string' }, expectedRevision: { type: 'integer' },
        expectedAttemptId: { type: 'string' }, reason: { type: 'string' }
      },
      required: ['taskId', 'operationId', 'expectedRevision'],
      additionalProperties: false
    }
  },
  {
    name: 'wbx_confirm_stop',
    description: 'Attach confirmed stop evidence to a task that is waiting for stop confirmation, optionally with its final result.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' }, attemptId: { type: 'string' }, stopEvidence: { type: 'object' }, result: {}
      },
      required: ['taskId', 'stopEvidence'],
      additionalProperties: false
    }
  },
  {
    name: 'wbx_rework_task',
    description: 'Queue another attempt for a failed task or a task awaiting review, within the original attempt budget and deadline.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' }, operationId: { type: 'string' }, expectedRevision: { type: 'integer' },
        expectedAttemptId: { type: 'string' }, reason: { type: 'string' }
      },
      required: ['taskId', 'operationId', 'expectedRevision'],
      additionalProperties: false
    }
  },
  {
    name: 'wbx_resume_task',
    description: 'Provide input to a task waiting for native input and queue the same attempt for resume.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' }, operationId: { type: 'string' }, expectedRevision: { type: 'integer' },
        expectedAttemptId: { type: 'string' }, input: {}
      },
      required: ['taskId', 'operationId', 'expectedRevision'],
      additionalProperties: false
    }
  },
  {
    name: 'wbx_accept_task',
    description: 'Accept a task only when an independent passed review, passed command checks, fresh evidence and confirmed stop exist.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' }, operationId: { type: 'string' }, expectedRevision: { type: 'integer' },
        expectedAttemptId: { type: 'string' }, reviewId: { type: 'string' }
      },
      required: ['taskId', 'operationId', 'expectedRevision'],
      additionalProperties: false
    }
  },
  {
    name: 'wbx_create_review',
    description: 'Record an immutable manual review for a task awaiting review.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' }, operationId: { type: 'string' }, expectedRevision: { type: 'integer' },
        expectedAttemptId: { type: 'string' }, verdict: { type: 'string', enum: ['passed', 'failed'] },
        summary: { type: 'string' }, reviewer: { type: 'string' }, independent: { type: 'boolean' }
      },
      required: ['taskId', 'operationId', 'expectedRevision', 'verdict', 'summary'],
      additionalProperties: false
    }
  },
  {
    name: 'wbx_list_models',
    description: 'List configured executor/model choices with known or unknown pricing. No selection is made.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'wbx_quota',
    description: 'Query quota adapters. Unknown quota is returned as null, never as zero.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'wbx_stats',
    description: 'Return task, attempt and check statistics with explicit sample sizes.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'wbx_list_workspaces',
    description: 'List configured workspace roots and workspace paths recorded by tasks.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'wbx_export_task',
    description: 'Export a redacted task record with events, attempts, reviews and audit trail.',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false }
  }
];

export function attachMcp({ runtime, input = process.stdin, output = process.stdout, logger = runtime.logger } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let closed = false;
  const send = (message) => {
    if (!closed) output.write(`${JSON.stringify(message)}\n`);
  };

  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (!isPlainObject(message) || message.jsonrpc !== '2.0') {
      send({ jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    Promise.resolve(handleMessage(message)).then((response) => {
      if (response) send(response);
    }).catch((error) => {
      logger?.error?.('mcp handler failed', { error: error.message });
      if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Internal error' } });
    });
  });

  async function handleMessage(message) {
    const { id, method, params } = message;
    const isNotification = id === undefined;
    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requested,
          capabilities: { tools: { listChanged: false }, logging: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: 'Use wbx_list_models to inspect explicit choices. Create tasks only with an explicit executor, provider, model and reasoning effort.'
        }
      };
    }
    if (method === 'notifications/initialized') return null;
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };
    if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
    if (method === 'tools/call') {
      if (!isPlainObject(params) || typeof params.name !== 'string') {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'tools/call requires a tool name' } };
      }
      try {
        const result = await callTool(runtime, params.name, params.arguments ?? {});
        return {
          jsonrpc: '2.0', id, result: {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            isError: false
          }
        };
      } catch (error) {
        const wbx = asWbxError(error);
        return {
          jsonrpc: '2.0', id, result: {
            content: [{ type: 'text', text: JSON.stringify({ error: wbx.toJSON() }) }],
            isError: true
          }
        };
      }
    }
    if (isNotification) return null;
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  rl.on('close', () => { closed = true; });
  return {
    tools: TOOLS,
    close() {
      closed = true;
      rl.close();
    }
  };
}

export async function callTool(runtime, name, args = {}) {
  if (!isPlainObject(args)) throw new WbxError('VALIDATION_FAILED', 'Tool arguments must be an object');
  const requireString = (key) => {
    if (typeof args[key] !== 'string' || !args[key]) throw new WbxError('VALIDATION_FAILED', `${key} is required`);
    return args[key];
  };
  switch (name) {
    case 'wbx_health':
      return {
        ok: true,
        service: SERVER_NAME,
        version: SERVER_VERSION,
        instanceId: runtime.instanceId,
        queue: { activeWorkers: runtime.scheduler.running.size, maxConcurrent: runtime.config.maxConcurrent },
        stats: runtime.service.getStats()
      };
    case 'wbx_list_tasks':
      return runtime.service.listTasks({ state: args.state ?? null, executorId: args.executorId ?? null, limit: args.limit ?? 100, offset: args.offset ?? 0 });
    case 'wbx_get_task':
      return runtime.service.getTaskView(requireString('taskId'));
    case 'wbx_create_task':
      return runtime.service.createTask(args.contract, { operationId: requireString('operationId'), actor: 'mcp' });
    case 'wbx_cancel_task':
      return runtime.service.requestCancel(requireString('taskId'), { ...args, actor: 'mcp' });
    case 'wbx_confirm_stop':
      return runtime.service.confirmStop(requireString('taskId'), {
        attemptId: args.attemptId ?? null,
        stopEvidence: args.stopEvidence,
        result: args.result,
        actor: 'mcp'
      });
    case 'wbx_rework_task':
      return runtime.service.requestRework(requireString('taskId'), { ...args, actor: 'mcp' });
    case 'wbx_resume_task':
      return runtime.service.resumeTask(requireString('taskId'), { ...args, actor: 'mcp' });
    case 'wbx_accept_task':
      return runtime.service.acceptTask(requireString('taskId'), { ...args, actor: 'mcp' });
    case 'wbx_create_review':
      return runtime.service.createManualReview(requireString('taskId'), { ...args, actor: 'mcp' });
    case 'wbx_list_models':
      return { models: modelCatalog(runtime.config), note: 'Unknown pricing is not zero.' };
    case 'wbx_quota':
      return aggregateQuota(runtime.executors);
    case 'wbx_stats':
      return runtime.service.getStats();
    case 'wbx_list_workspaces':
      return { roots: runtime.config.workspaceRoots, taskWorkspaces: runtime.service.db.all('SELECT DISTINCT workspace_path FROM tasks ORDER BY workspace_path').map((row) => row.workspace_path) };
    case 'wbx_export_task':
      return runtime.service.exportTask(requireString('taskId'));
    default:
      throw new WbxError('NOT_FOUND', `Unknown tool: ${name}`, { status: 404 });
  }
}
