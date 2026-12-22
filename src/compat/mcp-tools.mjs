import { WbxError, isPlainObject } from '../util.mjs';
import { getLegacyService } from './legacy-service.mjs';

const idSchema = { type: 'string' };

function tool(name, description, properties = {}, required = []) {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: true
    }
  };
}

const RUN_FIELDS = {
  provider: { type: 'string' },
  workspace: { type: 'string' },
  task: { type: 'string' },
  objective: { type: 'string' },
  output: { type: 'string', enum: ['text', 'json', 'artifacts'] },
  constraints: { type: 'array', items: { type: 'string' } },
  timeoutSeconds: { type: 'integer' },
  idempotencyKey: { type: 'string' },
  operationId: { type: 'string' },
  model: { type: 'string' },
  sessionId: { type: 'string' },
  title: { type: 'string' },
  acceptanceCommands: { type: 'array' }
};

const ID_FIELDS = { id: idSchema, taskId: idSchema, runId: idSchema };

export const LEGACY_MCP_TOOLS = Object.freeze([
  tool('agent_hub_providers', 'List configured providers through the legacy Agent Hub compatibility surface.', {}),
  tool('agent_hub_submit', 'Submit a legacy Agent Hub run; maps idempotencyKey to a deterministic task/operation identity.', RUN_FIELDS, ['idempotencyKey']),
  tool('agent_hub_get', 'Get a legacy run.', ID_FIELDS),
  tool('agent_hub_list', 'List legacy runs.', { provider: { type: 'string' }, status: { type: 'string' }, limit: { type: 'integer' }, offset: { type: 'integer' } }),
  tool('agent_hub_wait', 'Wait for a legacy run to finish or need handling.', { ...ID_FIELDS, timeoutSeconds: { type: 'integer' } }),
  tool('agent_hub_events', 'Read legacy run events with an after cursor.', { ...ID_FIELDS, after: { type: 'integer' }, limit: { type: 'integer' } }),
  tool('agent_hub_cancel', 'Request cancellation of a legacy run.', { ...ID_FIELDS, reason: { type: 'string' }, expectedRevision: { type: 'integer' }, expectedAttemptId: { type: 'string' } }),
  tool('agent_hub_rework', 'Request rework of a legacy run using the same TaskService attempt budget.', { ...ID_FIELDS, feedback: { type: 'string' }, model: { type: 'string' }, expectedRevision: { type: 'integer' }, expectedAttemptId: { type: 'string' } }),
  tool('agent_hub_accept', 'Record a legacy acceptance note/evidence and accept the run.', { ...ID_FIELDS, note: { type: 'string' }, evidence: {}, reviewId: { type: 'string' } }),
  tool('agent_hub_models', 'List models visible for a legacy provider.', { provider: { type: 'string' }, sessionId: { type: 'string' }, workspace: { type: 'string' } }),
  tool('agent_hub_workspaces', 'List persisted legacy workspace/session bindings.', { provider: { type: 'string' } }),
  tool('agent_hub_bind_workspace', 'Bind a workspace to a deterministic compatibility session.', { provider: { type: 'string' }, workspace: { type: 'string' }, sessionId: { type: 'string' }, model: { type: 'string' }, title: { type: 'string' } }, ['workspace']),
  tool('agent_hub_health', 'Return legacy compatibility health, including unknown quota as null.', {}),
  tool('agent_hub_status', 'Return a legacy status projection for a run.', ID_FIELDS),
  tool('agent_hub_get_operation', 'Read a persisted operation by operationId.', { operationId: { type: 'string' } }, ['operationId']),

  tool('workbuddy_health', 'Legacy WorkBuddy health alias over the shared runtime.', {}),
  tool('workbuddy_list_models', 'Legacy WorkBuddy model-list alias.', { detail: { type: 'string' }, sessionId: { type: 'string' }, provider: { type: 'string' } }),
  tool('workbuddy_list_workspaces', 'Legacy WorkBuddy workspace-binding list alias.', { provider: { type: 'string' } }),
  tool('workbuddy_ensure_workspace', 'Legacy WorkBuddy ensure-workspace alias mapped to compatibility binding persistence.', { workspace: { type: 'string' }, sessionId: { type: 'string' }, model: { type: 'string' }, title: { type: 'string' }, workspaceId: { type: 'string' }, detail: { type: 'string' }, provider: { type: 'string' } }, ['workspace']),
  tool('workbuddy_send_task', 'Legacy WorkBuddy send-task alias; idempotency maps to a deterministic task.', { ...RUN_FIELDS, objective: { type: 'string' }, taskId: { type: 'string' }, contract: { type: 'object' }, maxAttempts: { type: 'integer' } }),
  tool('workbuddy_wait', 'Legacy WorkBuddy wait alias.', { ...ID_FIELDS, timeoutSeconds: { type: 'integer' }, detail: { type: 'string' } }),
  tool('workbuddy_get_task', 'Legacy WorkBuddy get-task alias.', { ...ID_FIELDS, detail: { type: 'string' } }),
  tool('workbuddy_list_tasks', 'Legacy WorkBuddy list-tasks alias.', { status: { type: 'string' }, provider: { type: 'string' }, limit: { type: 'integer' }, offset: { type: 'integer' } }),
  tool('workbuddy_get_messages', 'Legacy message-history alias backed by shared task events.', { ...ID_FIELDS, after: { type: 'integer' }, limit: { type: 'integer' } }),
  tool('workbuddy_continue_task', 'Legacy continue-task alias mapped to resume or rework.', { ...ID_FIELDS, feedback: { type: 'string' }, input: {}, model: { type: 'string' }, operationId: { type: 'string' }, expectedRevision: { type: 'integer' }, expectedAttemptId: { type: 'string' }, detail: { type: 'string' } }),
  tool('workbuddy_respond_task', 'Legacy respond-task alias mapped to input resume or rework.', { ...ID_FIELDS, input: {}, feedback: { type: 'string' }, operationId: { type: 'string' }, expectedRevision: { type: 'integer' }, expectedAttemptId: { type: 'string' } }),
  tool('workbuddy_cancel_task', 'Legacy cancel-task alias; unconfirmed stop stays non-terminal.', { ...ID_FIELDS, operationId: { type: 'string' }, expectedRevision: { type: 'integer' }, expectedAttemptId: { type: 'string' }, reason: { type: 'string' } }),
  tool('workbuddy_accept_task', 'Legacy accept-task alias; a reviewId from an immutable review is required.', { ...ID_FIELDS, operationId: { type: 'string' }, expectedRevision: { type: 'integer' }, expectedAttemptId: { type: 'string' }, reviewId: { type: 'string' }, note: { type: 'string' }, evidence: {} }),
  tool('workbuddy_check_task', 'Legacy check-task alias that runs the shared TaskService automated checks for the current attempt.', { ...ID_FIELDS, operationId: { type: 'string' }, expectedRevision: { type: 'integer' }, expectedAttemptId: { type: 'string' } }),
  tool('workbuddy_get_reviews', 'Legacy read-only reviews alias.', ID_FIELDS),
  tool('workbuddy_review_task', 'Legacy semantic review alias mapped to an immutable manual review.', { ...ID_FIELDS, operationId: { type: 'string' }, expectedRevision: { type: 'integer' }, expectedAttemptId: { type: 'string' }, items: { type: 'array' }, machineCheckIds: { type: 'array' }, note: { type: 'string' }, summary: { type: 'string' }, reviewer: { type: 'string' }, independent: { type: 'boolean' }, supersedesReviewId: { type: 'string' } }),
  tool('workbuddy_get_task_projection', 'Legacy task projection alias backed by the shared TaskView.', { ...ID_FIELDS, detail: { type: 'string' } }),
  tool('workbuddy_get_operation', 'Legacy read-only operation lookup.', { operationId: { type: 'string' } }, ['operationId']),
  tool('workbuddy_get_operation_recovery', 'Legacy read-only operation recovery lookup.', { operationId: { type: 'string' } }, ['operationId']),
  tool('workbuddy_prepare_worker', 'Explicitly unsupported legacy native-worker preparation alias; no native host is claimed.', { sessionId: { type: 'string' }, persistent: { type: 'boolean' } }),
  tool('workbuddy_observe_operation_recovery', 'Explicitly unsupported legacy native observation alias; no native host is claimed.', { operationId: { type: 'string' } }, ['operationId']),
  tool('workbuddy_record_inspection', 'Explicitly unsupported legacy independent-inspection alias; use modern review APIs with evidence.', { ...ID_FIELDS, note: { type: 'string' }, files: { type: 'array' } }),
  tool('workbuddy_run_review_command', 'Explicitly unsupported legacy arbitrary review-command alias; checks run only from the task contract.', { ...ID_FIELDS, checkId: { type: 'string' } }),
  tool('workbuddy_reconcile_report', 'Explicitly unsupported legacy native report reconciliation alias.', { ...ID_FIELDS, reason: { type: 'string' }, detail: { type: 'string' } })
]);

