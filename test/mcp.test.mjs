import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createTestEnv, waitFor } from './helpers.mjs';
import { attachMcp, callTool } from '../src/gateway/mcp.mjs';

test('MCP stdio speaks JSON-RPC, lists tools, and calls health', async (t) => {
  const { runtime } = createTestEnv(t);
  const input = new PassThrough();
  const output = new PassThrough();
  const mcp = attachMcp({ runtime, input, output, logger: runtime.logger });
  const messages = [];
  let buffer = '';
  output.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });
  const send = (message) => input.write(`${JSON.stringify(message)}\n`);

  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'wbx_health', arguments: {} } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'wbx_not_a_tool', arguments: {} } });
  await waitFor(() => messages.length >= 4, { timeoutMs: 3000, message: 'MCP responses' });

  const initialized = messages.find((message) => message.id === 1);
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  assert.equal(initialized.result.serverInfo.name, 'workbuddy-executor-next');
  assert.equal(initialized.result.capabilities.tools.listChanged, false);
  const listed = messages.find((message) => message.id === 2);
  assert.equal(listed.result.tools.some((tool) => tool.name === 'wbx_create_task'), true);
  assert.equal(listed.result.tools.some((tool) => tool.name === 'wbx_confirm_stop'), true);
  const health = messages.find((message) => message.id === 3);
  assert.equal(health.result.isError, false);
  assert.equal(JSON.parse(health.result.content[0].text).ok, true);
  const unknown = messages.find((message) => message.id === 4);
  assert.equal(unknown.result.isError, true);
  assert.equal(JSON.parse(unknown.result.content[0].text).error.code, 'NOT_FOUND');
  mcp.close();
  input.end();
});

test('MCP tools expose models, unknown quota as null, and explicit task creation', async (t) => {
  const { runtime, workspace } = createTestEnv(t);
  const models = await callTool(runtime, 'wbx_list_models', {});
  assert.equal(models.models.length >= 1, true);
  const quota = await callTool(runtime, 'wbx_quota', {});
  assert.equal(quota.known, false);
  assert.equal(quota.remaining, null);
  assert.equal(quota.sources.length >= 1, true);

  const created = await callTool(runtime, 'wbx_create_task', {
    operationId: 'op-mcp-create',
    contract: {
      title: 'MCP-created task', objective: 'Exercise the MCP adapter.', workspace,
      scope: ['out.txt'], checks: [], timeoutSeconds: 30, maxAttempts: 1,
      execution: { executorId: 'demo', connectionId: 'local', providerId: 'demo', modelId: 'demo-model', reasoningEffort: 'none' }
    }
  });
  assert.equal(created.state, 'queued');
  const fetched = await callTool(runtime, 'wbx_get_task', { taskId: created.id });
  assert.equal(fetched.id, created.id);
  const exported = await callTool(runtime, 'wbx_export_task', { taskId: created.id });
  assert.equal(exported.task.id, created.id);
});
