import fs from 'node:fs';
import path from 'node:path';
import { redact } from './util.mjs';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export function createLogger({ level = 'info', file = null, stderr = true, base = {}, rotateBytes = 8 * 1024 * 1024 } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  let filePath = file;
  if (filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    rotateIfNeeded(filePath, rotateBytes);
  }

  function emit(name, message, meta = {}) {
    if ((LEVELS[name] ?? 100) < threshold) return;
    const record = {
      ts: new Date().toISOString(),
      level: name,
      msg: String(message),
      ...base,
      ...(meta && typeof meta === 'object' ? redact(meta) : {})
    };
    const line = `${JSON.stringify(record)}\n`;
    if (filePath) {
      try {
        fs.appendFileSync(filePath, line, 'utf8');
      } catch {
        // Logging must not take the process down. stderr still gets the record.
      }
    }
    if (stderr) process.stderr.write(line);
  }

  const logger = {
    level,
    file: filePath,
    debug: (message, meta) => emit('debug', message, meta),
    info: (message, meta) => emit('info', message, meta),
    warn: (message, meta) => emit('warn', message, meta),
    error: (message, meta) => emit('error', message, meta),
    child: (extra) => createLogger({ level, file: filePath, stderr, base: { ...base, ...extra }, rotateBytes }),
    close: () => {}
  };
  return logger;
}

function rotateIfNeeded(filePath, maxBytes) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size < maxBytes) return;
    const rotated = `${filePath}.1`;
    if (fs.existsSync(rotated)) fs.rmSync(rotated, { force: true });
    fs.renameSync(filePath, rotated);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

export function createNullLogger() {
  return createLogger({ level: 'silent', stderr: false });
}
