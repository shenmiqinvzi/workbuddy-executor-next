/**
 * Zero-dependency, manifest-based installer for local Skill directories.
 *
 * Public API:
 *   planSkillInstall(options)  read-only plan
 *   installSkills(options)     install/upgrade with full backup
 *   uninstallSkills(options)   hash-verified uninstall (optionally delegates to restore)
 *   restoreSkills(options)     restore the state before a recorded backup
 *   SkillInstallerError        error with stable code/kind
 *
 * Safety model:
 *   - source, target, backup and manifest paths are disjoint (except manifest inside target)
 *   - symlinks / junctions in the source or in touched target paths are rejected
 *   - unmanaged differing files are conflicts; force replaces them only after a full backup
 *   - user-modified managed files are always conflicts (force never overrides them)
 *   - every mutating operation backs up the complete existing target tree first
 *   - mutations use sibling temp files + rename and are rolled back on failure
 *   - manifests and backups are UTF-8 JSON with a canonical SHA-256 checksum
 *   - reports never include absolute paths
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MANIFEST_FILENAME = '.wbx-skill-manifest.json';
export const MANIFEST_KIND = 'wbx-skill-install-manifest';
export const BACKUP_KIND = 'wbx-skill-backup';
export const DEFAULT_SCOPE = 'project';

const SCHEMA_VERSION = 1;
const BACKUP_SCHEMA_VERSION = 1;
const BACKUP_MANIFEST_FILENAME = 'manifest.json';
const BACKUP_FILES_DIRNAME = 'files';
const BACKUP_MANIFEST_BEFORE = 'manifest-before.json';
const BACKUP_MANIFEST_AFTER = 'manifest-after.json';

const HASH_RE = /^[0-9a-f]{64}$/;
const SCOPE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BACKUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/* -------------------------------------------------------------------------- */
/* Errors and small helpers                                                    */
/* -------------------------------------------------------------------------- */

