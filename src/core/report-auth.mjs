import crypto from 'node:crypto';
import { WbxError, canonicalJson, isPlainObject, sha256 } from '../util.mjs';

/**
 * Authenticated executor report envelope (REV-01).
 *
 * Wire envelope shape (exact, no additional fields):
 *   {
 *     protocol: 'wbx-report/1',
 *     keyId: string,
 *     issuedAt: ISO-8601 UTC timestamp with milliseconds,
 *     nonce: base64url string (16-128 chars),
 *     payloadDigest: lowercase hex sha256(canonicalJson(reportPayload)),
 *     signature: base64url HMAC-SHA256 over canonicalJson({ protocol, keyId, issuedAt, nonce, payloadDigest })
 *   }
 *
 * The signed report payload is the report without its `reportAuth` field. All
 * fields except `reportAuth` are covered by the digest, so optional fields are
 * stable: an absent field and a field whose value is `undefined` canonicalize
 * identically, while an explicit `null` remains distinct.
 *
 * This module authenticates reports between parties that share the configured
 * secret. It does not by itself prove that a real WorkBuddy/DSH host produced
 * the report or that a real host stop/usage claim is true.
 */

export const REPORT_PROTOCOL = 'wbx-report/1';
export const REPORT_ENVELOPE_FIELD = 'reportAuth';
export const REPORT_DEFAULT_WINDOW_SECONDS = 300;
export const REPORT_MAX_WINDOW_SECONDS = 86400;
export const REPORT_MAX_FUTURE_SKEW_SECONDS = 300;
export const REPORT_SECRET_BYTES = 32;
export const REPORT_STATUSES = Object.freeze(['completed', 'failed', 'cancelled', 'waiting_input', 'unknown']);

const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ISO_MS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ENVELOPE_FIELDS = Object.freeze(['protocol', 'keyId', 'issuedAt', 'nonce', 'payloadDigest', 'signature']);
const MAX_JSON_DEPTH = 64;

function configError(message) {
  return new WbxError('REPORT_CONFIG_INVALID', message, { status: 400 });
}

function secretError(label) {
  return new WbxError(
    'REPORT_SECRET_INVALID',
    `${label} must be 32 random bytes: 64 hex chars, 43-char base64url (or hex:/base64url: prefix), or raw UTF-8 of 32-256 bytes`,
    { status: 400 }
  );
}

function authError(code, message, status = 401) {
  return new WbxError(code, message, { status });
}

function payloadError(message) {
  return new WbxError('REPORT_PAYLOAD_INVALID', message, { status: 400 });
}

function envelopeError(message) {
  return new WbxError('REPORT_ENVELOPE_INVALID', message, { status: 401 });
}

function isKeyId(value) {
  return typeof value === 'string' && KEY_ID_PATTERN.test(value);
}

function normalizeWindowSeconds(value, fallback = REPORT_DEFAULT_WINDOW_SECONDS) {
  const seconds = value === undefined ? fallback : value;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > REPORT_MAX_WINDOW_SECONDS) {
    throw configError(`windowSeconds must be an integer between 1 and ${REPORT_MAX_WINDOW_SECONDS}`);
  }
  return seconds;
}

function normalizeFutureSkewSeconds(value, windowSeconds) {
  const seconds = value === undefined ? 0 : value;
  const max = Math.min(REPORT_MAX_FUTURE_SKEW_SECONDS, windowSeconds);
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > max) {
    throw configError(`futureSkewSeconds must be an integer between 0 and ${max}`);
  }
  return seconds;
}

function resolveNowMs(value, fallback, label = 'time') {
  let raw = value;
  if (raw === undefined) raw = fallback();
  if (typeof raw === 'function') raw = raw();
  let ms = NaN;
  if (raw instanceof Date) ms = raw.getTime();
  else if (typeof raw === 'number') ms = raw;
  else if (typeof raw === 'string') ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw new WbxError('REPORT_TIME_INVALID', `${label} is not a valid time`, { status: 400 });
  return ms;
}

function validateIssuedAt(value, label = 'Report issuedAt') {
  if (typeof value !== 'string' || !ISO_MS_PATTERN.test(value)) {
    throw new WbxError('REPORT_TIME_INVALID', `${label} must be an ISO-8601 UTC timestamp with milliseconds`, { status: 401 });
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) {
    throw new WbxError('REPORT_TIME_INVALID', `${label} is not a valid canonical timestamp`, { status: 401 });
  }
  return ms;
}

