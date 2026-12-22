import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildContract, normalizeScopePattern, scopeMatches, contractHash, verifyContractIntegrity } from '../src/core/contract.mjs';
import { WorkspaceGuard } from '../src/core/workspace.mjs';
import { aggregateQuota } from '../src/core/quota.mjs';
import { WbxError, sha256 } from '../src/util.mjs';
import { makeTempDir } from './helpers.mjs';

test('scope normalization accepts only relative, terminal wildcards', () => {
  assert.equal(normalizeScopePattern('**'), '**');
  assert.equal(normalizeScopePattern('src/**'), 'src/**');
  assert.equal(normalizeScopePattern('out.txt'), 'out.txt');
  assert.equal(normalizeScopePattern('a\\b.txt'), 'a/b.txt');
  for (const bad of ['../x', '/abs', 'C:/x', '//server/share', 'a/*/b', 'a*b', 'dir/', 'a//b', './x']) {
    assert.throws(() => normalizeScopePattern(bad), (error) => error.code === 'SCOPE_VIOLATION', bad);
  }
  assert.equal(scopeMatches('src/**', 'src/a/b.js'), true);
  assert.equal(scopeMatches('src/**', 'src'), true);
  assert.equal(scopeMatches('src/**', 'srcx/a.js'), false);
});

test('contract normalization is deterministic and integrity-checked', () => {
  const workspace = path.resolve('workspace');
  const input = {
    taskId: 'task-unit-1',
    title: 'Unit task',
    objective: 'Verify normalization',
    workspace,
    scope: ['b.txt', 'a.txt', 'a.txt'],
    checks: [{ name: 'z', executable: 'node', args: ['-e', '0'], inputs: ['b.txt'] }],
    maxAttempts: 2,
    execution: { executorId: 'demo', connectionId: 'local', providerId: 'demo', modelId: 'demo-model', reasoningEffort: 'none' }
  };
  const contract = buildContract(input, { now: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(contract.scope, ['a.txt', 'b.txt']);
  assert.equal(contract.checks[0].cwd, '.');
  assert.equal(Object.isFrozen(contract), true);
  const hash = contractHash(contract);
  assert.equal(verifyContractIntegrity(JSON.stringify(contract), hash).title, 'Unit task');
  const changed = { ...contract, title: 'Changed' };
  assert.throws(() => verifyContractIntegrity(JSON.stringify(changed), hash), (error) => error.code === 'INTEGRITY_FAILURE');
  assert.throws(() => buildContract({ ...input, scope: ['../outside'] }), (error) => error.code === 'SCOPE_VIOLATION');
  assert.throws(() => buildContract({ ...input, maxAttempts: 99 }), (error) => error.code === 'VALIDATION_FAILED');
});

test('workspace guard blocks traversal, absolute paths and symlinks', () => {
  const root = makeTempDir();
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside.txt');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(outside, 'secret', 'utf8');
  const guard = new WorkspaceGuard({ roots: [root] });
  assert.throws(() => guard.resolveInside(workspace, '../outside.txt'), (error) => error.code === 'SCOPE_VIOLATION');
  assert.throws(() => guard.resolveInside(workspace, outside), (error) => error.code === 'SCOPE_VIOLATION');
  const link = path.join(workspace, 'link.txt');
  try {
    fs.symlinkSync(outside, link, 'file');
    assert.throws(() => guard.resolveInside(workspace, 'link.txt'), (error) => error.code === 'SCOPE_VIOLATION');
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('snapshot diff reports only changed paths and scope violations', () => {
  const root = makeTempDir();
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'a', 'utf8');
  const guard = new WorkspaceGuard({ roots: [root] });
  const before = guard.snapshot(workspace);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'changed', 'utf8');
  fs.writeFileSync(path.join(workspace, 'b.txt'), 'b', 'utf8');
  const after = guard.snapshot(workspace);
  const diff = guard.diffSnapshots(before, after);
  assert.deepEqual([...diff.modified, ...diff.added].sort(), ['a.txt', 'b.txt']);
  assert.deepEqual(guard.changesOutsideScope(diff, ['a.txt']), ['b.txt']);
  assert.deepEqual(guard.changesWithinScope(diff, ['a.txt']), ['a.txt']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('quota aggregation never converts unknown quota into zero', async () => {
  const known = new Map([
    ['a', { quota: async () => ({ known: true, remaining: 5, unit: 'tokens', source: 'fixture' }) }],
    ['b', { quota: async () => ({ known: true, remaining: 7, unit: 'tokens', source: 'fixture' }) }]
  ]);
  const total = await aggregateQuota(known);
  assert.equal(total.known, true);
  assert.equal(total.remaining, 12);
  const unknown = new Map([
    ['a', { quota: async () => ({ known: false, remaining: null, unit: null, source: null, note: 'unknown' }) }]
  ]);
  const result = await aggregateQuota(unknown);
  assert.equal(result.known, false);
  assert.equal(result.remaining, null);
  assert.equal(result.note.includes('Unknown is not zero'), true);
});

test('sha256 and error envelope are stable', () => {
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const error = new WbxError('VALIDATION_FAILED', 'bad input', { status: 400, details: { field: 'x' } });
  assert.equal(error.code, 'VALIDATION_FAILED');
  assert.equal(error.status, 400);
});
