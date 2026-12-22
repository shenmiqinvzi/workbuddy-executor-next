import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { WbxError } from '../../src/util.mjs';
import { atomicWriteFile, chmodBestEffort, ensureDir, sha256, uniqueId } from '../upgrade/lib/safe-fs.mjs';

export const DEFAULT_SERVER_NAME = 'workbuddy-executor-next';
export const CODEX_START = '# >>> wbx-gateway MCP managed block >>>';
export const CODEX_END = '# <<< wbx-gateway MCP managed block <<<';
export const DEFAULT_PACKAGE_ENTRY = fileURLToPath(new URL('../../bin/wbx.mjs', import.meta.url));

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DSH_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

function assertServerName(name, dsh = false) {
  if (typeof name !== 'string' || !(dsh ? DSH_SERVER_NAME_PATTERN : SERVER_NAME_PATTERN).test(name)) {
    throw new WbxError('INVALID_SERVER_NAME', dsh
      ? 'DSH MCP serverName must match [A-Za-z0-9_-]{1,32}'
      : 'MCP server name must match [A-Za-z0-9_-]{1,64}', { status: 400 });
  }
}

export function defaultMcpEntry({ nodePath = process.execPath, entryPath = DEFAULT_PACKAGE_ENTRY, configPath, client = 'json' } = {}) {
  if (!configPath) throw new WbxError('CONFIG_REQUIRED', 'configPath is required to build the MCP server entry', { status: 400 });
  const entry = {
    command: path.resolve(nodePath),
    args: [path.resolve(entryPath), 'mcp', '--config', path.resolve(configPath)]
  };
  if (client === 'vscode') return { type: 'stdio', ...entry };
  return entry;
}

function backupRootFor(targetPath, backupRoot) {
  return backupRoot ? path.resolve(backupRoot) : path.join(path.dirname(path.resolve(targetPath)), '.wbx-backups', 'mcp');
}