function validateNonce(value) {
  if (typeof value !== 'string' || !NONCE_PATTERN.test(value)) {
    throw configError('nonce must be a base64url string of 16-128 characters');
  }
  return value;
}

/**
 * Generate a fresh 32-byte report signing secret encoded as base64url.
 * The caller owns persistence and must not write this to logs or reports.
 */
export function generateReportSecret() {
  return crypto.randomBytes(REPORT_SECRET_BYTES).toString('base64url');
}

/**
 * Decode and validate a report secret.
 *
 * Rules:
 * - Buffer/Uint8Array: exactly 32 bytes.
 * - `hex:` + 64 hex chars: 32 bytes.
 * - `base64url:` + 43 base64url chars: 32 bytes.
 * - `raw:` + UTF-8 text of 32-256 bytes: raw HMAC key bytes.
 * - bare 64 hex chars: hex.
 * - bare 43 base64url chars (canonical): base64url.
 * - anything else: raw UTF-8 text of 32-256 bytes.
 *
 * Unprefixed strings that resemble hex/base64url are interpreted as such; use
 * the `raw:` prefix to force raw interpretation. Error messages never include
 * the supplied value.
 */
export function decodeReportSecret(input, { label = 'report secret' } = {}) {
  const fail = () => {
    throw secretError(label);
  };
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    if (input.byteLength !== REPORT_SECRET_BYTES) fail();
    return Buffer.from(input);
  }
  if (typeof input !== 'string' || input.length === 0) fail();
  if (input.startsWith('hex:')) {
    const body = input.slice(4);
    if (!/^[0-9a-fA-F]{64}$/.test(body)) fail();
    return Buffer.from(body, 'hex');
  }
  if (input.startsWith('base64url:')) {
    const body = input.slice(10);
    if (!/^[A-Za-z0-9_-]{43}$/.test(body)) fail();
    const buffer = Buffer.from(body, 'base64url');
    if (buffer.byteLength !== REPORT_SECRET_BYTES || buffer.toString('base64url') !== body) fail();
    return buffer;
  }
  if (input.startsWith('raw:')) {
    const buffer = Buffer.from(input.slice(4), 'utf8');
    if (buffer.byteLength < 32 || buffer.byteLength > 256) fail();
    return buffer;
  }
  if (/^[0-9a-fA-F]{64}$/.test(input)) return Buffer.from(input, 'hex');
  if (/^[A-Za-z0-9_-]{43}$/.test(input)) {
    const buffer = Buffer.from(input, 'base64url');
    if (buffer.byteLength === REPORT_SECRET_BYTES && buffer.toString('base64url') === input) return buffer;
  }
  const buffer = Buffer.from(input, 'utf8');
  if (buffer.byteLength < 32 || buffer.byteLength > 256) fail();
  return buffer;
}

export function deriveReportKeyId(secret) {
  const buffer = Buffer.isBuffer(secret) || secret instanceof Uint8Array
    ? Buffer.from(secret)
    : decodeReportSecret(secret, { label: 'report secret' });
  if (buffer.byteLength !== REPORT_SECRET_BYTES) throw secretError('report secret');
  return `rk_${sha256(buffer).slice(0, 16)}`;
}

function assertJsonSafe(value, path, depth, seen) {
  if (depth > MAX_JSON_DEPTH) throw payloadError(`${path} exceeds maximum nesting depth`);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw payloadError(`${path} contains a non-finite number`);
    return;
  }
  if (typeof value !== 'object') throw payloadError(`${path} is not JSON-serializable`);
  if (seen.has(value)) throw payloadError(`${path} contains a cycle`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value) || value[index] === undefined) {
        throw payloadError(`${path}[${index}] must not be undefined or an array hole`);
      }
      assertJsonSafe(value[index], `${path}[${index}]`, depth + 1, seen);
    }
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw payloadError(`${path} must be a plain JSON object`);
    }
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      assertJsonSafe(item, `${path}.${key}`, depth + 1, seen);
    }
  }
  seen.delete(value);
}

function cloneJsonValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  const copy = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    Object.defineProperty(copy, key, {
      value: cloneJsonValue(item),
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return copy;
}

function assertReportString(core, name, { max = 256 } = {}) {
  const value = core[name];
  if (typeof value !== 'string' || value.length < 1 || value.length > max || /[\u0000-\u001f]/.test(value)) {
    throw payloadError(`report.${name} must be a non-empty string of at most ${max} characters`);
  }
}

/**
 * Validate and canonicalize the report payload covered by the envelope.
 * The `reportAuth` field is removed from the returned core payload.
 */
export function normalizeReportPayload(payload) {
  if (!isPlainObject(payload)) throw payloadError('Report payload must be an object');
  const raw = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === REPORT_ENVELOPE_FIELD || value === undefined) continue;
    Object.defineProperty(raw, key, { value, enumerable: true, writable: true, configurable: true });
  }
  assertJsonSafe(raw, 'report', 0, new Set());
  const core = cloneJsonValue(raw);

  assertReportString(core, 'taskId');
  assertReportString(core, 'attemptId');
  if (typeof core.status !== 'string' || !REPORT_STATUSES.includes(core.status)) {
    throw payloadError(`report.status must be one of: ${REPORT_STATUSES.join(', ')}`);
  }
  for (const field of ['expectedRevision', 'revision']) {
    if (core[field] !== undefined) {
      if (!Number.isInteger(core[field]) || core[field] < 0 || core[field] > 1_000_000_000) {
        throw payloadError(`report.${field} must be a non-negative integer`);
      }
    }
  }
  for (const field of ['error', 'stopEvidence', 'usage']) {
    if (core[field] !== undefined && core[field] !== null && !isPlainObject(core[field])) {
      throw payloadError(`report.${field} must be an object or null`);
    }
  }
  if (core.artifacts !== undefined && core.artifacts !== null && !Array.isArray(core.artifacts)) {
    throw payloadError('report.artifacts must be an array or null');
  }
  for (const field of ['sessionId', 'externalId']) {
    if (core[field] !== undefined && core[field] !== null && (typeof core[field] !== 'string' || core[field].length > 1024)) {
      throw payloadError(`report.${field} must be a string of at most 1024 characters or null`);
    }
  }
  if (core.prompt !== undefined && core.prompt !== null && (typeof core.prompt !== 'string' || core.prompt.length > 1_000_000)) {
    throw payloadError('report.prompt must be a string of at most 1000000 characters or null');
  }
  return core;
}

export function computeReportPayloadDigest(payload) {
  const core = normalizeReportPayload(payload);
  return sha256(canonicalJson(core));
}

function signingInputFor(envelope) {
  return canonicalJson({
    protocol: envelope.protocol,
    keyId: envelope.keyId,
    issuedAt: envelope.issuedAt,
    nonce: envelope.nonce,
    payloadDigest: envelope.payloadDigest
  });
}

function validateEnvelopeShape(envelope) {
  if (!isPlainObject(envelope)) throw envelopeError('Report envelope must be an object');
  const keys = Object.keys(envelope);
  if (keys.length !== ENVELOPE_FIELDS.length
    || ENVELOPE_FIELDS.some((field) => !Object.prototype.hasOwnProperty.call(envelope, field))
    || keys.some((field) => !ENVELOPE_FIELDS.includes(field))) {
    throw envelopeError(`Report envelope must contain exactly: ${ENVELOPE_FIELDS.join(', ')}`);
  }
  if (envelope.protocol !== REPORT_PROTOCOL) throw envelopeError(`Report envelope protocol must be ${REPORT_PROTOCOL}`);
  if (!isKeyId(envelope.keyId)) throw envelopeError('Report envelope keyId has an invalid format');
  if (typeof envelope.issuedAt !== 'string') throw envelopeError('Report envelope issuedAt must be a string');
  validateIssuedAt(envelope.issuedAt);
  if (typeof envelope.nonce !== 'string' || !NONCE_PATTERN.test(envelope.nonce)) {
    throw envelopeError('Report envelope nonce must be a base64url string of 16-128 characters');
  }
  if (typeof envelope.payloadDigest !== 'string' || !DIGEST_PATTERN.test(envelope.payloadDigest)) {
    throw envelopeError('Report envelope payloadDigest must be 64 lowercase hex characters');
  }
  if (typeof envelope.signature !== 'string' || !SIGNATURE_PATTERN.test(envelope.signature)) {
    throw envelopeError('Report envelope signature must be a 43-char base64url string');
  }
  return Object.freeze({
    protocol: envelope.protocol,
    keyId: envelope.keyId,
    issuedAt: envelope.issuedAt,
    nonce: envelope.nonce,
    payloadDigest: envelope.payloadDigest,
    signature: envelope.signature
  });
}

