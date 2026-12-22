import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CHECKSUM_FILE,
  DEFAULT_RELEASE_INCLUDE,
  MANIFEST_FILE,
  createReleaseManifest,
  verifyReleaseDirectory
} from '../scripts/package/release-manifest.mjs';
import { loadConfig } from '../src/config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'package', 'release-manifest.mjs');
const SKILL_ROOT = path.join(ROOT, 'skills', 'wbx-gateway');
const PLUGIN_ROOT = path.join(ROOT, 'plugins', 'wbx-gateway-dsh');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-installer-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function listRelativeFiles(dir, base = dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listRelativeFiles(absolute, base));
    else if (entry.isFile()) files.push(path.relative(base, absolute).split(path.sep).join('/'));
  }
  return files.sort();
}

function writeFixture(root) {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'wbx-release-fixture', version: '1.2.3' }, null, 2));
  fs.writeFileSync(path.join(root, 'README.md'), '# fixture\n');
  fs.mkdirSync(path.join(root, 'src', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.txt'), 'alpha\n');
  fs.writeFileSync(path.join(root, 'src', 'nested', 'b.txt'), 'beta\n');
  fs.mkdirSync(path.join(root, 'src', 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'node_modules', 'pkg', 'index.js'), 'ignored\n');
  fs.mkdirSync(path.join(root, 'src', '.wbx-backups', 'old'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', '.wbx-backups', 'old', 'backup.json'), '{}\n');
  fs.mkdirSync(path.join(root, 'src', 'tmp-debug'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'tmp-debug', 'trace.txt'), 'ignored\n');
  fs.writeFileSync(path.join(root, 'src', 'state.sqlite'), 'ignored');
  fs.writeFileSync(path.join(root, 'src', 'key.pem'), 'ignored');
  fs.writeFileSync(path.join(root, 'src', '.env.local'), 'SECRET=ignored');
  fs.mkdirSync(path.join(root, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', 'dep', 'index.js'), 'ignored\n');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ignored\n');
  fs.mkdirSync(path.join(root, 'tmp-local'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tmp-local', 'scratch.txt'), 'ignored\n');
}

test('release staging writes a verifiable source manifest with exclusions, checksums, and idempotent no-op', (t) => {
  const temp = tempDir(t);
  const root = path.join(temp, 'fixture');
  writeFixture(root);
  const outDir = path.join(temp, 'out');

  const planned = createReleaseManifest({ root, outDir, dryRun: true });
  assert.equal(planned.status, 'planned');
  assert.equal(planned.changed, true);
  assert.equal(fs.existsSync(outDir), false);
  assert.equal(planned.manifest.name, 'wbx-release-fixture');
  assert.equal(planned.manifest.version, '1.2.3');
  const expectedPayloadOrder = ['package.json', 'README.md', 'src/a.txt', 'src/nested/b.txt']
    .sort((a, b) => a.localeCompare(b));
  assert.deepEqual(planned.manifest.files.map((file) => file.path), expectedPayloadOrder);
  assert.equal(planned.manifest.fileCount, 4);
  assert.equal(
    planned.manifest.totalBytes,
    planned.manifest.files.reduce((sum, file) => sum + file.bytes, 0)
  );

  const staged = createReleaseManifest({ root, outDir, name: 'fixture-source', version: '9.9.9' });
  assert.equal(staged.status, 'staged');
  assert.equal(staged.changed, true);
  assert.equal(staged.manifest.name, 'fixture-source');
  assert.equal(staged.manifest.version, '9.9.9');
  assert.equal(fs.existsSync(staged.manifestPath), true);
  assert.equal(fs.existsSync(staged.checksumPath), true);
  assert.deepEqual(listRelativeFiles(outDir), [
    'README.md',
    'SHA256SUMS',
    'package.json',
    'release-manifest.json',
    'src/a.txt',
    'src/nested/b.txt'
  ]);
  for (const item of staged.manifest.files) {
    const bytes = fs.readFileSync(path.join(outDir, ...item.path.split('/')));
    assert.equal(bytes.length, item.bytes);
    assert.equal(sha256(bytes), item.sha256);
    assert.match(item.mode, /^[0-7]{4}$/);
  }
  const checksumLines = fs.readFileSync(path.join(outDir, CHECKSUM_FILE), 'utf8').trimEnd().split('\n').map((line) => {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    assert.ok(match, `malformed checksum line: ${line}`);
    return { path: match[2], sha256: match[1] };
  });
  assert.deepEqual(checksumLines.map((line) => line.path), [
    'package.json',
    'README.md',
    MANIFEST_FILE,
    'src/a.txt',
    'src/nested/b.txt'
  ].sort((a, b) => a.localeCompare(b)));
  const manifestLine = checksumLines.find((line) => line.path === MANIFEST_FILE);
  assert.equal(manifestLine.sha256, sha256(fs.readFileSync(staged.manifestPath)));
  assert.equal(checksumLines.find((line) => line.path === 'src/a.txt').sha256, sha256(Buffer.from('alpha\n')));
  assert.equal(verifyReleaseDirectory(outDir).ok, true);
  assert.equal(verifyReleaseDirectory(outDir).checkedFiles, 4);

  const manifestBefore = fs.readFileSync(staged.manifestPath);
  const unchanged = createReleaseManifest({ root, outDir, name: 'fixture-source', version: '9.9.9' });
  assert.equal(unchanged.status, 'unchanged');
  assert.equal(unchanged.changed, false);
  assert.equal(Buffer.compare(fs.readFileSync(staged.manifestPath), manifestBefore), 0);

  assert.throws(
    () => createReleaseManifest({ root, outDir }),
    (error) => error.code === 'OUTPUT_NOT_EMPTY'
  );

  fs.appendFileSync(path.join(outDir, 'src', 'a.txt'), 'tampered\n');
  const afterTamper = verifyReleaseDirectory(outDir);
  assert.equal(afterTamper.ok, false);
  assert.ok(afterTamper.errors.some((message) => message.includes('size mismatch: src/a.txt')));
  assert.ok(afterTamper.errors.some((message) => message.includes('sha256 mismatch: src/a.txt')));
  assert.throws(
    () => createReleaseManifest({ root, outDir, name: 'fixture-source', version: '9.9.9' }),
    (error) => error.code === 'OUTPUT_NOT_EMPTY'
  );
  assert.equal(fs.readFileSync(path.join(outDir, 'src', 'a.txt'), 'utf8'), 'alpha\ntampered\n');

  fs.writeFileSync(path.join(outDir, 'extra.txt'), 'extra\n');
  assert.equal(verifyReleaseDirectory(outDir).ok, false);
  assert.equal(fs.existsSync(path.join(outDir, 'extra.txt')), true);
});

test('release staging skips its own output directory under an included source tree and rejects root output', (t) => {
  const root = tempDir(t);
  writeFixture(root);
  const outDir = path.join(root, 'src', 'staged-release');
  const first = createReleaseManifest({ root, outDir });
  assert.equal(first.status, 'staged');
  assert.equal(first.manifest.files.some((file) => file.path.startsWith('src/staged-release/')), false);
  assert.equal(verifyReleaseDirectory(outDir).ok, true);
  const second = createReleaseManifest({ root, outDir });
  assert.equal(second.status, 'unchanged');
  assert.equal(second.changed, false);

  assert.throws(
    () => createReleaseManifest({ root, outDir: root }),
    (error) => error.code === 'INVALID_OUTPUT'
  );
  fs.mkdirSync(path.join(root, 'empty-out'));
  const intoEmpty = createReleaseManifest({ root, outDir: path.join(root, 'empty-out') });
  assert.equal(intoEmpty.status, 'staged');

  assert.ok(DEFAULT_RELEASE_INCLUDE.includes('scripts'));
  assert.ok(DEFAULT_RELEASE_INCLUDE.includes('skills'));
  assert.ok(DEFAULT_RELEASE_INCLUDE.includes('plugins'));
});

test('release manifest CLI supports dry-run, stage, verify, and a structured failure', (t) => {
  const temp = tempDir(t);
  const root = path.join(temp, 'fixture');
  writeFixture(root);
  const outDir = path.join(temp, 'release');

  const dry = spawnSync(process.execPath, [CLI, '--root', root, '--out', outDir, '--dry-run', '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  const planned = JSON.parse(dry.stdout);
  assert.equal(planned.status, 'planned');
  assert.equal(planned.dryRun, true);
  assert.equal(fs.existsSync(outDir), false);

  const stage = spawnSync(process.execPath, [CLI, '--root', root, '--out', outDir, '--name', 'cli-release', '--version', '0.0.1', '--json'], {
    cwd: ROOT,
    encoding: 'utf8'
  });
  assert.equal(stage.status, 0, stage.stderr);
  const staged = JSON.parse(stage.stdout);
  assert.equal(staged.status, 'staged');
  assert.equal(staged.manifest.name, 'cli-release');
  assert.equal(staged.manifest.version, '0.0.1');

  const verify = spawnSync(process.execPath, [CLI, '--verify', outDir, '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(verify.status, 0, verify.stderr);
  const verified = JSON.parse(verify.stdout);
  assert.equal(verified.ok, true);
  assert.equal(verified.checkedFiles, 4);

  fs.writeFileSync(path.join(outDir, 'unexpected.txt'), 'surprise\n');
  fs.writeFileSync(path.join(outDir, 'src', 'a.txt'), 'tampered\n');
  const failed = spawnSync(process.execPath, [CLI, '--verify', outDir, '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(failed.status, 1);
  const notVerified = JSON.parse(failed.stdout);
  assert.equal(notVerified.ok, false);
  assert.ok(notVerified.errors.some((message) => message.includes('src/a.txt')));
  assert.ok(notVerified.errors.some((message) => message.includes('unexpected.txt')));

  const conflict = spawnSync(process.execPath, [CLI, '--root', root, '--out', outDir, '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(conflict.status, 1);
  assert.equal(JSON.parse(conflict.stdout).code, 'OUTPUT_NOT_EMPTY');
});

test('the current repository can produce a complete source manifest without writing a release', (t) => {
  const temp = tempDir(t);
  const outDir = path.join(temp, 'repo-release');
  const result = createReleaseManifest({ root: ROOT, outDir, dryRun: true });
  assert.equal(result.status, 'planned');
  const files = new Set(result.manifest.files.map((file) => file.path));
  for (const required of [
    'bin/wbx.mjs',
    'package.json',
    'src/config.mjs',
    'src/db/database.mjs',
    'scripts/install/service-core.mjs',
    'scripts/install/service-cli.mjs',
    'scripts/mcp/config-core.mjs',
    'scripts/migrate/sqlite-backup.mjs',
    'scripts/package/release-manifest.mjs',
    'scripts/upgrade/config-store.mjs',
    'scripts/upgrade/lib/safe-fs.mjs',
    'skills/wbx-gateway/SKILL.md',
    'skills/wbx-gateway/templates/wbx.config.template.json',
    'plugins/wbx-gateway-dsh/package.json',
    'plugins/wbx-gateway-dsh/index.mjs',
    'plugins/wbx-gateway-dsh/cordis.patch.yml',
    'plugins/wbx-gateway-dsh/skill/SKILL.md',
    'test/installer-service.test.mjs',
    'test/installer-config.test.mjs',
    'test/installer-mcp.test.mjs',
    'test/installer-data.test.mjs',
    'test/installer-package.test.mjs'
  ]) {
    assert.ok(files.has(required), `missing from source manifest: ${required}`);
  }
  for (const rel of files) {
    assert.doesNotMatch(rel, /(^|\/)(\.git|node_modules)(\/|$)/);
    assert.doesNotMatch(rel, /(^|\/)tmp-[^/]+(\/|$)/);
    assert.doesNotMatch(rel, /\.(sqlite|sqlite-wal|sqlite-shm|db|pem|key)$/i);
    assert.doesNotMatch(rel, /(^|\/)\.env(\.|$)/);
  }
  assert.equal(fs.existsSync(outDir), false);
});

test('skill trees are identical in source and plugin, and plugin manifest registers a Cordis bundle patch', () => {
  const sourceFiles = listRelativeFiles(SKILL_ROOT);
  const pluginSkillFiles = listRelativeFiles(path.join(PLUGIN_ROOT, 'skill'));
  assert.deepEqual(sourceFiles, pluginSkillFiles);
  assert.deepEqual(sourceFiles, [
    'SKILL.md',
    'references/cli.md',
    'references/mcp.md',
    'references/operations.md',
    'templates/mcp-server.json',
    'templates/wbx.config.template.json'
  ]);
  for (const rel of sourceFiles) {
    const sourceBytes = fs.readFileSync(path.join(SKILL_ROOT, ...rel.split('/')));
    const pluginBytes = fs.readFileSync(path.join(PLUGIN_ROOT, 'skill', ...rel.split('/')));
    assert.equal(Buffer.compare(sourceBytes, pluginBytes), 0, `skill drift: ${rel}`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'wbx-gateway-dsh');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.main, './index.mjs');
  assert.deepEqual(pkg.exports, {
    '.': './index.mjs',
    './cordis.patch.yml': './cordis.patch.yml',
    './package.json': './package.json'
  });
  assert.deepEqual(pkg.dsh, { bundle: { patch: './cordis.patch.yml' } });
  assert.ok(pkg.files.includes('index.mjs'));
  assert.ok(pkg.files.includes('cordis.patch.yml'));
  assert.ok(pkg.files.includes('skill'));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.peerDependencies, undefined);
  const patch = fs.readFileSync(path.join(PLUGIN_ROOT, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /^- insert:/m);
  assert.match(patch, /id: wbx-gateway-dsh/);
  assert.match(patch, /name: '\.\/index\.mjs'/);
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, 'skill', 'SKILL.md')), true);
});

test('skill frontmatter and templates match the plugin provider and the real runtime config loader', async (t) => {
  const markdown = fs.readFileSync(path.join(SKILL_ROOT, 'SKILL.md'), 'utf8');
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown);
  assert.ok(frontmatter);
  const fields = {};
  for (const line of frontmatter[1].split(/\r?\n/)) {
    const match = /^([A-Za-z][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
    if (!match) continue;
    fields[match[1]] = match[2].startsWith('"') ? JSON.parse(match[2]) : match[2];
  }
  assert.equal(fields.name, 'wbx-gateway');
  assert.equal(fields.version, '0.1.0');
  assert.ok(fields.description.length > 20);
  assert.ok(fields.whenToUse.length > 20);
  assert.match(markdown, /bin\/wbx\.mjs mcp/);
  assert.match(markdown, /scripts\/mcp\/configure\.mjs/);
  assert.match(markdown, /scripts\/install\/service-cli\.mjs/);

  const plugin = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'index.mjs')).href);
  assert.equal(plugin.name, 'wbx-gateway-dsh');
  assert.deepEqual(plugin.inject, ['skills']);
  let registered = null;
  plugin.apply({
    skills: {
      registerProvider(factory) {
        registered = factory();
      }
    }
  });
  assert.ok(registered);
  assert.equal(registered.name, 'wbx-gateway');
  const candidates = await registered.list();
  assert.equal(candidates.length, 1);
  const candidate = candidates[0];
  assert.equal(candidate.name, 'wbx-gateway');
  assert.equal(candidate.description, fields.description);
  assert.equal(candidate.whenToUse, fields.whenToUse);
  assert.equal(candidate.provider, 'wbx-gateway');
  assert.equal(candidate.source, 'bundled');
  assert.equal(candidate.invocation.modelInvocable, true);
  assert.equal(candidate.invocation.userInvocable, true);
  assert.equal(candidate.resourceBase.kind, 'directory');
  assert.equal(fs.existsSync(path.join(candidate.resourceBase.path, 'SKILL.md')), true);
  const definition = await registered.get(candidate);
  assert.equal(definition.name, 'wbx-gateway');
  assert.equal(definition.description, fields.description);
  assert.equal(definition.content.startsWith('---'), false);
  assert.match(definition.content, /^# WorkBuddy Executor 网关/);
  assert.equal(await registered.get({ name: 'other-skill' }), undefined);

  const template = JSON.parse(fs.readFileSync(path.join(SKILL_ROOT, 'templates', 'wbx.config.template.json'), 'utf8'));
  assert.equal(template.version, 1);
  const temp = tempDir(t);
  const configPath = path.join(temp, 'wbx.config.json');
  fs.writeFileSync(configPath, fs.readFileSync(path.join(SKILL_ROOT, 'templates', 'wbx.config.template.json')));
  const loaded = loadConfig({
    configPath,
    cwd: temp,
    env: {},
    overrides: { auth: { token: 'template-validation-token-placeholder' } }
  });
  assert.equal(loaded.config.version, 1);
  assert.equal(loaded.config.server.host, '127.0.0.1');
  assert.equal(loaded.config.server.port, 18765);
  assert.equal(loaded.config.executors.demo.type, 'local');
  assert.equal(loaded.config.executors.demo.models[0].id, 'demo-model');

  const mcpTemplate = JSON.parse(fs.readFileSync(path.join(SKILL_ROOT, 'templates', 'mcp-server.json'), 'utf8'));
  assert.ok(mcpTemplate.mcpServers && typeof mcpTemplate.mcpServers === 'object');
  const entries = Object.values(mcpTemplate.mcpServers);
  assert.equal(entries.length, 1);
  assert.equal(typeof entries[0].command, 'string');
  assert.ok(Array.isArray(entries[0].args));
});
