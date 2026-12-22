#!/usr/bin/env node
/**
 * CLI wrapper for the manifest-based Skill installer.
 *
 * Exit codes:
 *   0 success / unchanged / clean plan
 *   1 operational error (I/O, missing manifest or backup)
 *   2 usage error
 *   3 conflict (unmanaged or modified file, changed state, restore conflict)
 *   4 unsafe path, symlink/junction, nesting, invalid manifest or backup
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  planSkillInstall,
  installSkills,
  uninstallSkills,
  restoreSkills,
  SkillInstallerError,
} from './skill-installer.mjs';

const EXIT = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  CONFLICT: 3,
  UNSAFE: 4,
};

const USAGE = `Usage: node scripts/skills/skill-cli.mjs <plan|install|uninstall|restore> [options]

Commands:
  plan       Read-only install plan; never writes to disk
  install    Install or upgrade a Skill directory, writing a manifest and backup
  uninstall  Remove hash-verified managed files and the install manifest
  restore    Restore the target to the state before the latest or selected backup

Options:
  --source <dir>      Source Skill directory (plan, install)
  --target <dir>      Target Skill directory (all commands)
  --backup <dir>      Backup root directory (all commands)
  --scope <name>      Manifest scope (plan, install; default: project)
  --manifest <file>   Manifest path (default: <target>/.wbx-skill-manifest.json)
  --backup-id <id>    Specific backup to restore (restore)
  --force             Replace differing unmanaged files after a full backup (plan, install);
                      never overrides modified managed files or symlinks
  --dry-run           Plan only; write nothing (install, uninstall, restore)
  --json              Print machine-readable JSON on stdout (or stderr for errors)
  --help              Show this help

Exit codes:
  0  success, unchanged, or a clean plan
  1  operational error (I/O, missing manifest or backup)
  2  usage error
  3  conflict (unmanaged or modified file, changed state, restore conflict)
  4  unsafe path, symlink/junction, nesting, invalid manifest or backup

Reports use paths relative to the source/target. Absolute paths are never printed.
`;

const COMMAND_SPECS = {
  plan: {
    values: ['source', 'target', 'backup', 'scope', 'manifest'],
    flags: ['force', 'dry-run', 'json'],
    required: ['source', 'target', 'backup'],
  },
  install: {
    values: ['source', 'target', 'backup', 'scope', 'manifest'],
    flags: ['force', 'dry-run', 'json'],
    required: ['source', 'target', 'backup'],
  },
  uninstall: {
    values: ['target', 'backup', 'manifest'],
    flags: ['dry-run', 'json'],
    required: ['target', 'backup'],
  },
  restore: {
    values: ['target', 'backup', 'manifest', 'backup-id'],
    flags: ['dry-run', 'json'],
    required: ['target', 'backup'],
  },
};

function usageError(message) {
  return new SkillInstallerError('USAGE_ERROR', message, { kind: 'argument' });
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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

function sanitizeDeep(value, roots) {
  if (typeof value === 'string') return sanitizeMessage(value, roots);
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item, roots));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = sanitizeDeep(item, roots);
    return out;
  }
  return value;
}

function parseArgs(argv) {
  if (argv.length === 0) throw usageError('A command is required (plan, install, uninstall, restore)');
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  const command = argv[0];
  const spec = Object.prototype.hasOwnProperty.call(COMMAND_SPECS, command) ? COMMAND_SPECS[command] : null;
  if (!spec) throw usageError(`Unknown command "${command}"`);
  const values = {};
  const flags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('--')) throw usageError(`Unexpected positional argument "${raw}"`);
    const eq = raw.indexOf('=');
    const name = eq === -1 ? raw.slice(2) : raw.slice(2, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    if (!name) throw usageError('Invalid empty option');
    const isValue = spec.values.includes(name);
    const isFlag = spec.flags.includes(name);
    if (!isValue && !isFlag) throw usageError(`Unknown or disallowed option "--${name}" for command "${command}"`);
    if (isFlag) {
      if (inline !== undefined) throw usageError(`Option "--${name}" does not take a value`);
      flags[name] = true;
    } else {
      let value = inline;
      if (value === undefined) {
        value = argv[i + 1];
        if (value === undefined || value.startsWith('--')) throw usageError(`Option "--${name}" requires a value`);
        i += 1;
      }
      if (value.length === 0) throw usageError(`Option "--${name}" requires a non-empty value`);
      values[name] = value;
    }
  }
  for (const required of spec.required) {
    if (!Object.prototype.hasOwnProperty.call(values, required)) {
      throw usageError(`Missing required option "--${required}" for command "${command}"`);
    }
  }
  return { help: false, command, values, flags };
}

function collectRoots(options) {
  const roots = [];
  for (const value of [options.sourceDir, options.targetDir, options.backupDir, options.manifestPath]) {
    if (typeof value === 'string' && value.length > 0) roots.push(path.resolve(value));
  }
  if (typeof options.manifestPath === 'string' && options.manifestPath.length > 0) {
    roots.push(path.dirname(path.resolve(options.manifestPath)));
  }
  return roots;
}

function exitCodeForError(error) {
  if (error instanceof SkillInstallerError) {
    if (error.kind === 'argument') return EXIT.USAGE;
    if (error.kind === 'conflict') return EXIT.CONFLICT;
    if (error.kind === 'unsafe') return EXIT.UNSAFE;
    return EXIT.ERROR;
  }
  return EXIT.ERROR;
}

function exitCodeForResult(result) {
  if (result && Array.isArray(result.conflicts) && result.conflicts.length > 0) {
    return result.conflicts.some((c) => c.kind === 'unsafe') ? EXIT.UNSAFE : EXIT.CONFLICT;
  }
  return EXIT.OK;
}

function errorPayload(error, roots) {
  const payload = {
    ok: false,
    error: {
      code: 'ERROR',
      message: sanitizeMessage(error && error.message ? error.message : String(error), roots),
    },
  };
  if (error instanceof SkillInstallerError) payload.error.code = error.code;
  else if (error && typeof error.code === 'string') payload.error.code = error.code;

  if (error instanceof SkillInstallerError && error.details) {
    if (Array.isArray(error.details.conflicts)) {
      payload.error.conflicts = sanitizeDeep(error.details.conflicts, roots);
    }
    if (typeof error.details.rolledBack === 'boolean') payload.error.rolledBack = error.details.rolledBack;
    if (Array.isArray(error.details.rollbackErrors) && error.details.rollbackErrors.length > 0) {
      payload.error.rollbackErrors = sanitizeDeep(error.details.rollbackErrors, roots);
    }
    if (typeof error.details.backupCleaned === 'boolean') payload.error.backupCleaned = error.details.backupCleaned;
  }
  return payload;
}

function formatPlan(command, result) {
  const lines = [];
  const skill = result.skillName || '-';
  const scope = result.scope || '-';
  const extras = [];
  if (result.backupId) extras.push(`backup=${result.backupId}`);
  if (result.operation) extras.push(`operation=${result.operation}`);
  lines.push(`${command} plan: ${result.status} (skill=${skill}, scope=${scope}${extras.length ? `, ${extras.join(', ')}` : ''})`);
  for (const item of result.items || []) {
    const kind = item.kind === 'directory' ? '[dir] ' : '';
    const reason = item.reason ? ` reason=${item.reason}` : '';
    lines.push(`${item.action} ${kind}${item.path}${reason}`);
  }
  const printedConflictPaths = new Set(
    (result.items || [])
      .filter((item) => item.action === 'conflict')
      .flatMap((item) => [item.path, item.blockingPath].filter(Boolean)),
  );
  for (const conflict of result.conflicts || []) {
    if (printedConflictPaths.has(conflict.path)) continue;
    lines.push(`conflict ${conflict.path} reason=${conflict.reason}`);
  }
  if (result.manifest) {
    let line = `manifest: ${result.manifest.action} (${result.manifest.name})`;
    if (typeof result.manifest.files === 'number') line += `, files=${result.manifest.files}`;
    lines.push(line);
  }
  if (result.directories) {
    if (Array.isArray(result.directories.create) && result.directories.create.length > 0) {
      lines.push(`directories create: ${result.directories.create.join(', ')}`);
    }
    if (Array.isArray(result.directories.remove) && result.directories.remove.length > 0) {
      lines.push(`directories remove: ${result.directories.remove.join(', ')}`);
    }
    if (Array.isArray(result.directories.prune) && result.directories.prune.length > 0) {
      lines.push(`directories prune: ${result.directories.prune.join(', ')}`);
    }
  }
  if ((command === 'install' || command === 'uninstall') && result.backup) {
    const snapshotFiles = result.backup.snapshot && Array.isArray(result.backup.snapshot.files)
      ? result.backup.snapshot.files.length
      : 0;
    lines.push(`backup: ${result.backup.required ? 'planned' : 'not needed'} (snapshot files=${snapshotFiles})`);
  }
  if (result.changed === false && result.ok) lines.push('no changes');
  return `${lines.join('\n')}\n`;
}

function formatResult(command, result) {
  if (command === 'install') {
    if (!result.changed) {
      return `install: unchanged (skill=${result.skillName}, scope=${result.scope})\n`;
    }
    const files = result.files || {};
    return `install: ${result.status} (skill=${result.skillName}, scope=${result.scope}) `
      + `files: created=${files.created?.length ?? 0} updated=${files.updated?.length ?? 0} `
      + `replaced=${files.replaced?.length ?? 0} removed=${files.removed?.length ?? 0} `
      + `identical=${files.identical?.length ?? 0} backup=${result.backup?.id ?? '-'} `
      + `manifest=${result.manifest?.name ?? '-'}\n`;
  }
  if (command === 'uninstall') {
    const deleted = result.files?.deleted?.length ?? result.toDelete?.length ?? 0;
    const missing = result.files?.missing?.length ?? result.missing?.length ?? 0;
    return `uninstall: ${result.status} files: deleted=${deleted} missing=${missing} `
      + `backup=${result.backup?.id ?? '-'} manifest=${result.manifest?.name ?? '-'}\n`;
  }
  if (command === 'restore') {
    return `restore: ${result.status} backup=${result.backupId} operation=${result.operation} `
      + `files: restored=${result.files?.restored?.length ?? 0} deleted=${result.files?.deleted?.length ?? 0} `
      + `manifest=${result.manifest?.action ?? '-'}\n`;
  }
  return `${JSON.stringify(result)}\n`;
}

function main(argv) {
  let parsed;
  let roots = [];
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    if (argv.includes('--json')) {
      process.stderr.write(`${JSON.stringify(errorPayload(error, []), null, 2)}\n`);
    } else {
      process.stderr.write(`error: ${error.message}\n`);
    }
    return exitCodeForError(error);
  }
  if (parsed.help) {
    process.stdout.write(USAGE);
    return EXIT.OK;
  }

  const { command, values, flags } = parsed;
  const options = {
    sourceDir: values.source,
    targetDir: values.target,
    backupDir: values.backup,
    scope: values.scope,
    manifestPath: values.manifest,
    backupId: values['backup-id'],
  };
  roots = collectRoots(options);
  const json = flags.json === true;
  const dryRun = flags['dry-run'] === true;
  const force = flags.force === true;

  try {
    let result;
    if (command === 'plan') {
      result = planSkillInstall({
        sourceDir: options.sourceDir,
        targetDir: options.targetDir,
        backupDir: options.backupDir,
        scope: options.scope,
        manifestPath: options.manifestPath,
        force,
      });
    } else if (command === 'install') {
      result = installSkills({
        sourceDir: options.sourceDir,
        targetDir: options.targetDir,
        backupDir: options.backupDir,
        scope: options.scope,
        manifestPath: options.manifestPath,
        force,
        dryRun,
      });
    } else if (command === 'uninstall') {
      result = uninstallSkills({
        targetDir: options.targetDir,
        backupDir: options.backupDir,
        manifestPath: options.manifestPath,
        dryRun,
      });
    } else if (command === 'restore') {
      result = restoreSkills({
        targetDir: options.targetDir,
        backupDir: options.backupDir,
        manifestPath: options.manifestPath,
        backupId: options.backupId,
        dryRun,
      });
    } else {
      throw usageError(`Unknown command "${command}"`);
    }
    const safeResult = sanitizeDeep(result, roots);
    if (json) {
      process.stdout.write(`${JSON.stringify(safeResult, null, 2)}\n`);
    } else {
      process.stdout.write(result.readOnly === true ? formatPlan(command, safeResult) : formatResult(command, safeResult));
    }
    return exitCodeForResult(result);
  } catch (error) {
    const payload = errorPayload(error, roots);
    if (json) {
      process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stderr.write(`error: ${payload.error.message} (code=${payload.error.code})\n`);
      for (const conflict of payload.error.conflicts || []) {
        process.stderr.write(`conflict: ${conflict.path} (${conflict.reason})\n`);
      }
    }
    return exitCodeForError(error);
  }
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exitCode = main(process.argv.slice(2));
}