function assertBindingString(value, name) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 256) {
    throw configError(`${name} must be a non-empty string`);
  }
  return value;
}

/**
 * In-memory one-time nonce store. `consume` is synchronous and therefore
 * atomic within one Node.js process; concurrent verify calls can only have one
 * caller observe `true` for a nonce.
 */
export class MemoryNonceStore {
  #entries = new Map();
  #maxEntries;
  #now;

  constructor({ maxEntries = 100000, now = () => Date.now() } = {}) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw configError('maxEntries must be a positive integer');
    if (typeof now !== 'function') throw configError('MemoryNonceStore now must be a function');
    this.#maxEntries = maxEntries;
    this.#now = now;
  }

  consume(nonce, context = {}) {
    const current = Number.isFinite(context.now) ? context.now : this.#now();
    for (const [key, expiresAt] of this.#entries) {
      if (expiresAt <= current) this.#entries.delete(key);
    }
    if (this.#entries.has(nonce)) return false;
    const expiresAt = Number.isFinite(context.expiresAt)
      ? context.expiresAt
      : current + (REPORT_DEFAULT_WINDOW_SECONDS + 1) * 1000;
    if (this.#entries.size >= this.#maxEntries) return false;
    this.#entries.set(nonce, expiresAt);
    return true;
  }

  consumeNonce(nonce, context = {}) {
    return this.consume(nonce, context);
  }

  has(nonce) {
    return this.#entries.has(nonce);
  }

  get size() {
    return this.#entries.size;
  }

  clear() {
    this.#entries.clear();
  }
}

export class ReportAuthenticator {
  #keys;
  #activeKeyId;
  #windowSeconds;
  #futureSkewSeconds;
  #requireEnvelope;
  #nonceStore;
  #now;

  constructor(options = {}) {
    if (!isPlainObject(options)) throw configError('ReportAuthenticator options must be an object');
    const keys = new Map();
    const addKey = (keyId, secret, label) => {
      if (!isKeyId(keyId)) throw configError(`${label}.keyId has an invalid format`);
      if (keys.has(keyId)) throw configError(`Duplicate report keyId: ${keyId}`);
      keys.set(keyId, secret);
    };

    if (options.keys !== undefined) {
      if (Array.isArray(options.keys)) {
        options.keys.forEach((entry, index) => {
          if (!isPlainObject(entry)) throw configError(`keys[${index}] must be an object`);
          const secret = decodeReportSecret(entry.secret, { label: `keys[${index}].secret` });
          const keyId = entry.keyId === undefined ? deriveReportKeyId(secret) : entry.keyId;
          addKey(keyId, secret, `keys[${index}]`);
        });
      } else if (isPlainObject(options.keys)) {
        for (const [keyId, secretValue] of Object.entries(options.keys)) {
          const secret = decodeReportSecret(secretValue, { label: `keys.${keyId}` });
          addKey(keyId, secret, `keys.${keyId}`);
        }
      } else {
        throw configError('keys must be an array of { keyId, secret } or an object map');
      }
    }

    let activeKeyId = null;
    if (options.secret !== undefined) {
      const secret = decodeReportSecret(options.secret, { label: 'report secret' });
      const keyId = options.keyId === undefined ? deriveReportKeyId(secret) : options.keyId;
      addKey(keyId, secret, 'secret');
      activeKeyId = keyId;
    }

    if (keys.size === 0) throw configError('ReportAuthenticator requires a secret or keys');
    if (options.keyId !== undefined) {
      if (!isKeyId(options.keyId)) throw configError('keyId has an invalid format');
      if (!keys.has(options.keyId)) throw configError('Active keyId is not present in configured keys');
      activeKeyId = options.keyId;
    }
    if (activeKeyId === null) {
      if (keys.size === 1) activeKeyId = [...keys.keys()][0];
      else throw configError('keyId is required when multiple report keys are configured');
    }

    this.#keys = keys;
    this.#activeKeyId = activeKeyId;
    this.#windowSeconds = normalizeWindowSeconds(options.windowSeconds);
    this.#futureSkewSeconds = normalizeFutureSkewSeconds(options.futureSkewSeconds, this.#windowSeconds);

    const requireRaw = options.requireEnvelope !== undefined ? options.requireEnvelope : options.strict;
    if (requireRaw !== undefined && typeof requireRaw !== 'boolean') {
      throw configError('requireEnvelope must be a boolean');
    }
    this.#requireEnvelope = requireRaw ?? false;

    if (options.nonceStore !== undefined && options.nonceStore !== null) {
      const store = options.nonceStore;
      const valid = typeof store === 'function'
        || (typeof store === 'object' && (typeof store.consume === 'function' || typeof store.consumeNonce === 'function'));
      if (!valid) throw configError('nonceStore must be a function or expose consume/consumeNonce');
      this.#nonceStore = store;
    } else {
      this.#nonceStore = new MemoryNonceStore();
    }

    if (options.now !== undefined && typeof options.now !== 'function') {
      throw configError('now must be a function');
    }
    this.#now = options.now ?? (() => Date.now());
  }

  static fromConfig(config = {}, options = {}) {
    return createReportAuthenticator(config, options);
  }

  get protocol() {
    return REPORT_PROTOCOL;
  }

  get activeKeyId() {
    return this.#activeKeyId;
  }

  get keyIds() {
    return [...this.#keys.keys()];
  }

  get windowSeconds() {
    return this.#windowSeconds;
  }

  get futureSkewSeconds() {
    return this.#futureSkewSeconds;
  }

  get requireEnvelope() {
    return this.#requireEnvelope;
  }

  toString() {
    return `ReportAuthenticator(protocol=${REPORT_PROTOCOL}, keyId=${this.#activeKeyId})`;
  }

  toJSON() {
    return {
      protocol: REPORT_PROTOCOL,
      keyId: this.#activeKeyId,
      keyIds: this.keyIds,
      windowSeconds: this.#windowSeconds,
      futureSkewSeconds: this.#futureSkewSeconds,
      requireEnvelope: this.#requireEnvelope
    };
  }

  /**
   * Sign a normalized report payload and return the detached envelope.
   * Options: { now, nonce, keyId }.
   */
  sign(payload, options = {}) {
    if (!isPlainObject(options)) throw configError('sign options must be an object');
    const core = normalizeReportPayload(payload);
    const digest = sha256(canonicalJson(core));
    const keyId = options.keyId === undefined ? this.#activeKeyId : options.keyId;
    if (!isKeyId(keyId) || !this.#keys.has(keyId)) {
      throw authError('REPORT_KEY_UNKNOWN', 'Report signing keyId is not configured');
    }
    const secret = this.#keys.get(keyId);
    const nowMs = resolveNowMs(options.now, this.#now, 'Report signing time');
    const issuedAt = new Date(nowMs).toISOString();
    const nonce = options.nonce === undefined
      ? crypto.randomBytes(16).toString('base64url')
      : validateNonce(options.nonce);
    const envelope = {
      protocol: REPORT_PROTOCOL,
      keyId,
      issuedAt,
      nonce,
      payloadDigest: digest
    };
    const signature = crypto.createHmac('sha256', secret).update(signingInputFor(envelope), 'utf8').digest('base64url');
    return Object.freeze({ ...envelope, signature });
  }

  /**
   * Return a copy of the report with `reportAuth` attached. The input object is
   * not mutated and the digest covers every other field.
   */
  attach(payload, options = {}) {
    const core = normalizeReportPayload(payload);
    const envelope = this.sign(core, options);
    const attached = cloneJsonValue(core);
    Object.defineProperty(attached, REPORT_ENVELOPE_FIELD, {
      value: envelope,
      enumerable: true,
      writable: true,
      configurable: true
    });
    return attached;
  }

  async verify(payload, envelope, options = {}) {
    if (!isPlainObject(options)) throw configError('verify options must be an object');
    const core = normalizeReportPayload(payload);
    const env = validateEnvelopeShape(envelope);
    const expectedDigest = sha256(canonicalJson(core));
    if (expectedDigest !== env.payloadDigest) {
      throw authError('REPORT_DIGEST_MISMATCH', 'Report payload digest does not match the envelope');
    }
    const timing = this.#validateTime(env.issuedAt, options);
    this.#validateBindings(core, options);
    const secret = this.#keys.get(env.keyId);
    if (!secret) throw authError('REPORT_KEY_UNKNOWN', 'Report envelope references an unknown keyId');

    const expectedSignature = crypto.createHmac('sha256', secret).update(signingInputFor(env), 'utf8').digest();
    const actualSignature = Buffer.from(env.signature, 'base64url');
    if (actualSignature.byteLength !== expectedSignature.byteLength
      || !crypto.timingSafeEqual(expectedSignature, actualSignature)) {
      throw authError('REPORT_SIGNATURE_INVALID', 'Report envelope signature verification failed');
    }

    const expiresAt = Math.max(timing.nowMs, timing.issuedMs) + timing.windowSeconds * 1000 + 1000;
    await this.#consumeNonce(env.nonce, {
      expiresAt,
      now: timing.nowMs,
      keyId: env.keyId,
      taskId: core.taskId,
      attemptId: core.attemptId
    });

    return {
      ok: true,
      authenticated: true,
      payload: cloneJsonValue(core),
      envelope: env,
      payloadDigest: expectedDigest
    };
  }

  /**
   * Verify a report that may carry `reportAuth`. In non-strict mode
   * (`requireEnvelope: false`), a missing envelope yields
   * `{ ok: true, authenticated: false }` after payload/binding validation; a
   * present but invalid envelope always fails closed.
   */
  async authenticate(report, options = {}) {
    if (!isPlainObject(report)) throw payloadError('Report payload must be an object');
    if (!isPlainObject(options)) throw configError('authenticate options must be an object');
    const hasEnvelope = Object.prototype.hasOwnProperty.call(report, REPORT_ENVELOPE_FIELD)
      && report[REPORT_ENVELOPE_FIELD] !== undefined
      && report[REPORT_ENVELOPE_FIELD] !== null;
    const core = normalizeReportPayload(report);
    const requireEnvelope = options.requireEnvelope === undefined ? this.#requireEnvelope : options.requireEnvelope;
    if (typeof requireEnvelope !== 'boolean') throw configError('requireEnvelope must be a boolean');
    if (!hasEnvelope) {
      if (requireEnvelope) {
        throw authError('REPORT_ENVELOPE_REQUIRED', 'Authenticated executor report envelope is required');
      }
      this.#validateBindings(core, options);
      return {
        ok: true,
        authenticated: false,
        reason: 'missing_envelope',
        payload: core,
        envelope: null,
        payloadDigest: null
      };
    }
    return this.verify(core, report[REPORT_ENVELOPE_FIELD], options);
  }

  async verifyReport(report, options = {}) {
    return this.authenticate(report, options);
  }

  #validateTime(issuedAt, options) {
    const issuedMs = validateIssuedAt(issuedAt);
    const windowSeconds = options.windowSeconds === undefined
      ? this.#windowSeconds
      : normalizeWindowSeconds(options.windowSeconds);
    const futureSkewSeconds = options.futureSkewSeconds === undefined
      ? this.#futureSkewSeconds
      : normalizeFutureSkewSeconds(options.futureSkewSeconds, windowSeconds);
    const nowMs = resolveNowMs(options.now, this.#now, 'Report verification time');
    if (issuedMs - nowMs > futureSkewSeconds * 1000) {
      throw authError('REPORT_ISSUED_IN_FUTURE', 'Report issuedAt is in the future outside the allowed skew');
    }
    if (nowMs - issuedMs > windowSeconds * 1000) {
      throw authError('REPORT_EXPIRED', 'Report envelope is outside the allowed time window');
    }
    return { nowMs, issuedMs, windowSeconds, futureSkewSeconds };
  }

  #validateBindings(core, options) {
    const expected = isPlainObject(options.expected) ? options.expected : {};
    const requireBindings = options.requireBindings === undefined ? true : options.requireBindings;
    if (typeof requireBindings !== 'boolean') throw configError('requireBindings must be a boolean');
    const taskId = options.taskId !== undefined ? options.taskId : expected.taskId;
    const attemptId = options.attemptId !== undefined ? options.attemptId : expected.attemptId;
    const expectedRevision = options.expectedRevision !== undefined
      ? options.expectedRevision
      : (expected.expectedRevision !== undefined ? expected.expectedRevision : expected.revision);
    const requireRevision = options.requireRevision === undefined ? false : options.requireRevision;
    if (typeof requireRevision !== 'boolean') throw configError('requireRevision must be a boolean');

    if (requireBindings) {
      if (taskId === undefined || taskId === null) {
        throw authError('REPORT_BINDING_REQUIRED', 'Expected taskId is required to verify a report', 400);
      }
      if (attemptId === undefined || attemptId === null) {
        throw authError('REPORT_BINDING_REQUIRED', 'Expected attemptId is required to verify a report', 400);
      }
    }
    if (taskId !== undefined && taskId !== null) {
      if (typeof taskId !== 'string' || core.taskId !== taskId) {
        throw authError('REPORT_BINDING_MISMATCH', 'Report taskId does not match the expected task');
      }
    }
    if (attemptId !== undefined && attemptId !== null) {
      if (typeof attemptId !== 'string' || core.attemptId !== attemptId) {
        throw authError('REPORT_BINDING_MISMATCH', 'Report attemptId does not match the expected attempt');
      }
    }
    if (expectedRevision === undefined && requireRevision) {
      throw authError('REPORT_BINDING_REQUIRED', 'Expected revision is required to verify a report', 400);
    }
    if (expectedRevision !== undefined && expectedRevision !== null) {
      if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
        throw configError('expectedRevision must be a non-negative integer');
      }
      const actualRevision = core.expectedRevision !== undefined ? core.expectedRevision : core.revision;
      if (actualRevision === undefined || actualRevision !== expectedRevision) {
        throw authError('REPORT_BINDING_MISMATCH', 'Report revision does not match the expected revision');
      }
    }
  }

  async #consumeNonce(nonce, context) {
    const store = this.#nonceStore;
    let outcome;
    try {
      if (typeof store === 'function') outcome = store(nonce, context);
      else if (typeof store.consumeNonce === 'function') outcome = store.consumeNonce(nonce, context);
      else outcome = store.consume(nonce, context);
      if (outcome && typeof outcome.then === 'function') outcome = await outcome;
    } catch {
      throw new WbxError('REPORT_NONCE_STORE_ERROR', 'Report nonce store failed', { status: 500 });
    }
    const accepted = outcome === true || (isPlainObject(outcome) && outcome.ok === true);
    if (!accepted) {
      throw new WbxError('REPORT_REPLAY', 'Report nonce has already been consumed', { status: 409 });
    }
  }
}

