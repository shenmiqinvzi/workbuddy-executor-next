import crypto from 'node:crypto';

/**
 * Stable error envelope shared by CLI, HTTP and MCP.
 */
export class WbxError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'WbxError';
    this.code = code;
    this.status = options.status ?? statusForCode(code);
    this.details = options.details ?? null;
    this.retryable = options.retryable ?? false;
    this.expose = options.expose ?? true;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.expose ? this.message : 'Internal error',
      details: this.details,
      retryable: this.retryable
    };
  }
}

export function statusForCode(code) {
  switch (code) {
    case 'INVALID_REQUEST':
    case 'VALIDATION_FAILED':
    case 'SCOPE_VIOLATION':
    case 'CONTRACT_INVALID':
      return 400;
    case 'UNAUTHORIZED':
      return 401;
    case 'FORBIDDEN':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'TASK_CONFLICT':
    case 'OPERATION_CONFLICT':
    case 'STALE_REVISION':
    case 'STALE_ATTEMPT':
    case 'EVIDENCE_STALE':
    case 'PLAN_ALREADY_CONSUMED':
      return 409;
    case 'INPUT_REQUIRED':
      return 428;
    case 'PAYLOAD_TOO_LARGE':
      return 413;
    case 'RATE_LIMITED':
      return 429;
    case 'EXECUTOR_UNAVAILABLE':
      return 503;
    default:
      return 500;
  }
}

export function asWbxError(error) {
  if (error instanceof WbxError) return error;
  const wrapped = new WbxError('INTERNAL_ERROR', 'Unexpected internal error', { cause: error });
  wrapped.expose = false;
  return wrapped;
}

export function errorEnvelope(error, requestId = null) {
  const e = asWbxError(error);
  return {
    error: e.toJSON(),
    requestId
  };
}

export function parseJsonBody(text, maxBytes = 2 * 1024 * 1024) {
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new WbxError('PAYLOAD_TOO_LARGE', 'Request body exceeds the configured limit', { status: 413 });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new WbxError('INVALID_REQUEST', 'Request body is not valid JSON');
  }
}

export function assert(condition, code, message, details = null) {
  if (!condition) throw new WbxError(code, message, { details });
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function assertPlainObject(value, name, code = 'VALIDATION_FAILED') {
  assert(isPlainObject(value), code, `${name} must be an object`);
}

export function assertString(value, name, { min = 0, max = Infinity, pattern = null } = {}) {
  assert(typeof value === 'string', 'VALIDATION_FAILED', `${name} must be a string`);
  assert(value.length >= min && value.length <= max, 'VALIDATION_FAILED', `${name} length must be between ${min} and ${max}`);
  if (pattern) assert(pattern.test(value), 'VALIDATION_FAILED', `${name} has an invalid format`);
  return value;
}

export function assertInteger(value, name, { min = -Infinity, max = Infinity } = {}) {
  assert(Number.isInteger(value), 'VALIDATION_FAILED', `${name} must be an integer`);
  assert(value >= min && value <= max, 'VALIDATION_FAILED', `${name} must be between ${min} and ${max}`);
  return value;
}

export function assertArray(value, name, { max = Infinity } = {}) {
  assert(Array.isArray(value), 'VALIDATION_FAILED', `${name} must be an array`);
  assert(value.length <= max, 'VALIDATION_FAILED', `${name} must contain at most ${max} items`);
  return value;
}

export function randomId(prefix) {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
}

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

export function parseJson(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function toIso(value) {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('Aborted'));
    }, { once: true });
  });
}

const SECRET_KEY = /(token|secret|password|authorization|api[-_]?key|cookie)/i;
const SECRET_VALUE = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;

export function redact(value, depth = 0) {
  if (depth > 8) return '[depth-limit]';
  if (typeof value === 'string') return value.replace(SECRET_VALUE, '$1[redacted]');
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (isPlainObject(value)) {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = SECRET_KEY.test(key) ? '[redacted]' : redact(item, depth + 1);
    }
    return result;
  }
  return value;
}

export function truncate(text, max = 2000) {
  if (typeof text !== 'string') return text;
  return text.length <= max ? text : `${text.slice(0, max)}…[truncated ${text.length - max} chars]`;
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function pathToPosix(value) {
  return value.replaceAll('\\', '/');
}

export function timestampSlug(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}
