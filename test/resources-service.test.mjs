import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db/database.mjs';
import { createResourceService, ResourceService } from '../src/resources/index.mjs';

function makeDbFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-resource-service-'));
  const file = path.join(dir, 'resources.sqlite');
  const db = openDatabase(file);
  t.after(() => {
    try { db.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  return { dir, file, db };
}

function makeClock(start = '2026-01-01T00:00:00.000Z') {
  let current = Date.parse(start);
  return {
    now: () => new Date(current),
    ms: () => current,
    advance(ms) { current += ms; }
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('service facade reads are pure, expose snapshots/errors/stats, and collect only through collectOnce', async (t) => {
  const { db } = makeDbFile(t);
  const clock = makeClock();
  let quotaCalls = 0;
  let creditCalls = 0;
  let capacityCalls = 0;

  const executors = new Map([
    ['acct', {
      quota: async () => {
        quotaCalls += 1;
        return { known: true, remaining: 11, unit: 'tokens', valueKind: 'estimated' };
      },
      creditBalance: async () => {
        creditCalls += 1;
        return { known: true, remaining: 4.25, unit: 'credits' };
      }
    }]
  ]);
  const capacityProvider = async () => {
    capacityCalls += 1;
    return { known: true, limit: 3, used: 1, remaining: 2 };
  };
  const config = {
    maxConcurrent: 3,
    resources: {
      pollIntervalMs: 5_000,
      ttlMs: 60_000,
      quotaTtlMs: 60_000,
      creditTtlMs: 60_000,
      capacityTtlMs: 60_000
    }
  };
  const service = createResourceService({
    db,
    executors,
    capacityProvider,
    config,
    now: clock.now
  });
  assert.equal(service instanceof ResourceService, true);
  for (const method of [
    'listQuotas', 'listCreditBalances', 'getCapacity', 'collectOnce', 'start', 'stop',
    'stats', 'listSnapshots', 'listCollectionErrors'
  ]) {
    assert.equal(typeof service[method], 'function', `${method} must be exposed`);
  }

  assert.deepEqual(service.listQuotas(), []);
  assert.deepEqual(service.listCreditBalances(), []);
  assert.equal(service.getCapacity().known, false);
  assert.equal(service.listSnapshots().length, 0);
  assert.equal(service.listCollectionErrors().length, 0);
  assert.equal(service.stats().collections, 0);
  assert.equal(quotaCalls, 0, 'read APIs must not collect quota');
  assert.equal(creditCalls, 0, 'read APIs must not collect credits');
  assert.equal(capacityCalls, 0, 'read APIs must not collect injected capacity');

  const summary = await service.collectOnce();
  assert.equal(summary.ok, true);
  assert.equal(service.stats().collections, 1);
  assert.equal(quotaCalls, 1);
  assert.equal(creditCalls, 1);
  assert.equal(capacityCalls, 1);

  const quotas = service.listQuotas({ includeStale: true });
  assert.equal(quotas.length, 1);
  assert.equal(quotas[0].remaining, 11);
  assert.equal(quotas[0].sourceKey, 'quota:acct');
  assert.equal('total' in quotas[0], false);
  assert.equal(service.listCreditBalances({ includeStale: true }).length, 1);
  assert.equal(service.listCreditBalances({ includeStale: true })[0].remaining, 4.25);
  const capacity = service.getCapacity();
  assert.equal(capacity.known, true);
  assert.equal(capacity.limit, 3);
  assert.equal(capacity.used, 1);
  assert.equal(capacity.available, 2);
  assert.equal(capacity.remaining, 2);
  assert.equal(capacity.sourceKey, 'capacity:shared');
  assert.equal(service.listSnapshots({ kind: 'capacity' }).length, 1);
  assert.equal(service.stats().snapshots.total, 3);

  const facadeCost = service.calculateModelCost({ executorId: 'acct', modelId: 'none', inputTokens: 1, outputTokens: 1 });
  assert.equal(facadeCost.known, false);
  assert.equal(facadeCost.amount, null);
});

test('service start/stop is idempotent, polls periodically, and stops collecting', async (t) => {
  const { db } = makeDbFile(t);
  const clock = makeClock();
  let calls = 0;
  const executors = new Map([
    ['poll', {
      quota: async () => {
        calls += 1;
        return { known: true, remaining: calls, unit: 'tokens' };
      }
    }]
  ]);
  const config = {
    maxConcurrent: 1,
    resources: { pollIntervalMs: 15, ttlMs: 60_000, quotaTtlMs: 60_000, capacityTtlMs: 60_000 }
  };
  const service = new ResourceService({ db, executors, config, now: clock.now });
  assert.equal(service.start(), service);
  assert.equal(service.start(), service, 'second start must not add another interval');
  assert.equal(service.stats().started, true);

  await delay(150);
  assert.ok(calls >= 2, `expected periodic collection, got ${calls} call(s)`);

  await service.stop();
  const afterStop = calls;
  const statsAfterStop = service.stats();
  assert.equal(statsAfterStop.started, false);
  assert.equal(statsAfterStop.running, false);
  await delay(90);
  assert.equal(calls, afterStop, 'no collection after stop');
  assert.equal(service.stats().running, false);
});

test('service sanitizes credentials and endpoints in all read output and keeps provenance', async (t) => {
  const { db } = makeDbFile(t);
  const clock = makeClock();
  const secrets = [
    'very-secret-token',
    'user:password',
    'apiKeyValue',
    'Bearer abc.def.ghi'
  ];
  const executors = new Map([
    ['leaky', {
      quota: async () => ({
        known: true,
        remaining: 9,
        unit: 'tokens',
        note: 'source https://user:password@example.test/q?token=very-secret-token',
        apiKey: 'apiKeyValue',
        headers: { authorization: 'Bearer abc.def.ghi' }
      })
    }]
  ]);
  const service = createResourceService({
    db,
    executors,
    config: { maxConcurrent: 1, resources: { ttlMs: 60_000, quotaTtlMs: 60_000, capacityTtlMs: 60_000 } },
    now: clock.now
  });
  await service.collectOnce();
  const outputs = [
    service.listQuotas({ includeStale: true }),
    service.listSnapshots(),
    service.listCreditBalances({ includeStale: true }),
    service.stats(),
    service.listCollectionErrors()
  ];
  const serialized = JSON.stringify(outputs);
  for (const secret of secrets) {
    assert.equal(serialized.includes(secret), false, `leaked secret: ${secret}`);
  }
  const quota = service.listQuotas({ includeStale: true })[0];
  assert.match(quota.provenanceId, /^raw_/);
  assert.equal(quota.note, 'source https://example.test');
  assert.equal(quota.note.includes('user:password'), false);
  assert.equal(quota.note.includes('very-secret-token'), false);
  const rawId = quota.provenanceId;
  const snapshotRaw = service.monitor.db.get('SELECT * FROM resource_snapshots WHERE raw_provenance_id = ?', rawId);
  assert.ok(snapshotRaw, 'provenance must point to an actual raw record');
  const rawRecord = db.get('SELECT * FROM resource_raw WHERE id = ?', rawId);
  assert.ok(rawRecord);
  assert.equal(rawRecord.payload_json.includes('apiKeyValue'), false);
  assert.equal(rawRecord.payload_json.includes('Bearer abc.def.ghi'), false);
});

test('service persists snapshots across restart and preserves last-known on failure', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-resource-service-'));
  const file = path.join(dir, 'resources.sqlite');
  const clock = makeClock();
  let mode = 'ok';
  const provider = async () => {
    if (mode === 'fail') throw new Error('token=very-secret-token upstream down');
    return { known: true, remaining: 17.5, unit: 'credits' };
  };
  const config = {
    maxConcurrent: 2,
    resources: {
      ttlMs: 60_000,
      quotaTtlMs: 60_000,
      creditTtlMs: 60_000,
      capacityTtlMs: 60_000,
      backoffBaseMs: 1_000,
      backoffMaxMs: 1_000
    }
  };
  let db1 = openDatabase(file);
  let db2 = null;
  t.after(() => {
    try { db1.close(); } catch { /* already closed */ }
    try { db2?.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const service1 = createResourceService({
    db: db1,
    executors: new Map(),
    creditProviders: new Map([['ledger', provider]]),
    config,
    now: clock.now
  });
  assert.equal((await service1.collectOnce()).ok, true);
  const before = service1.listCreditBalances({ includeStale: true })[0];
  assert.equal(before.remaining, 17.5);
  assert.equal(before.dimension, 'credits');
  db1.close();

  db2 = openDatabase(file);
  const service2 = createResourceService({
    db: db2,
    executors: new Map(),
    creditProviders: new Map([['ledger', provider]]),
    config,
    now: clock.now
  });
  const restored = service2.listCreditBalances({ includeStale: true });
  assert.equal(restored.length, 1);
  assert.equal(restored[0].remaining, 17.5);
  assert.equal(restored[0].provenanceId, before.provenanceId);
  assert.equal(service2.listSnapshots({ kind: 'credit' }).length, 1);

  mode = 'fail';
  clock.advance(2_000);
  const failed = await service2.collectOnce();
  assert.equal(failed.failed, 1);
  assert.deepEqual(service2.listCreditBalances(), [], 'stale live read must be filtered by default');
  const stale = service2.listCreditBalances({ includeStale: true });
  assert.equal(stale.length, 1);
  assert.equal(stale[0].remaining, 17.5);
  assert.equal(stale[0].stale, true);
  assert.equal(stale[0].lastError.code, 'Error');
  assert.equal(stale[0].lastError.message.includes('very-secret-token'), false);
  const errors = service2.listCollectionErrors({ sourceKey: 'credit:ledger' });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].retryAfterMs, 1_000);
  assert.equal(errors[0].message.includes('very-secret-token'), false);
});

test('injected capacity provider is optional, unknown stays null, and failures preserve last-known', async (t) => {
  const { db } = makeDbFile(t);
  const clock = makeClock();
  let calls = 0;
  let mode = 'ok';
  const capacityProvider = async () => {
    calls += 1;
    if (mode === 'unknown') return { known: false, limit: null, used: null, remaining: null, note: 'provider quota API unavailable' };
    if (mode === 'fail') throw new Error('capacity service down');
    if (mode === 'full') return { known: true, limit: 4, used: 4, remaining: 0 };
    return { known: true, limit: 4, used: 1, remaining: 3 };
  };
  const config = {
    maxConcurrent: 4,
    resources: { ttlMs: 60_000, capacityTtlMs: 60_000, backoffBaseMs: 1_000, backoffMaxMs: 1_000 }
  };
  const service = createResourceService({
    db,
    executors: new Map(),
    capacityProvider,
    config,
    now: clock.now
  });

  const before = service.getCapacity();
  assert.equal(before.known, false);
  assert.equal(before.remaining, null);
  assert.equal(before.availability, 'unknown');
  assert.equal(calls, 0);

  await service.collectOnce();
  const known = service.getCapacity();
  assert.equal(known.known, true);
  assert.equal(known.remaining, 3);
  assert.equal(known.available, 3);
  assert.equal(known.scope, 'shared');

  mode = 'unknown';
  clock.advance(1_000);
  const unknownSummary = await service.collectOnce();
  assert.equal(unknownSummary.ok, true);
  const unknown = service.getCapacity();
  assert.equal(unknown.known, false);
  assert.equal(unknown.remaining, null);
  assert.equal(unknown.used, null);
  assert.equal(unknown.availability, 'unknown');
  assert.match(unknown.note, /unavailable/i);
  if (unknown.lastKnown) {
    assert.equal(unknown.lastKnown.remaining, 3);
    assert.equal(unknown.lastKnown.unit, 'slots');
  }

  mode = 'ok';
  clock.advance(1_000);
  await service.collectOnce();
  mode = 'fail';
  clock.advance(1_000);
  await service.collectOnce();
  const failed = service.getCapacity();
  assert.equal(failed.known, true);
  assert.equal(failed.remaining, 3);
  assert.equal(failed.stale, true);
  assert.equal(failed.lastError.code, 'Error');

  mode = 'full';
  clock.advance(1_000);
  await service.collectOnce();
  const full = service.getCapacity();
  assert.equal(full.known, true);
  assert.equal(full.remaining, 0, 'exhausted capacity is a known zero');
  assert.equal(full.available, 0);
  assert.equal(full.exhausted, true);
  assert.equal(full.availability, 'exhausted');
});

test('configured quota endpoints allow only loopback or configured origins and never follow redirects', async (t) => {
  const { db } = makeDbFile(t);
  const clock = makeClock();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ known: true, remaining: 5, unit: 'tokens' })
    };
  };
  const config = {
    maxConcurrent: 1,
    executors: {
      cred: {
        connectionId: 'conn-cred',
        quotaEndpoint: 'https://user:pass@api.allowed.test/quota?token=secret-token'
      },
      foreign: {
        connectionId: 'conn-foreign',
        endpoint: 'https://allowed.test/base',
        quotaEndpoint: 'https://attacker.test/quota'
      },
      allowed: {
        connectionId: 'conn-allowed',
        endpoint: 'https://allowed.test/base',
        quotaEndpoint: 'https://allowed.test/quota',
        headers: { authorization: 'Bearer do-not-forward', 'x-client': 'fixture' }
      },
      local: {
        connectionId: 'conn-local',
        quotaEndpoint: 'http://127.0.0.1:11434/quota'
      }
    },
    resources: { ttlMs: 60_000, quotaTtlMs: 60_000, capacityTtlMs: 60_000 }
  };
  const service = createResourceService({
    db,
    executors: new Map([['cred', {}], ['foreign', {}], ['allowed', {}], ['local', {}]]),
    config,
    fetchImpl,
    now: clock.now
  });
  const summary = await service.collectOnce();
  assert.equal(summary.failed, 2);
  assert.equal(calls.length, 2, 'only the configured same-origin endpoint and explicit loopback may be fetched');
  const allowedCall = calls.find((item) => item.url === 'https://allowed.test/quota');
  const localCall = calls.find((item) => item.url === 'http://127.0.0.1:11434/quota');
  assert.ok(allowedCall);
  assert.ok(localCall);
  assert.equal(allowedCall.init.method, 'GET');
  assert.equal(allowedCall.init.redirect, 'error');
  assert.equal(localCall.init.redirect, 'error');
  assert.equal(allowedCall.init.headers.authorization, undefined);
  assert.equal(allowedCall.init.headers['x-client'], 'fixture');

  const errors = service.listCollectionErrors();
  const rejected = errors.filter((item) => item.code === 'RESOURCE_ENDPOINT_NOT_ALLOWED');
  assert.equal(rejected.length, 2);
  const serialized = JSON.stringify(service.listSnapshots({ includeStale: true })) + JSON.stringify(errors);
  assert.equal(serialized.includes('secret-token'), false);
  assert.equal(serialized.includes('user:pass'), false);
  assert.equal(serialized.includes('do-not-forward'), false);
  assert.equal(serialized.includes('Bearer'), false);
  const annotations = service.listQuotas({ includeStale: true });
  assert.equal(annotations.some((item) => item.sourceKey === 'quota:allowed' && item.remaining === 5), true);
});
