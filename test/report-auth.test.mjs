import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import {
  REPORT_PROTOCOL,
  REPORT_ENVELOPE_FIELD,
  REPORT_DEFAULT_WINDOW_SECONDS,
  REPORT_MAX_WINDOW_SECONDS,
  ReportAuthenticator,
  MemoryNonceStore,
  generateReportSecret,
  decodeReportSecret,
  deriveReportKeyId,
  computeReportPayloadDigest,
  normalizeReportPayload,
  resolveReportAuthConfig,
  createReportAuthenticator
} from '../src/core/report-auth.mjs';

const NOW = Date.parse('2026-12-22T12:00:00.000Z');
const SECRET = generateReportSecret();
const KEY_ID = deriveReportKeyId(SECRET);

function samplePayload(overrides = {}) {
  return {
    taskId: 'task_report_auth',
    attemptId: 'att_report_auth',
    expectedRevision: 7,
    status: 'completed',
    result: { text: 'done', nested: { b: 2, a: 1 } },
    stopEvidence: {
      confirmed: true,
      source: 'process_exit',
      at: '2026-12-22T11:59:59.000Z',
      taskId: 'task_report_auth',
      attemptId: 'att_report_auth'
    },
    usage: { inputTokens: 12, outputTokens: 34 },
    artifacts: [{ path: 'out/result.txt', name: 'result.txt' }],
    sessionId: 'session-fixture',
    externalId: 'ext-fixture',
    ...overrides
  };
}

function bindingOptions(overrides = {}) {
  return {
    taskId: 'task_report_auth',
    attemptId: 'att_report_auth',
    expectedRevision: 7,
    now: NOW,
    ...overrides
  };
}

async function expectReject(promiseOrFactory, code) {
  await assert.rejects(promiseOrFactory, (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  });
}

function expectThrow(factory, code) {
  assert.throws(factory, (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  });
}