function decodeKeyCollection(auth, labelPrefix = 'reportAuth') {
  const entries = [];
  if (auth.keys === undefined) return entries;
  if (Array.isArray(auth.keys)) {
    auth.keys.forEach((entry, index) => {
      if (!isPlainObject(entry)) throw configError(`${labelPrefix}.keys[${index}] must be an object`);
      const secret = decodeReportSecret(entry.secret, { label: `${labelPrefix}.keys[${index}].secret` });
      const keyId = entry.keyId === undefined ? deriveReportKeyId(secret) : entry.keyId;
      if (!isKeyId(keyId)) throw configError(`${labelPrefix}.keys[${index}].keyId has an invalid format`);
      if (entries.some((item) => item.keyId === keyId)) throw configError(`Duplicate report keyId: ${keyId}`);
      entries.push({ keyId, secret });
    });
  } else if (isPlainObject(auth.keys)) {
    for (const [keyId, secretValue] of Object.entries(auth.keys)) {
      if (!isKeyId(keyId)) throw configError(`${labelPrefix}.keys has an invalid keyId`);
      const secret = decodeReportSecret(secretValue, { label: `${labelPrefix}.keys.${keyId}` });
      entries.push({ keyId, secret });
    }
  } else {
    throw configError(`${labelPrefix}.keys must be an array or object map`);
  }
  return entries;
}

