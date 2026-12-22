import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createTestEnv, waitFor } from './helpers.mjs';
import { attachMcp } from '../src/gateway/mcp.mjs';
import {
  LEGACY_MCP_TOOLS,
  LEGACY_MCP_TOOL_NAMES,
  callLegacyMcpTool,
  isLegacyMcpTool
} from '../src/compat/mcp-tools.mjs';

test('legacy agent_hub_* and workbuddy_* tools forward to the shared TaskService and SQLite state', async (t) => {
  const { runtime, workspace } = createTestEnv(t);

  const health = await callLegacyMcpTool(runtime, 'agent_hub_health', {});
  assert.equal(health.ok, true);
  assert.equal(health.quota.known, false);
  assert.equal(health.quota.remaining, null);

  const providers = await callLegacyMcpTool(runtime, 'agent_hub_providers', {});
  assert.equal(providers.providers.some((provider) => provider.id === 'demo'), true);

  const models = await callLegacyMcpTool(runtime, 'agent_hub_models', { provider: 'demo' });
  assert.equal(models.models.some((model) => model.id === 'demo-model'), true);

  const bindingResult = await callLegacyMcpTool(runtime, 'agent_hub_bind_workspace', {
    provider: 'demo',
    workspace,
    model: 'demo-model',
    title: 'MCP binding'
  });
  assert.match(bindingResult.binding.sessionId, /^compat_/);
  assert.equal(bindingResult.nativeHost, false);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM legacy_workspace_bindings').count, 1);

  const submitted = await callLegacyMcpTool(runtime, 'agent_hub_submit', {
    provider: 'demo',
    idempotencyKey: 'mcp-agent-1',
    task: 'MCP task',
    workspace,
    model: 'demo-model',
    output: 'text',
    timeoutSeconds: 30
  });
  assert.match(submitted.run.id, /^legacy_/);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM tasks').count, 1);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM legacy_runs').count, 1);

  const replay = await callLegacyMcpTool(runtime, 'agent_hub_submit', {
    provider: 'demo',
    idempotencyKey: 'mcp-agent-1',
    task: 'MCP task',
    workspace,
    model: 'demo-model',
    output: 'text',
    timeoutSeconds: 30
  });
  assert.equal(replay.run.id, submitted.run.id);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM tasks').count, 1);

  await assert.rejects(
    () => callLegacyMcpTool(runtime, 'agent_hub_submit', {
      provider: 'demo',
      idempotencyKey: 'mcp-agent-1',
      task: 'A conflicting MCP task',
      workspace,
      model: 'demo-model',
      output: 'text',
      timeoutSeconds: 30
    }),
    (error) => ['TASK_CONFLICT', 'OPERATION_CONFLICT'].includes(error.code)
  );

  const got = await callLegacyMcpTool(runtime, 'workbuddy_get_task', { id: submitted.run.id });
  assert.equal(got.run.id, submitted.run.id);
  const waited = await callLegacyMcpTool(runtime, 'workbuddy_wait', { id: submitted.run.id, timeoutSeconds: 10 });
  assert.equal(waited.run.status, 'completed');
  assert.equal(waited.timedOut, false);

  const messages = await callLegacyMcpTool(runtime, 'workbuddy_get_messages', { id: submitted.run.id, after: 0, limit: 100 });
  assert.equal(messages.messages.length > 0, true);
  assert.equal(Number.isInteger(messages.nextCursor), true);
  assert.equal(messages.nextCursor >= messages.messages[messages.messages.length - 1].seq, true);

  const projection = await callLegacyMcpTool(runtime, 'workbuddy_get_task_projection', { id: submitted.run.id });
  assert.equal(projection.nativeHost, false);
  assert.equal(projection.task.id, submitted.run.id);

  const beforeIndependent = runtime.service.getTaskView(submitted.run.id);
  runtime.service.createManualReview(submitted.run.id, {
    operationId: 'legacy-mcp-independent-review',
    expectedRevision: beforeIndependent.revision,
    expectedAttemptId: beforeIndependent.currentAttempt.id,
    verdict: 'passed',
    summary: 'Server-verified independent review fixture.',
    reviewer: 'fixture-verified-reviewer',
    independent: true,
    reviewerIndependentVerified: true,
    actor: 'test'
  });
  const accepted = await callLegacyMcpTool(runtime, 'agent_hub_accept', {
    id: submitted.run.id,
    note: 'Accepted through legacy MCP',
    evidence: { source: 'legacy-mcp-test' }
  });
  assert.equal(accepted.run.review, 'accepted');
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM tasks WHERE state = ?', 'accepted').count, 1);
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM legacy_accept_evidence').count, 1);

  const wbSubmitted = await callLegacyMcpTool(runtime, 'workbuddy_send_task', {
    provider: 'demo',
    idempotencyKey: 'mcp-wb-1',
    task: 'WorkBuddy alias task',
    workspace,
    model: 'demo-model',
    output: 'json',
    timeoutSeconds: 30
  });
  assert.match(wbSubmitted.run.id, /^legacy_/);
  const wbWaited = await callLegacyMcpTool(runtime, 'workbuddy_wait', { taskId: wbSubmitted.run.id, timeoutSeconds: 10 });
  assert.equal(wbWaited.run.status, 'completed');
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM tasks').count, 2);

  const structured = await callLegacyMcpTool(runtime, 'workbuddy_send_task', {
    provider: 'demo',
    operationId: 'mcp-wb-contract-1',
    taskId: 'mcp-wb-contract-task',
    objective: 'Contract objective',
    contract: {
      taskId: 'mcp-wb-contract-task',
      workspaceId: workspace,
      title: 'Contract title',
      objective: 'Contract objective',
      model: 'demo-model',
      scope: { allowedChanges: ['src/a.ts'], permittedMetadata: [] },
      timeoutSeconds: 120,
      maxAttempts: 2
    }
  });
  assert.equal(structured.run.id, 'mcp-wb-contract-task');
  const structuredView = runtime.service.getTaskView(structured.run.id);
  assert.deepEqual(structuredView.scope, ['src/a.ts']);
  assert.equal(structuredView.title, 'Contract title');
  assert.equal(structuredView.timeoutSeconds, 120);
  assert.equal(structuredView.maxAttempts, 2);
  assert.equal(structuredView.workspace, workspace);

  await assert.rejects(
    () => callLegacyMcpTool(runtime, 'workbuddy_accept_task', { taskId: submitted.run.id, note: 'old channel' }),
    (error) => error.code === 'VALIDATION_FAILED'
  );

  await assert.rejects(
    () => callLegacyMcpTool(runtime, 'workbuddy_prepare_worker', { sessionId: bindingResult.binding.sessionId }),
    (error) => error.code === 'UNSUPPORTED_LEGACY_TOOL' && error.details?.nativeHost === false
  );
  assert.equal(runtime.db.get('SELECT COUNT(*) AS count FROM tasks').count, 3);

  assert.equal(isLegacyMcpTool('agent_hub_submit'), true);
  assert.equal(isLegacyMcpTool('workbuddy_send_task'), true);
  assert.equal(isLegacyMcpTool('wbx_health'), false);
  assert.equal(LEGACY_MCP_TOOL_NAMES.size, LEGACY_MCP_TOOLS.length);
  assert.equal(LEGACY_MCP_TOOLS.every((tool) => tool.name && tool.inputSchema?.type === 'object'), true);
});