test('generateReportSecret and decodeReportSecret enforce documented formats and lengths', () => {
  const generated = generateReportSecret();
  assert.match(generated, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(decodeReportSecret(generated).byteLength, 32);
  assert.notEqual(generateReportSecret(), generated);

  const raw = Buffer.alloc(32, 0xab);
  assert.deepEqual(decodeReportSecret(raw), raw);
  assert.deepEqual(decodeReportSecret(new Uint8Array(raw)), raw);
  assert.deepEqual(decodeReportSecret(raw.toString('hex')), raw);
  assert.deepEqual(decodeReportSecret(`hex:${raw.toString('hex').toUpperCase()}`), raw);
  const encoded = raw.toString('base64url');
  assert.deepEqual(decodeReportSecret(encoded), raw);
  assert.deepEqual(decodeReportSecret(`base64url:${encoded}`), raw);

  const passphrase = 'p'.repeat(48);
  assert.equal(decodeReportSecret(passphrase).toString('utf8'), passphrase);
  assert.equal(decodeReportSecret(`raw:${'x'.repeat(40)}`).toString('utf8'), 'x'.repeat(40));
  assert.equal(decodeReportSecret('r'.repeat(32)).byteLength, 32);

  for (const bad of ['', 'short', 'a'.repeat(31), 'hex:abcd', 'base64url:abc', Buffer.alloc(31), Buffer.alloc(33)]) {
    expectThrow(() => decodeReportSecret(bad), 'REPORT_SECRET_INVALID');
  }
  const tooLong = 'z'.repeat(257);
  try {
    decodeReportSecret(tooLong);
    assert.fail('expected rejection');
  } catch (error) {
    assert.equal(error.code, 'REPORT_SECRET_INVALID');
    assert.equal(error.message.includes(tooLong), false);
    assert.equal(error.message.includes('zzzz'), false);
  }

  assert.equal(deriveReportKeyId(raw), deriveReportKeyId(raw.toString('hex')));
  assert.match(deriveReportKeyId(raw), /^rk_[a-f0-9]{16}$/);
});

test('config resolution reads config.reportAuth, env WBX_REPORT_SECRET, and generates when missing', () => {
  const raw = Buffer.alloc(32, 0x5c);
  const fromConfig = resolveReportAuthConfig({
    reportAuth: {
      secret: raw.toString('hex'),
      keyId: 'cfg-key',
      windowSeconds: 120,
      futureSkewSeconds: 10,
      requireEnvelope: true
    }
  }, { env: { WBX_REPORT_SECRET: generateReportSecret() } });
  assert.equal(fromConfig.secretSource, 'config');
  assert.equal(fromConfig.generated, false);
  assert.equal(fromConfig.keyId, 'cfg-key');
  assert.equal(fromConfig.secret, raw.toString('base64url'));
  assert.equal(fromConfig.windowSeconds, 120);
  assert.equal(fromConfig.futureSkewSeconds, 10);
  assert.equal(fromConfig.requireEnvelope, true);

  const auth = createReportAuthenticator({
    reportAuth: { secret: raw.toString('hex'), keyId: 'cfg-key', windowSeconds: 120, futureSkewSeconds: 10, requireEnvelope: true }
  }, { env: {}, now: () => NOW });
  assert.ok(auth instanceof ReportAuthenticator);
  assert.equal(auth.activeKeyId, 'cfg-key');
  assert.equal(auth.windowSeconds, 120);
  assert.equal(auth.futureSkewSeconds, 10);
  assert.equal(auth.requireEnvelope, true);
  assert.ok(ReportAuthenticator.fromConfig({ reportAuth: { secret: raw.toString('hex') } }, { env: {} }) instanceof ReportAuthenticator);

  const envSecret = generateReportSecret();
  const fromEnv = resolveReportAuthConfig({ reportAuth: { keyId: 'env-cfg-key', requireEnvelope: false } }, { env: { WBX_REPORT_SECRET: envSecret } });
  assert.equal(fromEnv.secretSource, 'env:WBX_REPORT_SECRET');
  assert.equal(fromEnv.generated, false);
  assert.equal(fromEnv.keyId, 'env-cfg-key');
  assert.equal(fromEnv.secret, envSecret);
  assert.equal(fromEnv.windowSeconds, REPORT_DEFAULT_WINDOW_SECONDS);
  assert.equal(fromEnv.futureSkewSeconds, 0);

  const fromEnvKeyId = resolveReportAuthConfig({}, { env: { WBX_REPORT_SECRET: envSecret, WBX_REPORT_KEY_ID: 'env-key' } });
  assert.equal(fromEnvKeyId.keyId, 'env-key');
  assert.equal(fromEnvKeyId.secret, envSecret);

  const generated = resolveReportAuthConfig({}, { env: {} });
  assert.equal(generated.generated, true);
  assert.equal(generated.secretSource, 'generated');
  assert.equal(generated.keyId, deriveReportKeyId(generated.secret));
  assert.match(generated.secret, /^[A-Za-z0-9_-]{43}$/);
  expectThrow(() => resolveReportAuthConfig({}, { env: {}, generateIfMissing: false }), 'REPORT_SECRET_MISSING');

  expectThrow(() => resolveReportAuthConfig({ reportAuth: { windowSeconds: 0 } }, { env: {} }), 'REPORT_CONFIG_INVALID');
  expectThrow(() => resolveReportAuthConfig({ reportAuth: { windowSeconds: -1 } }, { env: {} }), 'REPORT_CONFIG_INVALID');
  expectThrow(() => resolveReportAuthConfig({ reportAuth: { windowSeconds: REPORT_MAX_WINDOW_SECONDS + 1 } }, { env: {} }), 'REPORT_CONFIG_INVALID');
  expectThrow(() => resolveReportAuthConfig({ reportAuth: { windowSeconds: 1.5 } }, { env: {} }), 'REPORT_CONFIG_INVALID');
  expectThrow(() => resolveReportAuthConfig({ reportAuth: { futureSkewSeconds: -1 } }, { env: {} }), 'REPORT_CONFIG_INVALID');
  expectThrow(() => resolveReportAuthConfig({ reportAuth: { futureSkewSeconds: 301 } }, { env: {} }), 'REPORT_CONFIG_INVALID');
  expectThrow(() => resolveReportAuthConfig({ reportAuth: { requireEnvelope: 'yes' } }, { env: {} }), 'REPORT_CONFIG_INVALID');
  expectThrow(() => resolveReportAuthConfig({ reportAuth: { keyId: 'bad key!' } }, { env: {} }), 'REPORT_CONFIG_INVALID');

  const shortEnvSecret = 'tiny-env-secret';
  try {
    resolveReportAuthConfig({}, { env: { WBX_REPORT_SECRET: shortEnvSecret } });
    assert.fail('expected rejection');
  } catch (error) {
    assert.equal(error.code, 'REPORT_SECRET_INVALID');
    assert.equal(error.message.includes(shortEnvSecret), false);
    assert.equal(JSON.stringify(error).includes(shortEnvSecret), false);
  }
});

test('sign creates the exact protocol envelope and verify/authenticate accept a TaskService-compatible report', async () => {
  const auth = new ReportAuthenticator({ secret: SECRET, now: () => NOW });
  const payload = samplePayload();
  const nonce = 'nonce_fixture_000001';
  const envelope = auth.sign(payload, { now: NOW, nonce });
  assert.deepEqual(Object.keys(envelope).sort(), ['issuedAt', 'keyId', 'nonce', 'payloadDigest', 'protocol', 'signature']);
  assert.equal(envelope.protocol, REPORT_PROTOCOL);
  assert.equal(envelope.keyId, KEY_ID);
  assert.equal(envelope.issuedAt, new Date(NOW).toISOString());
  assert.equal(envelope.nonce, nonce);
  assert.equal(envelope.payloadDigest, computeReportPayloadDigest(payload));
  assert.match(envelope.payloadDigest, /^[a-f0-9]{64}$/);
  assert.match(envelope.signature, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Object.isFrozen(envelope), true);

  const result = await auth.verify(payload, envelope, bindingOptions());
  assert.equal(result.ok, true);
  assert.equal(result.authenticated, true);
  assert.deepEqual(result.payload, payload);
  assert.deepEqual(result.envelope, envelope);
  assert.equal(result.payloadDigest, envelope.payloadDigest);

  const nestedEnvelope = auth.sign(payload, { now: NOW, nonce: 'nonce_fixture_000004' });
  const nested = await auth.verify(payload, nestedEnvelope, {
    expected: { taskId: 'task_report_auth', attemptId: 'att_report_auth', expectedRevision: 7 },
    now: NOW
  });
  assert.equal(nested.authenticated, true);

  const attached = auth.attach(payload, { now: NOW, nonce: 'nonce_fixture_000002' });
  assert.equal(REPORT_ENVELOPE_FIELD in attached, true);
  assert.equal(REPORT_ENVELOPE_FIELD in payload, false);
  assert.equal(attached.reportAuth.protocol, REPORT_PROTOCOL);
  assert.equal(Object.isFrozen(attached), false);
  const attachedResult = await auth.authenticate(attached, bindingOptions());
  assert.equal(attachedResult.authenticated, true);
  assert.equal('reportAuth' in attachedResult.payload, false);
  assert.deepEqual(attachedResult.payload, payload);

  const alias = await auth.verifyReport(
    auth.attach(payload, { now: NOW, nonce: 'nonce_fixture_000003' }),
    bindingOptions()
  );
  assert.equal(alias.authenticated, true);
});

test('all TaskService report statuses with optional fields round-trip', async () => {
  const auth = new ReportAuthenticator({ secret: SECRET, now: () => NOW });
  const payloads = [
    samplePayload({ status: 'completed', usage: null, artifacts: [] }),
    samplePayload({
      status: 'failed',
      result: null,
      error: { code: 'EXECUTOR_FAILED', message: 'fixture' },
      stopEvidence: null,
      usage: null,
      artifacts: []
    }),
    samplePayload({ status: 'cancelled', result: null, stopEvidence: { confirmed: true, source: 'not_dispatched' }, artifacts: [] }),
    samplePayload({ status: 'waiting_input', result: null, prompt: 'need input', stopEvidence: null, artifacts: [] }),
    samplePayload({ status: 'unknown', result: null, error: { code: 'OUTCOME_UNKNOWN', message: 'unknown' }, stopEvidence: null, artifacts: [] })
  ];
  for (let index = 0; index < payloads.length; index += 1) {
    const payload = payloads[index];
    const attached = auth.attach(payload, { now: NOW, nonce: `status_nonce_000000_${index}` });
    const result = await auth.authenticate(attached, bindingOptions());
    assert.equal(result.authenticated, true);
    assert.equal(result.payload.status, payload.status);
    assert.equal(result.payload.attemptId, 'att_report_auth');
  }
});

test('malformed or non-JSON-serializable report payloads fail closed', () => {
  const auth = new ReportAuthenticator({ secret: SECRET, now: () => NOW });
  const cyclic = { text: 'x' };
  cyclic.self = cyclic;
  const sparse = [1, , 3];
  const invalidPayloads = [
    null,
    [],
    'string',
    samplePayload({ taskId: undefined }),
    samplePayload({ taskId: 42 }),
    samplePayload({ taskId: '' }),
    samplePayload({ attemptId: '' }),
    samplePayload({ status: 'bogus' }),
    samplePayload({ status: 1 }),
    samplePayload({ expectedRevision: -1 }),
    samplePayload({ expectedRevision: 1.5 }),
    samplePayload({ usage: 'not-an-object' }),
    samplePayload({ stopEvidence: 'not-an-object' }),
    samplePayload({ error: [] }),
    samplePayload({ artifacts: {} }),
    samplePayload({ sessionId: 42 }),
    samplePayload({ prompt: 42 }),
    samplePayload({ result: { value: NaN } }),
    samplePayload({ result: { value: Infinity } }),
    samplePayload({ result: { value: 1n } }),
    samplePayload({ result: { fn: () => 1 } }),
    samplePayload({ result: { when: new Date() } }),
    samplePayload({ result: cyclic }),
    samplePayload({ result: sparse }),
    samplePayload({ result: new Array(2) }),
    samplePayload({ result: [undefined] })
  ];
  for (const payload of invalidPayloads) {
    expectThrow(() => auth.sign(payload, { now: NOW, nonce: 'payload_invalid_000001' }), 'REPORT_PAYLOAD_INVALID');
    expectThrow(() => normalizeReportPayload(payload), 'REPORT_PAYLOAD_INVALID');
  }

  const extra = auth.sign(samplePayload({ extra: { future: [1, 2] } }), { now: NOW, nonce: 'payload_extra_000001' });
  assert.equal(extra.protocol, REPORT_PROTOCOL);
});

test('payload, binding, envelope, keyId, and signature tampering are rejected', async () => {
  const auth = new ReportAuthenticator({ secret: SECRET, now: () => NOW });
  const payload = samplePayload();
  const envelope = auth.sign(payload, { now: NOW, nonce: 'tamper_nonce_000001' });

  const tamperedPayload = samplePayload({ result: { text: 'changed', nested: { b: 2, a: 1 } } });
  await expectReject(() => auth.verify(tamperedPayload, envelope, bindingOptions()), 'REPORT_DIGEST_MISMATCH');
  await expectReject(() => auth.authenticate({ ...tamperedPayload, reportAuth: envelope }, bindingOptions()), 'REPORT_DIGEST_MISMATCH');

  await expectReject(() => auth.verify(payload, envelope, bindingOptions({ taskId: 'task_other' })), 'REPORT_BINDING_MISMATCH');
  await expectReject(() => auth.verify(payload, envelope, bindingOptions({ attemptId: 'att_other' })), 'REPORT_BINDING_MISMATCH');
  await expectReject(() => auth.verify(payload, envelope, bindingOptions({ expectedRevision: 8 })), 'REPORT_BINDING_MISMATCH');
  await expectReject(() => auth.verify(payload, envelope, { now: NOW }), 'REPORT_BINDING_REQUIRED');
  await expectReject(() => auth.verify(payload, envelope, { now: NOW, taskId: 'task_report_auth' }), 'REPORT_BINDING_REQUIRED');
  await expectReject(() => auth.verify(payload, envelope, bindingOptions({ requireRevision: true, expectedRevision: undefined })), 'REPORT_BINDING_REQUIRED');

  const lastChar = envelope.signature.at(-1);
  const replacement = lastChar === 'A' ? 'B' : 'A';
  const badSignature = `${envelope.signature.slice(0, -1)}${replacement}`;
  await expectReject(() => auth.verify(payload, { ...envelope, signature: badSignature }, bindingOptions()), 'REPORT_SIGNATURE_INVALID');
  await expectReject(
    () => auth.verify(payload, { ...envelope, payloadDigest: envelope.payloadDigest.replace(/^./, (c) => (c === '0' ? '1' : '0')) }, bindingOptions()),
    'REPORT_DIGEST_MISMATCH'
  );
  await expectReject(() => auth.verify(payload, { ...envelope, keyId: 'rk_unknown_key' }, bindingOptions()), 'REPORT_KEY_UNKNOWN');
  await expectReject(() => auth.verify(payload, { ...envelope, protocol: 'wbx-report/2' }, bindingOptions()), 'REPORT_ENVELOPE_INVALID');
  await expectReject(() => auth.verify(payload, { ...envelope, nonce: 'short' }, bindingOptions()), 'REPORT_ENVELOPE_INVALID');
  await expectReject(() => auth.verify(payload, { ...envelope, signature: 123 }, bindingOptions()), 'REPORT_ENVELOPE_INVALID');
  await expectReject(() => auth.verify(payload, { ...envelope, issuedAt: 123 }, bindingOptions()), 'REPORT_ENVELOPE_INVALID');
  await expectReject(() => auth.verify(payload, { ...envelope, issuedAt: '2026-12-22 12:00:00' }, bindingOptions()), 'REPORT_TIME_INVALID');
  await expectReject(() => auth.verify(payload, { ...envelope, payloadDigest: envelope.payloadDigest.toUpperCase() }, bindingOptions()), 'REPORT_ENVELOPE_INVALID');
  await expectReject(() => auth.verify(payload, { ...envelope, extra: true }, bindingOptions()), 'REPORT_ENVELOPE_INVALID');
  for (const field of ['protocol', 'keyId', 'issuedAt', 'nonce', 'payloadDigest', 'signature']) {
    const missing = { ...envelope };
    delete missing[field];
    await expectReject(() => auth.verify(payload, missing, bindingOptions()), 'REPORT_ENVELOPE_INVALID');
  }
  await expectReject(() => auth.verify(payload, null, bindingOptions()), 'REPORT_ENVELOPE_INVALID');
});

test('requireEnvelope controls missing envelopes, while any present envelope always fails closed', async () => {
  const lenient = new ReportAuthenticator({ secret: SECRET, now: () => NOW });
  const strict = new ReportAuthenticator({ secret: SECRET, now: () => NOW, requireEnvelope: true });
  const payload = samplePayload();

  const unsigned = await lenient.authenticate(payload, bindingOptions());
  assert.equal(unsigned.ok, true);
  assert.equal(unsigned.authenticated, false);
  assert.equal(unsigned.reason, 'missing_envelope');
  assert.equal(unsigned.envelope, null);

  await expectReject(() => lenient.authenticate(payload, bindingOptions({ taskId: 'task_other' })), 'REPORT_BINDING_MISMATCH');
  await expectReject(() => strict.authenticate(payload, bindingOptions()), 'REPORT_ENVELOPE_REQUIRED');
  await expectReject(() => lenient.authenticate(payload, bindingOptions({ requireEnvelope: true })), 'REPORT_ENVELOPE_REQUIRED');

  const strictNullEnvelope = await strict.authenticate({ ...payload, reportAuth: null }, bindingOptions({ requireEnvelope: false }));
  assert.equal(strictNullEnvelope.authenticated, false);

  const malformed = { ...payload, reportAuth: {} };
  await expectReject(() => lenient.authenticate(malformed, bindingOptions()), 'REPORT_ENVELOPE_INVALID');
  const validStrictOverride = await strict.authenticate(lenient.attach(payload, { now: NOW, nonce: 'strict_override_000001' }), bindingOptions({ requireEnvelope: false }));
  assert.equal(validStrictOverride.authenticated, true);
});

test('time window rejects expired and future timestamps and validates configuration bounds', async () => {
  const auth = new ReportAuthenticator({ secret: SECRET, windowSeconds: 300, now: () => NOW });
  const payload = samplePayload();

  const boundary = auth.sign(payload, { now: NOW - 300_000, nonce: 'time_nonce_0000001' });
  const accepted = await auth.verify(payload, boundary, bindingOptions());
  assert.equal(accepted.authenticated, true);

  const expired = auth.sign(payload, { now: NOW - 300_001, nonce: 'time_nonce_0000002' });
  await expectReject(() => auth.verify(payload, expired, bindingOptions()), 'REPORT_EXPIRED');

  const future = auth.sign(payload, { now: NOW + 1, nonce: 'time_nonce_0000003' });
  await expectReject(() => auth.verify(payload, future, bindingOptions()), 'REPORT_ISSUED_IN_FUTURE');

  const skewed = new ReportAuthenticator({ secret: SECRET, futureSkewSeconds: 30, now: () => NOW });
  const withinSkew = skewed.sign(payload, { now: NOW + 30_000, nonce: 'time_nonce_0000004' });
  assert.equal((await skewed.verify(payload, withinSkew, { ...bindingOptions(), futureSkewSeconds: 30 })).authenticated, true);
  const beyondSkew = skewed.sign(payload, { now: NOW + 30_001, nonce: 'time_nonce_0000005' });
  await expectReject(() => skewed.verify(payload, beyondSkew, { ...bindingOptions(), futureSkewSeconds: 30 }), 'REPORT_ISSUED_IN_FUTURE');

  const normal = auth.sign(payload, { now: NOW, nonce: 'time_nonce_0000006' });
  await expectReject(() => auth.verify(payload, normal, bindingOptions({ windowSeconds: -1 })), 'REPORT_CONFIG_INVALID');
  await expectReject(() => auth.verify(payload, normal, bindingOptions({ windowSeconds: 0 })), 'REPORT_CONFIG_INVALID');
  await expectReject(() => auth.verify(payload, normal, bindingOptions({ windowSeconds: REPORT_MAX_WINDOW_SECONDS + 1 })), 'REPORT_CONFIG_INVALID');
  const okOverride = await auth.verify(payload, normal, bindingOptions({ windowSeconds: 60 }));
  assert.equal(okOverride.authenticated, true);

  for (const windowSeconds of [0, -1, REPORT_MAX_WINDOW_SECONDS + 1, 1.5, '300']) {
    expectThrow(() => new ReportAuthenticator({ secret: SECRET, windowSeconds }), 'REPORT_CONFIG_INVALID');
  }
  for (const futureSkewSeconds of [-1, 301, 1.5, '0']) {
    expectThrow(() => new ReportAuthenticator({ secret: SECRET, futureSkewSeconds }), 'REPORT_CONFIG_INVALID');
  }
  expectThrow(() => new ReportAuthenticator({ secret: SECRET, requireEnvelope: 'true' }), 'REPORT_CONFIG_INVALID');
  expectThrow(() => new ReportAuthenticator({ secret: SECRET, now: 123 }), 'REPORT_CONFIG_INVALID');
  expectThrow(() => auth.sign(payload, { now: 'not-a-time', nonce: 'time_nonce_0000007' }), 'REPORT_TIME_INVALID');
});

test('nonce replay is rejected sequentially and under concurrent verification', async () => {
  const auth = new ReportAuthenticator({ secret: SECRET, now: () => NOW });
  const payload = samplePayload();
  const envelope = auth.sign(payload, { now: NOW, nonce: 'replay_nonce_000001' });
  assert.equal((await auth.verify(payload, envelope, bindingOptions())).authenticated, true);
  await expectReject(() => auth.verify(payload, envelope, bindingOptions()), 'REPORT_REPLAY');

  const concurrentEnvelope = auth.sign(payload, { now: NOW, nonce: 'replay_nonce_000002' });
  const outcomes = await Promise.allSettled([
    auth.verify(payload, concurrentEnvelope, bindingOptions()),
    auth.verify(payload, concurrentEnvelope, bindingOptions()),
    auth.verify(payload, concurrentEnvelope, bindingOptions())
  ]);
  const fulfilled = outcomes.filter((item) => item.status === 'fulfilled');
  const rejected = outcomes.filter((item) => item.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 2);
  for (const item of rejected) assert.equal(item.reason.code, 'REPORT_REPLAY');

  const notConsumedEnvelope = auth.sign(payload, { now: NOW, nonce: 'replay_nonce_000003' });
  // Change the first base64url character: the final character of a 32-byte
  // digest carries unused padding bits, so mutating it need not change bytes.
  const changedFirst = notConsumedEnvelope.signature[0] === 'A' ? 'B' : 'A';
  const badSignature = `${changedFirst}${notConsumedEnvelope.signature.slice(1)}`;
  await expectReject(
    () => auth.verify(payload, { ...notConsumedEnvelope, signature: badSignature }, bindingOptions()),
    'REPORT_SIGNATURE_INVALID'
  );
  assert.equal((await auth.verify(payload, notConsumedEnvelope, bindingOptions())).authenticated, true);
});

test('injected nonce stores are called after verification and fail closed', async () => {
  const calls = [];
  const acceptingStore = {
    consume(nonce, context) {
      calls.push({ nonce, context });
      return { ok: true };
    }
  };
  const auth = new ReportAuthenticator({ secret: SECRET, now: () => NOW, nonceStore: acceptingStore });
  const payload = samplePayload();
  const envelope = auth.sign(payload, { now: NOW, nonce: 'store_nonce_000001' });
  const result = await auth.verify(payload, envelope, bindingOptions());
  assert.equal(result.authenticated, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].nonce, 'store_nonce_000001');
  assert.equal(calls[0].context.keyId, KEY_ID);
  assert.equal(calls[0].context.taskId, 'task_report_auth');
  assert.equal(calls[0].context.attemptId, 'att_report_auth');
  assert.equal(calls[0].context.now, NOW);
  assert.equal(Number.isFinite(calls[0].context.expiresAt), true);
  assert.equal(calls[0].context.expiresAt > NOW, true);

  const tampered = auth.sign(payload, { now: NOW, nonce: 'store_nonce_000002' });
  const badSig = `${tampered.signature.slice(0, -1)}${tampered.signature.at(-1) === 'A' ? 'B' : 'A'}`;
  await expectReject(() => auth.verify(payload, { ...tampered, signature: badSig }, bindingOptions()), 'REPORT_SIGNATURE_INVALID');
  assert.equal(calls.length, 1);

  const rejecting = new ReportAuthenticator({ secret: SECRET, now: () => NOW, nonceStore: { consume: () => false } });
  await expectReject(
    () => rejecting.verify(payload, rejecting.sign(payload, { now: NOW, nonce: 'store_nonce_000003' }), bindingOptions()),
    'REPORT_REPLAY'
  );
  const throwing = new ReportAuthenticator({
    secret: SECRET,
    now: () => NOW,
    nonceStore: { async consume() { throw new Error('store down'); } }
  });
  await expectReject(
    () => throwing.verify(payload, throwing.sign(payload, { now: NOW, nonce: 'store_nonce_000004' }), bindingOptions()),
    'REPORT_NONCE_STORE_ERROR'
  );

  const asyncStore = {
    inner: new MemoryNonceStore(),
    async consume(nonce, context) {
      return this.inner.consume(nonce, context);
    }
  };
  const asyncAuth = new ReportAuthenticator({ secret: SECRET, now: () => NOW, nonceStore: asyncStore });
  const asyncEnvelope = asyncAuth.sign(payload, { now: NOW, nonce: 'store_nonce_000005' });
  assert.equal((await asyncAuth.verify(payload, asyncEnvelope, bindingOptions())).authenticated, true);
  await expectReject(() => asyncAuth.verify(payload, asyncEnvelope, bindingOptions()), 'REPORT_REPLAY');
});

