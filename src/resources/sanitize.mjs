import { sha256 } from '../util.mjs';

const SENSITIVE_KEY = /(token|secret|password|passwd|authorization|cookie|credential|session|api[_-]?key|access[_-]?key|private[_-]?key|(?:^|[_-])key(?:$|[_-]))/i;
const URL_KEY = /^(url|uri|endpoint|quotaEndpoint|creditEndpoint|cancelEndpoint|sourceUrl|baseUrl)$/i;
const URL_PATTERN = /\b(?:https?|wss?):\/\/[^\s"'<>]+/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const KEY_VALUE_PATTERN = /\b(token|secret|password|passwd|authorization|api[_-]?key|access[_-]?token|credential)\b(\s*[:=]\s*)([^\s,;&"']+)/gi;

export function parseTimeMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function isoFromMs(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * URLs are never retained beyond their origin. Paths, query strings, and
 * userinfo can all carry account identifiers or bearer credentials.
 */
export function sanitizeUrlString(value) {
  if (typeof value !== 'string') return value;
  return value.replace(URL_PATTERN, (candidate) => {
    try {
      const parsed = new URL(candidate);
      if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol) || !parsed.host) return '[url]';
      return `${parsed.protocol}//${parsed.host}`;
    } catch {
      return '[url]';
    }
  });
}

export function sanitizeText(value, maxLength = 1000) {
  if (value === null || value === undefined) return null;
  let text = String(value);
  text = text.replace(URL_PATTERN, (candidate) => sanitizeUrlString(candidate));
  text = text.replace(BEARER_PATTERN, 'Bearer [redacted]');
  text = text.replace(KEY_VALUE_PATTERN, '$1$2[redacted]');
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}…[truncated]`;
  return text;
}

export function sanitizeCode(value, fallback = 'RESOURCE_ERROR') {
  if (typeof value !== 'string' || value.trim() === '') return fallback;
  const cleaned = value.trim().replaceAll(/[^A-Za-z0-9_.-]+/g, '_').replaceAll(/^_+|_+$/g, '').slice(0, 80);
  return cleaned || fallback;
}

export function safeId(value, prefix = 'id') {
  const text = value === null || value === undefined ? '' : String(value);
  if (text.length > 0 && text.length <= 120 && /^[A-Za-z0-9_.:-]+$/.test(text) && !SENSITIVE_KEY.test(text)) return text;
  return `${prefix}_${sha256(text).slice(0, 16)}`;
}

export function opaqueRef(prefix, value) {
  if (prefix === 'shared') return 'shared';
  const text = value === null || value === undefined ? '' : String(value);
  return `${prefix}_${sha256(text).slice(0, 16)}`;
}

/**
 * Recursively strip credentials and credential-bearing URLs before anything
 * is stored as raw provenance or returned by a read API.
 */
export function sanitizeRecord(value, { depth = 0, seen = new WeakSet(), key = '' } = {}) {
  if (value === null || value === undefined) return value ?? null;
  if (depth > 6) return '[depth-limit]';
  if (typeof value === 'string') {
    if (URL_KEY.test(key)) return sanitizeUrlString(value);
    return sanitizeText(value, 2000);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === 'object') {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    if (Array.isArray(value)) {
      const result = value.map((item) => sanitizeRecord(item, { depth: depth + 1, seen, key }));
      seen.delete(value);
      return result;
    }
    const result = {};
    for (const [entryKey, entryValue] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(entryKey)) {
        result[entryKey] = '[redacted]';
        continue;
      }
      const cleaned = sanitizeRecord(entryValue, { depth: depth + 1, seen, key: entryKey });
      if (cleaned !== undefined) result[entryKey] = cleaned;
    }
    seen.delete(value);
    return result;
  }
  return null;
}

export function sanitizeJson(value, maxChars = 32768) {
  let json;
  try {
    json = JSON.stringify(sanitizeRecord(value));
  } catch {
    json = JSON.stringify({ error: 'unserializable' });
  }
  if (!json) json = 'null';
  if (json.length <= maxChars) return { json, hash: sha256(json), truncated: false };
  const preview = json.slice(0, Math.max(0, maxChars - 160));
  const bounded = JSON.stringify({ truncated: true, fullHash: sha256(json), preview: sanitizeText(preview, maxChars) });
  return { json: bounded, hash: sha256(json), truncated: true };
}

export function sanitizeError(error, fallbackCode = 'RESOURCE_ERROR') {
  if (error === null || error === undefined) {
    return { code: fallbackCode, message: 'Resource source failed without an error message.' };
  }
  if (typeof error === 'string') {
    return { code: fallbackCode, message: sanitizeText(error, 500) };
  }
  const code = sanitizeCode(error.code ?? error.name, fallbackCode);
  const message = sanitizeText(error.message ?? String(error), 500) || 'Resource source failed.';
  const output = { code, message };
  if (error.status !== undefined && Number.isFinite(Number(error.status))) output.status = Number(error.status);
  return output;
}
