#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { WbxError } from '../../src/util.mjs';
import { atomicWriteFile, ensureDir, sha256 } from '../upgrade/lib/safe-fs.mjs';

export const RELEASE_SCHEMA_VERSION = 1;
export const MANIFEST_FILE = 'release-manifest.json';
export const CHECKSUM_FILE = 'SHA256SUMS';

export const DEFAULT_RELEASE_INCLUDE = [
  '.gitignore',
  'CONTRIBUTING.md',
  'LICENSE',
  'NOTICE',
  'THIRD_PARTY_NOTICES.md',
  'package.json',
  'README.md',
  'bin',
  'src',
  'scripts',
  'packaging',
  'skills',
  'plugins',
  'test',
  'docs',
  'examples',
  'desktop'
];

const EXCLUDED_DIRECTORY_NAMES = new Set(['.git', 'node_modules', '.wbx-backups', '__pycache__', '.DS_Store']);
const EXCLUDED_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db', '.env']);
const EXCLUDED_SUFFIXES = ['.sqlite', '.sqlite-wal', '.sqlite-shm', '.db', '.pem', '.key'];
const RESERVED_OUTPUT_NAMES = new Set([MANIFEST_FILE, CHECKSUM_FILE]);

function toPosix(relative) {
  return relative.split(path.sep).join('/');
}

function shouldExclude(relPath) {
  if (relPath.split('/').some((segment) => EXCLUDED_DIRECTORY_NAMES.has(segment) || segment.startsWith('tmp-'))) return true;
  const base = relPath.split('/').at(-1);
  if (EXCLUDED_FILE_NAMES.has(base)) return true;
  if (base.startsWith('.env.')) return true;
  return EXCLUDED_SUFFIXES.some((suffix) => base.endsWith(suffix));
}

function walkReleaseFiles({ root, outDir, include, exclude }) {
  const absoluteRoot = path.resolve(root);
  const absoluteOut = path.resolve(outDir);
  if (absoluteOut === absoluteRoot) throw new WbxError('INVALID_OUTPUT', 'Release output must not be the repository root', { status: 400 });
  const outRel = toPosix(path.relative(absoluteRoot, absoluteOut));
  const outInsideRoot = outRel && outRel !== '.' && !outRel.startsWith('../') && !path.isAbsolute(outRel);
  const extraExclude = (exclude ?? []).map((item) => toPosix(item).replace(/^\.\//, '').replace(/\/$/, ''));
  const entries = [];

  const isExtraExcluded = (rel) => extraExclude.some((pattern) => rel === pattern || rel.startsWith(`${pattern}/`));

  const addFile = (absolutePath, relPath) => {
    if (!relPath || shouldExclude(relPath) || isExtraExcluded(relPath)) return;
    if (outInsideRoot && (relPath === outRel || relPath.startsWith(`${outRel}/`))) return;
    const stat = fs.lstatSync(absolutePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return;
    entries.push({ absolutePath, path: relPath, mode: stat.mode & 0o777 });
  };

  const visitDirectory = (absoluteDir, relDir) => {
    let children;
    try {
      children = fs.readdirSync(absoluteDir, { withFileTypes: true });
    } catch (error) {
      throw new WbxError('RELEASE_READ_FAILED', `Cannot read ${absoluteDir}: ${error.message}`, { status: 500 });
    }
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      const absoluteChild = path.join(absoluteDir, child.name);
      const relChild = relDir ? `${relDir}/${child.name}` : child.name;
      if (shouldExclude(relChild) || isExtraExcluded(relChild)) continue;
      if (outInsideRoot && (relChild === outRel || relChild.startsWith(`${outRel}/`))) continue;
      if (child.isSymbolicLink()) continue;
      if (child.isDirectory()) visitDirectory(absoluteChild, relChild);
      else if (child.isFile()) addFile(absoluteChild, relChild);
    }
  };

  for (const item of include) {
    const rel = toPosix(item).replace(/^\.\//, '').replace(/\/$/, '');
    const absolute = path.join(absoluteRoot, rel);
    if (!fs.existsSync(absolute)) continue;
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) visitDirectory(absolute, rel);
    else addFile(absolute, rel);
  }
  return entries;
}

function listOutputFiles(outDir) {
  const files = [];
  const visit = (dir, rel) => {
    for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, child.name);
      const relChild = rel ? `${rel}/${child.name}` : child.name;
      if (child.isDirectory()) visit(absolute, relChild);
      else if (child.isFile()) files.push(relChild);
    }
  };
  visit(outDir, '');
  return files.sort((a, b) => a.localeCompare(b));
}

