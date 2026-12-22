import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  planSkillInstall,
  installSkills,
  uninstallSkills,
  restoreSkills,
  SkillInstallerError,
  MANIFEST_FILENAME,
  MANIFEST_KIND,
  BACKUP_KIND,
} from '../scripts/skills/skill-installer.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO_ROOT, 'scripts', 'skills', 'skill-cli.mjs');
const NODE_ARGS = ['--disable-warning=ExperimentalWarning'];

const BASE_FILES = {
  'SKILL.md': '# 测试技能\n\n支持中文、空格与 UTF-8 路径。\n',
  'references/使用 说明.md': '## 参考资料\n\n- 第一项\n',
  'templates/config.json': '{\n  "名称": "测试",\n  "enabled": true\n}\n',
};

const BASE_FILE_PATHS = ['SKILL.md', 'references/使用 说明.md', 'templates/config.json'];

// Report list ordering mirrors the installer's platform-aware relative-path comparator.
function sortRel(values) {
  const key = (rel) => (process.platform === 'win32' ? rel.toLowerCase() : rel);
  return [...values].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

/* -------------------------------------------------------------------------- */
/* Test helpers                                                                */
/* -------------------------------------------------------------------------- */

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-installer-skills-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort retry after clearing read-only bits left by a failed probe.
      const chmodWalk = (abs) => {
        let st;
        try { st = fs.lstatSync(abs); } catch { return; }
        if (st.isSymbolicLink()) return;
        if (st.isDirectory()) {
          for (const name of fs.readdirSync(abs)) chmodWalk(path.join(abs, name));
        } else if (st.isFile()) {
          try { fs.chmodSync(abs, 0o666); } catch { /* ignore */ }
        }
      };
      try { chmodWalk(dir); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
  return dir;
}

function makeLayout(root) {
  const sourceDir = path.join(root, '中文 源 目录', '技能 名称');
  const targetDir = path.join(root, '中文 目标 目录', '技能 名称');
  const backupDir = path.join(root, '中文 备份 目录');
  return {
    sourceDir,
    targetDir,
    backupDir,
    manifestPath: path.join(targetDir, MANIFEST_FILENAME),
  };
}

function resetDirectory(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function writeFiles(root, entries) {
  for (const [rel, content] of Object.entries(entries)) {
    const abs = path.join(root, ...rel.split('/'));
    if (content === null) {
      fs.mkdirSync(abs, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
  }
}

function populateBaseSource(sourceDir) {
  resetDirectory(sourceDir);
  writeFiles(sourceDir, BASE_FILES);
  fs.mkdirSync(path.join(sourceDir, '空 目录'), { recursive: true });
}

function listRegularFiles(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (abs, rel) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const childAbs = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(childAbs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(childAbs, childRel);
      else if (st.isFile()) out.push(childRel);
    }
  };
  walk(root, '');
  return out.sort();
}

function readTree(root) {
  const out = {};
  if (!fs.existsSync(root)) return out;
  const rootStat = fs.lstatSync(root);
  if (rootStat.isSymbolicLink()) return { '': { type: 'symlink' } };
  if (!rootStat.isDirectory()) return { '': { type: 'file' } };
  const walk = (abs, rel) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const childAbs = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(childAbs);
      if (st.isSymbolicLink()) {
        out[childRel] = { type: 'symlink' };
      } else if (st.isDirectory()) {
        out[`${childRel}/`] = { type: 'dir' };
        walk(childAbs, childRel);
      } else if (st.isFile()) {
        out[childRel] = { type: 'file', base64: fs.readFileSync(childAbs).toString('base64') };
      } else {
        out[childRel] = { type: 'other' };
      }
    }
  };
  walk(root, '');
  return out;
}

function backupIds(backupDir) {
  if (!fs.existsSync(backupDir)) return [];
  return fs.readdirSync(backupDir)
    .filter((name) => fs.existsSync(path.join(backupDir, name, 'manifest.json')))
    .sort();
}

function readBackupManifest(backupDir, id) {
  return JSON.parse(fs.readFileSync(path.join(backupDir, id, 'manifest.json'), 'utf8'));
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

function checksumOf(obj) {
  const copy = { ...obj };
  delete copy.checksum;
  return sha256Hex(Buffer.from(canonicalStringify(copy), 'utf8'));
}

function rewriteJsonChecksum(file, mutate) {
  const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
  mutate(obj);
  obj.checksum = checksumOf(obj);
  fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  return obj;
}

function isInstallerError(error, code, kind) {
  return error instanceof SkillInstallerError
    && (code === undefined || error.code === code)
    && (kind === undefined || error.kind === kind);
}

function runCli(args) {
  const res = spawnSync(process.execPath, [...NODE_ARGS, CLI, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, error: res.error };
}

function assertNoAbsolutePaths(text, roots) {
  const lower = text.toLowerCase();
  for (const root of roots) {
    assert.ok(!lower.includes(root.toLowerCase()), `report leaked absolute path: ${root}`);
  }
  assert.ok(!/[A-Za-z]:[\\/]/.test(text), 'report leaked a Windows drive path');
  assert.ok(!/\\\\[^\\\s]+\\/.test(text), 'report leaked a UNC path');
}

function makeDirLinkOrSkip(t, targetAbs, linkAbs) {
  try {
    fs.symlinkSync(targetAbs, linkAbs, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'EINVAL'].includes(error.code)) {
      t.skip(`directory symlink/junction creation is not supported here (${error.code})`);
      return false;
    }
    throw error;
  }
}

function renameOverReadonlyBlocked(root) {
  const probeDir = fs.mkdtempSync(path.join(root, 'rename-probe-'));
  const target = path.join(probeDir, 'target.txt');
  const tmp = path.join(probeDir, 'tmp.txt');
  fs.writeFileSync(target, 'old');
  fs.writeFileSync(tmp, 'new');
  fs.chmodSync(target, 0o444);
  let blocked = false;
  try {
    fs.renameSync(tmp, target);
  } catch {
    blocked = true;
  } finally {
    try { fs.chmodSync(target, 0o644); } catch { /* ignore */ }
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
  return blocked;
}

function unlinkReadonlyBlocked(root) {
  const probeDir = fs.mkdtempSync(path.join(root, 'unlink-probe-'));
  const target = path.join(probeDir, 'target.txt');
  fs.writeFileSync(target, 'old');
  fs.chmodSync(target, 0o444);
  let blocked = false;
  try {
    fs.unlinkSync(target);
  } catch {
    blocked = true;
  } finally {
    try { fs.chmodSync(target, 0o644); } catch { /* ignore */ }
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
  return blocked;
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

test('plan is read-only; fresh install copies UTF-8 tree and repeats idempotently', (t) => {
  const root = tempDir(t);
  const { sourceDir, targetDir, backupDir, manifestPath } = makeLayout(root);
  populateBaseSource(sourceDir);

  const plan = planSkillInstall({ sourceDir, targetDir, backupDir, scope: 'user' });
  assert.equal(plan.ok, true);
  assert.equal(plan.status, 'planned');
  assert.equal(plan.readOnly, true);
  assert.equal(plan.changed, true);
  assert.equal(plan.scope, 'user');
  assert.equal(plan.skillName, '技能 名称');
  assert.deepEqual(plan.toCreate, sortRel(BASE_FILE_PATHS));
  assert.deepEqual(plan.toUpdate, []);
  assert.deepEqual(plan.toRemove, []);
  assert.deepEqual(plan.identical, []);
  assert.deepEqual(plan.needBackup, []);
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.manifest.action, 'create');
  assert.equal(plan.manifest.files, 3);
  assert.equal(plan.backup.required, true);
  assert.deepEqual(plan.backup.snapshot.files, []);
  assert.deepEqual(plan.backup.snapshot.symlinks, []);
  assert.equal(plan.backup.snapshot.manifest, false);
  assert.deepEqual(plan.directories.create, ['references', 'templates', '空 目录']);
  assert.equal(fs.existsSync(targetDir), false);
  assert.equal(fs.existsSync(path.dirname(targetDir)), false, 'plan must not create target parents');
  assert.equal(fs.existsSync(backupDir), false, 'plan must not create backups');
  assertNoAbsolutePaths(JSON.stringify(plan), [root]);

  const installed = installSkills({ sourceDir, targetDir, backupDir, scope: 'user' });
  assert.equal(installed.ok, true);
  assert.equal(installed.status, 'installed');
  assert.equal(installed.changed, true);
  assert.equal(installed.dryRun, false);
  assert.equal(installed.operation, 'install');
  assert.equal(installed.scope, 'user');
  assert.equal(installed.sourceName, '技能 名称');
  assert.equal(installed.targetName, '技能 名称');
  assert.deepEqual(installed.files.created, sortRel(BASE_FILE_PATHS));
  assert.deepEqual(installed.files.updated, []);
  assert.deepEqual(installed.files.replaced, []);
  assert.deepEqual(installed.files.removed, []);
  assert.equal(installed.backup.operation, 'install');
  assert.equal(installed.backup.files, 0);
  assert.match(installed.backup.id, /^\d{8}T\d{9}Z-\d{4}-[0-9a-f]{8}$/);
  assertNoAbsolutePaths(JSON.stringify(installed), [root]);

  assert.deepEqual(listRegularFiles(sourceDir), BASE_FILE_PATHS);
  assert.deepEqual(listRegularFiles(targetDir), [...BASE_FILE_PATHS, MANIFEST_FILENAME].sort());
  for (const rel of BASE_FILE_PATHS) {
    assert.deepEqual(
      fs.readFileSync(path.join(targetDir, ...rel.split('/'))),
      fs.readFileSync(path.join(sourceDir, ...rel.split('/'))),
    );
  }
  assert.equal(fs.statSync(path.join(targetDir, '空 目录')).isDirectory(), true);

  const rawManifest = fs.readFileSync(manifestPath);
  const manifestText = rawManifest.toString('utf8');
  assert.equal(manifestText.charCodeAt(0), 0x7b, 'manifest must be UTF-8 JSON without BOM');
  assert.ok(manifestText.includes('使用 说明.md'), 'manifest should contain raw UTF-8 names');
  assert.ok(manifestText.endsWith('\n'));
  assert.equal(rawManifest.equals(Buffer.from(manifestText, 'utf8')), true);
  const manifest = JSON.parse(manifestText);
  assert.equal(manifest.kind, MANIFEST_KIND);
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.scope, 'user');
  assert.equal(manifest.skillName, '技能 名称');
  assert.equal(manifest.sourceName, '技能 名称');
  assert.equal(manifest.targetName, '技能 名称');
  assert.equal(manifest.targetId, plan.targetId);
  assert.equal(manifest.files.length, 3);
  for (const entry of manifest.files) {
    assert.match(entry.sha256, /^[0-9a-f]{64}$/);
    assert.equal(entry.source, entry.target);
    assert.ok(entry.size > 0);
    assert.ok(BASE_FILE_PATHS.includes(entry.target));
  }
  assert.deepEqual(manifest.files.map((f) => f.target), BASE_FILE_PATHS);
  assert.deepEqual(manifest.directories, ['references', 'templates', '空 目录']);
  assert.deepEqual(manifest.createdDirectories, ['references', 'templates', '空 目录']);
  assert.ok(!Number.isNaN(Date.parse(manifest.installedAt)));
  assert.equal(manifest.installedAt, manifest.updatedAt);
  assert.equal(manifest.checksum, checksumOf(manifest));

  assert.deepEqual(backupIds(backupDir), [installed.backup.id]);
  const backupDirAbs = path.join(backupDir, installed.backup.id);
  const backupManifest = readBackupManifest(backupDir, installed.backup.id);
  assert.equal(backupManifest.kind, BACKUP_KIND);
  assert.equal(backupManifest.operation, 'install');
  assert.equal(backupManifest.scope, 'user');
  assert.equal(backupManifest.skillName, '技能 名称');
  assert.equal(backupManifest.before.entries.length, 0);
  assert.equal(backupManifest.after.managedFiles.length, 3);
  assert.deepEqual(backupManifest.touchedFiles, BASE_FILE_PATHS);
  assert.deepEqual(backupManifest.createdDirectories, ['references', 'templates', '空 目录']);
  assert.deepEqual(backupManifest.removedDirectories, []);
  assert.equal(backupManifest.manifest.beforePresent, false);
  assert.equal(backupManifest.manifest.afterPresent, true);
  assert.equal(backupManifest.checksum, checksumOf(backupManifest));
  assert.equal(fs.existsSync(path.join(backupDirAbs, 'manifest-before.json')), false);
  assert.equal(
    fs.readFileSync(path.join(backupDirAbs, 'manifest-after.json')).equals(rawManifest),
    true,
  );

  const beforeRepeat = readTree(targetDir);
  const idsBeforeRepeat = backupIds(backupDir);
  const again = installSkills({ sourceDir, targetDir, backupDir, scope: 'user' });
  assert.equal(again.status, 'unchanged');
  assert.equal(again.changed, false);
  assert.equal(again.operation, null);
  assert.equal(again.backup, null);
  assert.deepEqual(again.files.created, []);
  assert.deepEqual(again.files.updated, []);
  assert.deepEqual(again.files.removed, []);
  assert.deepEqual(readTree(targetDir), beforeRepeat);
  assert.equal(fs.readFileSync(manifestPath).equals(rawManifest), true);
  assert.deepEqual(backupIds(backupDir), idsBeforeRepeat);

  const planAgain = planSkillInstall({ sourceDir, targetDir, backupDir, scope: 'user' });
  assert.equal(planAgain.ok, true);
  assert.equal(planAgain.status, 'unchanged');
  assert.equal(planAgain.changed, false);
  assert.equal(planAgain.manifest.action, 'unchanged');
  assert.deepEqual(planAgain.conflicts, []);
  assert.deepEqual(planAgain.identical, sortRel(BASE_FILE_PATHS));
  assert.deepEqual(planAgain.toCreate, []);
  assert.deepEqual(planAgain.needBackup, []);
  assert.deepEqual(readTree(targetDir), beforeRepeat);

  const dryRepeat = installSkills({ sourceDir, targetDir, backupDir, scope: 'user', dryRun: true });
  assert.equal(dryRepeat.readOnly, true);
  assert.equal(dryRepeat.status, 'unchanged');
  assert.deepEqual(readTree(targetDir), beforeRepeat);
  assert.deepEqual(backupIds(backupDir), idsBeforeRepeat);
});

test('upgrade backs up the full target, removes verified stale files, and restore reverts byte-for-byte', (t) => {
  const root = tempDir(t);
  const { sourceDir, targetDir, backupDir, manifestPath } = makeLayout(root);
  resetDirectory(sourceDir);
  writeFiles(sourceDir, {
    'SKILL.md': '# 技能 v1\n',
    'old/遗留下来的文件.txt': '旧文件 v1\n',
    'references/guide.md': '指南 v1\n',
    'templates/config.json': '{"v":1}\n',
    '空 目录': null,
  });
  writeFiles(targetDir, { 'notes/用户 笔记.txt': '用户自己的笔记 v1\n' });

  const v1 = installSkills({ sourceDir, targetDir, backupDir, scope: 'project' });
  assert.equal(v1.status, 'installed');
  const v1ManifestBytes = fs.readFileSync(manifestPath);
  const v1Tree = readTree(targetDir);
  assert.equal(v1Tree['notes/用户 笔记.txt'].base64, Buffer.from('用户自己的笔记 v1\n').toString('base64'));

  // v2: modify two files, remove two files, add two files and a new directory.
  resetDirectory(sourceDir);
  writeFiles(sourceDir, {
    'SKILL.md': '# 技能 v2\n\n升级后的内容，包含更多中文与符号 ✓。\n',
    'references/guide.md': '指南 v2：替换旧参考资料。\n',
    'templates/keep.txt': '保留模板；\n',
    'new/新增 文件.md': '新增内容。\n',
    '空 目录': null,
  });

  const plan = planSkillInstall({ sourceDir, targetDir, backupDir, scope: 'project' });
  assert.equal(plan.ok, true);
  assert.equal(plan.status, 'planned');
  assert.deepEqual(plan.toUpdate, sortRel(['SKILL.md', 'references/guide.md']));
  assert.deepEqual(plan.toCreate, ['new/新增 文件.md', 'templates/keep.txt']);
  assert.deepEqual(plan.toRemove, ['old/遗留下来的文件.txt', 'templates/config.json']);
  assert.deepEqual(plan.needBackup, sortRel([
    'SKILL.md',
    'old/遗留下来的文件.txt',
    'references/guide.md',
    'templates/config.json',
  ]));
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.directories.create, ['new']);
  assert.ok(plan.backup.snapshot.files.includes('notes/用户 笔记.txt'));
  assert.ok(plan.backup.snapshot.files.includes('old/遗留下来的文件.txt'));
  assert.equal(plan.manifest.action, 'update');

  const upgraded = installSkills({ sourceDir, targetDir, backupDir, scope: 'project' });
  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.status, 'upgraded');
  assert.equal(upgraded.operation, 'upgrade');
  assert.deepEqual(upgraded.files.updated, sortRel(['SKILL.md', 'references/guide.md']));
  assert.deepEqual(upgraded.files.created, ['new/新增 文件.md', 'templates/keep.txt']);
  assert.deepEqual(upgraded.files.removed, ['old/遗留下来的文件.txt', 'templates/config.json']);
  assert.deepEqual(upgraded.files.replaced, []);
  assert.ok(upgraded.backup.id);
  assert.notEqual(upgraded.backup.id, v1.backup.id);
  assertNoAbsolutePaths(JSON.stringify(upgraded), [root]);

  assert.equal(fs.readFileSync(path.join(targetDir, 'SKILL.md'), 'utf8'), '# 技能 v2\n\n升级后的内容，包含更多中文与符号 ✓。\n');
  assert.equal(fs.readFileSync(path.join(targetDir, 'references/guide.md'), 'utf8'), '指南 v2：替换旧参考资料。\n');
  assert.equal(fs.readFileSync(path.join(targetDir, 'templates/keep.txt'), 'utf8'), '保留模板；\n');
  assert.equal(fs.readFileSync(path.join(targetDir, 'new/新增 文件.md'), 'utf8'), '新增内容。\n');
  assert.equal(fs.existsSync(path.join(targetDir, 'old/遗留下来的文件.txt')), false);
  assert.equal(fs.existsSync(path.join(targetDir, 'templates/config.json')), false);
  assert.equal(fs.readFileSync(path.join(targetDir, 'notes/用户 笔记.txt'), 'utf8'), '用户自己的笔记 v1\n');

  const v2ManifestBytes = fs.readFileSync(manifestPath);
  const v2Manifest = JSON.parse(v2ManifestBytes.toString('utf8'));
  assert.equal(v2Manifest.files.length, 4);
  assert.ok(!v2Manifest.files.some((f) => f.target === 'notes/用户 笔记.txt'));
  assert.equal(v2Manifest.checksum, checksumOf(v2Manifest));

  const upgradeBackup = readBackupManifest(backupDir, upgraded.backup.id);
  assert.equal(upgradeBackup.operation, 'upgrade');
  assert.equal(upgradeBackup.before.entries.length, 5);
  assert.deepEqual(
    upgradeBackup.before.entries.map((e) => e.path),
    ['SKILL.md', 'notes/用户 笔记.txt', 'old/遗留下来的文件.txt', 'references/guide.md', 'templates/config.json'],
  );
  assert.deepEqual(upgradeBackup.touchedFiles, [
    'SKILL.md',
    'new/新增 文件.md',
    'old/遗留下来的文件.txt',
    'references/guide.md',
    'templates/config.json',
    'templates/keep.txt',
  ]);
  assert.deepEqual(upgradeBackup.createdDirectories, ['new']);
  assert.deepEqual(upgradeBackup.removedDirectories, []);
  assert.equal(upgradeBackup.checksum, checksumOf(upgradeBackup));
  const upgradeBackupDir = path.join(backupDir, upgraded.backup.id);
  assert.equal(fs.readFileSync(path.join(upgradeBackupDir, 'files/SKILL.md'), 'utf8'), '# 技能 v1\n');
  assert.equal(fs.readFileSync(path.join(upgradeBackupDir, 'files/notes/用户 笔记.txt'), 'utf8'), '用户自己的笔记 v1\n');
  assert.equal(fs.readFileSync(path.join(upgradeBackupDir, 'files/old/遗留下来的文件.txt'), 'utf8'), '旧文件 v1\n');
  assert.equal(fs.readFileSync(path.join(upgradeBackupDir, 'manifest-before.json')).equals(v1ManifestBytes), true);
  assert.equal(fs.readFileSync(path.join(upgradeBackupDir, 'manifest-after.json')).equals(v2ManifestBytes), true);

  const upgradeTree = readTree(targetDir);
  const idsAfterUpgrade = backupIds(backupDir);
  const restorePlan = restoreSkills({ targetDir, backupDir, dryRun: true });
  assert.equal(restorePlan.ok, true);
  assert.equal(restorePlan.readOnly, true);
  assert.equal(restorePlan.status, 'planned');
  assert.equal(restorePlan.backupId, upgraded.backup.id);
  assert.equal(restorePlan.operation, 'upgrade');
  assert.deepEqual(restorePlan.toRestore, [
    'SKILL.md',
    'old/遗留下来的文件.txt',
    'references/guide.md',
    'templates/config.json',
  ]);
  assert.deepEqual(restorePlan.toDelete, ['new/新增 文件.md', 'templates/keep.txt']);
  assert.equal(restorePlan.manifest.action, 'restore');
  assert.deepEqual(restorePlan.directories.create, []);
  assert.deepEqual(restorePlan.directories.prune, ['new']);
  assert.deepEqual(restorePlan.conflicts, []);
  assert.deepEqual(readTree(targetDir), upgradeTree);
  assert.deepEqual(backupIds(backupDir), idsAfterUpgrade);

  const restored = restoreSkills({ targetDir, backupDir });
  assert.equal(restored.ok, true);
  assert.equal(restored.status, 'restored');
  assert.equal(restored.backupId, upgraded.backup.id);
  assert.equal(restored.operation, 'upgrade');
  assert.equal(restored.manifest.action, 'restore');
  assert.deepEqual(restored.files.restored, [
    'SKILL.md',
    'old/遗留下来的文件.txt',
    'references/guide.md',
    'templates/config.json',
  ]);
  assert.deepEqual(restored.files.deleted, ['new/新增 文件.md', 'templates/keep.txt']);
  assert.equal(restored.directories.pruned.includes('new'), true);
  assertNoAbsolutePaths(JSON.stringify(restored), [root]);

  assert.equal(fs.readFileSync(path.join(targetDir, 'SKILL.md'), 'utf8'), '# 技能 v1\n');
  assert.equal(fs.readFileSync(path.join(targetDir, 'references/guide.md'), 'utf8'), '指南 v1\n');
  assert.equal(fs.readFileSync(path.join(targetDir, 'old/遗留下来的文件.txt'), 'utf8'), '旧文件 v1\n');
  assert.equal(fs.readFileSync(path.join(targetDir, 'templates/config.json'), 'utf8'), '{"v":1}\n');
  assert.equal(fs.existsSync(path.join(targetDir, 'new/新增 文件.md')), false);
  assert.equal(fs.existsSync(path.join(targetDir, 'templates/keep.txt')), false);
  assert.equal(fs.existsSync(path.join(targetDir, 'new')), false);
  assert.equal(fs.readFileSync(path.join(targetDir, 'notes/用户 笔记.txt'), 'utf8'), '用户自己的笔记 v1\n');
  assert.equal(fs.readFileSync(manifestPath).equals(v1ManifestBytes), true);
  assert.deepEqual(readTree(targetDir), v1Tree);
});

test('uninstall deletes only hash-verified managed files, backs up first, and restore recreates them', (t) => {
  const root = tempDir(t);
  const { sourceDir, targetDir, backupDir, manifestPath } = makeLayout(root);
  populateBaseSource(sourceDir);

  const installed = installSkills({ sourceDir, targetDir, backupDir });
  assert.equal(installed.status, 'installed');
  const v1ManifestBytes = fs.readFileSync(manifestPath);
  writeFiles(targetDir, { 'notes/用户 笔记.txt': '用户自己的笔记 v1\n' });
  const backupCountAfterInstall = backupIds(backupDir).length;
  assert.equal(backupCountAfterInstall, 1);

  const beforeDry = readTree(targetDir);
  const dry = uninstallSkills({ targetDir, backupDir, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.readOnly, true);
  assert.equal(dry.status, 'planned');
  assert.equal(dry.changed, true);
  assert.deepEqual(dry.toDelete, BASE_FILE_PATHS);
  assert.deepEqual(dry.missing, []);
  assert.deepEqual(dry.conflicts, []);
  assert.deepEqual(dry.needBackup, BASE_FILE_PATHS);
  assert.equal(dry.manifest.action, 'remove');
  assert.deepEqual(dry.directories.remove, ['references', 'templates', '空 目录']);
  assert.deepEqual(dry.directories.preserve, []);
  assert.ok(dry.backup.snapshot.files.includes('notes/用户 笔记.txt'));
  assert.deepEqual(readTree(targetDir), beforeDry);
  assert.deepEqual(backupIds(backupDir), [installed.backup.id]);

  const uninstalled = uninstallSkills({ targetDir, backupDir });
  assert.equal(uninstalled.ok, true);
  assert.equal(uninstalled.status, 'uninstalled');
  assert.equal(uninstalled.operation, 'uninstall');
  assert.deepEqual(uninstalled.files.deleted, BASE_FILE_PATHS);
  assert.deepEqual(uninstalled.files.missing, []);
  assert.deepEqual(uninstalled.directories.removed, ['references', 'templates', '空 目录']);
  assert.ok(uninstalled.backup.id);
  assert.equal(uninstalled.backup.operation, 'uninstall');
  assertNoAbsolutePaths(JSON.stringify(uninstalled), [root]);

  assert.equal(fs.existsSync(path.join(targetDir, 'SKILL.md')), false);
  assert.equal(fs.existsSync(path.join(targetDir, 'references')), false);
  assert.equal(fs.existsSync(path.join(targetDir, 'templates')), false);
  assert.equal(fs.existsSync(path.join(targetDir, '空 目录')), false);
  assert.equal(fs.existsSync(manifestPath), false);
  assert.equal(fs.readFileSync(path.join(targetDir, 'notes/用户 笔记.txt'), 'utf8'), '用户自己的笔记 v1\n');

  const uninstallBackup = readBackupManifest(backupDir, uninstalled.backup.id);
  assert.equal(uninstallBackup.operation, 'uninstall');
  assert.equal(uninstallBackup.before.entries.length, 4);
  assert.equal(uninstallBackup.manifest.beforePresent, true);
  assert.equal(uninstallBackup.manifest.afterPresent, false);
  assert.equal(uninstallBackup.after.managedFiles.length, 0);
  assert.deepEqual(uninstallBackup.touchedFiles, BASE_FILE_PATHS);
  assert.deepEqual(uninstallBackup.createdDirectories, []);
  assert.deepEqual(uninstallBackup.removedDirectories, ['references', 'templates', '空 目录']);
  assert.equal(uninstallBackup.checksum, checksumOf(uninstallBackup));
  const uninstallBackupDir = path.join(backupDir, uninstalled.backup.id);
  assert.equal(fs.readFileSync(path.join(uninstallBackupDir, 'files/SKILL.md'), 'utf8'), BASE_FILES['SKILL.md']);
  assert.equal(fs.readFileSync(path.join(uninstallBackupDir, 'files/notes/用户 笔记.txt'), 'utf8'), '用户自己的笔记 v1\n');
  assert.equal(fs.readFileSync(path.join(uninstallBackupDir, 'manifest-before.json')).equals(v1ManifestBytes), true);
  assert.equal(fs.existsSync(path.join(uninstallBackupDir, 'manifest-after.json')), false);

  // A user edit after uninstall must survive the restore (the file is not part of the managed set).
  fs.writeFileSync(path.join(targetDir, 'notes/用户 笔记.txt'), '用户在卸载后修改的笔记\n');
  const treeAfterUninstall = readTree(targetDir);
  const idsBeforeRestore = backupIds(backupDir);
  const restorePlan = restoreSkills({ targetDir, backupDir, dryRun: true });
  assert.equal(restorePlan.ok, true);
  assert.equal(restorePlan.readOnly, true);
  assert.equal(restorePlan.status, 'planned');
  assert.equal(restorePlan.backupId, uninstalled.backup.id);
  assert.equal(restorePlan.operation, 'uninstall');
  assert.deepEqual(restorePlan.toRestore, BASE_FILE_PATHS);
  assert.deepEqual(restorePlan.toDelete, []);
  assert.equal(restorePlan.manifest.action, 'restore');
  assert.deepEqual(restorePlan.directories.create, ['references', 'templates', '空 目录']);
  assert.deepEqual(restorePlan.directories.prune, []);
  assert.deepEqual(readTree(targetDir), treeAfterUninstall);
  assert.deepEqual(backupIds(backupDir), idsBeforeRestore);

  const restored = restoreSkills({ targetDir, backupDir });
  assert.equal(restored.ok, true);
  assert.equal(restored.status, 'restored');
  assert.equal(restored.backupId, uninstalled.backup.id);
  assert.equal(restored.operation, 'uninstall');
  assert.equal(restored.manifest.action, 'restore');
  assert.deepEqual(restored.files.restored, BASE_FILE_PATHS);
  assert.deepEqual(restored.files.deleted, []);
  assert.equal(fs.readFileSync(manifestPath).equals(v1ManifestBytes), true);
  for (const rel of BASE_FILE_PATHS) {
    assert.deepEqual(
      fs.readFileSync(path.join(targetDir, ...rel.split('/'))),
      fs.readFileSync(path.join(sourceDir, ...rel.split('/'))),
    );
  }
  assert.equal(fs.readFileSync(path.join(targetDir, 'notes/用户 笔记.txt'), 'utf8'), '用户在卸载后修改的笔记\n');
  assert.equal(fs.statSync(path.join(targetDir, 'references')).isDirectory(), true);
  assert.equal(fs.statSync(path.join(targetDir, 'templates')).isDirectory(), true);
  assert.equal(fs.statSync(path.join(targetDir, '空 目录')).isDirectory(), true);
  assert.equal(fs.readFileSync(manifestPath).equals(v1ManifestBytes), true);
});

test('unmanaged target conflicts fail closed; force replaces only after a full backup and restore reverts', (t) => {
  const root = tempDir(t);
  const { sourceDir, targetDir, backupDir, manifestPath } = makeLayout(root);
  resetDirectory(sourceDir);
  writeFiles(sourceDir, { 'SKILL.md': 'managed v1\n', 'other.md': 'other v1\n' });
  writeFiles(targetDir, { 'SKILL.md': '用户版本，不能丢\n', 'keep.txt': 'keep me\n' });

  const plan = planSkillInstall({ sourceDir, targetDir, backupDir });
  assert.equal(plan.ok, false);
  assert.equal(plan.status, 'conflict');
  assert.deepEqual(plan.conflicts, [{
    path: 'SKILL.md',
    reason: 'unmanaged-file',
    kind: 'conflict',
    forceResolvable: true,
    message: plan.conflicts[0].message,
  }]);
  assert.deepEqual(plan.toCreate, ['other.md']);
  assert.ok(!plan.toUpdate.includes('SKILL.md'));
  assert.ok(!plan.needBackup.includes('SKILL.md'));
  assert.equal(plan.manifest.action, 'create');

  const targetTreeBefore = readTree(targetDir);
  const dryConflict = installSkills({ sourceDir, targetDir, backupDir, dryRun: true });
  assert.equal(dryConflict.ok, false);
  assert.equal(dryConflict.readOnly, true);
  assert.equal(dryConflict.conflicts.length, 1);
  assert.deepEqual(readTree(targetDir), targetTreeBefore);
  assert.equal(fs.existsSync(backupDir), false);
  assert.equal(fs.existsSync(manifestPath), false);

  assert.throws(
    () => installSkills({ sourceDir, targetDir, backupDir }),
    (error) => isInstallerError(error, 'INSTALL_CONFLICT', 'conflict')
      && error.details.conflicts.length === 1
      && error.details.conflicts[0].reason === 'unmanaged-file',
  );
  assert.deepEqual(readTree(targetDir), targetTreeBefore);
  assert.equal(fs.existsSync(path.join(targetDir, 'other.md')), false);
  assert.equal(fs.existsSync(backupDir), false);
  assert.equal(fs.existsSync(manifestPath), false);

  const forced = installSkills({ sourceDir, targetDir, backupDir, force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.status, 'installed');
  assert.deepEqual(forced.files.replaced, ['SKILL.md']);
  assert.deepEqual(forced.files.created, ['other.md']);
  assert.equal(forced.summary.replaceUnmanaged, 1);
  assert.equal(fs.readFileSync(path.join(targetDir, 'SKILL.md'), 'utf8'), 'managed v1\n');
  assert.equal(fs.readFileSync(path.join(targetDir, 'other.md'), 'utf8'), 'other v1\n');
  assert.equal(fs.readFileSync(path.join(targetDir, 'keep.txt'), 'utf8'), 'keep me\n');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.deepEqual(manifest.files.map((f) => f.target), ['SKILL.md', 'other.md']);
  const backup = readBackupManifest(backupDir, forced.backup.id);
  assert.equal(backup.operation, 'install');
  assert.deepEqual(backup.before.entries.map((e) => e.path), ['SKILL.md', 'keep.txt']);
  assert.deepEqual(backup.touchedFiles, ['SKILL.md', 'other.md']);
  const backupDirAbs = path.join(backupDir, forced.backup.id);
  assert.equal(fs.readFileSync(path.join(backupDirAbs, 'files/SKILL.md'), 'utf8'), '用户版本，不能丢\n');
  assert.equal(fs.readFileSync(path.join(backupDirAbs, 'files/keep.txt'), 'utf8'), 'keep me\n');

  const restored = restoreSkills({ targetDir, backupDir });
  assert.equal(restored.ok, true);
  assert.equal(restored.status, 'restored');
  assert.equal(restored.backupId, forced.backup.id);
  assert.equal(restored.operation, 'install');
  assert.deepEqual(restored.files.restored, ['SKILL.md']);
  assert.deepEqual(restored.files.deleted, ['other.md']);
  assert.equal(restored.manifest.action, 'delete');
  assert.equal(fs.readFileSync(path.join(targetDir, 'SKILL.md'), 'utf8'), '用户版本，不能丢\n');
  assert.equal(fs.readFileSync(path.join(targetDir, 'keep.txt'), 'utf8'), 'keep me\n');
  assert.equal(fs.existsSync(path.join(targetDir, 'other.md')), false);
  assert.equal(fs.existsSync(manifestPath), false);
  assert.deepEqual(readTree(targetDir), targetTreeBefore);
});

test('modified managed files block install, force, and uninstall without any writes', (t) => {
  const root = tempDir(t);
  const { sourceDir, targetDir, backupDir, manifestPath } = makeLayout(root);
  resetDirectory(sourceDir);
  writeFiles(sourceDir, { 'SKILL.md': 'managed v1\n', 'references/guide.md': 'guide v1\n' });

  const installed = installSkills({ sourceDir, targetDir, backupDir });
  assert.equal(installed.status, 'installed');
  writeFiles(targetDir, { 'SKILL.md': '用户手工修改过的托管文件\n' });
  const treeBefore = readTree(targetDir);
  const manifestBefore = fs.readFileSync(manifestPath);
  const idsBefore = backupIds(backupDir);

  for (const force of [false, true]) {
    const plan = planSkillInstall({ sourceDir, targetDir, backupDir, force });
    assert.equal(plan.ok, false);
    assert.equal(plan.status, 'conflict');
    const conflict = plan.conflicts.find((c) => c.path === 'SKILL.md');
    assert.ok(conflict);
    assert.equal(conflict.reason, 'modified-managed-file');
    assert.equal(conflict.kind, 'conflict');
    assert.equal(conflict.forceResolvable, false);
    assert.throws(
      () => installSkills({ sourceDir, targetDir, backupDir, force }),
      (error) => isInstallerError(error, 'INSTALL_CONFLICT', 'conflict')
        && error.details.conflicts.some((c) => c.path === 'SKILL.md' && c.reason === 'modified-managed-file'),
    );
    assert.deepEqual(readTree(targetDir), treeBefore);
    assert.equal(fs.readFileSync(manifestPath).equals(manifestBefore), true);
    assert.deepEqual(backupIds(backupDir), idsBefore);
  }

  const uninstallPlan = uninstallSkills({ targetDir, backupDir, dryRun: true });
  assert.equal(uninstallPlan.ok, false);
  assert.equal(uninstallPlan.status, 'conflict');
  assert.equal(uninstallPlan.readOnly, true);
  assert.ok(uninstallPlan.conflicts.some((c) => c.path === 'SKILL.md' && c.reason === 'modified-managed-file'));
  assert.ok(uninstallPlan.conflicts[0].forceResolvable === false);
  assert.deepEqual(readTree(targetDir), treeBefore);
  assert.deepEqual(backupIds(backupDir), idsBefore);

  assert.throws(
    () => uninstallSkills({ targetDir, backupDir }),
    (error) => isInstallerError(error, 'UNINSTALL_CONFLICT', 'conflict')
      && error.details.conflicts.some((c) => c.path === 'SKILL.md' && c.reason === 'modified-managed-file'),
  );
  assert.deepEqual(readTree(targetDir), treeBefore);
  assert.equal(fs.readFileSync(manifestPath).equals(manifestBefore), true);
  assert.deepEqual(backupIds(backupDir), idsBefore);
  assert.equal(fs.readFileSync(path.join(targetDir, 'references/guide.md'), 'utf8'), 'guide v1\n');
});

test('identical unmanaged files are left unmanaged and are never removed', (t) => {
  const root = tempDir(t);
  const { sourceDir, targetDir, backupDir, manifestPath } = makeLayout(root);
  resetDirectory(sourceDir);
  writeFiles(sourceDir, { 'SKILL.md': 'same bytes\n' });
  writeFiles(targetDir, { 'SKILL.md': 'same bytes\n', 'keep.txt': 'keep\n' });

  const plan = planSkillInstall({ sourceDir, targetDir, backupDir });
  assert.equal(plan.ok, true);
  assert.equal(plan.status, 'planned');
  assert.deepEqual(plan.identical, ['SKILL.md']);
  assert.deepEqual(plan.identicalUnmanaged, ['SKILL.md']);
  assert.deepEqual(plan.toCreate, []);
  assert.deepEqual(plan.toUpdate, []);
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.manifest.action, 'create');
  assert.equal(plan.manifest.files, 0);

  const installed = installSkills({ sourceDir, targetDir, backupDir });
  assert.equal(installed.status, 'installed');
  assert.deepEqual(installed.files.created, []);
  assert.deepEqual(installed.files.identical, ['SKILL.md']);
  assert.equal(fs.readFileSync(path.join(targetDir, 'SKILL.md'), 'utf8'), 'same bytes\n');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.deepEqual(manifest.files, []);
  const installedManifestBytes = fs.readFileSync(manifestPath);
  const installedTree = readTree(targetDir);

  const planAgain = planSkillInstall({ sourceDir, targetDir, backupDir });
  assert.equal(planAgain.status, 'unchanged');
  assert.equal(planAgain.manifest.action, 'unchanged');
  assert.deepEqual(planAgain.identicalUnmanaged, ['SKILL.md']);

  const uninstalled = uninstallSkills({ targetDir, backupDir });
  assert.equal(uninstalled.status, 'uninstalled');
  assert.deepEqual(uninstalled.files.deleted, []);
  assert.equal(fs.existsSync(manifestPath), false);
  assert.equal(fs.readFileSync(path.join(targetDir, 'SKILL.md'), 'utf8'), 'same bytes\n');
  assert.equal(fs.readFileSync(path.join(targetDir, 'keep.txt'), 'utf8'), 'keep\n');
  assert.notDeepEqual(readTree(targetDir), installedTree);

  const restored = restoreSkills({ targetDir, backupDir });
  assert.equal(restored.status, 'restored');
  assert.equal(restored.backupId, uninstalled.backup.id);
  assert.equal(restored.operation, 'uninstall');
  assert.equal(restored.manifest.action, 'restore');
  assert.deepEqual(restored.files.restored, []);
  assert.equal(fs.readFileSync(manifestPath).equals(installedManifestBytes), true);
  assert.equal(fs.readFileSync(path.join(targetDir, 'SKILL.md'), 'utf8'), 'same bytes\n');
  assert.equal(fs.readFileSync(path.join(targetDir, 'keep.txt'), 'utf8'), 'keep\n');
});

test('source, target, backup, and manifest nesting is rejected before any write', (t) => {
  const root = tempDir(t);
  resetDirectory(path.join(root, 'src-base'));
  const sourceDir = path.join(root, 'src-base', 'skill');
  populateBaseSource(sourceDir);
  const backupDir = path.join(root, 'backup');

  const targetInsideSource = path.join(sourceDir, 'nested-target');
  assert.throws(
    () => planSkillInstall({ sourceDir, targetDir: targetInsideSource, backupDir }),
    (error) => isInstallerError(error, 'PATH_NESTING', 'unsafe'),
  );
  assert.throws(
    () => installSkills({ sourceDir, targetDir: targetInsideSource, backupDir, force: true }),
    (error) => isInstallerError(error, 'PATH_NESTING', 'unsafe'),
  );
  assert.equal(fs.existsSync(targetInsideSource), false);
  assert.equal(fs.existsSync(backupDir), false);

  const targetRoot = path.join(root, 'outer-target');
  const sourceInsideTarget = path.join(targetRoot, 'source');
  fs.mkdirSync(targetRoot, { recursive: true });
  writeFiles(sourceInsideTarget, { 'SKILL.md': 'inside target\n' });
  assert.throws(
    () => planSkillInstall({ sourceDir: sourceInsideTarget, targetDir: targetRoot, backupDir }),
    (error) => isInstallerError(error, 'PATH_NESTING', 'unsafe'),
  );
  assert.equal(fs.existsSync(path.join(targetRoot, MANIFEST_FILENAME)), false);

  const targetDir = path.join(root, 'plain-target');
  const backupInsideTarget = path.join(targetDir, 'backups');
  assert.throws(
    () => planSkillInstall({ sourceDir, targetDir, backupDir: backupInsideTarget }),
    (error) => isInstallerError(error, 'PATH_NESTING', 'unsafe'),
  );
  assert.equal(fs.existsSync(targetDir), false);

  assert.throws(
    () => planSkillInstall({ sourceDir, targetDir: sourceDir, backupDir }),
    (error) => isInstallerError(error, 'PATH_NESTING', 'unsafe'),
  );

  const manifestInSource = path.join(sourceDir, 'manifest.json');
  assert.throws(
    () => planSkillInstall({ sourceDir, targetDir, backupDir, manifestPath: manifestInSource }),
    (error) => isInstallerError(error, 'PATH_NESTING', 'unsafe'),
  );
  assert.equal(fs.existsSync(manifestInSource), false);
  assert.equal(fs.existsSync(targetDir), false);
});

test('path traversal in install or backup manifests is rejected and never touches outside files', (t) => {
  const root = tempDir(t);
  const { sourceDir, targetDir, backupDir, manifestPath } = makeLayout(root);
  populateBaseSource(sourceDir);
  writeFiles(targetDir, { 'notes/用户 笔记.txt': '满足来源的未托管文件\n' });
  const install = installSkills({ sourceDir, targetDir, backupDir, scope: 'project' });
  assert.equal(install.status, 'installed');
  assert.ok(install.backup.files >= 1, 'the fresh-install backup should capture the pre-existing untracked file');
  const escapePath = path.join(path.dirname(targetDir), 'escape.txt');
  fs.writeFileSync(escapePath, 'outside sentinel\n');
  const targetTreeBefore = readTree(targetDir);
  const idsBefore = backupIds(backupDir);

  // Tampered backup manifest: recompute the checksum so only path validation stands in the way.
  const backupManifestPath = path.join(backupDir, install.backup.id, 'manifest.json');
  const originalBackupManifest = fs.readFileSync(backupManifestPath);
  rewriteJsonChecksum(backupManifestPath, (obj) => {
    obj.before.entries[0].path = '../escape.txt';
  });
  assert.throws(
    () => restoreSkills({ targetDir, backupDir, backupId: install.backup.id }),
    (error) => error instanceof SkillInstallerError && error.kind === 'unsafe' && error.code === 'UNSAFE_PATH',
  );
  assert.equal(fs.readFileSync(escapePath, 'utf8'), 'outside sentinel\n');
  assert.deepEqual(readTree(targetDir), targetTreeBefore);
  assert.deepEqual(backupIds(backupDir), idsBefore);
  fs.writeFileSync(backupManifestPath, originalBackupManifest);

  // Tampered install manifest: target becomes ../escape.txt with a valid checksum.
  rewriteJsonChecksum(manifestPath, (obj) => {
    obj.files[0].target = '../escape.txt';
    obj.files[0].source = '../escape.txt';
  });
  assert.throws(
    () => uninstallSkills({ targetDir, backupDir }),
    (error) => error instanceof SkillInstallerError && error.kind === 'unsafe' && error.code === 'UNSAFE_PATH',
  );
  assert.throws(
    () => uninstallSkills({ targetDir, backupDir, dryRun: true }),
    (error) => error instanceof SkillInstallerError && error.kind === 'unsafe' && error.code === 'UNSAFE_PATH',
  );
  assert.equal(fs.readFileSync(escapePath, 'utf8'), 'outside sentinel\n');
  assert.equal(fs.readFileSync(path.join(targetDir, 'SKILL.md'), 'utf8'), BASE_FILES['SKILL.md']);
  assert.deepEqual(backupIds(backupDir), idsBefore);
});

test('symbolic links or junctions inside the source are rejected (skip if unsupported)', (t) => {
  const root = tempDir(t);
  const { sourceDir, targetDir, backupDir } = makeLayout(root);
  resetDirectory(sourceDir);
  writeFiles(sourceDir, { 'SKILL.md': '# source\n' });
  const outside = path.join(root, '外部 目录');
  writeFiles(outside, { 'secret.txt': 'outside\n' });
  if (!makeDirLinkOrSkip(t, outside, path.join(sourceDir, 'linked'))) return;
  const targetTreeBefore = readTree(outside);

  assert.throws(
    () => planSkillInstall({ sourceDir, targetDir, backupDir }),
    (error) => isInstallerError(error, 'SYMLINK_REJECTED', 'unsafe'),
  );
  assert.throws(
    () => installSkills({ sourceDir, targetDir, backupDir, force: true }),
    (error) => isInstallerError(error, 'SYMLINK_REJECTED', 'unsafe'),
  );
  assert.equal(fs.existsSync(targetDir), false);
  assert.equal(fs.existsSync(backupDir), false);
  assert.deepEqual(readTree(outside), targetTreeBefore);
});

test('symbolic links or junctions in the target or target root are rejected (skip if unsupported)', (t) => {
  const root = tempDir(t);
  const { sourceDir, targetDir, backupDir } = makeLayout(root);
  resetDirectory(sourceDir);
  writeFiles(sourceDir, { 'SKILL.md': '# source\n', 'references/a.md': 'managed a\n' });
  const outside = path.join(root, '外部 目标数据');
  writeFiles(outside, { 'a.md': 'outside a\n' });
  fs.mkdirSync(targetDir, { recursive: true });
  if (!makeDirLinkOrSkip(t, outside, path.join(targetDir, 'references'))) return;

  const plan = planSkillInstall({ sourceDir, targetDir, backupDir });
  assert.equal(plan.ok, false);
  assert.equal(plan.status, 'conflict');
  assert.ok(plan.conflicts.some((c) => c.kind === 'unsafe' && c.path === 'references'));
  assert.throws(
    () => installSkills({ sourceDir, targetDir, backupDir, force: true }),
    (error) => isInstallerError(error, 'UNSAFE_TARGET', 'unsafe'),
  );
  assert.equal(fs.readFileSync(path.join(outside, 'a.md'), 'utf8'), 'outside a\n');
  assert.equal(fs.existsSync(path.join(targetDir, MANIFEST_FILENAME)), false);
  assert.equal(fs.existsSync(backupDir), false);

  const targetLink = path.join(root, '目标 根链接');
  if (!makeDirLinkOrSkip(t, outside, targetLink)) return;
  assert.throws(
    () => planSkillInstall({ sourceDir, targetDir: targetLink, backupDir }),
    (error) => isInstallerError(error, 'SYMLINK_REJECTED', 'unsafe'),
  );
  assert.equal(fs.readFileSync(path.join(outside, 'a.md'), 'utf8'), 'outside a\n');
});

test('a backup directory conflict fails before touching the target', (t) => {
  const root = tempDir(t);
  const { sourceDir, targetDir, backupDir, manifestPath } = makeLayout(root);
  resetDirectory(sourceDir);
  writeFiles(sourceDir, { 'SKILL.md': 'v1\n', 'references/guide.md': 'guide v1\n' });
  const installed = installSkills({ sourceDir, targetDir, backupDir });
  assert.equal(installed.status, 'installed');
  const treeBefore = readTree(targetDir);
  const manifestBefore = fs.readFileSync(manifestPath);
  const idsBefore = backupIds(backupDir);

  resetDirectory(sourceDir);
  writeFiles(sourceDir, { 'SKILL.md': 'v2\n', 'references/guide.md': 'guide v2\n' });
  const blockingBackupFile = path.join(root, '不是目录的备份');
  fs.writeFileSync(blockingBackupFile, 'blocker\n');

  assert.throws(
    () => installSkills({ sourceDir, targetDir, backupDir: blockingBackupFile }),
    (error) => isInstallerError(error, 'UNSAFE_TARGET', 'unsafe'),
  );
  assert.deepEqual(readTree(targetDir), treeBefore);
  assert.equal(fs.readFileSync(manifestPath).equals(manifestBefore), true);
  assert.deepEqual(backupIds(backupDir), idsBefore);
});

test('a read-only manifest write failure rolls back file changes and the new backup', (t) => {
  const root = tempDir(t);
  if (!renameOverReadonlyBlocked(root)) {
    t.skip('this environment allows rename over read-only files; conditional rollback path not exercised');
    return;
  }
  const { sourceDir, targetDir, backupDir, manifestPath } = makeLayout(root);
  resetDirectory(sourceDir);
  writeFiles(sourceDir, { 'SKILL.md': 'v1\n', 'references/guide.md': 'guide v1\n' });
  const installed = installSkills({ sourceDir, targetDir, backupDir });
  assert.equal(installed.status, 'installed');

  resetDirectory(sourceDir);
  writeFiles(sourceDir, {
    'SKILL.md': 'v2 changed\n',
    'references/guide.md': 'guide v2 changed\n',
    'new/新增 file.txt': 'new v2\n',
  });
  const treeBefore = readTree(targetDir);
  const manifestBefore = fs.readFileSync(manifestPath);
  const idsBefore = backupIds(backupDir);

  fs.chmodSync(manifestPath, 0o444);
  try {
    assert.throws(
      () => installSkills({ sourceDir, targetDir, backupDir }),
      (error) => error instanceof SkillInstallerError
        && error.details
        && error.details.rolledBack === true
        && Array.isArray(error.details.rollbackErrors)
        && error.details.rollbackErrors.length === 0,
    );
  } finally {
    fs.chmodSync(manifestPath, 0o644);
  }

  assert.deepEqual(readTree(targetDir), treeBefore);
  assert.equal(fs.readFileSync(manifestPath).equals(manifestBefore), true);
  assert.equal(fs.existsSync(path.join(targetDir, 'new')), false);
  assert.deepEqual(backupIds(backupDir), idsBefore);
});

test('a read-only manifest unlink failure rolls back uninstall files and the new backup', (t) => {
  const root = tempDir(t);
  if (!unlinkReadonlyBlocked(root)) {
    t.skip('this environment allows unlinking read-only files; conditional rollback path not exercised');
    return;
  }
  const { sourceDir, targetDir, backupDir, manifestPath } = makeLayout(root);
  populateBaseSource(sourceDir);
  const installed = installSkills({ sourceDir, targetDir, backupDir });
  assert.equal(installed.status, 'installed');
  const treeBefore = readTree(targetDir);
  const manifestBefore = fs.readFileSync(manifestPath);
  const idsBefore = backupIds(backupDir);

  fs.chmodSync(manifestPath, 0o444);
  try {
    assert.throws(
      () => uninstallSkills({ targetDir, backupDir }),
      (error) => error instanceof SkillInstallerError
        && error.details
        && error.details.rolledBack === true
        && Array.isArray(error.details.rollbackErrors)
        && error.details.rollbackErrors.length === 0,
    );
  } finally {
    fs.chmodSync(manifestPath, 0o644);
  }

  assert.deepEqual(readTree(targetDir), treeBefore);
  assert.equal(fs.readFileSync(manifestPath).equals(manifestBefore), true);
  assert.deepEqual(backupIds(backupDir), idsBefore);
  assert.equal(fs.statSync(path.join(targetDir, 'references')).isDirectory(), true);
});

test('CLI supports plan/install/uninstall/restore with JSON, sanitized output, and clear exit codes', (t) => {
  const root = tempDir(t);
  const { sourceDir, targetDir, backupDir, manifestPath } = makeLayout(root);
  populateBaseSource(sourceDir);
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node scripts\/skills\/skill-cli\.mjs/);
  assert.equal(help.stderr, '');

  const noCommandJson = runCli(['--json']);
  assert.equal(noCommandJson.status, 2);
  assert.equal(noCommandJson.stdout, '');
  const noCommandError = JSON.parse(noCommandJson.stderr);
  assert.equal(noCommandError.ok, false);
  assert.equal(noCommandError.error.code, 'USAGE_ERROR');

  const missingOptions = runCli(['install', '--target', targetDir, '--backup', backupDir, '--json']);
  assert.equal(missingOptions.status, 2);
  assert.equal(missingOptions.stdout, '');
  const missingError = JSON.parse(missingOptions.stderr);
  assert.equal(missingError.error.code, 'USAGE_ERROR');
  assertNoAbsolutePaths(missingOptions.stdout + missingOptions.stderr, [root]);

  const disallowed = runCli(['uninstall', '--target', targetDir, '--backup', backupDir, '--force']);
  assert.equal(disallowed.status, 2);
  assert.notEqual(disallowed.stderr, '');

  const planCli = runCli([
    'plan', '--source', sourceDir, '--target', targetDir, '--backup', backupDir,
    '--scope', 'user', '--json',
  ]);
  assert.equal(planCli.status, 0);
  assert.equal(planCli.stderr, '');
  const planJson = JSON.parse(planCli.stdout);
  assert.equal(planJson.ok, true);
  assert.equal(planJson.status, 'planned');
  assert.equal(planJson.scope, 'user');
  assert.deepEqual(planJson.toCreate, sortRel(BASE_FILE_PATHS));
  assert.equal(fs.existsSync(targetDir), false);
  assert.equal(fs.existsSync(backupDir), false);
  assertNoAbsolutePaths(planCli.stdout + planCli.stderr, [root]);

  const conflictTarget = path.join(root, '命令行 冲突目标');
  writeFiles(conflictTarget, { 'SKILL.md': '用户自己的 SKILL.md\n' });
  const conflictPlanCli = runCli([
    'plan', '--source', sourceDir, '--target', conflictTarget, '--backup', backupDir, '--json',
  ]);
  assert.equal(conflictPlanCli.status, 3);
  const conflictPlan = JSON.parse(conflictPlanCli.stdout);
  assert.equal(conflictPlan.ok, false);
  assert.equal(conflictPlan.status, 'conflict');
  assert.ok(conflictPlan.conflicts.some((c) => c.path === 'SKILL.md' && c.reason === 'unmanaged-file'));
  assertNoAbsolutePaths(conflictPlanCli.stdout + conflictPlanCli.stderr, [root]);

  const dryInstall = runCli([
    'install', '--source', sourceDir, '--target', targetDir, '--backup', backupDir,
    '--scope', 'user', '--dry-run', '--json',
  ]);
  assert.equal(dryInstall.status, 0);
  const dryInstallJson = JSON.parse(dryInstall.stdout);
  assert.equal(dryInstallJson.readOnly, true);
  assert.equal(dryInstallJson.status, 'planned');
  assert.equal(fs.existsSync(targetDir), false);
  assert.equal(fs.existsSync(backupDir), false);
  assertNoAbsolutePaths(dryInstall.stdout + dryInstall.stderr, [root]);

  const installCli = runCli([
    'install', '--source', sourceDir, '--target', targetDir, '--backup', backupDir,
    '--scope', 'user', '--json',
  ]);
  assert.equal(installCli.status, 0);
  assert.equal(installCli.stderr, '');
  const installedJson = JSON.parse(installCli.stdout);
  assert.equal(installedJson.status, 'installed');
  assert.ok(installedJson.backup.id);
  assert.deepEqual(installedJson.files.created, sortRel(BASE_FILE_PATHS));
  assertNoAbsolutePaths(installCli.stdout + installCli.stderr, [root]);
  assert.equal(fs.readFileSync(path.join(targetDir, 'SKILL.md'), 'utf8'), BASE_FILES['SKILL.md']);

  const repeatCli = runCli([
    'install', '--source', sourceDir, '--target', targetDir, '--backup', backupDir, '--scope', 'user',
  ]);
  assert.equal(repeatCli.status, 0);
  assert.match(repeatCli.stdout, /install: unchanged/);
  assertNoAbsolutePaths(repeatCli.stdout + repeatCli.stderr, [root]);
  writeFiles(targetDir, { 'extra/不托管 文件.txt': 'keep this\n' });

  const conflictInstall = runCli([
    'install', '--source', sourceDir, '--target', conflictTarget, '--backup', backupDir, '--json',
  ]);
  assert.equal(conflictInstall.status, 3);
  assert.equal(conflictInstall.stdout, '');
  const conflictInstallError = JSON.parse(conflictInstall.stderr);
  assert.equal(conflictInstallError.ok, false);
  assert.equal(conflictInstallError.error.code, 'INSTALL_CONFLICT');
  assert.ok(conflictInstallError.error.conflicts.some((c) => c.reason === 'unmanaged-file'));
  assert.equal(fs.readFileSync(path.join(conflictTarget, 'SKILL.md'), 'utf8'), '用户自己的 SKILL.md\n');
  assert.equal(fs.existsSync(path.join(conflictTarget, MANIFEST_FILENAME)), false);
  assertNoAbsolutePaths(conflictInstall.stdout + conflictInstall.stderr, [root]);

  const forceInstall = runCli([
    'install', '--source', sourceDir, '--target', conflictTarget, '--backup', backupDir,
    '--force', '--json',
  ]);
  assert.equal(forceInstall.status, 0);
  const forcedJson = JSON.parse(forceInstall.stdout);
  assert.equal(forcedJson.status, 'installed');
  assert.deepEqual(forcedJson.files.replaced, ['SKILL.md']);
  assert.ok(forcedJson.backup.id);
  assertNoAbsolutePaths(forceInstall.stdout + forceInstall.stderr, [root]);

  const treeBeforeUninstall = readTree(targetDir);
  const idsBeforeUninstall = backupIds(backupDir);
  const dryUninstall = runCli([
    'uninstall', '--target', targetDir, '--backup', backupDir, '--dry-run', '--json',
  ]);
  assert.equal(dryUninstall.status, 0);
  const dryUninstallJson = JSON.parse(dryUninstall.stdout);
  assert.equal(dryUninstallJson.readOnly, true);
  assert.equal(dryUninstallJson.status, 'planned');
  assert.deepEqual(dryUninstallJson.toDelete, BASE_FILE_PATHS);
  assert.deepEqual(readTree(targetDir), treeBeforeUninstall);
  assert.deepEqual(backupIds(backupDir), idsBeforeUninstall);
  assertNoAbsolutePaths(dryUninstall.stdout + dryUninstall.stderr, [root]);

  const uninstallCli = runCli(['uninstall', '--target', targetDir, '--backup', backupDir, '--json']);
  assert.equal(uninstallCli.status, 0);
  const uninstalledJson = JSON.parse(uninstallCli.stdout);
  assert.equal(uninstalledJson.status, 'uninstalled');
  assert.ok(uninstalledJson.backup.id);
  assert.equal(fs.existsSync(manifestPath), false);
  assert.equal(fs.readFileSync(path.join(targetDir, 'extra/不托管 文件.txt'), 'utf8'), 'keep this\n');
  assertNoAbsolutePaths(uninstallCli.stdout + uninstallCli.stderr, [root]);

  const restoreCli = runCli(['restore', '--target', targetDir, '--backup', backupDir, '--json']);
  assert.equal(restoreCli.status, 0);
  const restoredJson = JSON.parse(restoreCli.stdout);
  assert.equal(restoredJson.status, 'restored');
  assert.equal(restoredJson.backupId, uninstalledJson.backup.id);
  assert.equal(restoredJson.operation, 'uninstall');
  assert.equal(restoredJson.manifest.action, 'restore');
  assert.equal(fs.existsSync(manifestPath), true);
  assert.equal(fs.readFileSync(path.join(targetDir, 'extra/不托管 文件.txt'), 'utf8'), 'keep this\n');
  assertNoAbsolutePaths(restoreCli.stdout + restoreCli.stderr, [root]);

  // Modified managed file makes restore fail with conflict exit code and no writes.
  fs.writeFileSync(path.join(conflictTarget, 'SKILL.md'), '修改后的托管文件\n');
  const conflictTreeBefore = readTree(conflictTarget);
  const conflictIdsBefore = backupIds(backupDir);
  const conflictRestore = runCli([
    'restore', '--target', conflictTarget, '--backup', backupDir, '--json',
  ]);
  assert.equal(conflictRestore.status, 3);
  assert.equal(conflictRestore.stdout, '');
  const conflictRestoreError = JSON.parse(conflictRestore.stderr);
  assert.equal(conflictRestoreError.error.code, 'RESTORE_CONFLICT');
  assert.ok(conflictRestoreError.error.conflicts.some((c) => c.path === 'SKILL.md' && c.reason === 'modified-managed-file'));
  assert.deepEqual(readTree(conflictTarget), conflictTreeBefore);
  assert.deepEqual(backupIds(backupDir), conflictIdsBefore);
  assertNoAbsolutePaths(conflictRestore.stdout + conflictRestore.stderr, [root]);

  const missingBackup = runCli([
    'restore', '--target', conflictTarget, '--backup', backupDir, '--backup-id', 'no-such-backup', '--json',
  ]);
  assert.equal(missingBackup.status, 1);
  const missingBackupError = JSON.parse(missingBackup.stderr);
  assert.equal(missingBackupError.error.code, 'BACKUP_NOT_FOUND');
  assertNoAbsolutePaths(missingBackup.stdout + missingBackup.stderr, [root]);

  const nestedTarget = path.join(sourceDir, '嵌套 目标');
  const nesting = runCli([
    'plan', '--source', sourceDir, '--target', nestedTarget, '--backup', backupDir, '--json',
  ]);
  assert.equal(nesting.status, 4);
  assert.equal(nesting.stdout, '');
  const nestingError = JSON.parse(nesting.stderr);
  assert.equal(nestingError.error.code, 'PATH_NESTING');
  assert.equal(fs.existsSync(nestedTarget), false);
  assertNoAbsolutePaths(nesting.stdout + nesting.stderr, [root]);

  const humanPlan = runCli([
    'plan', '--source', sourceDir, '--target', targetDir, '--backup', backupDir, '--scope', 'user',
  ]);
  assert.equal(humanPlan.status, 0);
  assert.match(humanPlan.stdout, /^plan plan: unchanged \(skill=技能 名称, scope=user\)/m);
  assertNoAbsolutePaths(humanPlan.stdout + humanPlan.stderr, [root]);
});
