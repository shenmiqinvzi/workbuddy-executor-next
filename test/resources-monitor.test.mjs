import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db/database.mjs';
import { ResourceMonitor } from '../src/resources/index.mjs';

function makeDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-resources-'));
  const file = path.join(dir, 'resources.sqlite');
  const db = openDatabase(file);
  let closed = false;
  t.after(() => {
    if (!closed) {
      try { db.close(); } catch { /* ignore */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    file,
    db,
    close() {
      if (!closed) {
        db.close();
        closed = true;
      }
    }
  };
}

function makeClock(start = '2026-01-01T00:00:00.000Z') {
  let current = Date.parse(start);
  return {
    now: () => new Date(current),
    ms: () => current,
    advance(ms) { current += ms; },
    set(ms) { current = typeof ms === 'number' ? ms : Date.parse(ms); }
  };
}

function insertTask(db, id, state) {
  db.run(
    `INSERT INTO tasks
      (id, contract_json, contract_hash, revision, state, attempt_count, max_attempts,
       selection_json, workspace_path, created_at, updated_at, deadline_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, '{}', 'fixture-hash', 1, state, 0, 1, '{}', '/tmp/fixture',
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z'
  );
}

test('resource monitor keeps token estimate/report, credits, currency and unknown values separate', async (t) => {
  const { db } = makeDb(t);
  const clock = makeClock();
  const executors = new Map([
    ['tok', { quota: async () => ({ known: true, remaining: 0, unit: 'tokens', valueKind: 'estimated', scope: { kind: 'per-account', ref: 'internal-account-secret' } }) }],
    ['reported', { quota: async () => ({ known: true, remaining: 42, unit: 'tokens', valueKind: 'reported' }) }],
    ['credits', { creditBalance: async () => ({ known: true, remaining: 125, unit: 'credits', scope: { kind: 'per-account', ref: 'team-secret' } }) }],
    ['cash', { quota: async () => ({ known: true, remaining: 9.5, unit: 'usd', valueKind: 'reported' }) }],
    ['badunit', { quota: async () => ({ known: true, remaining: 7, unit: 'requests' }) }],
    ['unknown', {}]
  ]);
  const config = {
    maxConcurrent: 2,
    resources: { ttlMs: 60_000, quotaTtlMs: 60_000, creditTtlMs: 60_000, capacityTtlMs: 60_000 }
  };
  const monitor = new ResourceMonitor({ db, executors, config, now: clock.now });
  const summary = await monitor.collectOnce();
  assert.equal(summary.ok, true);
  assert.equal(summary.failed, 0);

  const quotas = Object.fromEntries(
    monitor.listQuotas({ includeStale: true }).map((item) => [item.sourceKey, item])
  );
  assert.equal(quotas['quota:tok'].known, true);
  assert.equal(quotas['quota:tok'].remaining, 0, 'known zero must remain zero, not null');
  assert.equal(quotas['quota:tok'].dimension, 'tokens');
  assert.equal(quotas['quota:tok'].valueKind, 'estimated');
  assert.equal(quotas['quota:tok'].scope, 'per-account');
  assert.match(quotas['quota:tok'].scopeRef, /^acct_[0-9a-f]+$/);
  assert.notEqual(quotas['quota:tok'].scopeRef, 'internal-account-secret');

  assert.equal(quotas['quota:reported'].dimension, 'tokens');
  assert.equal(quotas['quota:reported'].valueKind, 'reported');
  assert.equal(quotas['quota:reported'].remaining, 42);

  assert.equal(quotas['quota:cash'].dimension, 'currency');
  assert.equal(quotas['quota:cash'].unit, 'USD');
  assert.equal(quotas['quota:cash'].remaining, 9.5);

  assert.equal(quotas['quota:badunit'].known, false);
  assert.equal(quotas['quota:badunit'].remaining, null);
  assert.equal(quotas['quota:badunit'].amount, null);
  assert.equal(quotas['quota:badunit'].unit, null);
  assert.equal(quotas['quota:badunit'].dimension, 'unknown');
  assert.match(quotas['quota:badunit'].note, /Unit is unknown/i);

  assert.equal(quotas['quota:unknown'].known, false);
  assert.equal(quotas['quota:unknown'].remaining, null);
  assert.equal(quotas['quota:unknown'].availability, 'unknown');

  const credits = monitor.listCreditBalances({ includeStale: true });
  assert.equal(credits.length, 1);
  assert.equal(credits[0].sourceKey, 'credit:credits');
  assert.equal(credits[0].dimension, 'credits');
  assert.equal(credits[0].remaining, 125);
  assert.equal(credits[0].scope, 'per-account');
  assert.match(credits[0].scopeRef, /^acct_[0-9a-f]+$/);

  assert.equal('total' in quotas['quota:tok'], false);
  assert.equal('total' in credits[0], false);
  assert.equal('payload' in quotas['quota:tok'], false);
});

test('resource monitor expires observations by TTL without dropping stored snapshots', async (t) => {
  const { db } = makeDb(t);
  const clock = makeClock();
  let calls = 0;
  const executors = new Map([
    ['tok', { quota: async () => { calls += 1; return { known: true, remaining: 10, unit: 'tokens' }; } }]
  ]);
  const config = {
    maxConcurrent: 1,
    resources: {
      pollIntervalMs: 60_000,
      ttlMs: 1000,
      quotaTtlMs: 1000,
      creditTtlMs: 1000,
      capacityTtlMs: 5000
    }
  };
  const monitor = new ResourceMonitor({ db, executors, config, now: clock.now });
  await monitor.collectOnce();
  assert.equal(calls, 1);
  assert.equal(monitor.listQuotas().length, 1);
  assert.equal(monitor.listQuotas()[0].stale, false);

  await monitor.collectOnce();
  await monitor.listSnapshots();
  await monitor.getCapacity();
  assert.equal(calls, 2);
  const snapshotCount = monitor.stats().snapshots.total;

  clock.advance(1001);
  assert.deepEqual(monitor.listQuotas(), []);
  const stale = monitor.listQuotas({ includeStale: true });
  assert.equal(stale.length, 1);
  assert.equal(stale[0].remaining, 10);
  assert.equal(stale[0].stale, true);
  assert.equal(stale[0].ageMs, 1001);
  assert.equal(stale[0].expiresAt, '2026-01-01T00:00:01.000Z');
  assert.equal(monitor.listSnapshots({ kind: 'quota', includeStale: false }).length, 0);
  assert.equal(monitor.listSnapshots({ kind: 'quota' }).length, 2);
  assert.equal(calls, 2);
  assert.equal(monitor.stats().snapshots.total, snapshotCount);
});

test('resource monitor rejects out-of-order capturedAt and sequence responses', async (t) => {
  const { db } = makeDb(t);
  const clock = makeClock('2026-01-01T00:00:02.000Z');
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  const responses = [
    { known: true, remaining: 10, unit: 'tokens', capturedAt: new Date(t0).toISOString(), sequence: 1 },
    { known: true, remaining: 5, unit: 'tokens', capturedAt: new Date(t0 + 1000).toISOString(), sequence: 2 },
    { known: true, remaining: 99, unit: 'tokens', capturedAt: new Date(t0 + 500).toISOString(), sequence: 3 },
    { known: true, remaining: 77, unit: 'tokens', capturedAt: new Date(t0 + 1000).toISOString(), sequence: 1 }
  ];
  const executors = new Map([
    ['tok', { quota: async () => responses.shift() }]
  ]);
  const config = {
    maxConcurrent: 1,
    resources: { ttlMs: 60_000, quotaTtlMs: 60_000, creditTtlMs: 60_000, capacityTtlMs: 60_000 }
  };
  const monitor = new ResourceMonitor({ db, executors, config, now: clock.now });

  assert.equal((await monitor.collectOnce()).outOfOrder, 0);
  assert.equal((await monitor.collectOnce()).outOfOrder, 0);
  const third = await monitor.collectOnce();
  assert.equal(third.outOfOrder, 1);
  assert.equal(third.ok, false);
  const fourth = await monitor.collectOnce();
  assert.equal(fourth.outOfOrder, 1);

  const current = monitor.listQuotas();
  assert.equal(current.length, 1);
  assert.equal(current[0].remaining, 5);
  assert.equal(current[0].capturedAt, new Date(t0 + 1000).toISOString());
  assert.equal(current[0].sequence, undefined);

  const history = monitor.listSnapshots({ kind: 'quota', includeRejected: true });
  assert.equal(history.length, 4);
  const rejected = history.filter((item) => item.accepted === false);
  assert.equal(rejected.length, 2);
  assert.equal(rejected.every((item) => item.stale === true && item.superseded === true), true);
  assert.equal(history.filter((item) => item.accepted === true && item.superseded === false).length, 1);
  assert.equal(monitor.listSnapshots({ kind: 'quota', includeRejected: false }).length, 2);

  const errors = monitor.listCollectionErrors({ sourceKey: 'quota:tok' });
  assert.equal(errors.length, 2);
  assert.equal(errors.every((item) => item.code === 'STALE_RESPONSE'), true);
  assert.equal(monitor.stats().snapshots.byKind.quota, 4);
});

test('read APIs never collect; concurrent collection de-duplicates and failures preserve last-known with bounded backoff', async (t) => {
  const { db } = makeDb(t);
  const clock = makeClock();
  let calls = 0;
  let fail = false;
  const executors = new Map([
    ['tok', {
      quota: async () => {
        calls += 1;
        if (fail) {
          throw new Error('boom token=supersecret http://user:pass@example.com/api?token=abc');
        }
        return { known: true, remaining: 7, unit: 'tokens' };
      }
    }]
  ]);
  const config = {
    maxConcurrent: 1,
    resources: {
      ttlMs: 60_000,
      quotaTtlMs: 60_000,
      creditTtlMs: 60_000,
      capacityTtlMs: 60_000,
      backoffBaseMs: 1000,
      backoffMaxMs: 4000,
      timeoutMs: 500
    }
  };
  const monitor = new ResourceMonitor({ db, executors, config, now: clock.now });

  await monitor.collectOnce();
  assert.equal(calls, 1);
  const snapshotsAfterSuccess = monitor.stats().snapshots.total;
  monitor.listQuotas();
  monitor.listQuotas({ includeStale: true });
  monitor.listCreditBalances();
  monitor.getCapacity();
  monitor.listSnapshots();
  assert.equal(calls, 1);
  assert.equal(monitor.stats().snapshots.total, snapshotsAfterSuccess);

  fail = true;
  const concurrent = await Promise.all([monitor.collectOnce(), monitor.collectOnce(), monitor.collectOnce()]);
  assert.equal(concurrent.length, 3);
  assert.equal(calls, 2, 'three concurrent collectOnce calls must share one in-flight run');
  assert.equal(concurrent[0].failed, 1);
  assert.equal(concurrent[0].collected, 1, 'capacity source still collects while quota fails');

  assert.deepEqual(monitor.listQuotas(), []);
  const stale = monitor.listQuotas({ includeStale: true });
  assert.equal(stale.length, 1);
  assert.equal(stale[0].known, true);
  assert.equal(stale[0].remaining, 7);
  assert.equal(stale[0].stale, true);
  assert.equal(stale[0].lastError.code, 'Error');
  const serialized = JSON.stringify(stale[0]);
  assert.equal(serialized.includes('supersecret'), false);
  assert.equal(serialized.includes('user:pass'), false);
  assert.equal(serialized.includes('/api?token'), false);
  assert.match(stale[0].lastError.message, /\[redacted\]/);

  const firstError = monitor.listCollectionErrors({ sourceKey: 'quota:tok' })[0];
  assert.equal(firstError.retryAfterMs, 1000);
  assert.equal(firstError.message.includes('supersecret'), false);
  assert.equal(firstError.message.includes('user:pass'), false);

  const skipped = await monitor.collectOnce();
  assert.equal(skipped.skippedBackoff, 1);
  assert.equal(calls, 2);

  clock.advance(1000);
  await monitor.collectOnce();
  assert.equal(calls, 3);
  assert.equal(monitor.listCollectionErrors({ sourceKey: 'quota:tok' })[0].retryAfterMs, 2000);

  clock.advance(2000);
  await monitor.collectOnce();
  assert.equal(calls, 4);
  assert.equal(monitor.listCollectionErrors({ sourceKey: 'quota:tok' })[0].retryAfterMs, 4000);

  clock.advance(4000);
  await monitor.collectOnce();
  assert.equal(calls, 5);
  assert.equal(monitor.listCollectionErrors({ sourceKey: 'quota:tok' })[0].retryAfterMs, 4000);

  fail = false;
  clock.advance(4000);
  const recovered = await monitor.collectOnce();
  assert.equal(calls, 6);
  assert.equal(recovered.ok, true);
  const latest = monitor.listQuotas()[0];
  assert.equal(latest.remaining, 7);
  assert.equal(latest.stale, false);
  assert.equal(latest.error, null);
  assert.equal(latest.lastError, undefined);
  assert.equal(monitor.stats().sources.failing, 0);
});

test('resource collection times out without touching provider reads', async (t) => {
  const { db } = makeDb(t);
  const clock = makeClock();
  const executors = new Map([
    ['never', { quota: () => new Promise(() => {}) }]
  ]);
  const config = {
    maxConcurrent: 1,
    resources: { timeoutMs: 25, ttlMs: 60_000, capacityTtlMs: 60_000 }
  };
  const monitor = new ResourceMonitor({ db, executors, config, now: clock.now });
  const summary = await monitor.collectOnce();
  assert.equal(summary.failed, 1);
  const quotaOutcome = summary.results.find((item) => item.kind === 'quota');
  assert.equal(quotaOutcome.status, 'error');
  assert.equal(quotaOutcome.error.code, 'RESOURCE_TIMEOUT');
  assert.deepEqual(monitor.listQuotas(), []);
  assert.equal(monitor.listCollectionErrors({ sourceKey: 'quota:never' })[0].code, 'RESOURCE_TIMEOUT');
});

test('model cost is calculated only for known prices and token counts; hard caps require explicit capability', async (t) => {
  const { db } = makeDb(t);
  const clock = makeClock();
  let mode = 'plain';
  const executors = new Map([
    ['cost', {
      quota: async () => {
        if (mode === 'cap') return { known: true, remaining: 5, unit: 'credits', hardCostCap: true };
        if (mode === 'nested') return { known: true, remaining: 5, unit: 'credits', capabilities: { hardCostCap: true } };
        return { known: true, remaining: 5, unit: 'credits' };
      }
    }]
  ]);
  const config = {
    maxConcurrent: 1,
    executors: {
      cost: {
        models: [
          { id: 'known-model', pricing: { known: true, inputPerMillion: 1, outputPerMillion: 2, currency: 'USD' } },
          { id: 'unknown-model', pricing: { known: false } },
          { id: 'missing-price', pricing: { known: true, inputPerMillion: 1, outputPerMillion: null, currency: 'USD' } },
          { id: 'bad-currency', pricing: { known: true, inputPerMillion: 1, outputPerMillion: 2, currency: 'credits' } }
        ]
      }
    },
    resources: { ttlMs: 60_000, quotaTtlMs: 60_000, creditTtlMs: 60_000, capacityTtlMs: 60_000 }
  };
  const monitor = new ResourceMonitor({ db, executors, config, now: clock.now });

  const priced = monitor.calculateModelCost({ executorId: 'cost', modelId: 'known-model', inputTokens: 1_000_000, outputTokens: 500_000 });
  assert.equal(priced.known, true);
  assert.equal(priced.amount, 2);
  assert.equal(priced.currency, 'USD');
  assert.equal(priced.unit, 'currency');

  const missingTokens = monitor.calculateModelCost({ executorId: 'cost', modelId: 'known-model', inputTokens: null, outputTokens: 500_000 });
  assert.equal(missingTokens.known, false);
  assert.equal(missingTokens.amount, null);
  assert.equal(missingTokens.currency, null);

  const unpriced = monitor.calculateModelCost({ executorId: 'cost', modelId: 'unknown-model', inputTokens: 10, outputTokens: 10 });
  assert.equal(unpriced.known, false);
  assert.equal(unpriced.amount, null);
  const missingModel = monitor.calculateModelCost({ executorId: 'cost', modelId: 'missing', inputTokens: 1, outputTokens: 1 });
  assert.equal(missingModel.known, false);
  const missingPrice = monitor.calculateModelCost({ executorId: 'cost', modelId: 'missing-price', inputTokens: 1, outputTokens: 1 });
  assert.equal(missingPrice.known, false);
  assert.equal(missingPrice.amount, null);
  const badCurrency = monitor.calculateModelCost({ executorId: 'cost', modelId: 'bad-currency', inputTokens: 1, outputTokens: 1 });
  assert.equal(badCurrency.known, false);
  assert.equal(badCurrency.amount, null);
  assert.equal(badCurrency.currency, null);

  await monitor.collectOnce();
  assert.equal(monitor.canEnforceHardCostCap('quota:cost'), false);
  const decision = monitor.hardCostCapDecision('quota:cost', { maxAmount: 10, currency: 'usd' });
  assert.equal(decision.enforceable, false);
  assert.equal(decision.supported, false);
  assert.throws(
    () => monitor.requireHardCostCap('quota:cost'),
    (error) => error.code === 'HARD_COST_CAP_UNSUPPORTED' && error.details?.enforceable === false
  );

  mode = 'cap';
  clock.advance(10);
  await monitor.collectOnce();
  assert.equal(monitor.canEnforceHardCostCap('quota:cost'), true);
  assert.equal(monitor.requireHardCostCap('quota:cost', { maxAmount: 10, currency: 'usd' }).enforceable, true);

  mode = 'nested';
  clock.advance(10);
  await monitor.collectOnce();
  assert.equal(monitor.canEnforceHardCostCap('quota:cost'), true);
});

test('capacity uses active database task states and reports unknown when storage or limit is unavailable', async (t) => {
  const { db } = makeDb(t);
  const clock = makeClock();
  const config = { maxConcurrent: 2, resources: { capacityTtlMs: 1000 } };
  const monitor = new ResourceMonitor({ db, config, executors: new Map(), now: clock.now });

  insertTask(db, 'task-running', 'running');
  insertTask(db, 'task-waiting', 'waiting_input');
  insertTask(db, 'task-queued', 'queued');
  insertTask(db, 'task-done', 'completed');

  const full = monitor.getCapacity();
  assert.equal(full.known, true);
  assert.equal(full.used, 2);
  assert.equal(full.limit, 2);
  assert.equal(full.available, 0);
  assert.equal(full.remaining, 0);
  assert.equal(full.exhausted, true);
  assert.equal(full.availability, 'exhausted');
  assert.equal(full.shared, true);
  assert.equal(full.scope, 'shared');

  db.exec('ALTER TABLE tasks RENAME TO tasks_unavailable');
  const unavailable = monitor.getCapacity();
  assert.equal(unavailable.known, false);
  assert.equal(unavailable.remaining, null);
  assert.equal(unavailable.amount, null);
  assert.equal(unavailable.available, null);
  assert.equal(unavailable.used, null);
  assert.equal(unavailable.availability, 'unknown');
  assert.match(unavailable.note, /unavailable/i);

  db.exec('ALTER TABLE tasks_unavailable RENAME TO tasks');
  config.maxConcurrent = undefined;
  const unknownLimit = monitor.getCapacity();
  assert.equal(unknownLimit.known, false);
  assert.equal(unknownLimit.remaining, null);
  assert.equal(unknownLimit.limit, null);
  assert.equal(unknownLimit.used, 2);
  assert.match(unknownLimit.note, /maxConcurrent is unknown/i);
});