test('key rotation selects keys by keyId and rejects unknown or mismatched keys', async () => {
  const oldSecret = generateReportSecret();
  const newSecret = generateReportSecret();
  const store = new MemoryNonceStore();
  const oldAuth = new ReportAuthenticator({ secret: oldSecret, keyId: 'key-old', now: () => NOW, nonceStore: store });
  const newAuth = new ReportAuthenticator({ secret: newSecret, keyId: 'key-new', now: () => NOW, nonceStore: store });
  const rotated = new ReportAuthenticator({
    keys: [
      { keyId: 'key-old', secret: oldSecret },
      { keyId: 'key-new', secret: newSecret }
    ],
    keyId: 'key-new',
    now: () => NOW,
    nonceStore: store
  });
  const payload = samplePayload();

  assert.equal(rotated.activeKeyId, 'key-new');
  assert.deepEqual(rotated.keyIds.sort(), ['key-new', 'key-old']);

  const oldEnvelope = oldAuth.sign(payload, { now: NOW, nonce: 'rotate_nonce_00001' });
  assert.equal(oldEnvelope.keyId, 'key-old');
  assert.equal((await rotated.verify(payload, oldEnvelope, bindingOptions())).authenticated, true);

  const newEnvelope = rotated.sign(payload, { now: NOW, nonce: 'rotate_nonce_00002' });
  assert.equal(newEnvelope.keyId, 'key-new');
  assert.equal((await rotated.verify(payload, newEnvelope, bindingOptions())).authenticated, true);

  await expectReject(
    () => rotated.verify(payload, { ...newEnvelope, keyId: 'key-missing' }, bindingOptions()),
    'REPORT_KEY_UNKNOWN'
  );
  await expectReject(
    () => rotated.verify(
      payload,
      { ...newAuth.sign(payload, { now: NOW, nonce: 'rotate_nonce_00003' }), keyId: 'key-old' },
      bindingOptions()
    ),
    'REPORT_SIGNATURE_INVALID'
  );
  await expectReject(
    () => newAuth.verify(payload, oldEnvelope, bindingOptions()),
    'REPORT_KEY_UNKNOWN'
  );
  expectThrow(() => new ReportAuthenticator({
    keys: [{ keyId: 'dup', secret: oldSecret }, { keyId: 'dup', secret: newSecret }]
  }), 'REPORT_CONFIG_INVALID');
  expectThrow(() => new ReportAuthenticator({
    keys: [{ keyId: 'a', secret: oldSecret }, { keyId: 'b', secret: newSecret }]
  }), 'REPORT_CONFIG_INVALID');
  expectThrow(() => new ReportAuthenticator({
    keys: [{ keyId: 'a', secret: oldSecret }],
    keyId: 'b'
  }), 'REPORT_CONFIG_INVALID');
  expectThrow(() => new ReportAuthenticator({}), 'REPORT_CONFIG_INVALID');
});