function makeBackup({ targetPath, backupRoot, client, now, files }) {
  const id = uniqueId(now);
  const root = backupRootFor(targetPath, backupRoot);
  const backupDir = path.join(root, id);
  ensureDir(root, { mode: 0o700 });
  fs.mkdirSync(backupDir, { mode: 0o700 });
  const entries = [];
  for (const file of files) {
    const fileName = path.basename(file.path);
    const destination = path.join(backupDir, fileName);
    fs.writeFileSync(destination, file.bytes, { mode: 0o600 });
    chmodBestEffort(destination, 0o600);
    entries.push({ originalPath: file.path, fileName, bytes: file.bytes.length, sha256: sha256(file.bytes) });
  }
  const metadata = {
    schemaVersion: 1,
    kind: 'wbx-mcp-config-backup',
    id,
    createdAt: now.toISOString(),
    client,
    targetPath: path.resolve(targetPath),
    files: entries
  };
  atomicWriteFile(path.join(backupDir, 'backup.json'), `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
  return { id, backupDir, metadataPath: path.join(backupDir, 'backup.json'), metadata, files: entries };
}

function writeTarget(targetPath, content, existingMode = null) {
  ensureDir(path.dirname(targetPath), { mode: 0o700 });
  const mode = existingMode || 0o600;
  atomicWriteFile(targetPath, content, { mode });
  chmodBestEffort(targetPath, mode);
}

function detectJsonFormat(text) {
  const hasBom = text.charCodeAt(0) === 0xFEFF;
  const clean = hasBom ? text.slice(1) : text;
  const eol = clean.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = /\r?\n$/.test(clean);
  const singleLine = !clean.includes('\n');
  let indent = '  ';
  if (!singleLine) {
    const match = clean.match(/^([ \t]+)"/m);
    if (match) indent = match[1];
    else indent = '  ';
  } else {
    indent = '';
  }
  return { hasBom, eol, trailingNewline, indent };
}

function formatJsonLike(text, value, fallback = { hasBom: false, eol: '\n', trailingNewline: true, indent: '  ' }) {
  const format = text === null ? fallback : detectJsonFormat(text);
  const minified = format.indent === '';
  let body = JSON.stringify(value, null, minified ? 0 : format.indent);
  if (format.eol === '\r\n') body = body.replace(/\n/g, '\r\n');
  if (format.trailingNewline || text === null) body += format.eol;
  return `${format.hasBom ? '\uFEFF' : ''}${body}`;
}

/**
 * Merge one stdio MCP server into a JSON config. Unknown keys and other
 * servers are preserved. Conflicting user entries are not replaced unless
 * force is true, and the pre-change bytes are backed up first.
 */
export function configureJsonMcp({
  targetPath,
  rootKey = 'mcpServers',
  serverName = DEFAULT_SERVER_NAME,
  entry,
  client = 'json',
  force = false,
  dryRun = false,
  backupRoot = null,
  now = new Date()
} = {}) {
  if (!targetPath) throw new WbxError('CONFIG_REQUIRED', 'targetPath is required', { status: 400 });
  assertServerName(serverName);
  if (!['mcpServers', 'servers'].includes(rootKey)) {
    throw new WbxError('INVALID_ROOT_KEY', 'rootKey must be "mcpServers" or "servers"', { status: 400 });
  }
  if (!entry || typeof entry.command !== 'string' || !Array.isArray(entry.args)) {
    throw new WbxError('INVALID_MCP_ENTRY', 'entry must contain command and args', { status: 400 });
  }
  const absoluteTarget = path.resolve(targetPath);
  const exists = fs.existsSync(absoluteTarget);
  const original = exists ? fs.readFileSync(absoluteTarget, 'utf8') : null;
  let root;
  if (exists) {
    try {
      root = JSON.parse(original.replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new WbxError('MCP_CONFIG_INVALID', `Existing JSON config is not parseable (${absoluteTarget}): ${error.message}`, { status: 400 });
    }
  } else {
    root = {};
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    throw new WbxError('MCP_CONFIG_INVALID', `Config root must be a JSON object: ${absoluteTarget}`, { status: 400 });
  }
  if (root[rootKey] !== undefined && (!root[rootKey] || typeof root[rootKey] !== 'object' || Array.isArray(root[rootKey]))) {
    throw new WbxError('MCP_CONFIG_INVALID', `"${rootKey}" must be a JSON object in ${absoluteTarget}`, { status: 400 });
  }
  root[rootKey] ||= {};
  const existing = root[rootKey][serverName];
  if (isDeepStrictEqual(existing, entry)) {
    return { status: 'unchanged', changed: false, dryRun, client, targetPath: absoluteTarget, rootKey, serverName, entry, backup: null };
  }
  if (existing !== undefined && !force) {
    throw new WbxError('MCP_ENTRY_EXISTS', `MCP server "${serverName}" already exists with a different definition in ${absoluteTarget}; pass --force to replace it`, { status: 409 });
  }
  root[rootKey][serverName] = entry;
  const updated = formatJsonLike(original, root);
  if (dryRun) {
    return { status: 'planned', changed: true, dryRun: true, client, targetPath: absoluteTarget, rootKey, serverName, entry, backup: exists ? { planned: true } : null };
  }
  let backup = null;
  if (exists) {
    backup = makeBackup({ targetPath: absoluteTarget, backupRoot, client, now, files: [{ path: absoluteTarget, bytes: fs.readFileSync(absoluteTarget) }] });
  }
  writeTarget(absoluteTarget, updated, exists ? (fs.statSync(absoluteTarget).mode & 0o777) : 0o600);
  return { status: 'updated', changed: true, dryRun: false, client, targetPath: absoluteTarget, rootKey, serverName, entry, backup };
}

function codexBlock({ serverName, command, args, eol = '\n' }) {
  const lines = [
    CODEX_START,
    `[mcp_servers.${serverName}]`,
    `command = ${JSON.stringify(command)}`,
    `args = [${args.map((item) => JSON.stringify(item)).join(', ')}]`,
    CODEX_END
  ];
  return lines.join(eol);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Codex CLI stores MCP servers in config.toml. This helper owns only one
 * marked table. It appends that table to unrelated existing TOML content and
 * refuses to edit an unmanaged table with the same server name.
 */
export function configureCodexMcp({
  targetPath,
  serverName = DEFAULT_SERVER_NAME,
  command = process.execPath,
  args,
  dryRun = false,
  backupRoot = null,
  now = new Date()
} = {}) {
  if (!targetPath) throw new WbxError('CONFIG_REQUIRED', 'targetPath is required', { status: 400 });
  assertServerName(serverName);
  if (typeof command !== 'string' || !Array.isArray(args)) throw new WbxError('INVALID_MCP_ENTRY', 'command and args are required', { status: 400 });
  const absoluteTarget = path.resolve(targetPath);
  const exists = fs.existsSync(absoluteTarget);
  const original = exists ? fs.readFileSync(absoluteTarget, 'utf8') : '';
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const block = codexBlock({ serverName, command: path.resolve(command), args: args.map((item) => String(item)), eol });
  const managed = new RegExp(`${escapeRegExp(CODEX_START)}\\r?\\n[\\s\\S]*?${escapeRegExp(CODEX_END)}`);
  const matches = original.match(new RegExp(managed.source, 'g')) ?? [];
  if (matches.length > 1) {
    throw new WbxError('MCP_CONFIG_INVALID', `Multiple managed MCP blocks found in ${absoluteTarget}; fix the file manually`, { status: 400 });
  }
  let updated;
  if (matches.length === 1) {
    updated = original.replace(managed, () => block);
  } else {
    const escaped = escapeRegExp(serverName);
    const header = new RegExp(`^[ \\t]*\\[[ \\t]*mcp_servers\\.(?:${escaped}|"${escaped}"|'${escaped}')(?:\\]|\\.)`, 'm');
    if (header.test(original)) {
      throw new WbxError('MCP_ENTRY_EXISTS', `An unmanaged [mcp_servers.${serverName}] table already exists in ${absoluteTarget}; move or remove it before re-running`, { status: 409 });
    }
    let prefix = original;
    if (prefix.length > 0) {
      if (!prefix.endsWith(eol)) prefix += eol;
      if (!prefix.endsWith(eol + eol)) prefix += eol;
    }
    updated = `${prefix}${block}${eol}`;
  }
  if (exists && updated === original) {
    return { status: 'unchanged', changed: false, dryRun, client: 'codex', targetPath: absoluteTarget, serverName, backup: null };
  }
  if (dryRun) {
    return { status: 'planned', changed: true, dryRun: true, client: 'codex', targetPath: absoluteTarget, serverName, content: updated, backup: exists ? { planned: true } : null };
  }
  let backup = null;
  if (exists) {
    backup = makeBackup({ targetPath: absoluteTarget, backupRoot, client: 'codex', now, files: [{ path: absoluteTarget, bytes: fs.readFileSync(absoluteTarget) }] });
  }
  writeTarget(absoluteTarget, updated, exists ? (fs.statSync(absoluteTarget).mode & 0o777) : 0o600);
  return { status: 'updated', changed: true, dryRun: false, client: 'codex', targetPath: absoluteTarget, serverName, backup };
}

function dshMcpPackageJson() {
  return {
    name: 'wbx-gateway-dsh-mcp',
    version: '0.1.0',
    private: true,
    description: 'DeepSeek Harness bundle that registers the wbx gateway as a stdio MCP server',
    type: 'module',
    files: ['cordis.patch.yml'],
    dsh: { bundle: { patch: './cordis.patch.yml' } }
  };
}

function dshMcpPatch({ serverName, command, args }) {
  const argLines = args.map((item) => `          - ${JSON.stringify(item)}`).join('\n');
  return `- insert:
    - id: wbx-gateway-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: ${JSON.stringify(serverName)}
        transport: stdio
        command: ${JSON.stringify(command)}
        args:
${argLines}
        failOnStartupError: true
`;
}

/**
 * Create a DSH (DeepSeek Harness) plugin bundle that only injects the
 * @deepseek-ai/dsh-mcp-client configuration. DSH does not consume a generic
 * mcpServers JSON file; its plugin patch is the installable native form.
 */
export function createDshMcpBundle({
  outDir,
  serverName = 'workbuddy-executor-next',
  command = process.execPath,
  args,
  dryRun = false,
  force = false,
  backupRoot = null,
  now = new Date()
} = {}) {
  if (!outDir) throw new WbxError('OUTPUT_REQUIRED', 'outDir is required for the DSH MCP bundle', { status: 400 });
  assertServerName(serverName, true);
  if (typeof command !== 'string' || !Array.isArray(args)) throw new WbxError('INVALID_MCP_ENTRY', 'command and args are required', { status: 400 });
  const absoluteOut = path.resolve(outDir);
  const files = [
    { path: path.join(absoluteOut, 'package.json'), content: `${JSON.stringify(dshMcpPackageJson(), null, 2)}\n` },
    { path: path.join(absoluteOut, 'cordis.patch.yml'), content: dshMcpPatch({ serverName, command: path.resolve(command), args: args.map(String) }) }
  ];
  const existing = files.map((file) => (fs.existsSync(file.path) ? fs.readFileSync(file.path, 'utf8') : null));
  if (existing.every((content, index) => content === files[index].content)) {
    return { status: 'unchanged', changed: false, dryRun, client: 'dsh', targetPath: absoluteOut, serverName, files: files.map((file) => file.path), backup: null };
  }
  const conflicts = files.filter((file, index) => existing[index] !== null && existing[index] !== file.content);
  if (conflicts.length > 0 && !force) {
    throw new WbxError('DSH_BUNDLE_EXISTS', `Generated files differ in ${absoluteOut}; pass --force to replace only ${files.map((file) => path.basename(file.path)).join(' and ')}`, { status: 409 });
  }
  if (dryRun) {
    return { status: 'planned', changed: true, dryRun: true, client: 'dsh', targetPath: absoluteOut, serverName, files: files.map((file) => file.path), backup: conflicts.length || existing.some(Boolean) ? { planned: true } : null };
  }
  let backup = null;
  const previousFiles = files
    .map((file, index) => (existing[index] === null ? null : { path: file.path, bytes: fs.readFileSync(file.path) }))
    .filter(Boolean);
  if (previousFiles.length > 0) {
    backup = makeBackup({ targetPath: absoluteOut, backupRoot, client: 'dsh-mcp-bundle', now, files: previousFiles });
  }
  ensureDir(absoluteOut, { mode: 0o700 });
  for (const file of files) writeTarget(file.path, file.content, 0o600);
  return { status: 'updated', changed: true, dryRun: false, client: 'dsh', targetPath: absoluteOut, serverName, files: files.map((file) => file.path), backup };
}

export function resolveClientConfigPath({ client, env = process.env, platform = process.platform, home = null, cwd = process.cwd() } = {}) {
  const homeDir = home || env.HOME || env.USERPROFILE || os.homedir();
  // The plan can be produced for another platform, so use that platform's
  // path separator instead of the host's.
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (client === 'cursor') return pathApi.join(homeDir, '.cursor', 'mcp.json');
  if (client === 'vscode') return pathApi.join(cwd, '.vscode', 'mcp.json');
  if (client === 'claude') {
    if (platform === 'win32') return pathApi.join(env.APPDATA || pathApi.join(homeDir, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
    if (platform === 'darwin') return pathApi.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
    return pathApi.join(env.XDG_CONFIG_HOME || pathApi.join(homeDir, '.config'), 'Claude', 'claude_desktop_config.json');
  }
  if (client === 'codex') {
    const codexHome = env.CODEX_HOME || pathApi.join(homeDir, '.codex');
    return pathApi.join(codexHome, 'config.toml');
  }
  return null;
}
