import fs from 'node:fs';
import path from 'node:path';
import { WbxError, assert, canonicalJson, pathToPosix, sha256, truncate } from '../util.mjs';
import { normalizeScopePattern, scopeMatches } from './contract.mjs';

export function isWithin(root, candidate, platform = process.platform) {
  const relative = path.relative(root, candidate);
  if (relative === '') return true;
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  return true;
}

export function safeRelativePath(raw, name = 'path') {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) {
    throw new WbxError('SCOPE_VIOLATION', `${name} must be a non-empty relative path`, { status: 400 });
  }
  const normalized = raw.replaceAll('\\', '/');
  if (normalized.includes('\u0000')) throw new WbxError('SCOPE_VIOLATION', `${name} contains a NUL byte`, { status: 400 });
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new WbxError('SCOPE_VIOLATION', `${name} must be relative to the workspace`, { status: 400 });
  }
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new WbxError('SCOPE_VIOLATION', `${name} contains an empty or traversal segment`, { status: 400 });
    }
    if (segment.includes(':')) {
      throw new WbxError('SCOPE_VIOLATION', `${name} contains a colon, which is not accepted in portable workspace paths`, { status: 400 });
    }
  }
  return segments.join('/');
}

export class WorkspaceGuard {
  constructor({ roots, exclude = ['.git', 'node_modules', 'dist', 'coverage'], maxScanFiles = 20000, maxFileBytes = 8 * 1024 * 1024, allowSymlinks = false, logger = null } = {}) {
    assert(Array.isArray(roots) && roots.length > 0, 'CONFIG_INVALID', 'WorkspaceGuard requires at least one root');
    this.roots = roots.map((root) => {
      const absolute = path.resolve(root);
      if (!fs.existsSync(absolute)) throw new WbxError('WORKSPACE_ROOT_MISSING', `Workspace root does not exist: ${absolute}`, { status: 500 });
      const real = fs.realpathSync.native(absolute);
      if (!fs.statSync(real).isDirectory()) throw new WbxError('WORKSPACE_ROOT_INVALID', `Workspace root is not a directory: ${absolute}`, { status: 500 });
      return real;
    });
    this.exclude = new Set(exclude);
    this.maxScanFiles = maxScanFiles;
    this.maxFileBytes = maxFileBytes;
    this.allowSymlinks = allowSymlinks;
    this.logger = logger;
  }

  resolveWorkspace(input) {
    if (typeof input !== 'string' || input.length === 0) {
      throw new WbxError('VALIDATION_FAILED', 'workspace must be a non-empty path', { status: 400 });
    }
    const absolute = path.resolve(input);
    if (!fs.existsSync(absolute)) {
      throw new WbxError('WORKSPACE_NOT_FOUND', `Workspace does not exist: ${absolute}`, { status: 400 });
    }
    const real = fs.realpathSync.native(absolute);
    if (!fs.statSync(real).isDirectory()) {
      throw new WbxError('WORKSPACE_NOT_DIRECTORY', `Workspace is not a directory: ${absolute}`, { status: 400 });
    }
    this.assertAllowed(real);
    return real;
  }

  assertAllowed(realPath) {
    if (!this.roots.some((root) => isWithin(root, realPath))) {
      throw new WbxError('SCOPE_VIOLATION', `Workspace is outside the configured workspace roots: ${realPath}`, { status: 400 });
    }
  }

  resolveInside(workspace, relative, { name = 'path', mustExist = false } = {}) {
    const rel = safeRelativePath(relative, name);
    const root = fs.realpathSync.native(workspace);
    this.assertAllowed(root);
    const segments = rel.split('/');
    let current = root;
    for (let i = 0; i < segments.length; i += 1) {
      const next = path.join(current, segments[i]);
      let stat;
      try {
        stat = fs.lstatSync(next);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        if (mustExist) throw new WbxError('NOT_FOUND', `Path does not exist: ${rel}`, { status: 404 });
        // The remaining path does not exist. The nearest existing ancestor is already checked.
        current = path.resolve(next);
        continue;
      }
      if (stat.isSymbolicLink()) {
        if (!this.allowSymlinks) {
          throw new WbxError('SCOPE_VIOLATION', `Symbolic links are not allowed in workspace paths: ${rel}`, { status: 400 });
        }
        const target = fs.realpathSync.native(next);
        this.assertAllowed(target);
        if (!isWithin(root, target)) {
          throw new WbxError('SCOPE_VIOLATION', `Symlink escapes the workspace: ${rel}`, { status: 400 });
        }
        current = target;
      } else {
        current = next;
      }
    }
    const resolved = path.resolve(current);
    if (!isWithin(root, resolved)) {
      throw new WbxError('SCOPE_VIOLATION', `Path escapes the workspace: ${rel}`, { status: 400 });
    }
    return resolved;
  }