test('canonical JSON is stable across key order and undefined optional fields', async () => {
  const auth = new ReportAuthenticator({ secret: SECRET, now: () => NOW });
  const payloadA = samplePayload();
  const reversedResult = { nested: { a: 1, b: 2 }, text: 'done' };
  const payloadB = {
    externalId: 'ext-fixture',
    sessionId: 'session-fixture',
    artifacts: [{ name: 'result.txt', path: 'out/result.txt' }],
    usage: { outputTokens: 34, inputTokens: 12 },
    stopEvidence: {
      attemptId: 'att_report_auth',
      taskId: 'task_report_auth',
      at: '2026-12-22T11:59:59.000Z',
      source: 'process_exit',
      confirmed: true
    },
    result: reversedResult,
    status: 'completed',
    expectedRevision: 7,
    attemptId: 'att_report_auth',
    taskId: 'task_report_auth'
  };
  const envelopeA = auth.sign(payloadA, { now: NOW, nonce: 'canonical_nonce_001' });
  const envelopeB = auth.sign(payloadB, { now: NOW, nonce: 'canonical_nonce_001' });
  assert.equal(envelopeA.payloadDigest, envelopeB.payloadDigest);
  assert.equal(envelopeA.signature, envelopeB.signature);
  assert.deepEqual(envelopeA, envelopeB);

  const verified = await auth.verify(payloadB, envelopeA, bindingOptions());
  assert.equal(verified.authenticated, true);
  assert.deepEqual(verified.payload.usage, { outputTokens: 34, inputTokens: 12 });

  const explicitNull = auth.sign(samplePayload({ usage: null }), { now: NOW, nonce: 'canonical_nonce_001' });
  assert.notEqual(explicitNull.payloadDigest, envelopeA.payloadDigest);
  const differentOrder = auth.sign(samplePayload({ result: { text: 'done', nested: { a: 1, b: 2 } } }), { now: NOW, nonce: 'canonical_nonce_001' });
  assert.equal(differentOrder.payloadDigest, envelopeA.payloadDigest);
  const differentNumbers = auth.sign(samplePayload({ usage: { inputTokens: 34, outputTokens: 12 } }), { now: NOW, nonce: 'canonical_nonce_001' });
  assert.notEqual(differentNumbers.payloadDigest, envelopeA.payloadDigest);

  const attached = auth.attach(samplePayload({ usage: undefined }), { now: NOW, nonce: 'canonical_nonce_002' });
  const overWire = JSON.parse(JSON.stringify(attached));
  assert.equal('usage' in overWire, false);
  const roundTrip = await auth.authenticate(overWire, bindingOptions());
  assert.equal(roundTrip.authenticated, true);
  assert.equal('usage' in roundTrip.payload, false);

  const withoutUsage = samplePayload();
  delete withoutUsage.usage;
  const withUndefinedUsage = samplePayload({ usage: undefined });
  assert.equal(
    auth.sign(withoutUsage, { now: NOW, nonce: 'canonical_nonce_003' }).payloadDigest,
    auth.sign(withUndefinedUsage, { now: NOW, nonce: 'canonical_nonce_003' }).payloadDigest
  );
});