export const LEGACY_MCP_TOOL_NAMES = new Set(LEGACY_MCP_TOOLS.map((item) => item.name));

export function isLegacyMcpTool(name) {
  return LEGACY_MCP_TOOL_NAMES.has(name);
}

function requireObject(args) {
  if (!isPlainObject(args)) throw new WbxError('VALIDATION_FAILED', 'Tool arguments must be an object', { status: 400 });
  return args;
}

function requireId(args) {
  const id = args.id ?? args.taskId ?? args.runId;
  if (typeof id !== 'string' || id.length === 0) {
    throw new WbxError('VALIDATION_FAILED', 'id or taskId is required', { status: 400 });
  }
  return id;
}

function requireOperationId(args, name = 'operationId') {
  if (typeof args[name] !== 'string' || args[name].length === 0) {
    throw new WbxError('VALIDATION_FAILED', `${name} is required`, { status: 400 });
  }
  return args[name];
}

function runArgs(args, { requireKey = true } = {}) {
  const input = { ...args };
  if (input.idempotencyKey === undefined && input.operationId !== undefined) input.idempotencyKey = input.operationId;
  if (input.idempotencyKey === undefined && input.taskId !== undefined) input.idempotencyKey = input.taskId;
  if (requireKey && (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0)) {
    throw new WbxError('IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey (or operationId/taskId) is required', { status: 400 });
  }
  return input;
}