function isSafeReleasePath(rel) {
  if (typeof rel !== 'string' || rel.length === 0 || /[\r\n\0]/.test(rel)) return false;
  if (path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel) || rel.includes('\\')) return false;
  return rel.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function readPackageMetadata(root) {
  const packagePath = path.join(root, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new WbxError('PACKAGE_JSON_INVALID', `Cannot read ${packagePath}: ${error.message}`, { status: 500 });
  }
  return { name: pkg.name, version: pkg.version };
}

function buildRelease({ root, outDir, name, version, include = DEFAULT_RELEASE_INCLUDE, exclude = [] }) {
  const absoluteRoot = path.resolve(root);
  const absoluteOut = path.resolve(outDir);
  const pkg = readPackageMetadata(absoluteRoot);
  const releaseName = name || pkg.name;
  const releaseVersion = version || pkg.version;
  if (!releaseName || !releaseVersion) throw new WbxError('RELEASE_METADATA_REQUIRED', 'Release name and version are required', { status: 400 });

  const sourceEntries = walkReleaseFiles({ root: absoluteRoot, outDir: absoluteOut, include, exclude });
  sourceEntries.sort((a, b) => a.path.localeCompare(b.path));
  const payload = [];
  const desired = new Map();
  let totalBytes = 0;
  for (const source of sourceEntries) {
    if (RESERVED_OUTPUT_NAMES.has(source.path)) {
      throw new WbxError('RESERVED_OUTPUT_NAME', `Source file conflicts with generated release file: ${source.path}`, { status: 500 });
    }
    if (/[\r\n]/.test(source.path)) throw new WbxError('INVALID_FILENAME', 'Release filenames must not contain newlines', { status: 500 });
    const bytes = fs.readFileSync(source.absolutePath);
    const hash = sha256(bytes);
    payload.push({
      path: source.path,
      bytes: bytes.length,
      sha256: hash,
      mode: source.mode.toString(8).padStart(4, '0')
    });
    totalBytes += bytes.length;
    desired.set(source.path, { bytes, mode: source.mode });
  }

  const manifest = {
    schemaVersion: RELEASE_SCHEMA_VERSION,
    name: releaseName,
    version: releaseVersion,
    checksumAlgorithm: 'sha256',
    fileCount: payload.length,
    totalBytes,
    files: payload
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  desired.set(MANIFEST_FILE, { bytes: manifestBytes, mode: 0o644 });

  const checksumPaths = [...payload.map((item) => item.path), MANIFEST_FILE].sort((a, b) => a.localeCompare(b));
  const checksumLines = checksumPaths.map((rel) => {
    const bytes = desired.get(rel).bytes;
    return `${sha256(bytes)}  ${rel}`;
  });
  const checksumBytes = Buffer.from(`${checksumLines.join('\n')}\n`, 'utf8');
  desired.set(CHECKSUM_FILE, { bytes: checksumBytes, mode: 0o644 });

  return { absoluteRoot, absoluteOut, releaseName, releaseVersion, manifest, payload, desired, manifestBytes, checksumBytes };
}

function existingTreeMatches(absoluteOut, desired) {
  const existing = listOutputFiles(absoluteOut);
  const expected = [...desired.keys()].sort((a, b) => a.localeCompare(b));
  if (existing.length !== expected.length) return false;
  for (let index = 0; index < expected.length; index += 1) {
    if (existing[index] !== expected[index]) return false;
    const actual = fs.readFileSync(path.join(absoluteOut, expected[index]));
    if (!actual.equals(desired.get(expected[index]).bytes)) return false;
  }
  return true;
}

function verifyReleaseDirectory(outDir) {
  const absoluteOut = path.resolve(outDir);
  const errors = [];
  const manifestPath = path.join(absoluteOut, MANIFEST_FILE);
  const checksumPath = path.join(absoluteOut, CHECKSUM_FILE);
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    return { ok: false, errors: [`Cannot read ${MANIFEST_FILE}: ${error.message}`], checkedFiles: 0, manifest: null };
  }
  if (!manifest || manifest.schemaVersion !== RELEASE_SCHEMA_VERSION || !Array.isArray(manifest.files)) {
    return { ok: false, errors: ['release-manifest.json has an unsupported schema'], checkedFiles: 0, manifest };
  }
  const hashes = new Map();
  for (const item of manifest.files) {
    if (!item || !isSafeReleasePath(item.path)) {
      errors.push(`unsafe manifest path: ${String(item?.path)}`);
      continue;
    }
    const file = path.join(absoluteOut, ...item.path.split('/'));
    if (!fs.existsSync(file)) {
      errors.push(`missing file: ${item.path}`);
      continue;
    }
    const bytes = fs.readFileSync(file);
    const hash = sha256(bytes);
    if (bytes.length !== item.bytes) errors.push(`size mismatch: ${item.path}`);
    if (hash !== item.sha256) errors.push(`sha256 mismatch: ${item.path}`);
    hashes.set(item.path, hash);
  }
  if (manifest.fileCount !== manifest.files.length) errors.push('manifest fileCount mismatch');
  if (manifest.totalBytes !== manifest.files.reduce((sum, item) => sum + (Number.isInteger(item?.bytes) ? item.bytes : 0), 0)) {
    errors.push('manifest totalBytes mismatch');
  }
  let checksumLines = [];
  try {
    checksumLines = fs.readFileSync(checksumPath, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch (error) {
    errors.push(`Cannot read ${CHECKSUM_FILE}: ${error.message}`);
  }
  const checksumPaths = new Set();
  for (const line of checksumLines) {
    const match = line.match(/^([0-9a-f]{64})  (.+)$/);
    if (!match) {
      errors.push(`malformed checksum line: ${line}`);
      continue;
    }
    const [, expectedHash, rel] = match;
    if (!isSafeReleasePath(rel)) {
      errors.push(`unsafe checksum path: ${rel}`);
      continue;
    }
    checksumPaths.add(rel);
    const file = path.join(absoluteOut, ...rel.split('/'));
    if (!fs.existsSync(file)) {
      errors.push(`checksum references missing file: ${rel}`);
      continue;
    }
    const actualHash = sha256(fs.readFileSync(file));
    if (actualHash !== expectedHash) errors.push(`checksum mismatch: ${rel}`);
  }
  const expectedChecksumPaths = new Set([...manifest.files.map((item) => item?.path), MANIFEST_FILE]);
  for (const rel of expectedChecksumPaths) {
    if (rel && !checksumPaths.has(rel)) errors.push(`missing checksum entry: ${rel}`);
  }
  for (const rel of checksumPaths) {
    if (!expectedChecksumPaths.has(rel)) errors.push(`unexpected checksum entry: ${rel}`);
  }
  const listed = new Set([...manifest.files.map((item) => item?.path), MANIFEST_FILE, CHECKSUM_FILE]);
  for (const rel of listOutputFiles(absoluteOut)) {
    if (!listed.has(rel)) errors.push(`unexpected file not in release manifest: ${rel}`);
  }
  return { ok: errors.length === 0, errors, checkedFiles: manifest.files.length, manifest };
}

export function createReleaseManifest({
  root = process.cwd(),
  outDir = null,
  name = null,
  version = null,
  include = DEFAULT_RELEASE_INCLUDE,
  exclude = [],
  dryRun = false
} = {}) {
  const resolvedRoot = path.resolve(root);
  const pkg = readPackageMetadata(resolvedRoot);
  const resolvedOut = path.resolve(outDir || path.join(resolvedRoot, `tmp-release-${version || pkg.version || 'local'}`));
  const built = buildRelease({ root: resolvedRoot, outDir: resolvedOut, name, version, include, exclude });

  if (!dryRun && fs.existsSync(built.absoluteOut)) {
    if (!fs.statSync(built.absoluteOut).isDirectory()) {
      throw new WbxError('OUTPUT_NOT_DIRECTORY', `Release output is not a directory: ${built.absoluteOut}`, { status: 409 });
    }
    const existing = listOutputFiles(built.absoluteOut);
    if (existing.length > 0) {
      if (existingTreeMatches(built.absoluteOut, built.desired)) {
        return {
          status: 'unchanged',
          changed: false,
          dryRun: false,
          outDir: built.absoluteOut,
          fileCount: built.manifest.fileCount,
          totalBytes: built.manifest.totalBytes,
          manifest: built.manifest,
          manifestPath: path.join(built.absoluteOut, MANIFEST_FILE),
          checksumPath: path.join(built.absoluteOut, CHECKSUM_FILE)
        };
      }
      throw new WbxError('OUTPUT_NOT_EMPTY', `Release output is non-empty and differs: ${built.absoluteOut}. Use a fresh/empty directory.`, { status: 409 });
    }
  }

  const result = {
    status: dryRun ? 'planned' : 'staged',
    changed: true,
    dryRun,
    outDir: built.absoluteOut,
    fileCount: built.manifest.fileCount,
    totalBytes: built.manifest.totalBytes,
    manifest: built.manifest,
    manifestPath: path.join(built.absoluteOut, MANIFEST_FILE),
    checksumPath: path.join(built.absoluteOut, CHECKSUM_FILE)
  };
  if (dryRun) return result;

  ensureDir(built.absoluteOut, { mode: 0o755 });
  for (const rel of [...built.desired.keys()].sort((a, b) => a.localeCompare(b))) {
    const item = built.desired.get(rel);
    const destination = path.join(built.absoluteOut, ...rel.split('/'));
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o755 });
    atomicWriteFile(destination, item.bytes, { mode: item.mode });
  }
  return result;
}