/**
 * Resolve report-auth configuration from `config.reportAuth` and environment.
 *
 * Precedence for the active key material:
 *   1. config.reportAuth.secret
 *   2. config.reportAuth.keys (+ keyId / activeKeyId)
 *   3. env.WBX_REPORT_SECRET
 *   4. generated random 32-byte secret when generateIfMissing=true
 *
 * keyId precedence: config keyId/activeKeyId, then env.WBX_REPORT_KEY_ID, then
 * a keyId derived from the secret. The returned object contains secret
 * material for runtime injection only; callers must not log or persist it in
 * reports. `secretSource` is one of config, config.keys,
 * env:WBX_REPORT_SECRET, generated.
 */
export function resolveReportAuthConfig(config = {}, { env = process.env, generateIfMissing = true } = {}) {
  if (!isPlainObject(config)) throw configError('config must be an object');
  if (!isPlainObject(env)) throw configError('env must be an object');
  if (typeof generateIfMissing !== 'boolean') throw configError('generateIfMissing must be a boolean');
  let auth = config.reportAuth;
  if (auth === undefined || auth === null) auth = {};
  if (!isPlainObject(auth)) throw configError('config.reportAuth must be an object');

  const windowSeconds = normalizeWindowSeconds(auth.windowSeconds);
  const futureSkewSeconds = normalizeFutureSkewSeconds(auth.futureSkewSeconds, windowSeconds);
  const requireRaw = auth.requireEnvelope !== undefined ? auth.requireEnvelope : auth.strict;
  if (requireRaw !== undefined && typeof requireRaw !== 'boolean') {
    throw configError('config.reportAuth.requireEnvelope must be a boolean');
  }
  const requireEnvelope = requireRaw ?? false;
  const envKeyId = env.WBX_REPORT_KEY_ID === undefined || env.WBX_REPORT_KEY_ID === ''
    ? undefined
    : env.WBX_REPORT_KEY_ID;
  if (envKeyId !== undefined && !isKeyId(envKeyId)) {
    throw configError('WBX_REPORT_KEY_ID has an invalid format');
  }
  const configuredKeyId = auth.keyId !== undefined ? auth.keyId : (auth.activeKeyId !== undefined ? auth.activeKeyId : envKeyId);
  if (configuredKeyId !== undefined && !isKeyId(configuredKeyId)) {
    throw configError('config.reportAuth.keyId has an invalid format');
  }

  const keys = decodeKeyCollection(auth);
  let activeKeyId = null;
  let source = null;
  let generated = false;

  if (auth.secret !== undefined) {
    const secret = decodeReportSecret(auth.secret, { label: 'config.reportAuth.secret' });
    const keyId = configuredKeyId === undefined ? deriveReportKeyId(secret) : configuredKeyId;
    if (keys.some((item) => item.keyId === keyId)) throw configError(`Duplicate report keyId: ${keyId}`);
    keys.push({ keyId, secret });
    activeKeyId = keyId;
    source = 'config';
  } else if (keys.length > 0) {
    if (configuredKeyId !== undefined) {
      if (!keys.some((item) => item.keyId === configuredKeyId)) {
        throw configError('Active report keyId is not present in config.reportAuth.keys');
      }
      activeKeyId = configuredKeyId;
    } else if (keys.length === 1) {
      activeKeyId = keys[0].keyId;
    } else {
      throw configError('keyId is required when config.reportAuth.keys contains multiple keys');
    }
    source = 'config.keys';
  } else if (env.WBX_REPORT_SECRET !== undefined && env.WBX_REPORT_SECRET !== '') {
    const secret = decodeReportSecret(env.WBX_REPORT_SECRET, { label: 'WBX_REPORT_SECRET' });
    const keyId = configuredKeyId === undefined ? deriveReportKeyId(secret) : configuredKeyId;
    keys.push({ keyId, secret });
    activeKeyId = keyId;
    source = 'env:WBX_REPORT_SECRET';
  } else if (generateIfMissing) {
    const secret = decodeReportSecret(generateReportSecret(), { label: 'generated report secret' });
    const keyId = configuredKeyId === undefined ? deriveReportKeyId(secret) : configuredKeyId;
    keys.push({ keyId, secret });
    activeKeyId = keyId;
    source = 'generated';
    generated = true;
  } else {
    throw new WbxError('REPORT_SECRET_MISSING', 'No report signing secret is configured', { status: 400 });
  }

  const encodedKeys = keys.map((item) => ({
    keyId: item.keyId,
    secret: Buffer.from(item.secret).toString('base64url')
  }));
  const active = encodedKeys.find((item) => item.keyId === activeKeyId);
  return {
    protocol: REPORT_PROTOCOL,
    keyId: activeKeyId,
    secret: active.secret,
    keys: encodedKeys,
    secretSource: source,
    generated,
    windowSeconds,
    futureSkewSeconds,
    requireEnvelope
  };
}

/**
 * Build a ReportAuthenticator from config.reportAuth / env.WBX_REPORT_SECRET.
 * Extra options (now, nonceStore, requireEnvelope, ...) are forwarded to the
 * constructor and can override resolved values.
 */
export function createReportAuthenticator(config = {}, options = {}) {
  if (!isPlainObject(options)) throw configError('options must be an object');
  const { env = process.env, generateIfMissing = true, ...authOptions } = options;
  const resolved = resolveReportAuthConfig(config, { env, generateIfMissing });
  return new ReportAuthenticator({
    keys: resolved.keys,
    keyId: resolved.keyId,
    windowSeconds: resolved.windowSeconds,
    futureSkewSeconds: resolved.futureSkewSeconds,
    requireEnvelope: resolved.requireEnvelope,
    ...authOptions
  });
}