function unsupported(name, detail) {
  throw new WbxError('UNSUPPORTED_LEGACY_TOOL', `${name} has no conservative mapping without a native host: ${detail}`, {
    status: 400,
    details: { tool: name, nativeHost: false }
  });
}

function itemStatus(item) {
  if (!isPlainObject(item)) return 'unknown';
  return typeof item.status === 'string' ? item.status : 'unknown';
}

export async function callLegacyMcpTool(runtime, name, args = {}) {
  requireObject(args);
  const service = getLegacyService(runtime);

  if (name.startsWith('agent_hub_')) {
    switch (name) {
      case 'agent_hub_health':
        return service.health();
      case 'agent_hub_providers':
        return service.providers();
      case 'agent_hub_submit':
        return { run: service.submit(args.provider ?? null, runArgs(args)) };
      case 'agent_hub_get':
        return { run: service.get(requireId(args)) };
      case 'agent_hub_status':
        return { statusView: service.status(requireId(args)), run: service.get(requireId(args)) };
      case 'agent_hub_list':
        return service.list(args);
      case 'agent_hub_wait': {
        const result = await service.wait(requireId(args), args);
        return { run: result.run, timedOut: result.timedOut };
      }
      case 'agent_hub_events':
        return service.events(requireId(args), args);
      case 'agent_hub_cancel':
        return { run: service.cancel(requireId(args), args) };
      case 'agent_hub_rework':
        return { run: service.rework(requireId(args), args) };
      case 'agent_hub_accept':
        return { run: service.accept(requireId(args), args) };
      case 'agent_hub_models':
        return service.models(args.provider ?? null, { sessionId: args.sessionId, workspace: args.workspace });
      case 'agent_hub_workspaces':
        return service.workspaces(args.provider ?? null);
      case 'agent_hub_bind_workspace':
        return { binding: service.bindWorkspace(args.provider ?? 'workbuddy', args), nativeHost: false };
      case 'agent_hub_get_operation':
        return service.getOperation(requireOperationId(args));
      default:
        break;
    }
  }

  if (name.startsWith('workbuddy_')) {
    const provider = args.provider ?? 'workbuddy';
    switch (name) {
      case 'workbuddy_health':
        return service.health();
      case 'workbuddy_list_models':
        return service.models(provider, { sessionId: args.sessionId, workspace: args.workspace });
      case 'workbuddy_list_workspaces':
        return service.workspaces(provider);
      case 'workbuddy_ensure_workspace':
        return { binding: service.bindWorkspace(provider, args), nativeHost: false };
      case 'workbuddy_send_task':
        return { run: service.submit(provider, runArgs(args, { requireKey: true })) };
      case 'workbuddy_wait': {
        const result = await service.wait(requireId(args), args);
        return { run: result.run, timedOut: result.timedOut };
      }
      case 'workbuddy_get_task':
        return { run: service.get(requireId(args)) };
      case 'workbuddy_list_tasks':
        return service.list(args);
      case 'workbuddy_get_messages': {
        const page = service.events(requireId(args), args);
        return { run: page.run, messages: page.events, events: page.events, nextCursor: page.nextCursor };
      }
      case 'workbuddy_continue_task':
      case 'workbuddy_respond_task':
        return { run: service.continueTask(requireId(args), args) };
      case 'workbuddy_cancel_task':
        return { run: service.cancel(requireId(args), args) };
      case 'workbuddy_accept_task':
        // Newer WorkBuddy docs explicitly remove the old note/evidence final
        // success channel; acceptance must reference an immutable reviewId.
        return { run: service.accept(requireId(args), { ...args, reviewId: requireOperationId(args, 'reviewId') }) };
      case 'workbuddy_get_reviews':
        return service.reviews(requireId(args));
      case 'workbuddy_check_task': {
        const id = requireId(args);
        const view = service.runtime.service.getTaskView(id);
        if (args.expectedRevision !== undefined && Number(args.expectedRevision) !== view.revision) {
          throw new WbxError('STALE_REVISION', 'expectedRevision does not match the current task revision', { status: 409 });
        }
        if (args.expectedAttemptId !== undefined && args.expectedAttemptId !== (view.currentAttempt?.id ?? null)) {
          throw new WbxError('STALE_ATTEMPT', 'expectedAttemptId does not match the current attempt', { status: 409 });
        }
        if (!view.currentAttempt) {
          throw new WbxError('INVALID_TRANSITION', 'Task has no current attempt to check', { status: 409 });
        }
        const checked = await service.runtime.service.runAutomatedChecks(id, view.currentAttempt.id);
        return {
          task: checked,
          checks: checked.checks,
          machineCheckIds: checked.checks.map((item) => item.id).filter(Boolean),
          nativeHost: false
        };
      }
      case 'workbuddy_review_task': {
        const id = requireId(args);
        const items = Array.isArray(args.items) ? args.items : [];
        if (items.length === 0) {
          throw new WbxError('VALIDATION_FAILED', 'items with at least one semantic check result are required', { status: 400 });
        }
        const allPassed = items.every((item) => itemStatus(item) === 'passed');
        const verdict = args.verdict === 'failed' || !allPassed ? 'failed' : 'passed';
        const summary = String(args.note ?? args.summary ?? `Legacy semantic review: ${items.length} item(s), ${verdict}`).slice(0, 4000);
        const view = service.runtime.service.getTaskView(id);
        const result = service.runtime.service.createManualReview(id, {
          operationId: requireOperationId(args),
          expectedRevision: args.expectedRevision ?? view.revision,
          expectedAttemptId: args.expectedAttemptId ?? view.currentAttempt?.id ?? null,
          verdict,
          summary,
          reviewer: args.reviewer ?? 'legacy-mcp',
          // A legacy MCP caller cannot attest its own independence.  The
          // legacy alias is recorded as a dependent manual review; an
          // independent verdict must come through the verified reviewer.
          independent: false,
          actor: 'legacy-mcp'
        });
        return { review: result.review, task: result.task, reviewId: result.review.id };
      }
      case 'workbuddy_get_task_projection': {
        const view = service.runtime.service.getTaskView(requireId(args));
        return { task: view, projection: view, gaps: [], nativeHost: false };
      }
      case 'workbuddy_get_operation':
        return service.getOperation(requireOperationId(args));
      case 'workbuddy_get_operation_recovery':
        return service.operationRecovery(requireOperationId(args));
      case 'workbuddy_prepare_worker':
        return unsupported(name, 'worker preparation is a native host action');
      case 'workbuddy_observe_operation_recovery':
        return unsupported(name, 'native event observation is unavailable');
      case 'workbuddy_record_inspection':
        return unsupported(name, 'independent file inspection must be recorded through the modern review API');
      case 'workbuddy_run_review_command':
        return unsupported(name, 'checks execute only from the immutable task contract');
      case 'workbuddy_reconcile_report':
        return unsupported(name, 'native report reconciliation is unavailable');
      default:
        break;
    }
  }

  throw new WbxError('NOT_FOUND', `Unknown legacy tool: ${name}`, { status: 404 });
}

export default callLegacyMcpTool;