export class SkillInstallerError extends Error {
  constructor(code, message, { kind = 'internal', details, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'SkillInstallerError';
    this.code = code;
    this.kind = kind;
    if (details !== undefined) this.details = details;
  }
}

function usageError(message) {
  return new SkillInstallerError('INVALID_ARGUMENT', message, { kind: 'argument' });
}

function unsafeError(code, message, details) {
  return new SkillInstallerError(code, message, { kind: 'unsafe', details });
}

function conflictError(code, message, details) {
  return new SkillInstallerError(code, message, { kind: 'conflict', details });
}

function ioError(code, message) {
  return new SkillInstallerError(code, message, { kind: 'io' });
}

function invalidManifest(message) {
  return new SkillInstallerError('INVALID_MANIFEST', message, { kind: 'unsafe' });
}

function invalidBackup(message) {
  return new SkillInstallerError('INVALID_BACKUP', message, { kind: 'unsafe' });
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
}

function checksumOfObject(obj) {
  const copy = { ...obj };
  delete copy.checksum;
  return sha256Hex(Buffer.from(canonicalStringify(copy), 'utf8'));
}

function withChecksum(obj) {
  const base = { ...obj };
  delete base.checksum;
  return { ...base, checksum: checksumOfObject(base) };
}

function hasValidChecksum(obj) {
  if (!obj || typeof obj.checksum !== 'string' || !HASH_RE.test(obj.checksum)) return false;
  const a = Buffer.from(obj.checksum, 'utf8');
  const b = Buffer.from(checksumOfObject(obj), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function toDate(value) {
  const d = value === undefined ? new Date() : (value instanceof Date ? new Date(value.getTime()) : new Date(value));
  if (Number.isNaN(d.getTime())) throw usageError('now must be a valid date');
  return d;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function byPath(a, b) {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

function sortedUnique(values) {
  return [...new Set(values)].sort();
}

function relativeKey(rel) {
  return process.platform === 'win32' ? rel.toLowerCase() : rel;
}

function absCompareKey(absPath) {
  const resolved = path.resolve(absPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function comparablePath(absPath) {
  return path.resolve(absPath);
}

function isSameOrInside(parent, child) {
  const rel = path.relative(
    process.platform === 'win32' ? comparablePath(parent).toLowerCase() : comparablePath(parent),
    process.platform === 'win32' ? comparablePath(child).toLowerCase() : comparablePath(child),
  );
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isFilesystemRoot(absPath) {
  const resolved = path.resolve(absPath);
  return path.parse(resolved).root === resolved;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Remove absolute paths from diagnostic messages. */
function sanitizeMessage(text, roots = []) {
  let out = String(text ?? '');
  const variants = [];
  for (const root of roots) {
    if (typeof root !== 'string' || !root) continue;
    const resolved = path.resolve(root);
    variants.push(resolved);
    if (process.platform === 'win32') {
      variants.push(resolved.replaceAll('/', '\\'));
      variants.push(resolved.replaceAll('\\', '/'));
    }
  }
  variants.sort((a, b) => b.length - a.length);
  for (const v of variants) {
    out = out.split(v).join('<path>');
    if (process.platform === 'win32') {
      out = out.replace(new RegExp(escapeRegExp(v), 'gi'), '<path>');
    }
  }
  out = out.replace(/[A-Za-z]:[\\/][^\s"'`<>|]*/g, '<path>');
  out = out.replace(/(^|[\s'"(:=])(\/[^\s"'`<>|]+)/g, '$1<path>');
  return out;
}

function wrapFsError(error, action, roots = [], details = {}) {
  if (error instanceof SkillInstallerError) {
    if (details && Object.keys(details).length > 0) {
      error.details = { ...(error.details || {}), ...details };
    }
    return error;
  }
  const fsCode = error && typeof error.code === 'string' ? error.code : undefined;
  return new SkillInstallerError('IO_ERROR', sanitizeMessage(`${action}${fsCode ? ` (${fsCode})` : ''}`, roots), {
    kind: 'io',
    details: { ...details, ...(fsCode ? { fsCode } : {}) },
    cause: error,
  });
}

function errorSummary(error, roots = []) {
  const code = error && typeof error.code === 'string' ? error.code : 'ERROR';
  return { code, message: sanitizeMessage(error && error.message ? error.message : String(error), roots) };
}

/* -------------------------------------------------------------------------- */
/* Path validation                                                             */
/* -------------------------------------------------------------------------- */

export function validateRelativePath(rel, label = 'path') {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 4096) {
    throw unsafeError('UNSAFE_PATH', `${label} must be a non-empty relative path`);
  }
  if (rel.includes('\0') || rel.includes('\\') || rel.includes(':') || rel.startsWith('/') || path.isAbsolute(rel)) {
    throw unsafeError('UNSAFE_PATH', `${label} contains an absolute or unsupported path`);
  }
  const segments = rel.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw unsafeError('UNSAFE_PATH', `${label} contains an empty, dot, or parent path segment`);
    }
    if (seg.endsWith('.') || seg.endsWith(' ') || WINDOWS_RESERVED_RE.test(seg) || seg.length > 255) {
      throw unsafeError('UNSAFE_PATH', `${label} contains a segment that is unsafe on Windows`);
    }
  }
  return rel;
}

function validateManifestName(name, label, factory = invalidManifest) {
  if (
    typeof name !== 'string'
    || name.length === 0
    || name.length > 512
    || name === '.'
    || name === '..'
    || name.includes('/')
    || name.includes('\\')
    || name.includes('\0')
  ) {
    throw factory(`${label} is not a valid name`);
  }
  return name;
}

function validateScope(scope) {
  if (typeof scope !== 'string' || !SCOPE_RE.test(scope)) {
    throw usageError('scope must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');
  }
  return scope;
}

function resolvePathArg(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw usageError(`${label} must be a non-empty path string`);
  }
  return path.resolve(value);
}

function resolveRelativeInside(rootAbs, rel, label = 'path') {
  validateRelativePath(rel, label);
  return path.join(rootAbs, ...rel.split('/'));
}

function posixDirname(rel) {
  const index = rel.lastIndexOf('/');
  return index === -1 ? '' : rel.slice(0, index);
}

function relativeDepth(rel) {
  return rel.split('/').length;
}

function sortDeepestFirst(paths) {
  return [...paths].sort((a, b) => relativeDepth(b) - relativeDepth(a) || (a < b ? 1 : a > b ? -1 : 0));
}

function toPosixRelative(fromAbs, toAbs) {
  return path.relative(fromAbs, toAbs).split(path.sep).join('/');
}

function canonicalizePotentialPath(absPath) {
  let current = path.resolve(absPath);
  const suffix = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return path.resolve(real, ...suffix);
    } catch (error) {
      if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(absPath);
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function canonicalOrThrow(absPath, roots) {
  try {
    return canonicalizePotentialPath(absPath);
  } catch (error) {
    throw wrapFsError(error, 'Failed to resolve a path', roots);
  }
}

/* -------------------------------------------------------------------------- */
/* Filesystem primitives                                                       */
/* -------------------------------------------------------------------------- */

function lstatMaybe(absPath) {
  try {
    return fs.lstatSync(absPath);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
}

function inspectRootDir(absPath, label) {
  const st = lstatMaybe(absPath);
  if (!st) return { exists: false };
  if (st.isSymbolicLink()) {
    throw unsafeError('SYMLINK_REJECTED', `${label} is a symbolic link or junction`);
  }
  if (!st.isDirectory()) {
    throw unsafeError('UNSAFE_TARGET', `${label} is not a directory`);
  }
  return { exists: true, stat: st };
}

function ensureRootDir(absPath, label, { create = true } = {}) {
  let st;
  try {
    st = lstatMaybe(absPath);
  } catch (error) {
    throw wrapFsError(error, `Failed to inspect ${label}`, [absPath]);
  }
  if (!st) {
    if (!create) throw ioError('DIRECTORY_NOT_FOUND', `${label} does not exist`);
    try {
      fs.mkdirSync(absPath, { recursive: true });
      st = fs.lstatSync(absPath);
    } catch (error) {
      throw wrapFsError(error, `Failed to create ${label}`, [absPath]);
    }
  }
  if (st.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', `${label} is a symbolic link or junction`);
  if (!st.isDirectory()) throw unsafeError('UNSAFE_TARGET', `${label} is not a directory`);
  return st;
}

function readRegularFile(absPath) {
  let before;
  try {
    before = fs.lstatSync(absPath);
  } catch (error) {
    throw wrapFsError(error, 'Failed to inspect a target file', [absPath]);
  }
  if (before.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', 'Refusing to read a symbolic link or junction');
  if (!before.isFile()) throw unsafeError('UNSUPPORTED_ENTRY', 'Expected a regular file');
  let fd;
  try {
    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | noFollow);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) throw unsafeError('UNSUPPORTED_ENTRY', 'Expected a regular file');
    const bytes = fs.readFileSync(fd);
    return {
      bytes,
      size: bytes.length,
      sha256: sha256Hex(bytes),
      mode: fst.mode & 0o777,
    };
  } catch (error) {
    if (error instanceof SkillInstallerError) throw error;
    throw wrapFsError(error, 'Failed to read a target file', [absPath]);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* fd may already be closed */ }
    }
  }
}

function atomicWriteFile(absPath, data, { mode = 0o644 } = {}) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const dir = path.dirname(absPath);
  const base = path.basename(absPath);
  const token = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const tmp = path.join(dir, `.${base}.${token}.tmp`);
  let fd;
  let renamed = false;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    try { fs.chmodSync(tmp, mode); } catch { /* best effort (e.g. Windows) */ }
    fs.renameSync(tmp, absPath);
    renamed = true;
    try { fs.chmodSync(absPath, mode); } catch { /* best effort (e.g. Windows) */ }
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    if (!renamed) {
      try { fs.unlinkSync(tmp); } catch { /* ignore missing temp */ }
    }
    throw wrapFsError(error, 'Failed to write a file atomically', [dir]);
  }
}

/** Create each missing directory below rootAbs, refusing symlink components. Returns created relative paths. */
function ensureDirectoryChain(rootAbs, relDir) {
  const created = [];
  if (!relDir) return created;
  validateRelativePath(relDir, 'directory');
  let currentAbs = rootAbs;
  let currentRel = '';
  for (const seg of relDir.split('/')) {
    currentRel = currentRel ? `${currentRel}/${seg}` : seg;
    currentAbs = path.join(currentAbs, seg);
    let st;
    try {
      st = lstatMaybe(currentAbs);
    } catch (error) {
      throw wrapFsError(error, 'Failed to inspect a target directory', [rootAbs]);
    }
    if (st) {
      if (st.isSymbolicLink()) {
        throw unsafeError('SYMLINK_REJECTED', `Symbolic link or junction in directory path "${currentRel}"`);
      }
      if (!st.isDirectory()) {
        throw unsafeError('UNSAFE_TARGET', `Target path "${currentRel}" is not a directory`);
      }
      continue;
    }
    try {
      fs.mkdirSync(currentAbs);
      const st2 = fs.lstatSync(currentAbs);
      if (st2.isSymbolicLink() || !st2.isDirectory()) {
        throw unsafeError('SYMLINK_REJECTED', `Target directory "${currentRel}" became unsafe`);
      }
      created.push(currentRel);
    } catch (error) {
      if (error instanceof SkillInstallerError) throw error;
      if (error && error.code === 'EEXIST') {
        const st2 = fs.lstatSync(currentAbs);
        if (st2.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', `Symbolic link or junction in directory path "${currentRel}"`);
        if (!st2.isDirectory()) throw unsafeError('UNSAFE_TARGET', `Target path "${currentRel}" is not a directory`);
        continue;
      }
      throw wrapFsError(error, `Failed to create directory "${currentRel}"`, [rootAbs]);
    }
  }
  return created;
}

function rmdirIfEmpty(absPath) {
  const st = lstatMaybe(absPath);
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  try {
    fs.rmdirSync(absPath);
    return true;
  } catch (error) {
    if (error && (error.code === 'ENOTEMPTY' || error.code === 'EEXIST' || error.code === 'ENOENT')) return false;
    throw error;
  }
}

function removeRegularOrMissing(absPath) {
  const st = lstatMaybe(absPath);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new SkillInstallerError('ROLLBACK_CONFLICT', 'Rollback encountered a changed target entry', { kind: 'unsafe' });
  }
  fs.unlinkSync(absPath);
}

/** Remove a tree without ever following symbolic links. Used only on directories created by this module. */
function removeTreeNoFollow(absPath) {
  const st = lstatMaybe(absPath);
  if (!st) return;
  if (st.isSymbolicLink() || st.isFile()) {
    fs.unlinkSync(absPath);
    return;
  }
  if (!st.isDirectory()) {
    throw new SkillInstallerError('ROLLBACK_CONFLICT', 'Unexpected entry type during cleanup', { kind: 'unsafe' });
  }
  for (const name of fs.readdirSync(absPath)) {
    removeTreeNoFollow(path.join(absPath, name));
  }
  fs.rmdirSync(absPath);
}

class UndoStack {
  constructor() {
    this.actions = [];
  }

  push(fn) {
    this.actions.push(fn);
  }

  rollback() {
    const errors = [];
    for (let i = this.actions.length - 1; i >= 0; i -= 1) {
      try {
        this.actions[i]();
      } catch (error) {
        errors.push(error);
      }
    }
    this.actions = [];
    return errors;
  }
}

/* -------------------------------------------------------------------------- */
/* Layout resolution                                                           */
/* -------------------------------------------------------------------------- */

function resolveLayout(options = {}) {
  const {
    requireSource = false,
    sourceDir: sourceInput,
    targetDir: targetInput,
    backupDir: backupInput,
    manifestPath: manifestInput,
  } = options;

  const targetDir = resolvePathArg(targetInput, 'targetDir');
  const backupDir = resolvePathArg(backupInput, 'backupDir');
  let sourceDir = null;
  if (requireSource || (sourceInput !== undefined && sourceInput !== null)) {
    sourceDir = resolvePathArg(sourceInput, 'sourceDir');
  }

  if (isFilesystemRoot(targetDir)) throw unsafeError('UNSAFE_PATH', 'targetDir must not be a filesystem root');
  if (isFilesystemRoot(backupDir)) throw unsafeError('UNSAFE_PATH', 'backupDir must not be a filesystem root');
  if (sourceDir && isFilesystemRoot(sourceDir)) throw unsafeError('UNSAFE_PATH', 'sourceDir must not be a filesystem root');

  inspectRootDir(targetDir, 'target directory');
  inspectRootDir(backupDir, 'backup directory');
  let sourceStat = null;
  if (sourceDir) {
    sourceStat = lstatMaybe(sourceDir);
    if (!sourceStat) throw ioError('SOURCE_NOT_FOUND', 'Source directory does not exist');
    if (sourceStat.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', 'Source directory is a symbolic link or junction');
    if (!sourceStat.isDirectory()) throw unsafeError('UNSAFE_TARGET', 'Source path is not a directory');
  }

  const roots = [sourceDir, targetDir, backupDir].filter(Boolean);
  const canonTarget = canonicalOrThrow(targetDir, roots);
  const canonBackup = canonicalOrThrow(backupDir, roots);
  const canonSource = sourceDir ? canonicalOrThrow(sourceDir, roots) : null;

  if (canonSource) {
    if (isSameOrInside(canonSource, canonTarget) || isSameOrInside(canonTarget, canonSource)) {
      throw unsafeError('PATH_NESTING', 'sourceDir and targetDir must be disjoint and not nested');
    }
    if (isSameOrInside(canonSource, canonBackup) || isSameOrInside(canonBackup, canonSource)) {
      throw unsafeError('PATH_NESTING', 'sourceDir and backupDir must be disjoint and not nested');
    }
  }
  if (isSameOrInside(canonTarget, canonBackup) || isSameOrInside(canonBackup, canonTarget)) {
    throw unsafeError('PATH_NESTING', 'targetDir and backupDir must be disjoint and not nested');
  }

  let manifestPath;
  if (manifestInput !== undefined && manifestInput !== null) {
    manifestPath = resolvePathArg(manifestInput, 'manifestPath');
  } else {
    manifestPath = path.join(targetDir, MANIFEST_FILENAME);
  }

  if (isSameOrInside(manifestPath, targetDir)) {
    throw unsafeError('UNSAFE_PATH', 'manifestPath must not be the target directory or one of its ancestors');
  }
  if (sourceDir && (isSameOrInside(sourceDir, manifestPath) || isSameOrInside(manifestPath, sourceDir))) {
    throw unsafeError('PATH_NESTING', 'manifestPath must be disjoint from sourceDir');
  }
  if (isSameOrInside(backupDir, manifestPath) || isSameOrInside(manifestPath, backupDir)) {
    throw unsafeError('PATH_NESTING', 'manifestPath must be disjoint from backupDir');
  }

  const canonManifest = canonicalOrThrow(manifestPath, [...roots, manifestPath]);
  if (sourceDir && (isSameOrInside(canonSource, canonManifest) || isSameOrInside(canonManifest, canonSource))) {
    throw unsafeError('PATH_NESTING', 'manifestPath must be disjoint from sourceDir');
  }
  if (isSameOrInside(canonBackup, canonManifest) || isSameOrInside(canonManifest, canonBackup)) {
    throw unsafeError('PATH_NESTING', 'manifestPath must be disjoint from backupDir');
  }
  if (isSameOrInside(targetDir, manifestPath) && !isSameOrInside(canonTarget, canonManifest)) {
    throw unsafeError('SYMLINK_REJECTED', 'manifestPath escapes the target directory through a symbolic link');
  }

  const manifestStat = lstatMaybe(manifestPath);
  if (manifestStat) {
    if (manifestStat.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', 'Install manifest is a symbolic link or junction');
    if (manifestStat.isDirectory()) throw invalidManifest('Install manifest path is a directory');
    if (!manifestStat.isFile()) throw invalidManifest('Install manifest path is not a regular file');
  }

  const manifestParent = path.dirname(manifestPath);
  if (manifestParent !== targetDir) {
    let parentStat;
    try {
      parentStat = lstatMaybe(manifestParent);
    } catch (error) {
      throw wrapFsError(error, 'Failed to inspect the manifest parent directory', [manifestPath]);
    }
    if (!parentStat) {
      throw usageError('manifestPath parent directory must already exist (or be the target directory itself)');
    }
    if (parentStat.isSymbolicLink()) {
      throw unsafeError('SYMLINK_REJECTED', 'Install manifest parent directory is a symbolic link or junction');
    }
    if (!parentStat.isDirectory()) {
      throw usageError('manifestPath parent path is not a directory');
    }
  }

  const targetName = path.basename(targetDir);
  const sourceName = sourceDir ? path.basename(sourceDir) : null;
  validateManifestName(targetName, 'targetName', usageError);

  return {
    sourceDir,
    targetDir,
    backupDir,
    manifestPath,
    sourceName,
    targetName,
    skillName: sourceName,
    scope: null,
    targetId: sha256Hex(Buffer.from(
      process.platform === 'win32' ? comparablePath(targetDir).toLowerCase() : comparablePath(targetDir),
      'utf8',
    )),
    canonical: { source: canonSource, target: canonTarget, backup: canonBackup, manifest: canonManifest },
  };
}

/* -------------------------------------------------------------------------- */
/* Tree scanning and indexes                                                   */
/* -------------------------------------------------------------------------- */

function scanTargetTree(rootAbs, { excludeAbs = [], withHashes = true } = {}) {
  const excludeKeys = new Set(excludeAbs.map(absCompareKey));
  const files = [];
  const symlinks = [];
  const directories = [];
  const roots = [rootAbs, ...excludeAbs];
  let rootStat;
  try {
    rootStat = lstatMaybe(rootAbs);
  } catch (error) {
    throw wrapFsError(error, 'Failed to inspect target directory', roots);
  }
  if (!rootStat) return { exists: false, files, symlinks, directories };
  if (rootStat.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', 'Target directory is a symbolic link or junction');
  if (!rootStat.isDirectory()) throw unsafeError('UNSAFE_TARGET', 'Target path is not a directory');

  const walk = (dirAbs, relPrefix) => {
    let names;
    try {
      names = fs.readdirSync(dirAbs).sort();
    } catch (error) {
      throw wrapFsError(error, 'Failed to list target directory', roots);
    }
    for (const name of names) {
      const childAbs = path.join(dirAbs, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      validateRelativePath(rel, 'target entry');
      if (excludeKeys.has(absCompareKey(childAbs))) continue;
      let st;
      try {
        st = fs.lstatSync(childAbs);
      } catch (error) {
        throw wrapFsError(error, 'Failed to inspect target entry', roots);
      }
      if (st.isSymbolicLink()) {
        symlinks.push({ path: rel, type: 'symlink' });
        continue;
      }
      if (st.isDirectory()) {
        directories.push(rel);
        walk(childAbs, rel);
        continue;
      }
      if (st.isFile()) {
        const info = { path: rel, type: 'file', size: st.size, mode: st.mode & 0o777 };
        if (withHashes) {
          const read = readRegularFile(childAbs);
          info.size = read.size;
          info.sha256 = read.sha256;
          info.mode = read.mode;
        }
        files.push(info);
        continue;
      }
      throw unsafeError('UNSUPPORTED_TARGET_ENTRY', `Unsupported target entry type at "${rel}"`, { path: rel });
    }
  };

  walk(rootAbs, '');
  files.sort(byPath);
  symlinks.sort(byPath);
  directories.sort();
  return { exists: true, files, symlinks, directories };
}

function treeFingerprint(tree) {
  return sha256Hex(Buffer.from(canonicalStringify({
    exists: tree.exists,
    files: tree.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256, mode: f.mode })),
    symlinks: tree.symlinks.map((s) => s.path),
    directories: tree.directories,
  }), 'utf8'));
}

function makeTargetIndex(tree) {
  const files = new Map(tree.files.map((entry) => [relativeKey(entry.path), entry]));
  const symlinks = new Set(tree.symlinks.map((entry) => relativeKey(entry.path)));
  const directories = new Set(tree.directories.map((entry) => relativeKey(entry)));

  function stateFor(rel) {
    validateRelativePath(rel, 'target path');
    const parts = rel.split('/');
    let prefix = '';
    for (let i = 0; i < parts.length; i += 1) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      const key = relativeKey(prefix);
      const last = i === parts.length - 1;
      if (symlinks.has(key)) return { kind: last ? 'symlink' : 'parent-symlink', path: prefix };
      if (directories.has(key)) {
        if (last) return { kind: 'directory', path: prefix };
        continue;
      }
      const file = files.get(key);
      if (file) return { kind: last ? 'file' : 'parent-file', path: prefix, file: last ? file : undefined };
      return { kind: 'missing', path: rel };
    }
    return { kind: 'missing', path: rel };
  }

  return { tree, files, symlinks, directories, stateFor };
}

function collectSource(sourceAbs, manifestAbs) {
  const rootStat = lstatMaybe(sourceAbs);
  if (!rootStat) throw ioError('SOURCE_NOT_FOUND', 'Source directory does not exist');
  if (rootStat.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', 'Source directory is a symbolic link or junction');
  if (!rootStat.isDirectory()) throw unsafeError('UNSAFE_TARGET', 'Source path is not a directory');

  const files = [];
  const symlinks = [];
  const directories = [];
  const manifestKey = absCompareKey(manifestAbs);

  const walk = (dirAbs, relPrefix) => {
    let names;
    try {
      names = fs.readdirSync(dirAbs).sort();
    } catch (error) {
      throw wrapFsError(error, 'Failed to list source directory', [sourceAbs, manifestAbs]);
    }
    for (const name of names) {
      const childAbs = path.join(dirAbs, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      validateRelativePath(rel, 'source entry');
      let st;
      try {
        st = fs.lstatSync(childAbs);
      } catch (error) {
        throw wrapFsError(error, 'Failed to inspect source entry', [sourceAbs]);
      }
      if (st.isSymbolicLink()) {
        throw unsafeError('SYMLINK_REJECTED', `Source contains a symbolic link or junction at "${rel}"`, { path: rel });
      }
      if (st.isDirectory()) {
        directories.push(rel);
        walk(childAbs, rel);
        continue;
      }
      if (!st.isFile()) {
        throw unsafeError('UNSUPPORTED_SOURCE_ENTRY', `Unsupported source entry type at "${rel}"`, { path: rel });
      }
      if (absCompareKey(childAbs) === manifestKey) {
        throw unsafeError('UNSAFE_PATH', `Source contains the reserved manifest path at "${rel}"`, { path: rel });
      }
      const read = readRegularFile(childAbs);
      files.push({
        path: rel,
        source: rel,
        target: rel,
        bytes: read.bytes,
        size: read.size,
        sha256: read.sha256,
        mode: read.mode,
      });
    }
  };

  walk(sourceAbs, '');
  files.sort(byPath);
  directories.sort();
  return { files, directories, symlinks };
}

/* -------------------------------------------------------------------------- */
/* Manifest and backup validation                                              */
/* -------------------------------------------------------------------------- */

function parseJsonBuffer(raw, errorFactory) {
  let text;
  try {
    text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  } catch {
    throw errorFactory('Manifest is not valid UTF-8');
  }
  text = stripBom(text);
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw errorFactory('Manifest is not valid JSON');
  }
  if (!isPlainObject(obj)) throw errorFactory('Manifest JSON must be an object');
  return obj;
}

function requireHash(value, label, factory) {
  if (typeof value !== 'string' || !HASH_RE.test(value)) throw factory(`${label} must be a SHA-256 hex digest`);
  return value;
}

function requireSize(value, label, factory) {
  if (!Number.isSafeInteger(value) || value < 0) throw factory(`${label} must be a non-negative integer`);
  return value;
}

function requireMode(value, label, factory) {
  if (!Number.isInteger(value) || value < 0 || value > 0o7777) throw factory(`${label} must be a valid file mode`);
  return value;
}

function requireIsoDate(value, label, factory) {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw factory(`${label} must be an ISO date`);
  return value;
}

function requireBool(value, label, factory) {
  if (typeof value !== 'boolean') throw factory(`${label} must be a boolean`);
  return value;
}

function normalizeManagedFileEntry(entry, label, factory) {
  if (!isPlainObject(entry)) throw factory(`${label} entries must be objects`);
  return {
    source: validateRelativePath(entry.source, `${label} source`),
    target: validateRelativePath(entry.target, `${label} target`),
    sha256: requireHash(entry.sha256, `${label} sha256`, factory),
    size: requireSize(entry.size, `${label} size`, factory),
  };
}

function validateStringArray(value, label, factory) {
  if (!Array.isArray(value)) throw factory(`${label} must be an array`);
  const out = [];
  const seen = new Set();
  for (const item of value) {
    const rel = validateRelativePath(item, `${label} path`);
    const key = relativeKey(rel);
    if (seen.has(key)) throw factory(`${label} contains duplicate path "${rel}"`);
    seen.add(key);
    out.push(rel);
  }
  return out.sort();
}

function parseInstallManifestObject(obj, layout, factory = invalidManifest) {
  if (!isPlainObject(obj)) throw factory('Manifest JSON must be an object');
  if (obj.kind !== MANIFEST_KIND) throw factory('Install manifest has an unexpected kind');
  if (obj.schemaVersion !== SCHEMA_VERSION) throw factory('Install manifest schema version is unsupported');
  if (!hasValidChecksum(obj)) throw factory('Install manifest checksum mismatch');

  const scope = validateScope(obj.scope);
  const skillName = validateManifestName(obj.skillName, 'skillName', factory);
  const sourceName = validateManifestName(obj.sourceName, 'sourceName', factory);
  const targetName = validateManifestName(obj.targetName, 'targetName', factory);
  const targetId = requireHash(obj.targetId, 'targetId', factory);
  if (targetId !== layout.targetId) throw factory('Install manifest belongs to a different target directory');
  const installedAt = requireIsoDate(obj.installedAt, 'installedAt', factory);
  const updatedAt = requireIsoDate(obj.updatedAt, 'updatedAt', factory);
  if (!Array.isArray(obj.files)) throw factory('Install manifest files must be an array');
  if (!Array.isArray(obj.directories)) throw factory('Install manifest directories must be an array');
  if (!Array.isArray(obj.createdDirectories)) throw factory('Install manifest createdDirectories must be an array');

  const files = [];
  const seen = new Set();
  for (const entry of obj.files) {
    const normalized = normalizeManagedFileEntry(entry, 'file', factory);
    const key = relativeKey(normalized.target);
    if (seen.has(key)) throw factory(`Install manifest contains duplicate target "${normalized.target}"`);
    seen.add(key);
    files.push(normalized);
  }
  files.sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
  const directories = validateStringArray(obj.directories, 'directories', factory);
  const createdDirectories = validateStringArray(obj.createdDirectories, 'createdDirectories', factory);

  return {
    kind: obj.kind,
    schemaVersion: obj.schemaVersion,
    scope,
    skillName,
    sourceName,
    targetName,
    targetId,
    installedAt,
    updatedAt,
    files,
    directories,
    createdDirectories,
  };
}

function parseInstallManifestBytes(raw, layout, factory = invalidManifest) {
  const obj = parseJsonBuffer(raw, factory);
  return parseInstallManifestObject(obj, layout, factory);
}

function readInstallManifest(manifestAbs, layout, { required = false } = {}) {
  const st = lstatMaybe(manifestAbs);
  if (!st) {
    if (required) throw ioError('MANIFEST_NOT_FOUND', 'Install manifest was not found');
    return null;
  }
  if (st.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', 'Install manifest is a symbolic link or junction');
  if (!st.isFile()) throw invalidManifest('Install manifest is not a regular file');
  let read;
  try {
    read = readRegularFile(manifestAbs);
  } catch (error) {
    throw wrapFsError(error, 'Failed to read install manifest', [manifestAbs]);
  }
  const manifest = parseInstallManifestObject(parseJsonBuffer(read.bytes, invalidManifest), layout);
  return { raw: read.bytes, sha256: read.sha256, size: read.size, mode: read.mode, manifest };
}

function normalizeBackupManifest(obj, layout, expectedId) {
  if (!isPlainObject(obj)) throw invalidBackup('Backup manifest must be an object');
  if (obj.kind !== BACKUP_KIND) throw invalidBackup('Backup manifest has an unexpected kind');
  if (obj.schemaVersion !== BACKUP_SCHEMA_VERSION) throw invalidBackup('Backup manifest schema version is unsupported');
  if (!hasValidChecksum(obj)) throw invalidBackup('Backup manifest checksum mismatch');
  if (typeof obj.backupId !== 'string' || !BACKUP_ID_RE.test(obj.backupId)) throw invalidBackup('Backup id is invalid');
  if (expectedId !== undefined && obj.backupId !== expectedId) throw invalidBackup('Backup id does not match its directory');
  if (obj.operation !== 'install' && obj.operation !== 'upgrade' && obj.operation !== 'uninstall') {
    throw invalidBackup('Backup operation is unsupported');
  }
  const createdAt = requireIsoDate(obj.createdAt, 'createdAt', invalidBackup);
  const scope = validateScope(obj.scope);
  const skillName = validateManifestName(obj.skillName, 'skillName', invalidBackup);
  const sourceName = validateManifestName(obj.sourceName, 'sourceName', invalidBackup);
  const targetName = validateManifestName(obj.targetName, 'targetName', invalidBackup);
  const targetId = requireHash(obj.targetId, 'targetId', invalidBackup);
  if (targetId !== layout.targetId) throw invalidBackup('Backup belongs to a different target directory');

  const m = obj.manifest;
  if (!isPlainObject(m)) throw invalidBackup('Backup manifest metadata is missing');
  const manifestName = validateManifestName(m.name, 'manifest name', invalidBackup);
  const beforePresent = requireBool(m.beforePresent, 'manifest.beforePresent', invalidBackup);
  const afterPresent = requireBool(m.afterPresent, 'manifest.afterPresent', invalidBackup);
  const manifestInfo = {
    name: manifestName,
    beforePresent,
    beforeSha256: beforePresent ? requireHash(m.beforeSha256, 'manifest.beforeSha256', invalidBackup) : null,
    beforeSize: beforePresent ? requireSize(m.beforeSize, 'manifest.beforeSize', invalidBackup) : null,
    beforeMode: beforePresent ? requireMode(m.beforeMode, 'manifest.beforeMode', invalidBackup) : null,
    afterPresent,
    afterSha256: afterPresent ? requireHash(m.afterSha256, 'manifest.afterSha256', invalidBackup) : null,
    afterSize: afterPresent ? requireSize(m.afterSize, 'manifest.afterSize', invalidBackup) : null,
    afterMode: afterPresent ? requireMode(m.afterMode, 'manifest.afterMode', invalidBackup) : null,
  };

  const before = obj.before;
  if (!isPlainObject(before)) throw invalidBackup('Backup before state is missing');
  const beforeDirectories = validateStringArray(before.directories, 'before.directories', invalidBackup);
  if (!Array.isArray(before.entries)) throw invalidBackup('before.entries must be an array');
  const beforeEntries = [];
  const beforeKeys = new Set();
  for (const entry of before.entries) {
    if (!isPlainObject(entry)) throw invalidBackup('before.entries must contain objects');
    const rel = validateRelativePath(entry.path, 'before entry path');
    const key = relativeKey(rel);
    if (beforeKeys.has(key)) throw invalidBackup(`Duplicate before entry "${rel}"`);
    beforeKeys.add(key);
    if (entry.type === 'file') {
      beforeEntries.push({
        path: rel,
        type: 'file',
        size: requireSize(entry.size, 'before file size', invalidBackup),
        sha256: requireHash(entry.sha256, 'before file sha256', invalidBackup),
        mode: requireMode(entry.mode, 'before file mode', invalidBackup),
      });
    } else if (entry.type === 'symlink') {
      beforeEntries.push({ path: rel, type: 'symlink' });
    } else {
      throw invalidBackup(`Unsupported before entry type for "${rel}"`);
    }
  }
  beforeEntries.sort(byPath);

  const after = obj.after;
  if (!isPlainObject(after)) throw invalidBackup('Backup after state is missing');
  if (!Array.isArray(after.managedFiles)) throw invalidBackup('after.managedFiles must be an array');
  const afterManagedFiles = [];
  const afterKeys = new Set();
  for (const entry of after.managedFiles) {
    const normalized = normalizeManagedFileEntry(entry, 'after.managedFiles', invalidBackup);
    const key = relativeKey(normalized.target);
    if (afterKeys.has(key)) throw invalidBackup(`Duplicate after managed file "${normalized.target}"`);
    afterKeys.add(key);
    afterManagedFiles.push(normalized);
  }
  afterManagedFiles.sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
  const afterDirectories = validateStringArray(after.directories, 'after.directories', invalidBackup);
  const afterCreatedDirectories = validateStringArray(after.createdDirectories, 'after.createdDirectories', invalidBackup);

  const touchedFiles = validateStringArray(obj.touchedFiles, 'touchedFiles', invalidBackup);
  const createdDirectories = validateStringArray(obj.createdDirectories, 'createdDirectories', invalidBackup);
  const removedDirectories = validateStringArray(obj.removedDirectories, 'removedDirectories', invalidBackup);

  const beforeFiles = new Map();
  const beforeSymlinks = new Set();
  for (const entry of beforeEntries) {
    const key = relativeKey(entry.path);
    if (entry.type === 'file') beforeFiles.set(key, entry);
    else beforeSymlinks.add(key);
  }
  const afterByKey = new Map(afterManagedFiles.map((entry) => [relativeKey(entry.target), entry]));

  for (const touched of touchedFiles) {
    const key = relativeKey(touched);
    if (beforeSymlinks.has(key)) throw invalidBackup(`Touched file is a symbolic link in before state: "${touched}"`);
    if (!beforeFiles.has(key) && !afterByKey.has(key)) {
      throw invalidBackup(`Touched file is not accounted for by before/after states: "${touched}"`);
    }
  }
  for (const [key, afterEntry] of afterByKey) {
    if (beforeSymlinks.has(key)) throw invalidBackup(`After state manages a path that was a symbolic link: "${afterEntry.target}"`);
    if (touchedFiles.some((p) => relativeKey(p) === key)) continue;
    const beforeEntry = beforeFiles.get(key);
    if (!beforeEntry || beforeEntry.sha256 !== afterEntry.sha256 || beforeEntry.size !== afterEntry.size) {
      throw invalidBackup(`Managed target "${afterEntry.target}" is neither touched nor identical to its before state`);
    }
  }

  return {
    kind: obj.kind,
    schemaVersion: obj.schemaVersion,
    backupId: obj.backupId,
    createdAt,
    operation: obj.operation,
    scope,
    skillName,
    sourceName,
    targetName,
    targetId,
    manifest: manifestInfo,
    before: { directories: beforeDirectories, entries: beforeEntries },
    after: {
      managedFiles: afterManagedFiles,
      directories: afterDirectories,
      createdDirectories: afterCreatedDirectories,
    },
    touchedFiles,
    createdDirectories,
    removedDirectories,
    checksum: obj.checksum,
  };
}

function readAuxBackupFile(backupDirAbs, filename, expectedSha, expectedSize, label) {
  const abs = path.join(backupDirAbs, filename);
  const st = lstatMaybe(abs);
  if (!st) throw invalidBackup(`${label} is missing from the backup`);
  if (st.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', `Backup ${label} is a symbolic link or junction`);
  if (!st.isFile()) throw invalidBackup(`Backup ${label} is not a regular file`);
  const read = readRegularFile(abs);
  if (read.sha256 !== expectedSha || read.size !== expectedSize) {
    throw invalidBackup(`${label} checksum mismatch`);
  }
  return read.bytes;
}

function readBackupRecord(backupRootAbs, backupId, layout) {
  if (typeof backupId !== 'string' || !BACKUP_ID_RE.test(backupId) || backupId === '.' || backupId === '..') {
    throw invalidBackup('Backup id is invalid');
  }
  const dirAbs = path.join(backupRootAbs, backupId);
  const dirStat = lstatMaybe(dirAbs);
  if (!dirStat) throw ioError('BACKUP_NOT_FOUND', 'Backup was not found');
  if (dirStat.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', 'Backup directory is a symbolic link or junction');
  if (!dirStat.isDirectory()) throw invalidBackup('Backup path is not a directory');

  const manifestAbs = path.join(dirAbs, BACKUP_MANIFEST_FILENAME);
  const mstat = lstatMaybe(manifestAbs);
  if (!mstat) throw invalidBackup('Backup manifest is missing');
  if (mstat.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', 'Backup manifest is a symbolic link or junction');
  if (!mstat.isFile()) throw invalidBackup('Backup manifest is not a regular file');

  const rawManifestRead = readRegularFile(manifestAbs);
  const obj = parseJsonBuffer(rawManifestRead.bytes, invalidBackup);
  const manifest = normalizeBackupManifest(obj, layout, backupId);

  let beforeBytes = null;
  let afterBytes = null;
  const beforeAuxAbs = path.join(dirAbs, BACKUP_MANIFEST_BEFORE);
  const afterAuxAbs = path.join(dirAbs, BACKUP_MANIFEST_AFTER);
  if (manifest.manifest.beforePresent) {
    beforeBytes = readAuxBackupFile(
      dirAbs,
      BACKUP_MANIFEST_BEFORE,
      manifest.manifest.beforeSha256,
      manifest.manifest.beforeSize,
      'before manifest',
    );
    parseInstallManifestBytes(beforeBytes, layout);
  } else if (lstatMaybe(beforeAuxAbs)) {
    throw invalidBackup('Unexpected manifest-before.json in backup');
  }
  if (manifest.manifest.afterPresent) {
    afterBytes = readAuxBackupFile(
      dirAbs,
      BACKUP_MANIFEST_AFTER,
      manifest.manifest.afterSha256,
      manifest.manifest.afterSize,
      'after manifest',
    );
    const afterManifest = parseInstallManifestBytes(afterBytes, layout);
    if (afterManifest.scope !== manifest.scope
      || afterManifest.skillName !== manifest.skillName
      || afterManifest.sourceName !== manifest.sourceName
      || afterManifest.targetName !== manifest.targetName
      || afterManifest.targetId !== manifest.targetId) {
      throw invalidBackup('Backup after manifest metadata does not match the backup record');
    }
    if (canonicalStringify(afterManifest.files) !== canonicalStringify(manifest.after.managedFiles)
      || canonicalStringify(afterManifest.directories) !== canonicalStringify(manifest.after.directories)
      || canonicalStringify(afterManifest.createdDirectories) !== canonicalStringify(manifest.after.createdDirectories)) {
      throw invalidBackup('Backup after manifest does not match the recorded after state');
    }
  } else if (lstatMaybe(afterAuxAbs)) {
    throw invalidBackup('Unexpected manifest-after.json in backup');
  }

  return {
    id: backupId,
    dirAbs,
    manifest,
    rawManifestBytes: rawManifestRead.bytes,
    beforeBytes,
    afterBytes,
  };
}

function listBackupRecords(backupRootAbs, layout) {
  const root = inspectRootDir(backupRootAbs, 'backup directory');
  if (!root.exists) return [];
  let names;
  try {
    names = fs.readdirSync(backupRootAbs).sort();
  } catch (error) {
    throw wrapFsError(error, 'Failed to list backup directory', [backupRootAbs]);
  }
  const records = [];
  for (const name of names) {
    if (!BACKUP_ID_RE.test(name)) continue;
    const dirAbs = path.join(backupRootAbs, name);
    let st;
    try {
      st = lstatMaybe(dirAbs);
    } catch {
      continue;
    }
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    const manifestPath = path.join(dirAbs, BACKUP_MANIFEST_FILENAME);
    if (!lstatMaybe(manifestPath)) continue;
    try {
      records.push(readBackupRecord(backupRootAbs, name, layout));
    } catch {
      // Auto-selection only considers readable, valid backups for this target.
    }
  }
  records.sort((a, b) => {
    const ta = Date.parse(a.manifest.createdAt);
    const tb = Date.parse(b.manifest.createdAt);
    if (ta !== tb) return tb - ta;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
  return records;
}

function readBackupEntryFile(record, entry) {
  const filesRoot = path.join(record.dirAbs, BACKUP_FILES_DIRNAME);
  const rootStat = lstatMaybe(filesRoot);
  if (!rootStat) throw invalidBackup('Backup files directory is missing');
  if (rootStat.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', 'Backup files directory is a symbolic link or junction');
  if (!rootStat.isDirectory()) throw invalidBackup('Backup files path is not a directory');

  const parts = entry.path.split('/');
  let current = filesRoot;
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    current = path.join(current, seg);
    const st = lstatMaybe(current);
    if (!st) throw invalidBackup(`Backup copy for "${entry.path}" is missing`);
    if (st.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', 'Backup contains a symbolic link or junction');
    if (i < parts.length - 1) {
      if (!st.isDirectory()) throw invalidBackup(`Backup path for "${entry.path}" is not a directory`);
    } else if (!st.isFile()) {
      throw invalidBackup(`Backup copy for "${entry.path}" is not a regular file`);
    }
  }
  const read = readRegularFile(current);
  if (read.size !== entry.size || read.sha256 !== entry.sha256) {
    throw invalidBackup(`Backup copy checksum mismatch for "${entry.path}"`);
  }
  return read;
}

/* -------------------------------------------------------------------------- */
/* Backup creation                                                             */
/* -------------------------------------------------------------------------- */

function compactTimestamp(date) {
  return date.toISOString().replace(/[-:.]/g, '');
}

function nextBackupId(backupRootAbs, date) {
  const prefix = compactTimestamp(date);
  let maxSeq = 0;
  let names = [];
  try {
    names = fs.readdirSync(backupRootAbs);
  } catch (error) {
    throw wrapFsError(error, 'Failed to inspect backup directory', [backupRootAbs]);
  }
  for (const name of names) {
    if (!name.startsWith(`${prefix}-`)) continue;
    const m = /^(\d{4,})-[0-9a-f]{8}$/.exec(name.slice(prefix.length + 1));
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
  }
  return `${prefix}-${String(maxSeq + 1).padStart(4, '0')}-${crypto.randomBytes(4).toString('hex')}`;
}

function createBackupDirectory(backupRootAbs, date) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = nextBackupId(backupRootAbs, date);
    const dirAbs = path.join(backupRootAbs, id);
    try {
      fs.mkdirSync(dirAbs, { mode: 0o700 });
      return { id, dirAbs };
    } catch (error) {
      if (error && error.code === 'EEXIST') continue;
      throw wrapFsError(error, 'Failed to create backup directory', [backupRootAbs]);
    }
  }
  throw ioError('IO_ERROR', 'Failed to allocate a unique backup directory');
}

function createBackupRecord(options) {
  const {
    layout,
    nowDate,
    operation,
    scope,
    beforeTree,
    beforeManifest,
    afterManifestBytes,
    afterManagedFiles,
    afterDirectories,
    afterCreatedDirectories,
    touchedFiles,
    createdDirectories,
    removedDirectories,
    skillName: skillNameOverride,
    sourceName: sourceNameOverride,
    targetName: targetNameOverride,
  } = options;
  const roots = [layout.sourceDir, layout.targetDir, layout.backupDir, layout.manifestPath].filter(Boolean);
  try {
    ensureRootDir(layout.backupDir, 'backup directory', { create: true });
  } catch (error) {
    throw wrapFsError(error, 'Failed to prepare backup directory', roots);
  }

  let allocated;
  try {
    allocated = createBackupDirectory(layout.backupDir, nowDate);
  } catch (error) {
    throw wrapFsError(error, 'Failed to create backup directory', roots);
  }
  const { id, dirAbs } = allocated;

  try {
    const filesRoot = path.join(dirAbs, BACKUP_FILES_DIRNAME);
    fs.mkdirSync(filesRoot, { mode: 0o700 });

    for (const entry of beforeTree.files) {
      const srcAbs = resolveRelativeInside(layout.targetDir, entry.path, 'backup source path');
      const read = readRegularFile(srcAbs);
      if (read.sha256 !== entry.sha256 || read.size !== entry.size) {
        throw conflictError('TARGET_CHANGED', 'Target changed while creating the backup');
      }
      const parentRel = posixDirname(entry.path);
      if (parentRel) ensureDirectoryChain(filesRoot, parentRel);
      const destAbs = resolveRelativeInside(filesRoot, entry.path, 'backup destination path');
      atomicWriteFile(destAbs, read.bytes, { mode: 0o600 });
    }

    if (beforeManifest) {
      atomicWriteFile(path.join(dirAbs, BACKUP_MANIFEST_BEFORE), beforeManifest.raw, { mode: 0o600 });
    }
    if (afterManifestBytes) {
      atomicWriteFile(path.join(dirAbs, BACKUP_MANIFEST_AFTER), afterManifestBytes, { mode: 0o600 });
    }

    const beforeEntries = [
      ...beforeTree.files.map((f) => ({
        path: f.path,
        type: 'file',
        size: f.size,
        sha256: f.sha256,
        mode: f.mode === undefined ? 0o644 : f.mode,
      })),
      ...beforeTree.symlinks.map((s) => ({ path: s.path, type: 'symlink' })),
    ].sort(byPath);

    const afterSha = afterManifestBytes ? sha256Hex(afterManifestBytes) : null;
    const core = {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      kind: BACKUP_KIND,
      backupId: id,
      createdAt: nowDate.toISOString(),
      operation,
      scope,
      skillName: skillNameOverride || layout.skillName,
      sourceName: sourceNameOverride || layout.sourceName,
      targetName: targetNameOverride || layout.targetName,
      targetId: layout.targetId,
      manifest: {
        name: path.basename(layout.manifestPath),
        beforePresent: Boolean(beforeManifest),
        beforeSha256: beforeManifest ? beforeManifest.sha256 : null,
        beforeSize: beforeManifest ? beforeManifest.size : null,
        beforeMode: beforeManifest ? beforeManifest.mode : null,
        afterPresent: Boolean(afterManifestBytes),
        afterSha256: afterSha,
        afterSize: afterManifestBytes ? afterManifestBytes.length : null,
        afterMode: afterManifestBytes ? 0o644 : null,
      },
      before: {
        directories: [...beforeTree.directories].sort(),
        entries: beforeEntries,
      },
      after: {
        managedFiles: [...afterManagedFiles].sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0)),
        directories: sortedUnique(afterDirectories),
        createdDirectories: sortedUnique(afterCreatedDirectories),
      },
      touchedFiles: sortedUnique(touchedFiles),
      createdDirectories: sortedUnique(createdDirectories),
      removedDirectories: sortedUnique(removedDirectories),
    };
    const metadata = withChecksum(core);
    const manifestBytes = Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
    const metadataAbs = path.join(dirAbs, BACKUP_MANIFEST_FILENAME);
    atomicWriteFile(metadataAbs, manifestBytes, { mode: 0o600 });
    const readBack = readRegularFile(metadataAbs);
    if (readBack.sha256 !== sha256Hex(manifestBytes)) {
      throw ioError('IO_ERROR', 'Backup manifest verification failed');
    }
    return { id, dirAbs, metadata, manifestBytes };
  } catch (error) {
    let cleanupErrors = [];
    try {
      removeTreeNoFollow(dirAbs);
    } catch (cleanupError) {
      cleanupErrors = [errorSummary(cleanupError, roots)];
    }
    const wrapped = wrapFsError(error, 'Failed to create backup', roots);
    if (cleanupErrors.length > 0) {
      wrapped.details = { ...(wrapped.details || {}), backupCleanupErrors: cleanupErrors };
    }
    throw wrapped;
  }
}

function conflictDetailsFromList(conflicts) {
  return conflicts.map((c) => ({
    path: c.path,
    reason: c.reason,
    kind: c.kind,
    forceResolvable: c.forceResolvable,
    message: c.message,
  }));
}

function throwPlanConflicts(conflicts, conflictCode, unsafeCode, actionLabel) {
  const hasUnsafe = conflicts.some((c) => c.kind === 'unsafe');
  const code = hasUnsafe ? unsafeCode : conflictCode;
  const kind = hasUnsafe ? 'unsafe' : 'conflict';
  throw new SkillInstallerError(code, `${actionLabel} blocked by ${conflicts.length} conflict(s)`, {
    kind,
    details: { conflicts: conflictDetailsFromList(conflicts) },
  });
}

function rollbackAfterFailure({ undo, error, backup, roots, actionLabel }) {
  const rollbackErrors = undo ? undo.rollback() : [];
  const details = { rolledBack: rollbackErrors.length === 0, rollbackErrors: rollbackErrors.map((e) => errorSummary(e, roots)) };
  if (backup) {
    if (rollbackErrors.length === 0) {
      try {
        removeTreeNoFollow(backup.dirAbs);
        details.backupCleaned = true;
      } catch (cleanupError) {
        details.backupCleaned = false;
        details.backupCleanupErrors = [errorSummary(cleanupError, roots)];
      }
    } else {
      details.backupCleaned = false;
      details.backupId = backup.id;
    }
  }
  const wrapped = wrapFsError(error, actionLabel, roots, details);
  if (wrapped.details && wrapped.details.rolledBack === false) {
    wrapped.message = `${wrapped.message}; rollback incomplete`;
  }
  return wrapped;
}

/* -------------------------------------------------------------------------- */
/* Install planning                                                            */
/* -------------------------------------------------------------------------- */

function addConflict(conflicts, seen, { path: rel, reason, kind, forceResolvable, message }) {
  const key = `${relativeKey(rel)}|${reason}`;
  if (seen.has(key)) return;
  seen.add(key);
  conflicts.push({ path: rel, reason, kind, forceResolvable: Boolean(forceResolvable), message });
}

const CONFLICT_MESSAGES = {
  'unmanaged-file': 'Target file differs and is not managed by the manifest; use force to replace it after a full backup.',
  'modified-managed-file': 'Managed target file was modified; refusing to overwrite or remove it.',
  'managed-file-missing': 'Managed target file is missing; refusing to recreate or remove it without manual review.',
  'target-symlink': 'Target entry is a symbolic link or junction.',
  'target-parent-symlink': 'A parent of the target path is a symbolic link or junction.',
  'target-not-file': 'Target path exists but is not a regular file.',
  'target-not-directory': 'Target path exists but is not a directory.',
  'unexpected-file': 'Target path contains an entry that the backed-up operation did not create.',
  'unexpected-manifest': 'A manifest exists where the backup expects none.',
  'manifest-state-changed': 'Current install manifest does not match the backup after-state; refusing to restore.',
  'backup-state-changed': 'Backup after-state does not match the current target.',
};

function makeConflict(reason, forceResolvable = false) {
  const unsafeReasons = new Set([
    'target-symlink',
    'target-parent-symlink',
    'target-not-file',
    'target-not-directory',
  ]);
  return {
    reason,
    kind: unsafeReasons.has(reason) ? 'unsafe' : 'conflict',
    forceResolvable,
    message: CONFLICT_MESSAGES[reason] || reason,
  };
}

function normalizeManagedSort(files) {
  return [...files].sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
}

function compareManifestContent(oldManifest, candidate) {
  if (!oldManifest) return false;
  return canonicalStringify({
    scope: oldManifest.scope,
    skillName: oldManifest.skillName,
    sourceName: oldManifest.sourceName,
    targetName: oldManifest.targetName,
    targetId: oldManifest.targetId,
    files: oldManifest.files,
    directories: oldManifest.directories,
    createdDirectories: oldManifest.createdDirectories,
  }) === canonicalStringify({
    scope: candidate.scope,
    skillName: candidate.skillName,
    sourceName: candidate.sourceName,
    targetName: candidate.targetName,
    targetId: candidate.targetId,
    files: candidate.files,
    directories: candidate.directories,
    createdDirectories: candidate.createdDirectories,
  });
}

function computeInstallPlan(options) {
  const layout = resolveLayout({ ...options, requireSource: true });
  const scope = validateScope(options.scope === undefined || options.scope === null ? DEFAULT_SCOPE : options.scope);
  const force = options.force === true;
  const manifestRel = isSameOrInside(layout.targetDir, layout.manifestPath)
    ? toPosixRelative(layout.targetDir, layout.manifestPath)
    : null;

  const source = collectSource(layout.sourceDir, layout.manifestPath);
  if (manifestRel !== null) {
    validateRelativePath(manifestRel, 'manifest path inside target');
    for (const file of source.files) {
      if (file.path === manifestRel || file.path.startsWith(`${manifestRel}/`) || manifestRel.startsWith(`${file.path}/`)) {
        throw unsafeError('UNSAFE_PATH', 'manifestPath collides with a copied skill file');
      }
    }
    for (const dir of source.directories) {
      if (dir === manifestRel || dir.startsWith(`${manifestRel}/`)) {
        throw unsafeError('UNSAFE_PATH', 'manifestPath collides with a copied skill directory');
      }
    }
  }

  const oldRecord = readInstallManifest(layout.manifestPath, layout, { required: false });
  const oldManifest = oldRecord ? oldRecord.manifest : null;
  const targetTree = scanTargetTree(layout.targetDir, { excludeAbs: [layout.manifestPath], withHashes: true });
  const index = makeTargetIndex(targetTree);
  const oldManaged = new Map((oldManifest ? oldManifest.files : []).map((entry) => [relativeKey(entry.target), entry]));
  const sourceKeys = new Set(source.files.map((file) => relativeKey(file.path)));

  const conflicts = [];
  const conflictSeen = new Set();
  const items = [];
  const dirsToCreate = new Set();
  const desiredManaged = [];

  // Directories required by the source tree.
  for (const dirRel of source.directories) {
    const state = index.stateFor(dirRel);
    let reason = null;
    let conflictPath = dirRel;
    if (state.kind === 'missing') {
      dirsToCreate.add(dirRel);
    } else if (state.kind === 'directory') {
      // already exists, nothing to do
    } else if (state.kind === 'symlink') {
      reason = 'target-symlink';
      conflictPath = state.path;
    } else if (state.kind === 'parent-symlink') {
      reason = 'target-parent-symlink';
      conflictPath = state.path;
    } else {
      reason = 'target-not-directory';
      conflictPath = state.path;
    }
    if (reason) {
      const info = makeConflict(reason);
      addConflict(conflicts, conflictSeen, { path: conflictPath, ...info });
      items.push({
        path: dirRel,
        source: null,
        target: dirRel,
        kind: 'directory',
        action: 'conflict',
        blockingPath: conflictPath,
        managedBefore: false,
        managedAfter: false,
        requiresBackup: false,
        reason,
      });
    }
  }

  const sourceItems = [];
  for (const file of source.files) {
    const key = relativeKey(file.path);
    const oldEntry = oldManaged.get(key) || null;
    const state = index.stateFor(file.path);
    const item = {
      path: file.path,
      source: file.source,
      target: file.target,
      kind: 'file',
      action: null,
      sha256: file.sha256,
      size: file.size,
      sourceBytes: file.bytes,
      sourceMode: file.mode,
      managedBefore: Boolean(oldEntry),
      managedAfter: false,
      requiresBackup: false,
      oldEntry,
      existingSha256: null,
      existingSize: null,
      existingMode: null,
      reason: null,
      blockingPath: null,
    };

    const markConflict = (reason, forceResolvable = false, blockingPath = file.path, extra = {}) => {
      item.action = 'conflict';
      item.reason = reason;
      item.blockingPath = blockingPath;
      Object.assign(item, extra);
      const info = makeConflict(reason, forceResolvable);
      addConflict(conflicts, conflictSeen, { path: blockingPath, ...info });
    };

    if (state.kind === 'missing') {
      if (oldEntry) {
        markConflict('managed-file-missing');
      } else {
        item.action = 'create';
        item.managedAfter = true;
      }
    } else if (state.kind === 'file') {
      item.existingSha256 = state.file.sha256;
      item.existingSize = state.file.size;
      item.existingMode = state.file.mode;
      if (oldEntry) {
        if (state.file.sha256 === oldEntry.sha256 && state.file.size === oldEntry.size) {
          if (state.file.sha256 === file.sha256 && state.file.size === file.size) {
            item.action = 'identical';
            item.managedAfter = true;
          } else {
            item.action = 'update';
            item.managedAfter = true;
            item.requiresBackup = true;
          }
        } else {
          markConflict('modified-managed-file');
        }
      } else if (state.file.sha256 === file.sha256 && state.file.size === file.size) {
        item.action = 'identical-unmanaged';
        item.managedAfter = false;
      } else if (force) {
        item.action = 'replace-unmanaged';
        item.managedAfter = true;
        item.requiresBackup = true;
      } else {
        markConflict('unmanaged-file', true);
      }
    } else if (state.kind === 'symlink') {
      markConflict('target-symlink', false, state.path, { existingSha256: null });
    } else if (state.kind === 'parent-symlink') {
      markConflict('target-parent-symlink', false, state.path);
    } else if (state.kind === 'directory') {
      markConflict('target-not-file', false, state.path);
    } else if (state.kind === 'parent-file') {
      markConflict('target-not-directory', false, state.path);
    } else {
      markConflict('target-not-file', false, state.path);
    }

    sourceItems.push(item);
    items.push(item);
    if (item.action === 'create' || item.action === 'update' || item.action === 'replace-unmanaged' || item.action === 'identical') {
      desiredManaged.push({
        source: file.source,
        target: file.target,
        sha256: file.sha256,
        size: file.size,
      });
    } else if (item.action === 'conflict' && oldEntry) {
      desiredManaged.push({
        source: oldEntry.source,
        target: oldEntry.target,
        sha256: oldEntry.sha256,
        size: oldEntry.size,
      });
    }
  }

  // Stale managed files (present in old manifest, absent from new source).
  for (const oldEntry of oldManifest ? oldManifest.files : []) {
    if (sourceKeys.has(relativeKey(oldEntry.target))) continue;
    const state = index.stateFor(oldEntry.target);
    const item = {
      path: oldEntry.target,
      source: null,
      target: oldEntry.target,
      kind: 'file',
      action: null,
      sha256: oldEntry.sha256,
      size: oldEntry.size,
      managedBefore: true,
      managedAfter: false,
      requiresBackup: false,
      oldEntry,
      existingSha256: null,
      existingSize: null,
      existingMode: null,
      reason: null,
      blockingPath: null,
    };
    const markStaleConflict = (reason, blockingPath) => {
      item.action = 'conflict';
      item.reason = reason;
      item.blockingPath = blockingPath;
      const info = makeConflict(reason);
      addConflict(conflicts, conflictSeen, { path: blockingPath, ...info });
    };
    if (state.kind === 'missing') {
      item.action = 'already-absent';
    } else if (state.kind === 'file') {
      item.existingSha256 = state.file.sha256;
      item.existingSize = state.file.size;
      item.existingMode = state.file.mode;
      if (state.file.sha256 === oldEntry.sha256 && state.file.size === oldEntry.size) {
        item.action = 'remove';
        item.requiresBackup = true;
      } else {
        markStaleConflict('modified-managed-file', state.path);
      }
    } else if (state.kind === 'symlink') {
      markStaleConflict('target-symlink', state.path);
    } else if (state.kind === 'parent-symlink') {
      markStaleConflict('target-parent-symlink', state.path);
    } else {
      markStaleConflict('target-not-file', state.path);
    }
    items.push(item);
  }

  desiredManaged.sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
  const desiredDirs = [...source.directories].sort();
  const existingDirKeys = new Set(targetTree.directories.map(relativeKey));
  const createdAfterSet = new Set();
  for (const dir of oldManifest ? oldManifest.createdDirectories : []) {
    if (existingDirKeys.has(relativeKey(dir))) createdAfterSet.add(dir);
  }
  for (const dir of dirsToCreate) createdAfterSet.add(dir);
  const createdAfter = sortedUnique([...createdAfterSet]);

  const fileChangeActions = new Set(['create', 'update', 'replace-unmanaged', 'remove']);
  const hasFileChanges = sourceItems.some((it) => fileChangeActions.has(it.action))
    || items.some((it) => it.kind === 'file' && it.source === null && fileChangeActions.has(it.action));

  const candidateComparable = {
    scope,
    skillName: layout.skillName,
    sourceName: layout.sourceName,
    targetName: layout.targetName,
    targetId: layout.targetId,
    files: desiredManaged,
    directories: desiredDirs,
    createdDirectories: createdAfter,
  };
  let manifestAction;
  let manifestNeedsWrite;
  if (!oldManifest) {
    manifestAction = 'create';
    manifestNeedsWrite = true;
  } else if (!hasFileChanges && compareManifestContent(oldManifest, candidateComparable)) {
    manifestAction = 'unchanged';
    manifestNeedsWrite = false;
  } else {
    manifestAction = 'update';
    manifestNeedsWrite = true;
  }

  const toCreate = [];
  const toUpdate = [];
  const replaceUnmanaged = [];
  const toRemove = [];
  const identical = [];
  const identicalManaged = [];
  const identicalUnmanaged = [];
  const needBackup = [];
  const touchedFiles = [];

  for (const item of items) {
    if (item.kind !== 'file') continue;
    switch (item.action) {
      case 'create':
        toCreate.push(item.path);
        touchedFiles.push(item.path);
        break;
      case 'update':
        toUpdate.push(item.path);
        needBackup.push(item.path);
        touchedFiles.push(item.path);
        break;
      case 'replace-unmanaged':
        replaceUnmanaged.push(item.path);
        needBackup.push(item.path);
        touchedFiles.push(item.path);
        break;
      case 'remove':
        toRemove.push(item.path);
        needBackup.push(item.path);
        touchedFiles.push(item.path);
        break;
      case 'identical':
        identical.push(item.path);
        identicalManaged.push(item.path);
        break;
      case 'identical-unmanaged':
        identical.push(item.path);
        identicalUnmanaged.push(item.path);
        break;
      default:
        break;
    }
  }

  const sortPaths = (arr) => {
    arr.sort((a, b) => {
      const ka = relativeKey(a);
      const kb = relativeKey(b);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  };
  for (const arr of [toCreate, toUpdate, replaceUnmanaged, toRemove, identical, identicalManaged, identicalUnmanaged, needBackup, touchedFiles]) {
    sortPaths(arr);
  }

  const sortedConflicts = [...conflicts].sort((a, b) => {
    const pa = relativeKey(a.path);
    const pb = relativeKey(b.path);
    return pa < pb ? -1 : pa > pb ? 1 : (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0);
  });
  const sortedItems = items.map((item) => ({
    path: item.path,
    source: item.source,
    target: item.target,
    kind: item.kind,
    action: item.action,
    ...(item.blockingPath && item.blockingPath !== item.path ? { blockingPath: item.blockingPath } : {}),
    ...(item.kind === 'file' ? {
      sha256: item.sha256,
      size: item.size,
      managedBefore: item.managedBefore,
      managedAfter: item.managedAfter,
      requiresBackup: item.requiresBackup,
      ...(item.reason ? { reason: item.reason } : {}),
    } : {
      managedBefore: false,
      managedAfter: false,
      requiresBackup: false,
      ...(item.reason ? { reason: item.reason } : {}),
    }),
  })).sort((a, b) => {
    const pa = relativeKey(a.path);
    const pb = relativeKey(b.path);
    if (pa !== pb) return pa < pb ? -1 : 1;
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    return a.action < b.action ? -1 : a.action > b.action ? 1 : 0;
  });

  const changed = hasFileChanges || manifestNeedsWrite;
  const snapshot = {
    files: targetTree.files.map((f) => f.path),
    symlinks: targetTree.symlinks.map((s) => s.path),
    manifest: Boolean(oldRecord),
  };
  const ok = sortedConflicts.length === 0;
  const report = {
    ok,
    status: !ok ? 'conflict' : changed ? 'planned' : 'unchanged',
    readOnly: true,
    dryRun: true,
    changed,
    scope,
    skillName: layout.skillName,
    sourceName: layout.sourceName,
    targetName: layout.targetName,
    targetId: layout.targetId,
    manifest: {
      name: path.basename(layout.manifestPath),
      action: manifestAction,
      changed: manifestNeedsWrite,
      backupRequired: Boolean(oldRecord && manifestNeedsWrite),
      files: desiredManaged.length,
    },
    items: sortedItems,
    toCreate,
    toUpdate,
    replaceUnmanaged,
    toRemove,
    identical,
    identicalManaged,
    identicalUnmanaged,
    needBackup,
    conflicts: conflictDetailsFromList(sortedConflicts),
    directories: {
      create: [...dirsToCreate].sort(),
      prune: [],
    },
    backup: {
      required: ok && changed,
      snapshot,
    },
    summary: {
      create: toCreate.length,
      update: toUpdate.length,
      replaceUnmanaged: replaceUnmanaged.length,
      remove: toRemove.length,
      identical: identical.length,
      identicalUnmanaged: identicalUnmanaged.length,
      conflicts: sortedConflicts.length,
      totalSourceFiles: source.files.length,
      manifest: manifestAction,
      backupFiles: snapshot.files.length,
    },
  };

  return {
    report,
    internal: {
      layout,
      scope,
      force,
      source,
      oldRecord,
      oldManifest,
      targetTree,
      index,
      items,
      conflicts: sortedConflicts,
      desiredManaged,
      desiredDirs,
      createdAfter,
      dirsToCreate: [...dirsToCreate].sort(),
      touchedFiles: sortedUnique(touchedFiles),
      needBackup: sortedUnique(needBackup),
      manifestAction,
      manifestNeedsWrite,
      changed,
      hasFileChanges,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Public: plan / install                                                      */
/* -------------------------------------------------------------------------- */

export function planSkillInstall(options = {}) {
  return computeInstallPlan(options).report;
}

function buildInstallResult({ report, layout, oldRecord, oldManifest, newManifestBytes, newManifest, backup, nowIso }) {
  const manifestSha = sha256Hex(newManifestBytes);
  const files = {
    created: [...report.toCreate],
    updated: [...report.toUpdate],
    replaced: [...report.replaceUnmanaged],
    removed: [...report.toRemove],
    identical: [...report.identical],
    identicalUnmanaged: [...report.identicalUnmanaged],
  };
  const backupInfo = backup ? {
    id: backup.id,
    manifest: BACKUP_MANIFEST_FILENAME,
    operation: backup.metadata.operation,
    createdAt: backup.metadata.createdAt,
    files: backup.metadata.before.entries.filter((e) => e.type === 'file').length,
  } : null;
  return {
    ok: true,
    status: oldManifest ? 'upgraded' : 'installed',
    changed: true,
    dryRun: false,
    operation: oldManifest ? 'upgrade' : 'install',
    scope: report.scope,
    skillName: layout.skillName,
    sourceName: layout.sourceName,
    targetName: layout.targetName,
    targetId: layout.targetId,
    manifest: {
      name: path.basename(layout.manifestPath),
      action: oldManifest ? 'updated' : 'created',
      sha256: manifestSha,
      installedAt: newManifest.installedAt,
      updatedAt: newManifest.updatedAt,
      files: newManifest.files.length,
      directories: newManifest.directories.length,
    },
    files,
    toCreate: [...report.toCreate],
    toUpdate: [...report.toUpdate],
    replaceUnmanaged: [...report.replaceUnmanaged],
    toRemove: [...report.toRemove],
    identical: [...report.identical],
    identicalUnmanaged: [...report.identicalUnmanaged],
    conflicts: [],
    backup: backupInfo,
    summary: {
      create: report.toCreate.length,
      update: report.toUpdate.length,
      replaceUnmanaged: report.replaceUnmanaged.length,
      remove: report.toRemove.length,
      identical: report.identical.length,
      identicalUnmanaged: report.identicalUnmanaged.length,
      conflicts: 0,
      manifest: oldManifest ? 'updated' : 'created',
      backupFiles: backupInfo ? backupInfo.files : 0,
      updatedAt: nowIso,
    },
  };
}

export function installSkills(options = {}) {
  const dryRun = options.dryRun === true;
  const { report, internal } = computeInstallPlan(options);
  if (dryRun) return report;
  if (internal.conflicts.length > 0) {
    throwPlanConflicts(internal.conflicts, 'INSTALL_CONFLICT', 'UNSAFE_TARGET', 'Install');
  }
  const { layout, oldRecord, oldManifest, targetTree } = internal;

  if (!internal.changed) {
    return {
      ok: true,
      status: 'unchanged',
      changed: false,
      dryRun: false,
      operation: null,
      scope: report.scope,
      skillName: layout.skillName,
      sourceName: layout.sourceName,
      targetName: layout.targetName,
      targetId: layout.targetId,
      manifest: {
        name: path.basename(layout.manifestPath),
        action: 'unchanged',
        sha256: oldRecord ? oldRecord.sha256 : null,
        installedAt: oldManifest ? oldManifest.installedAt : null,
        updatedAt: oldManifest ? oldManifest.updatedAt : null,
        files: oldManifest ? oldManifest.files.length : 0,
        directories: oldManifest ? oldManifest.directories.length : 0,
      },
      files: {
        created: [],
        updated: [],
        replaced: [],
        removed: [],
        identical: [...report.identical],
        identicalUnmanaged: [...report.identicalUnmanaged],
      },
      toCreate: [],
      toUpdate: [],
      replaceUnmanaged: [],
      toRemove: [],
      identical: [...report.identical],
      identicalUnmanaged: [...report.identicalUnmanaged],
      conflicts: [],
      backup: null,
      summary: { ...report.summary, conflicts: 0 },
    };
  }

  const nowDate = toDate(options.now);
  const nowIso = nowDate.toISOString();
  const newManifest = withChecksum({
    schemaVersion: SCHEMA_VERSION,
    kind: MANIFEST_KIND,
    scope: internal.scope,
    skillName: layout.skillName,
    sourceName: layout.sourceName,
    targetName: layout.targetName,
    targetId: layout.targetId,
    installedAt: oldManifest ? oldManifest.installedAt : nowIso,
    updatedAt: nowIso,
    files: internal.desiredManaged,
    directories: internal.desiredDirs,
    createdDirectories: internal.createdAfter,
  });
  const newManifestBytes = Buffer.from(`${JSON.stringify(newManifest, null, 2)}\n`, 'utf8');
  const roots = [layout.sourceDir, layout.targetDir, layout.backupDir, layout.manifestPath].filter(Boolean);

  // Re-scan the target and manifest to ensure the plan still holds before writing backups.
  let liveTree;
  let liveManifest;
  try {
    liveTree = scanTargetTree(layout.targetDir, { excludeAbs: [layout.manifestPath], withHashes: true });
    liveManifest = readInstallManifest(layout.manifestPath, layout, { required: false });
  } catch (error) {
    throw wrapFsError(error, 'Failed to verify target state before install', roots);
  }
  if (treeFingerprint(liveTree) !== treeFingerprint(targetTree)
    || ((liveManifest ? liveManifest.sha256 : null) !== (oldRecord ? oldRecord.sha256 : null))) {
    throw conflictError('TARGET_CHANGED', 'Target or manifest changed after planning; refusing to install');
  }

  let backup;
  try {
    backup = createBackupRecord({
      layout,
      nowDate,
      operation: oldManifest ? 'upgrade' : 'install',
      scope: internal.scope,
      beforeTree: liveTree,
      beforeManifest: oldRecord,
      afterManifestBytes: newManifestBytes,
      afterManagedFiles: internal.desiredManaged,
      afterDirectories: internal.desiredDirs,
      afterCreatedDirectories: internal.createdAfter,
      touchedFiles: internal.touchedFiles,
      createdDirectories: internal.dirsToCreate,
      removedDirectories: [],
    });
  } catch (error) {
    throw wrapFsError(error, 'Failed to create pre-install backup', roots);
  }

  const undo = new UndoStack();
  try {
    let rootSt = lstatMaybe(layout.targetDir);
    if (!rootSt) {
      ensureRootDir(layout.targetDir, 'target directory', { create: true });
      undo.push(() => { rmdirIfEmpty(layout.targetDir); });
    } else {
      if (rootSt.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', 'Target directory is a symbolic link or junction');
      if (!rootSt.isDirectory()) throw unsafeError('UNSAFE_TARGET', 'Target path is not a directory');
    }

    const dirsToCreateSorted = [...internal.dirsToCreate].sort((a, b) => {
      const depth = a.split('/').length - b.split('/').length;
      if (depth !== 0) return depth;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    for (const dirRel of dirsToCreateSorted) {
      const createdDirs = ensureDirectoryChain(layout.targetDir, dirRel);
      for (const createdRel of createdDirs) {
        const createdAbs = resolveRelativeInside(layout.targetDir, createdRel);
        undo.push(() => { rmdirIfEmpty(createdAbs); });
      }
    }

    const sourceItems = internal.items
      .filter((item) => item.kind === 'file' && item.source !== null)
      .sort((a, b) => (relativeKey(a.path) < relativeKey(b.path) ? -1 : relativeKey(a.path) > relativeKey(b.path) ? 1 : 0));

    for (const item of sourceItems) {
      if (item.action !== 'create' && item.action !== 'update' && item.action !== 'replace-unmanaged') continue;
      const parentRel = posixDirname(item.path);
      if (parentRel) {
        const createdDirs = ensureDirectoryChain(layout.targetDir, parentRel);
        for (const createdRel of createdDirs) {
          const createdAbs = resolveRelativeInside(layout.targetDir, createdRel);
          undo.push(() => { rmdirIfEmpty(createdAbs); });
        }
      }
      const abs = resolveRelativeInside(layout.targetDir, item.path);
      const current = lstatMaybe(abs);
      if (item.action === 'create') {
        if (current) throw conflictError('TARGET_CHANGED', `Target file "${item.path}" appeared after planning`);
        atomicWriteFile(abs, item.sourceBytes, { mode: item.sourceMode });
        undo.push(() => removeRegularOrMissing(abs));
      } else {
        if (!current || current.isSymbolicLink() || !current.isFile()) {
          throw conflictError('TARGET_CHANGED', `Target file "${item.path}" changed after planning`);
        }
        const prev = readRegularFile(abs);
        if (prev.sha256 !== item.existingSha256 || prev.size !== item.existingSize) {
          throw conflictError('TARGET_CHANGED', `Target file "${item.path}" changed after planning`);
        }
        atomicWriteFile(abs, item.sourceBytes, { mode: item.sourceMode });
        undo.push(() => atomicWriteFile(abs, prev.bytes, { mode: prev.mode }));
      }
    }

    const staleItems = internal.items
      .filter((item) => item.kind === 'file' && item.source === null && item.action === 'remove')
      .sort((a, b) => (relativeKey(a.path) < relativeKey(b.path) ? -1 : relativeKey(a.path) > relativeKey(b.path) ? 1 : 0));

    for (const item of staleItems) {
      const abs = resolveRelativeInside(layout.targetDir, item.path);
      const st = lstatMaybe(abs);
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        throw conflictError('TARGET_CHANGED', `Managed target file "${item.path}" changed after planning`);
      }
      const prev = readRegularFile(abs);
      if (prev.sha256 !== item.sha256 || prev.size !== item.size) {
        throw conflictError('TARGET_CHANGED', `Managed target file "${item.path}" changed after planning`);
      }
      fs.unlinkSync(abs);
      undo.push(() => atomicWriteFile(abs, prev.bytes, { mode: prev.mode }));
    }

    // Write the manifest last. Make sure its parent directory still exists and is safe.
    const manifestParent = path.dirname(layout.manifestPath);
    if (manifestParent !== layout.targetDir) {
      const pst = lstatMaybe(manifestParent);
      if (!pst) throw conflictError('TARGET_CHANGED', 'Manifest parent directory disappeared');
      if (pst.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', 'Manifest parent directory is a symbolic link or junction');
      if (!pst.isDirectory()) throw unsafeError('UNSAFE_TARGET', 'Manifest parent path is not a directory');
    }
    atomicWriteFile(layout.manifestPath, newManifestBytes, { mode: 0o644 });
    if (oldRecord) {
      undo.push(() => atomicWriteFile(layout.manifestPath, oldRecord.raw, { mode: oldRecord.mode }));
    } else {
      undo.push(() => removeRegularOrMissing(layout.manifestPath));
    }
  } catch (error) {
    throw rollbackAfterFailure({ undo, error, backup, roots, actionLabel: 'Install failed' });
  }

  return buildInstallResult({
    report,
    layout,
    oldRecord,
    oldManifest,
    newManifestBytes,
    newManifest,
    backup,
    nowIso,
  });
}

/* -------------------------------------------------------------------------- */
/* Uninstall planning and execution                                            */
/* -------------------------------------------------------------------------- */

function computeUninstallPlan(options) {
  const layout = resolveLayout({ targetDir: options.targetDir, backupDir: options.backupDir, manifestPath: options.manifestPath });
  const oldRecord = readInstallManifest(layout.manifestPath, layout, { required: true });
  const oldManifest = oldRecord.manifest;
  const targetTree = scanTargetTree(layout.targetDir, { excludeAbs: [layout.manifestPath], withHashes: true });
  const index = makeTargetIndex(targetTree);

  const conflicts = [];
  const conflictSeen = new Set();
  const items = [];
  const toDelete = [];
  const missing = [];
  const deleteKeys = new Set();
  const deleteEntries = new Map();

  for (const entry of oldManifest.files) {
    const state = index.stateFor(entry.target);
    const item = {
      path: entry.target,
      source: null,
      target: entry.target,
      kind: 'file',
      action: null,
      sha256: entry.sha256,
      size: entry.size,
      reason: null,
      blockingPath: null,
    };
    const markConflict = (reason, blockingPath = entry.target) => {
      item.action = 'conflict';
      item.reason = reason;
      item.blockingPath = blockingPath;
      const info = makeConflict(reason);
      addConflict(conflicts, conflictSeen, { path: blockingPath, ...info });
    };
    if (state.kind === 'missing') {
      item.action = 'missing';
      missing.push(entry.target);
    } else if (state.kind === 'file') {
      if (state.file.sha256 === entry.sha256 && state.file.size === entry.size) {
        item.action = 'delete';
        toDelete.push(entry.target);
        deleteKeys.add(relativeKey(entry.target));
        deleteEntries.set(relativeKey(entry.target), entry);
      } else {
        markConflict('modified-managed-file');
      }
    } else if (state.kind === 'symlink') {
      markConflict('target-symlink', state.path);
    } else if (state.kind === 'parent-symlink') {
      markConflict('target-parent-symlink', state.path);
    } else if (state.kind === 'directory') {
      markConflict('target-not-file', state.path);
    } else if (state.kind === 'parent-file') {
      markConflict('target-not-directory', state.path);
    } else {
      markConflict('target-not-file', state.path);
    }
    items.push(item);
  }

  // Compute which installer-created directories become empty after planned deletions.
  const dirsAvailable = new Set(targetTree.directories.map(relativeKey));
  const candidateSet = new Set(
    oldManifest.createdDirectories
      .filter((dir) => dirsAvailable.has(relativeKey(dir)))
      .map(relativeKey),
  );
  const remaining = new Set();
  for (const file of targetTree.files) {
    if (!deleteKeys.has(relativeKey(file.path))) remaining.add(relativeKey(file.path));
  }
  for (const symlink of targetTree.symlinks) remaining.add(relativeKey(symlink.path));
  for (const dir of targetTree.directories) {
    const key = relativeKey(dir);
    if (!candidateSet.has(key)) remaining.add(key);
  }
  const removedDirs = [];
  for (const dir of sortDeepestFirst([...candidateSet].map((key) => {
    const original = targetTree.directories.find((d) => relativeKey(d) === key);
    return original;
  }))) {
    const key = relativeKey(dir);
    const prefix = `${key}/`;
    let blocked = false;
    for (const rem of remaining) {
      if (rem.startsWith(prefix)) { blocked = true; break; }
    }
    if (blocked) {
      remaining.add(key);
    } else {
      removedDirs.push(dir);
    }
  }
  removedDirs.sort();
  const removedSet = new Set(removedDirs.map(relativeKey));
  const preserveDirs = oldManifest.createdDirectories
    .filter((dir) => dirsAvailable.has(relativeKey(dir)) && !removedSet.has(relativeKey(dir)))
    .sort();

  const sortedConflicts = [...conflicts].sort((a, b) => {
    const pa = relativeKey(a.path);
    const pb = relativeKey(b.path);
    return pa < pb ? -1 : pa > pb ? 1 : (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0);
  });
  const snapshot = {
    files: targetTree.files.map((f) => f.path),
    symlinks: targetTree.symlinks.map((s) => s.path),
    manifest: true,
  };
  const ok = sortedConflicts.length === 0;
  const report = {
    ok,
    status: ok ? 'planned' : 'conflict',
    readOnly: true,
    dryRun: true,
    changed: true,
    scope: oldManifest.scope,
    skillName: oldManifest.skillName,
    sourceName: oldManifest.sourceName,
    targetName: oldManifest.targetName,
    targetId: oldManifest.targetId,
    manifest: {
      name: path.basename(layout.manifestPath),
      action: 'remove',
      sha256: oldRecord.sha256,
      files: oldManifest.files.length,
    },
    items: items.sort((a, b) => (relativeKey(a.path) < relativeKey(b.path) ? -1 : relativeKey(a.path) > relativeKey(b.path) ? 1 : 0)),
    toDelete,
    missing,
    needBackup: [...toDelete],
    conflicts: conflictDetailsFromList(sortedConflicts),
    directories: { remove: removedDirs, preserve: preserveDirs },
    backup: {
      required: ok,
      operation: 'uninstall',
      snapshot,
    },
    summary: {
      delete: toDelete.length,
      missing: missing.length,
      directoriesRemove: removedDirs.length,
      conflicts: sortedConflicts.length,
      manifest: 'remove',
      backupFiles: snapshot.files.length,
    },
  };

  return {
    report,
    internal: {
      layout,
      oldRecord,
      oldManifest,
      targetTree,
      conflicts: sortedConflicts,
      toDelete: [...toDelete],
      missing: [...missing],
      deleteEntries,
      removedDirs: [...removedDirs],
      preserveDirs: [...preserveDirs],
    },
  };
}

export function uninstallSkills(options = {}) {
  if (options.restore === true) {
    return restoreSkills({
      targetDir: options.targetDir,
      backupDir: options.backupDir,
      manifestPath: options.manifestPath,
      backupId: options.backupId,
      dryRun: options.dryRun,
    });
  }
  const dryRun = options.dryRun === true;
  const { report, internal } = computeUninstallPlan(options);
  if (dryRun) return report;
  if (internal.conflicts.length > 0) {
    throwPlanConflicts(internal.conflicts, 'UNINSTALL_CONFLICT', 'UNSAFE_TARGET', 'Uninstall');
  }

  const { layout, oldRecord, oldManifest, targetTree } = internal;
  const nowDate = toDate(options.now);
  const nowIso = nowDate.toISOString();
  const roots = [layout.targetDir, layout.backupDir, layout.manifestPath].filter(Boolean);

  let liveTree;
  let liveManifest;
  try {
    liveTree = scanTargetTree(layout.targetDir, { excludeAbs: [layout.manifestPath], withHashes: true });
    liveManifest = readInstallManifest(layout.manifestPath, layout, { required: true });
  } catch (error) {
    throw wrapFsError(error, 'Failed to verify target state before uninstall', roots);
  }
  if (treeFingerprint(liveTree) !== treeFingerprint(targetTree)
    || liveManifest.sha256 !== oldRecord.sha256) {
    throw conflictError('TARGET_CHANGED', 'Target or manifest changed after planning; refusing to uninstall');
  }

  let backup;
  try {
    backup = createBackupRecord({
      layout,
      nowDate,
      operation: 'uninstall',
      scope: oldManifest.scope,
      beforeTree: liveTree,
      beforeManifest: oldRecord,
      afterManifestBytes: null,
      afterManagedFiles: [],
      afterDirectories: [],
      afterCreatedDirectories: [],
      touchedFiles: internal.toDelete,
      createdDirectories: [],
      removedDirectories: internal.removedDirs,
      skillName: oldManifest.skillName,
      sourceName: oldManifest.sourceName,
      targetName: oldManifest.targetName,
    });
  } catch (error) {
    throw wrapFsError(error, 'Failed to create pre-uninstall backup', roots);
  }

  const undo = new UndoStack();
  try {
    for (const rel of internal.toDelete) {
      const abs = resolveRelativeInside(layout.targetDir, rel);
      const st = lstatMaybe(abs);
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        throw conflictError('TARGET_CHANGED', `Managed target file "${rel}" changed after planning`);
      }
      const entry = internal.deleteEntries.get(relativeKey(rel));
      const read = readRegularFile(abs);
      if (read.sha256 !== entry.sha256 || read.size !== entry.size) {
        throw conflictError('TARGET_CHANGED', `Managed target file "${rel}" changed after planning`);
      }
      fs.unlinkSync(abs);
      undo.push(() => atomicWriteFile(abs, read.bytes, { mode: read.mode }));
    }

    for (const dir of sortDeepestFirst(internal.removedDirs)) {
      const abs = resolveRelativeInside(layout.targetDir, dir);
      const st = lstatMaybe(abs);
      if (!st) continue;
      if (st.isSymbolicLink() || !st.isDirectory()) continue; // never touch unexpected entries
      let removed = false;
      try {
        fs.rmdirSync(abs);
        removed = true;
      } catch (error) {
        if (error && (error.code === 'ENOTEMPTY' || error.code === 'EEXIST' || error.code === 'ENOENT')) {
          removed = false;
        } else {
          throw error;
        }
      }
      if (removed) undo.push(() => fs.mkdirSync(abs));
    }

    const currentManifest = lstatMaybe(layout.manifestPath);
    if (!currentManifest || currentManifest.isSymbolicLink() || !currentManifest.isFile()) {
      throw conflictError('TARGET_CHANGED', 'Install manifest changed before removal');
    }
    const currentRead = readRegularFile(layout.manifestPath);
    if (currentRead.sha256 !== oldRecord.sha256) {
      throw conflictError('TARGET_CHANGED', 'Install manifest changed before removal');
    }
    fs.unlinkSync(layout.manifestPath);
    undo.push(() => atomicWriteFile(layout.manifestPath, oldRecord.raw, { mode: oldRecord.mode }));
  } catch (error) {
    throw rollbackAfterFailure({ undo, error, backup, roots, actionLabel: 'Uninstall failed' });
  }

  return {
    ok: true,
    status: 'uninstalled',
    changed: true,
    dryRun: false,
    operation: 'uninstall',
    scope: oldManifest.scope,
    skillName: layout.skillName,
    sourceName: oldManifest.sourceName,
    targetName: layout.targetName,
    targetId: oldManifest.targetId,
    manifest: {
      name: path.basename(layout.manifestPath),
      action: 'removed',
      sha256: oldRecord.sha256,
      files: oldManifest.files.length,
    },
    items: report.items,
    toDelete: [...internal.toDelete],
    missing: [...internal.missing],
    conflicts: [],
    files: { deleted: [...internal.toDelete], missing: [...internal.missing] },
    directories: { removed: [...internal.removedDirs], preserved: [...internal.preserveDirs] },
    backup: {
      id: backup.id,
      manifest: BACKUP_MANIFEST_FILENAME,
      operation: backup.metadata.operation,
      createdAt: backup.metadata.createdAt,
      files: backup.metadata.before.entries.filter((e) => e.type === 'file').length,
    },
    summary: {
      delete: internal.toDelete.length,
      missing: internal.missing.length,
      directoriesRemove: internal.removedDirs.length,
      conflicts: 0,
      manifest: 'removed',
      updatedAt: nowIso,
      backupFiles: backup.metadata.before.entries.filter((e) => e.type === 'file').length,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Restore planning and execution                                              */
/* -------------------------------------------------------------------------- */

function loadRestoreRecord(options, layout) {
  if (!inspectRootDir(layout.backupDir, 'backup directory').exists) {
    throw ioError('BACKUP_NOT_FOUND', 'Backup directory does not exist');
  }
  if (options.backupId !== undefined && options.backupId !== null && options.backupId !== '') {
    return readBackupRecord(layout.backupDir, options.backupId, layout);
  }
  const records = listBackupRecords(layout.backupDir, layout);
  if (records.length === 0) throw ioError('BACKUP_NOT_FOUND', 'No valid backup for this target was found');
  return records[0];
}

function computeRestorePlan(options) {
  const layout = resolveLayout({ targetDir: options.targetDir, backupDir: options.backupDir, manifestPath: options.manifestPath });
  const record = loadRestoreRecord(options, layout);
  const backupManifest = record.manifest;
  const targetTree = scanTargetTree(layout.targetDir, { excludeAbs: [layout.manifestPath], withHashes: true });
  const index = makeTargetIndex(targetTree);

  const beforeFiles = new Map();
  const beforeSymlinks = new Set();
  for (const entry of backupManifest.before.entries) {
    const key = relativeKey(entry.path);
    if (entry.type === 'file') beforeFiles.set(key, entry);
    else beforeSymlinks.add(key);
  }
  const afterFiles = new Map(backupManifest.after.managedFiles.map((entry) => [relativeKey(entry.target), entry]));
  const touchedKeys = new Set(backupManifest.touchedFiles.map(relativeKey));

  const conflicts = [];
  const conflictSeen = new Set();
  const items = [];
  const toRestore = [];
  const toDelete = [];
  const toSkip = [];
  const beforeBytesByPath = new Map();
  const afterBytesByPath = new Map();

  const addRestoreConflict = (rel, reason, kindOverride, forceResolvable = false) => {
    const info = makeConflict(reason, forceResolvable);
    if (kindOverride) info.kind = kindOverride;
    addConflict(conflicts, conflictSeen, { path: rel, ...info });
  };

  const checkAfterManagedState = (rel, entry, { allowAbsent = false } = {}) => {
    const state = index.stateFor(rel);
    if (state.kind === 'missing') {
      if (allowAbsent) return { ok: true, state };
      addRestoreConflict(rel, 'managed-file-missing');
      return { ok: false, state };
    }
    if (state.kind === 'file') {
      if (state.file.sha256 === entry.sha256 && state.file.size === entry.size) return { ok: true, state };
      addRestoreConflict(rel, 'modified-managed-file');
      return { ok: false, state };
    }
    if (state.kind === 'symlink') {
      addRestoreConflict(state.path, 'target-symlink', 'unsafe');
    } else if (state.kind === 'parent-symlink') {
      addRestoreConflict(state.path, 'target-parent-symlink', 'unsafe');
    } else if (state.kind === 'directory') {
      addRestoreConflict(state.path, 'target-not-file', 'unsafe');
    } else if (state.kind === 'parent-file') {
      addRestoreConflict(state.path, 'target-not-file', 'unsafe');
    } else {
      addRestoreConflict(rel, 'backup-state-changed');
    }
    return { ok: false, state };
  };

  // Restore or delete touched files.
  for (const rel of backupManifest.touchedFiles) {
    const key = relativeKey(rel);
    const beforeEntry = beforeFiles.get(key) || null;
    const afterEntry = afterFiles.get(key) || null;
    const item = { path: rel, source: null, target: rel, kind: 'file', action: null, beforePresent: Boolean(beforeEntry), afterPresent: Boolean(afterEntry), reason: null };
    if (!beforeEntry && !afterEntry) throw invalidBackup(`Touched file "${rel}" has no before or after entry`);
    if (beforeEntry && afterEntry) {
      const state = checkAfterManagedState(rel, afterEntry);
      if (!state.ok) {
        item.action = 'conflict';
        item.reason = conflicts[conflicts.length - 1] ? conflicts[conflicts.length - 1].reason : 'backup-state-changed';
        items.push(item);
        continue;
      }
      if (beforeEntry.sha256 === afterEntry.sha256 && beforeEntry.size === afterEntry.size) {
        item.action = 'skip';
        toSkip.push(rel);
        items.push(item);
        continue;
      }
      try {
        const read = readBackupEntryFile(record, beforeEntry);
        beforeBytesByPath.set(rel, read.bytes);
        if (state.state.kind === 'file') {
          const current = readRegularFile(resolveRelativeInside(layout.targetDir, rel));
          afterBytesByPath.set(rel, current);
        }
      } catch (error) {
        throw wrapFsError(error, 'Failed to verify backup data', [layout.backupDir, layout.targetDir]);
      }
      item.action = 'restore';
      toRestore.push(rel);
      items.push(item);
    } else if (beforeEntry && !afterEntry) {
      const state = index.stateFor(rel);
      if (state.kind !== 'missing') {
        if (state.kind === 'file') addRestoreConflict(rel, 'unexpected-file');
        else if (state.kind === 'symlink') addRestoreConflict(state.path, 'target-symlink', 'unsafe');
        else if (state.kind === 'parent-symlink') addRestoreConflict(state.path, 'target-parent-symlink', 'unsafe');
        else addRestoreConflict(state.path, 'unexpected-file');
        item.action = 'conflict';
        item.reason = 'unexpected-file';
        items.push(item);
        continue;
      }
      try {
        const read = readBackupEntryFile(record, beforeEntry);
        beforeBytesByPath.set(rel, read.bytes);
      } catch (error) {
        throw wrapFsError(error, 'Failed to verify backup data', [layout.backupDir, layout.targetDir]);
      }
      item.action = 'restore';
      toRestore.push(rel);
      items.push(item);
    } else {
      // Created by the operation: it must currently match the after state, then be removed.
      const state = checkAfterManagedState(rel, afterEntry);
      if (!state.ok) {
        item.action = 'conflict';
        item.reason = conflicts[conflicts.length - 1] ? conflicts[conflicts.length - 1].reason : 'backup-state-changed';
        items.push(item);
        continue;
      }
      const current = readRegularFile(resolveRelativeInside(layout.targetDir, rel));
      afterBytesByPath.set(rel, current);
      item.action = 'delete';
      toDelete.push(rel);
      items.push(item);
    }
  }

  // Managed files that the operation did not touch must still match the recorded after state.
  for (const [key, afterEntry] of afterFiles) {
    if (touchedKeys.has(key)) continue;
    checkAfterManagedState(afterEntry.target, afterEntry, { allowAbsent: false });
  }

  // Manifest state verification.
  let manifestAction = 'none';
  const beforePresent = backupManifest.manifest.beforePresent;
  const afterPresent = backupManifest.manifest.afterPresent;
  if (afterPresent) {
    // The manifest is excluded from targetTree, so verify it directly by path.
    const mst = lstatMaybe(layout.manifestPath);
    if (!mst) {
      addRestoreConflict(path.basename(layout.manifestPath), 'manifest-state-changed');
    } else if (mst.isSymbolicLink()) {
      addRestoreConflict(path.basename(layout.manifestPath), 'target-symlink', 'unsafe');
    } else if (!mst.isFile()) {
      addRestoreConflict(path.basename(layout.manifestPath), 'target-not-file', 'unsafe');
    } else {
      let read = null;
      try {
        read = readRegularFile(layout.manifestPath);
      } catch (error) {
        throw wrapFsError(error, 'Failed to read manifest before restore', [layout.manifestPath]);
      }
      if (read.sha256 !== backupManifest.manifest.afterSha256 || read.size !== backupManifest.manifest.afterSize) {
        addRestoreConflict(path.basename(layout.manifestPath), 'manifest-state-changed');
      } else if (beforePresent) {
        manifestAction = 'restore';
      } else {
        manifestAction = 'delete';
      }
    }
  } else {
    const mst = lstatMaybe(layout.manifestPath);
    if (mst) {
      if (mst.isSymbolicLink()) addRestoreConflict(path.basename(layout.manifestPath), 'target-symlink', 'unsafe');
      else if (!mst.isFile()) addRestoreConflict(path.basename(layout.manifestPath), 'target-not-file', 'unsafe');
      else addRestoreConflict(path.basename(layout.manifestPath), 'unexpected-manifest');
    } else if (beforePresent) {
      manifestAction = 'restore';
    }
  }

  // Directory restoration: uninstall backups recreate removed empty dirs; install backups prune created dirs.
  const directoriesCreate = [];
  const directoryConflicts = [];
  if (backupManifest.removedDirectories.length > 0) {
    for (const dir of backupManifest.removedDirectories) {
      const state = index.stateFor(dir);
      if (state.kind === 'missing') {
        directoriesCreate.push(dir);
      } else if (state.kind === 'directory') {
        // present already
      } else if (state.kind === 'symlink') {
        directoryConflicts.push({ path: state.path, reason: 'target-symlink', kind: 'unsafe', forceResolvable: false, message: CONFLICT_MESSAGES['target-symlink'] });
      } else if (state.kind === 'parent-symlink') {
        directoryConflicts.push({ path: state.path, reason: 'target-parent-symlink', kind: 'unsafe', forceResolvable: false, message: CONFLICT_MESSAGES['target-parent-symlink'] });
      } else {
        directoryConflicts.push({ path: state.path, reason: 'target-not-directory', kind: 'unsafe', forceResolvable: false, message: CONFLICT_MESSAGES['target-not-directory'] });
      }
    }
  }
  if (directoryConflicts.length > 0) {
    for (const c of directoryConflicts) {
      addConflict(conflicts, conflictSeen, c);
    }
  }
  const directoriesPrune = [...backupManifest.createdDirectories].sort();
  directoriesCreate.sort();

  const sortedConflicts = [...conflicts].sort((a, b) => {
    const pa = relativeKey(a.path);
    const pb = relativeKey(b.path);
    return pa < pb ? -1 : pa > pb ? 1 : (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0);
  });

  const changed = toRestore.length > 0 || toDelete.length > 0 || manifestAction !== 'none'
    || directoriesCreate.length > 0 || directoriesPrune.length > 0;
  const ok = sortedConflicts.length === 0;
  const report = {
    ok,
    status: !ok ? 'conflict' : changed ? 'planned' : 'unchanged',
    readOnly: true,
    dryRun: true,
    changed,
    scope: backupManifest.scope,
    skillName: backupManifest.skillName,
    sourceName: backupManifest.sourceName,
    targetName: backupManifest.targetName,
    targetId: backupManifest.targetId,
    backupId: record.id,
    operation: backupManifest.operation,
    backupCreatedAt: backupManifest.createdAt,
    manifest: {
      name: path.basename(layout.manifestPath),
      action: manifestAction,
      beforePresent,
      afterPresent,
    },
    items: items.sort((a, b) => (relativeKey(a.path) < relativeKey(b.path) ? -1 : relativeKey(a.path) > relativeKey(b.path) ? 1 : 0)),
    toRestore,
    toDelete,
    toSkip,
    conflicts: conflictDetailsFromList(sortedConflicts),
    directories: { create: directoriesCreate, prune: directoriesPrune },
    summary: {
      restore: toRestore.length,
      delete: toDelete.length,
      skip: toSkip.length,
      conflicts: sortedConflicts.length,
      directoriesCreate: directoriesCreate.length,
      directoriesPrune: directoriesPrune.length,
      manifest: manifestAction,
    },
  };

  return {
    report,
    internal: {
      layout,
      record,
      backupManifest,
      targetTree,
      conflicts: sortedConflicts,
      toRestore,
      toDelete,
      toSkip,
      beforeFiles,
      afterFiles,
      beforeBytesByPath,
      afterBytesByPath,
      manifestAction,
      directoriesCreate,
      directoriesPrune,
      beforePresent,
      afterPresent,
    },
  };
}

export function restoreSkills(options = {}) {
  const dryRun = options.dryRun === true;
  const { report, internal } = computeRestorePlan(options);
  if (dryRun) return report;
  if (internal.conflicts.length > 0) {
    throwPlanConflicts(internal.conflicts, 'RESTORE_CONFLICT', 'UNSAFE_TARGET', 'Restore');
  }
  const { layout, record, backupManifest, toRestore, toDelete, toSkip, beforeFiles, afterFiles, manifestAction } = internal;
  const roots = [layout.targetDir, layout.backupDir, layout.manifestPath].filter(Boolean);

  const undo = new UndoStack();
  try {
    let rootSt = lstatMaybe(layout.targetDir);
    if (!rootSt) {
      ensureRootDir(layout.targetDir, 'target directory', { create: true });
      undo.push(() => { rmdirIfEmpty(layout.targetDir); });
    } else {
      if (rootSt.isSymbolicLink()) throw unsafeError('SYMLINK_REJECTED', 'Target directory is a symbolic link or junction');
      if (!rootSt.isDirectory()) throw unsafeError('UNSAFE_TARGET', 'Target path is not a directory');
    }

    // Restore removed files and delete files created by the backed-up operation.
    for (const rel of [...toRestore, ...toDelete].sort((a, b) => (relativeKey(a) < relativeKey(b) ? -1 : relativeKey(a) > relativeKey(b) ? 1 : 0))) {
      const key = relativeKey(rel);
      const isRestore = toRestore.some((p) => relativeKey(p) === key);
      const abs = resolveRelativeInside(layout.targetDir, rel);
      if (isRestore) {
        const beforeEntry = beforeFiles.get(key);
        const afterEntry = afterFiles.get(key) || null;
        const beforeBytes = internal.beforeBytesByPath.get(rel);
        if (!beforeEntry || !beforeBytes) throw invalidBackup(`Missing verified before data for "${rel}"`);
        if (afterEntry) {
          const st = lstatMaybe(abs);
          if (!st || st.isSymbolicLink() || !st.isFile()) {
            throw conflictError('TARGET_CHANGED', `Target file "${rel}" changed before restore`);
          }
          const current = readRegularFile(abs);
          if (current.sha256 !== afterEntry.sha256 || current.size !== afterEntry.size) {
            throw conflictError('TARGET_CHANGED', `Target file "${rel}" changed before restore`);
          }
          const parentRel = posixDirname(rel);
          if (parentRel) {
            const createdDirs = ensureDirectoryChain(layout.targetDir, parentRel);
            for (const createdRel of createdDirs) {
              const createdAbs = resolveRelativeInside(layout.targetDir, createdRel);
              undo.push(() => { rmdirIfEmpty(createdAbs); });
            }
          }
          atomicWriteFile(abs, beforeBytes, { mode: beforeEntry.mode });
          undo.push(() => atomicWriteFile(abs, current.bytes, { mode: current.mode }));
        } else {
          if (lstatMaybe(abs)) throw conflictError('TARGET_CHANGED', `Target path "${rel}" appeared before restore`);
          const parentRel = posixDirname(rel);
          if (parentRel) {
            const createdDirs = ensureDirectoryChain(layout.targetDir, parentRel);
            for (const createdRel of createdDirs) {
              const createdAbs = resolveRelativeInside(layout.targetDir, createdRel);
              undo.push(() => { rmdirIfEmpty(createdAbs); });
            }
          }
          atomicWriteFile(abs, beforeBytes, { mode: beforeEntry.mode });
          undo.push(() => removeRegularOrMissing(abs));
        }
      } else {
        const afterEntry = afterFiles.get(key);
        if (!afterEntry) throw invalidBackup(`Missing after data for "${rel}"`);
        const st = lstatMaybe(abs);
        if (!st || st.isSymbolicLink() || !st.isFile()) {
          throw conflictError('TARGET_CHANGED', `Target file "${rel}" changed before restore`);
        }
        const current = readRegularFile(abs);
        if (current.sha256 !== afterEntry.sha256 || current.size !== afterEntry.size) {
          throw conflictError('TARGET_CHANGED', `Target file "${rel}" changed before restore`);
        }
        fs.unlinkSync(abs);
        undo.push(() => atomicWriteFile(abs, current.bytes, { mode: current.mode }));
      }
    }

    // Recreate empty directories that the backed-up uninstall removed.
    for (const dir of [...internal.directoriesCreate].sort()) {
      if (lstatMaybe(resolveRelativeInside(layout.targetDir, dir))) continue;
      const createdDirs = ensureDirectoryChain(layout.targetDir, dir);
      for (const createdRel of createdDirs) {
        const createdAbs = resolveRelativeInside(layout.targetDir, createdRel);
        undo.push(() => { rmdirIfEmpty(createdAbs); });
      }
      // ensureDirectoryChain returns all newly created pieces; the requested dir is included if it was missing.
      if (!createdDirs.includes(dir) && !lstatMaybe(resolveRelativeInside(layout.targetDir, dir))) {
        fs.mkdirSync(resolveRelativeInside(layout.targetDir, dir));
        undo.push(() => { rmdirIfEmpty(resolveRelativeInside(layout.targetDir, dir)); });
      }
    }

    // Prune empty directories that the backed-up install created and restore should remove.
    for (const dir of sortDeepestFirst(internal.directoriesPrune)) {
      const abs = resolveRelativeInside(layout.targetDir, dir);
      const st = lstatMaybe(abs);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      let removed = false;
      try {
        fs.rmdirSync(abs);
        removed = true;
      } catch (error) {
        if (error && (error.code === 'ENOTEMPTY' || error.code === 'EEXIST' || error.code === 'ENOENT')) removed = false;
        else throw error;
      }
      if (removed) undo.push(() => fs.mkdirSync(abs));
    }

    const manifestAbs = layout.manifestPath;
    if (manifestAction === 'restore') {
      // If the manifest lives under the target and its parent is missing (not expected for normal layouts),
      // ensureDirectoryChain creates only verified components. For external manifests the parent existed at layout time.
      if (isSameOrInside(layout.targetDir, manifestAbs)) {
        const parent = path.dirname(manifestAbs);
        if (parent !== layout.targetDir) {
          const st = lstatMaybe(parent);
          if (!st || st.isSymbolicLink() || !st.isDirectory()) {
            throw unsafeError('UNSAFE_TARGET', 'Manifest parent directory is missing or unsafe during restore');
          }
        }
      }
      if (!record.beforeBytes) throw invalidBackup('Missing verified before manifest bytes');
      atomicWriteFile(manifestAbs, record.beforeBytes, { mode: backupManifest.manifest.beforeMode === null ? 0o644 : backupManifest.manifest.beforeMode });
      if (internal.afterPresent && record.afterBytes) {
        undo.push(() => atomicWriteFile(manifestAbs, record.afterBytes, { mode: backupManifest.manifest.afterMode === null ? 0o644 : backupManifest.manifest.afterMode }));
      } else {
        undo.push(() => removeRegularOrMissing(manifestAbs));
      }
    } else if (manifestAction === 'delete') {
      const st = lstatMaybe(manifestAbs);
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        throw conflictError('TARGET_CHANGED', 'Install manifest changed before restore deletion');
      }
      const current = readRegularFile(manifestAbs);
      if (current.sha256 !== backupManifest.manifest.afterSha256) {
        throw conflictError('TARGET_CHANGED', 'Install manifest changed before restore deletion');
      }
      fs.unlinkSync(manifestAbs);
      if (record.afterBytes) {
        undo.push(() => atomicWriteFile(manifestAbs, record.afterBytes, { mode: backupManifest.manifest.afterMode === null ? 0o644 : backupManifest.manifest.afterMode }));
      } else {
        undo.push(() => atomicWriteFile(manifestAbs, current.bytes, { mode: current.mode }));
      }
    }
  } catch (error) {
    throw rollbackAfterFailure({ undo, error, backup: null, roots, actionLabel: 'Restore failed' });
  }

  return {
    ok: true,
    status: 'restored',
    changed: true,
    dryRun: false,
    scope: backupManifest.scope,
    skillName: backupManifest.skillName,
    sourceName: backupManifest.sourceName,
    targetName: backupManifest.targetName,
    targetId: backupManifest.targetId,
    backupId: record.id,
    operation: backupManifest.operation,
    backupCreatedAt: backupManifest.createdAt,
    manifest: {
      name: path.basename(layout.manifestPath),
      action: manifestAction,
      beforePresent: internal.beforePresent,
      afterPresent: internal.afterPresent,
    },
    items: report.items,
    toRestore: [...toRestore],
    toDelete: [...toDelete],
    toSkip: [...toSkip],
    conflicts: [],
    files: { restored: [...toRestore], deleted: [...toDelete] },
    directories: { created: [...internal.directoriesCreate], pruned: [...internal.directoriesPrune] },
    summary: {
      restore: toRestore.length,
      delete: toDelete.length,
      skip: toSkip.length,
      conflicts: 0,
      directoriesCreate: internal.directoriesCreate.length,
      directoriesPrune: internal.directoriesPrune.length,
      manifest: manifestAction,
    },
  };
}