export { verifyReleaseDirectory };

function usage() {
  return `Usage: node scripts/package/release-manifest.mjs --out <new-or-empty-dir> [options]
       node scripts/package/release-manifest.mjs --verify <staged-dir>

Options:
  --root <dir>       Repository root (default cwd)
  --out <dir>        Staging directory (default ./tmp-release-<version>)
  --name <name>      Override package name in manifest
  --version <ver>    Override package version in manifest
  --dry-run          Build the manifest in memory, write nothing
  --verify <dir>     Verify an existing staged directory
  --json             Machine-readable result

No network publish or archive command runs. The script never writes into a
non-empty, differing output directory.`;
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      root: { type: 'string' },
      out: { type: 'string' },
      name: { type: 'string' },
      version: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      verify: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    },
    strict: true,
    allowPositionals: false
  });
  if (values.help) {
    process.stdout.write(usage());
    return;
  }
  if (values.verify) {
    const result = verifyReleaseDirectory(values.verify);
    if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else if (result.ok) process.stdout.write(`verified ${result.checkedFiles} files in ${path.resolve(values.verify)}\n`);
    else {
      process.stdout.write('release verification failed:\n');
      for (const error of result.errors) process.stdout.write(`- ${error}\n`);
    }
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const result = createReleaseManifest({
    root: values.root || process.cwd(),
    outDir: values.out || null,
    name: values.name || null,
    version: values.version || null,
    dryRun: values['dry-run']
  });
  if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    process.stdout.write(`status: ${result.status}\n`);
    process.stdout.write(`output: ${result.outDir}\n`);
    process.stdout.write(`files: ${result.fileCount} (${result.totalBytes} payload bytes)\n`);
    process.stdout.write(`manifest: ${result.manifestPath}\n`);
    process.stdout.write(`checksums: ${result.checksumPath}\n`);
    if (result.dryRun) process.stdout.write('dry-run: no files written\n');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    const payload = { ok: false, code: error.code ?? 'RELEASE_MANIFEST_FAILED', message: error.message };
    if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else process.stderr.write(`${payload.code}: ${payload.message}\n`);
    process.exitCode = 1;
  });
}