  resolveScope(workspace, scope) {
    const patterns = scope.map((item, index) => normalizeScopePattern(item, `scope[${index}]`));
    const results = [];
    for (const pattern of patterns) {
      if (pattern === '**') {
        results.push({ pattern, path: fs.realpathSync.native(workspace) });
        continue;
      }
      if (pattern.endsWith('/**')) {
        const prefix = pattern.slice(0, -3);
        results.push({ pattern, path: this.resolveInside(workspace, prefix, { name: 'scope' }) });
      } else {
        results.push({ pattern, path: this.resolveInside(workspace, pattern, { name: 'scope' }) });
      }
    }
    return results;
  }

  listFiles(workspace, scope = ['**'], { hash = false } = {}) {
    const root = fs.realpathSync.native(workspace);
    this.assertAllowed(root);
    const patterns = scope.map((item, i) => normalizeScopePattern(item, `scope[${i}]`));
    const files = [];
    const skipped = [];
    let visited = 0;
    const walk = (directory) => {
      const entries = fs.readdirSync(directory, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (this.exclude.has(entry.name)) continue;
        const full = path.join(directory, entry.name);
        const rel = pathToPosix(path.relative(root, full));
        let stat;
        try {
          stat = fs.lstatSync(full);
        } catch (error) {
          skipped.push({ path: rel, reason: `stat failed: ${error.code ?? error.message}` });
          continue;
        }
        if (stat.isSymbolicLink()) {
          if (!this.allowSymlinks) {
            skipped.push({ path: rel, reason: 'symbolic link' });
            continue;
          }
          const target = fs.realpathSync.native(full);
          if (!isWithin(root, target)) {
            skipped.push({ path: rel, reason: 'symlink escapes workspace' });
            continue;
          }
        }
        if (stat.isDirectory()) {
          walk(full);
          continue;
        }
        if (!stat.isFile()) continue;
        visited += 1;
        if (visited > this.maxScanFiles) {
          throw new WbxError('WORKSPACE_SCAN_LIMIT', `Workspace contains more than ${this.maxScanFiles} files`, { status: 400 });
        }
        if (!patterns.some((pattern) => scopeMatches(pattern, rel))) continue;
        const item = { path: rel, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
        if (hash) {
          if (stat.size > this.maxFileBytes) {
            skipped.push({ path: rel, reason: `file exceeds hash limit (${stat.size} bytes)` });
            continue;
          }
          item.sha256 = sha256(fs.readFileSync(full));
        }
        files.push(item);
      }
    };
    walk(root);
    files.sort((a, b) => a.path.localeCompare(b.path));
    skipped.sort((a, b) => a.path.localeCompare(b.path));
    return { root, files, skipped };
  }

  snapshot(workspace, scope = ['**']) {
    const { files, skipped } = this.listFiles(workspace, scope, { hash: true });
    const digest = sha256(canonicalJson(files.map(({ path: p, size, sha256: hash }) => ({ path: p, size, sha256: hash }))));
    return { workspace: fs.realpathSync.native(workspace), scope: [...scope], files, skipped, digest, createdAt: new Date().toISOString() };
  }

  diffSnapshots(before, after) {
    const left = new Map(before.files.map((file) => [file.path, file]));
    const right = new Map(after.files.map((file) => [file.path, file]));
    const added = [];
    const removed = [];
    const modified = [];
    for (const [file, info] of right) {
      const old = left.get(file);
      if (!old) added.push(file);
      else if (old.sha256 !== info.sha256 || old.size !== info.size) modified.push(file);
    }
    for (const file of left.keys()) if (!right.has(file)) removed.push(file);
    return { added: added.sort(), removed: removed.sort(), modified: modified.sort() };
  }

  changesOutsideScope(diff, scope) {
    const changed = [...diff.added, ...diff.removed, ...diff.modified];
    return changed.filter((file) => !scope.some((pattern) => scopeMatches(pattern, file))).sort();
  }

  changesWithinScope(diff, scope) {
    const changed = [...diff.added, ...diff.removed, ...diff.modified];
    return changed.filter((file) => scope.some((pattern) => scopeMatches(pattern, file))).sort();
  }

  static describePath(value) {
    return truncate(value, 200);
  }
}
