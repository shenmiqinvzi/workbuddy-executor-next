import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function deepClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function sha256File(file) {
  return sha256(fs.readFileSync(file));
}

export function compactTimestamp(now = new Date()) {
  return now.toISOString().replaceAll(/[-:.]/g, '');
}

export function uniqueId(now = new Date(), randomBytes = 5) {
  return `${compactTimestamp(now)}-${crypto.randomBytes(randomBytes).toString('hex')}`;
}

export function readJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`Could not read JSON file ${file}: ${error.message}`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`Invalid JSON in ${file}: ${error.message}`);
  }
}

export function ensureDir(dir, { mode = 0o700 } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode });
  return dir;
}

export function chmodBestEffort(target, mode) {
  try {
    fs.chmodSync(target, mode);
    return true;
  } catch {
    return false;
  }
}

/**
 * Write a complete replacement file via a sibling temporary file. The final
 * rename replaces the destination only after the new contents are durable.
 */
export function atomicWriteFile(file, data, { mode = 0o600 } = {}) {
  const dir = path.dirname(file);
  ensureDir(dir, { mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    chmodBestEffort(tmp, mode);
    fs.renameSync(tmp, file);
    chmodBestEffort(file, mode);
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* preserve original error */ }
    }
    try { fs.rmSync(tmp, { force: true }); } catch { /* preserve original error */ }
    throw error;
  }
  return file;
}

export function filesEqual(a, b) {
  try {
    const read = (value) => (Buffer.isBuffer(value)
      ? value
      : value instanceof Uint8Array
        ? Buffer.from(value)
        : fs.readFileSync(value));
    const left = read(a);
    const right = read(b);
    return left.equals(right);
  } catch {
    return false;
  }
}