test('existing wbx_* MCP tools and newline-delimited JSON-RPC framing remain intact', async (t) => {
  const { runtime } = createTestEnv(t);
  const input = new PassThrough();
  const output = new PassThrough();
  const responses = [];
  let buffer = '';
  output.setEncoding('utf8');
  output.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });
  const mcp = attachMcp({ runtime, input, output });
  t.after(() => {
    try { mcp.close(); } catch { /* ignore */ }
    input.destroy();
    output.destroy();
  });

  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'wbx_health', arguments: {} } })}\n`);
  await waitFor(() => responses.length >= 3 ? responses : null, { message: 'three MCP responses' });

  const initialize = responses.find((message) => message.id === 1);
  assert.equal(initialize.jsonrpc, '2.0');
  assert.equal(initialize.result.serverInfo.name, 'workbuddy-executor-next');

  const list = responses.find((message) => message.id === 2);
  const names = list.result.tools.map((tool) => tool.name);
  assert.equal(names.includes('wbx_health'), true);
  assert.equal(names.includes('wbx_create_task'), true);
  assert.equal(names.includes('wbx_accept_task'), true);

  const health = responses.find((message) => message.id === 3);
  assert.equal(health.result.isError, false);
  const parsed = JSON.parse(health.result.content[0].text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.service, 'workbuddy-executor-next');
  assert.equal(typeof parsed.instanceId, 'string');
});