test('secret material is absent from JSON output, string formatting, and error messages', async () => {
  const rawSecret = Buffer.alloc(32, 0x7e);
  const secrets = [rawSecret.toString('base64url'), rawSecret.toString('hex'), `raw:${'k'.repeat(40)}`];
  const auth = new ReportAuthenticator({ secret: rawSecret, keyId: 'leak-key', now: () => NOW });
  const formatted = `${String(auth)} ${JSON.stringify(auth)} ${JSON.stringify(auth.toJSON())} ${inspect(auth)}`;
  for (const secret of secrets) assert.equal(formatted.includes(secret), false);
  for (const secret of [rawSecret.toString('base64url'), rawSecret.toString('hex')]) {
    assert.equal(formatted.includes(secret), false);
  }

  const payload = samplePayload();
  const envelope = auth.sign(payload, { now: NOW, nonce: 'leak_nonce_0000001' });
  const errors = [];
  try {
    await auth.verify(payload, { ...envelope, signature: `${envelope.signature.slice(0, -1)}A` }, bindingOptions());
  } catch (error) {
    errors.push(error);
  }
  try {
    await auth.verify({ ...payload, taskId: 'task_x' }, envelope, bindingOptions());
  } catch (error) {
    errors.push(error);
  }
  try {
    await auth.verify(payload, { ...envelope, protocol: 'wrong' }, bindingOptions());
  } catch (error) {
    errors.push(error);
  }
  try {
    decodeReportSecret('q'.repeat(257), { label: 'WBX_REPORT_SECRET' });
  } catch (error) {
    errors.push(error);
  }
  try {
    resolveReportAuthConfig({
      reportAuth: { secret: rawSecret, windowSeconds: -5 }
    }, { env: {} });
  } catch (error) {
    errors.push(error);
  }
  assert.ok(errors.length >= 5);
  for (const error of errors) {
    const exposed = `${error.message} ${error.stack ?? ''} ${JSON.stringify(error)} ${JSON.stringify(error.toJSON?.() ?? {})}`;
    for (const secret of [...secrets, rawSecret.toString('base64url'), rawSecret.toString('hex')]) {
      assert.equal(exposed.includes(secret), false);
    }
    assert.equal(exposed.includes('qqqq'), false);
  }
});
