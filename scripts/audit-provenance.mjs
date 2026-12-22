#!/usr/bin/env node
/**
 * Provenance audit for workbuddy-executor-next.
 *
 * This is engineering evidence, not a legal opinion. Results are deliberately
 * conservative: a clean hash comparison does not prove independent creation.
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'docs', 'reports');
const SKIP_DIRS = new Set(['.git', 'node_modules', 'coverage', 'data', 'logs', 'dist', 'tmp-smoke', 'obj', 'bin']);
const LEGACY_MARKERS = [/dudu555-djiao/i, /shenmiqinvzi/i, /codex-workbuddy-gateway/i, /workbuddy-executor-community/i, /workbuddy-executor-publish/i];
const SOURCE_EXTS = new Set(['.mjs', '.js', '.ts', '.cs', '.csproj', '.json', '.md', '.html', '.css', '.svg', '.ps1', '.cmd']);

function arg(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? fallback : fallback;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function walk(dir, { skipBuild = false, maxFiles = 20000 } = {}) {
  const files = [];
  const symlinks = [];
  const stack = [dir];
  while (stack.length && files.length < maxFiles) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        symlinks.push(path.relative(dir, full).replaceAll('\\', '/'));
        continue;
      }
      if (entry.isDirectory()) {
        const rel = path.relative(dir, full).replaceAll('\\', '/');
        if (['.git', 'node_modules', 'coverage', 'data', 'logs', 'dist', 'tmp-smoke', '.vs'].includes(entry.name)) continue;
        if (skipBuild && /(^|\/)desktop(\/|$)/.test(rel) && (entry.name === 'bin' || entry.name === 'obj')) continue;
        if (skipBuild && rel === 'bin' && false) continue;
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = path.relative(dir, full).replaceAll('\\', '/');
      if (rel === 'package-lock.json') continue;
      files.push(rel);
    }
  }
  return { files: files.sort(), symlinks: symlinks.sort() };
}

function isTextLike(rel) {
  const ext = path.extname(rel).toLowerCase();
  return SOURCE_EXTS.has(ext) || ['LICENSE', 'NOTICE', '.gitignore', '.env.example'].includes(path.basename(rel));
}

function normalizeCode(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1 ')
    .replace(/#.*$/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function ngrams(text, size = 5) {
  const tokens = text.toLowerCase().match(/[a-z_$][a-z0-9_$]*|\d+|[^\s]/g) ?? [];
  const set = new Set();
  for (let i = 0; i + size <= tokens.length; i += 1) set.add(tokens.slice(i, i + size).join(' '));
  return set;
}

function similarity(a, b) {
  if (!a.size || !b.size) return 0;
  let overlap = 0;
  for (const item of a) if (b.has(item)) overlap += 1;
  return overlap / (a.size + b.size - overlap);
}

const project = walk(ROOT, { skipBuild: true });
const projectSource = new Set([
  'src/', 'bin/', 'test/', 'desktop/', 'scripts/'
]);
function inSourceScope(rel) {
  return [...projectSource].some((prefix) => rel.startsWith(prefix)) && isTextLike(rel);
}
const manifest = project.files.map((rel) => {
  const buffer = fs.readFileSync(path.join(ROOT, rel));
  return { path: rel, bytes: buffer.length, sha256: sha256(buffer) };
});
const sourceManifest = manifest.filter((item) => inSourceScope(item.path));

const legacyDir = arg('--legacy');
let legacy = null;
let legacyAbsolute = null;
if (legacyDir) {
  legacyAbsolute = path.resolve(legacyDir);
  if (!fs.existsSync(legacyAbsolute)) throw new Error(`Legacy directory does not exist: ${legacyDir}`);
  const walked = walk(legacyAbsolute, { skipBuild: true });
  const legacyItems = walked.files.filter((rel) => isTextLike(rel) || /licen[cs]e|notice|readme/i.test(path.basename(rel)));
  const displayDir = path.relative(ROOT, legacyAbsolute).replaceAll('\\', '/') || '.';
  legacy = { dir: displayDir, files: legacyItems, symlinks: walked.symlinks };
}

const exactMatches = [];
const similarMatches = [];
if (legacy) {
  const legacyHashes = new Map();
  for (const rel of legacy.files) {
    const buffer = fs.readFileSync(path.join(legacyAbsolute, rel));
    const hash = sha256(buffer);
    if (!legacyHashes.has(hash)) legacyHashes.set(hash, []);
    legacyHashes.get(hash).push(rel);
  }
  for (const item of manifest) {
    const matches = legacyHashes.get(item.sha256);
    if (matches) exactMatches.push({ path: item.path, legacy: matches, sha256: item.sha256 });
  }
  const legacyCode = legacy.files
    .filter((rel) => /\.(ts|js|mjs|cs|py)$/.test(rel) && !rel.includes('/test/') && !rel.includes('/benchmarks/'))
    .map((rel) => ({ path: rel, grams: ngrams(normalizeCode(fs.readFileSync(path.join(legacyAbsolute, rel), 'utf8'))) }));
  for (const item of sourceManifest.filter((entry) => /\.(mjs|js|cs)$/.test(entry.path) && !entry.path.startsWith('test/') && !entry.path.startsWith('scripts/'))) {
    const grams = ngrams(normalizeCode(fs.readFileSync(path.join(ROOT, item.path), 'utf8')));
    let best = { path: null, score: 0 };
    for (const old of legacyCode) {
      const score = similarity(grams, old.grams);
      if (score > best.score) best = { path: old.path, score };
    }
    if (best.score >= 0.55) similarMatches.push({ path: item.path, legacyPath: best.path, jaccard5: Number(best.score.toFixed(3)) });
  }
}

const markerHits = [];
for (const item of sourceManifest) {
  if (item.path.startsWith('scripts/')) continue;
  if (!/\.(mjs|js|cs|csproj)$/.test(item.path)) continue;
  const text = fs.readFileSync(path.join(ROOT, item.path), 'utf8');
  markerHits.push(...LEGACY_MARKERS.filter((marker) => marker.test(text)).map((marker) => ({ path: item.path, pattern: String(marker) })));
}

let git = { available: false };
try {
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (path.resolve(top) === ROOT) {
    const commits = execFileSync('git', ['log', '--reverse', '--format=%H\x09%aI\x09%s'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').filter(Boolean).map((line) => {
      const [hash, date, ...subject] = line.split('\t');
      return { hash, date, subject: subject.join('\t') };
    });
    let rootHasParent = null;
    if (commits[0]) {
      const parentList = execFileSync('git', ['show', '-s', '--format=%P', commits[0].hash], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      rootHasParent = parentList.split(/\s+/).filter(Boolean).length > 0;
    }
    let remoteNames = [];
    try { remoteNames = execFileSync('git', ['remote'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\r?\n/).filter(Boolean); } catch { /* no remote */ }
    git = { available: true, commitCount: commits.length, commits, rootHasParent, remoteNames };
  }
} catch { /* git absent or not initialized: report that honestly */ }

let packageJson = {};
try { packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')); } catch { /* reported below */ }
const checks = {
  packageLicenseApache2: packageJson.license === 'Apache-2.0',
  zeroNpmDependencies: Object.keys(packageJson.dependencies ?? {}).length === 0 && Object.keys(packageJson.devDependencies ?? {}).length === 0,
  noSymlinksInProject: project.symlinks.length === 0,
  exactLegacyMatches: exactMatches.length,
  similarMatchesAbove055: similarMatches.length,
  legacyMarkersInCode: markerHits.length,
  gitRootHasNoParent: git.available ? git.rootHasParent === false : false
};

const result = {
  generatedAt: new Date().toISOString(),
  scope: 'engineering provenance evidence; not a legal opinion or a clean-room certification',
  root: '.',
  legacy,
  projectFileCount: manifest.length,
  projectSourceFileCount: sourceManifest.length,
  exactMatches,
  similarMatches,
  markerHits,
  git,
  remoteConfigured: git.available ? git.remoteNames.length > 0 : false,
  checks,
  packageLicense: packageJson.license ?? null,
  caveat: 'Hash/similarity checks are auxiliary. This session inspected legacy documentation and directory/file names for behavior and feature comparison; it cannot be presented as a formally isolated clean-room team. No legacy source was copied into this repository by the implementation steps.'
};

fs.mkdirSync(OUT_DIR, { recursive: true });
const jsonPath = path.join(OUT_DIR, 'provenance-audit.json');
fs.writeFileSync(jsonPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');

const md = [];
md.push('# 代码来源与权属审计（工程证据）', '');
md.push(`- 生成时间：${result.generatedAt}`);
md.push(`- 新项目：仓库根（报告内路径均相对于仓库根）`);
md.push(`- 旧项目基线：${legacy ? `\`${legacy.dir}\`（相对新仓库根）` : '未提供（使用 `--legacy <dir>` 可启用哈希/相似度对照）'}`);
md.push(`- 清单文件数：${manifest.length}；源码类文件数：${sourceManifest.length}`);
md.push(`- 结论口径：**工程辅助证据，不构成法律意见或严格洁净室证明**。`, '');
md.push('## 自动检查', '');
md.push('| 项目 | 结果 |', '|---|---|');
md.push(`| package.json 许可证 | ${checks.packageLicenseApache2 ? 'Apache-2.0' : '需检查'} |`);
md.push(`| npm 第三方包数量 | ${checks.zeroNpmDependencies ? '0（无 dependencies/devDependencies）' : '非零，需补充许可审查'} |`);
md.push(`| 项目内符号链接 | ${checks.noSymlinksInProject ? '0' : project.symlinks.length} |`);
md.push(`| 与旧目录原始文件 SHA-256 完全相同 | ${legacy ? exactMatches.length : '未执行（缺 --legacy）'} |`);
md.push(`| 5-gram Jaccard ≥ 0.55 的源码候选 | ${legacy ? similarMatches.length : '未执行（缺 --legacy）'} |`);
md.push(`| 源码内旧仓库标识串 | ${markerHits.length} |`);
md.push(`| Git 根提交无父提交 | ${git.available ? (checks.gitRootHasNoParent ? `是（共 ${git.commitCount} 个提交）` : '否') : '未初始化或不可用'} |`);
md.push(`| Git remote | ${git.available ? (git.remoteNames.length ? `已配置 ${git.remoteNames.length} 个；名称与 URL 不写入审计快照，发布范围由负责人确认` : '未配置') : '未初始化或不可用'} |`, '');
md.push('## 证据和限制', '');
md.push('1. 新仓库由 `git init` 建立，提交历史独立生成；未导入旧仓库 `.git`。');
md.push('2. 实现过程中使用 Node.js 内置模块（`node:http`、`node:sqlite` 等）与 .NET WinForms 平台 API；`package.json` 无第三方 npm 包，桌面项目无 NuGet `PackageReference`。');
md.push('3. 机器指令、协议、状态名和通用设计思想属于实现兼容性的功能性需求；未从旧仓库复制源码、测试或文档正文。');
md.push('4. 旧仓库的 LICENSE/授权链未确认。本报告不把“哈希不同”推定为独立创作完成，也不把“功能相似”推定为侵权或授权成立。');
md.push('5. 本会话在需求/兼容性分析阶段读取了旧项目的公开 README、验收场景、接口契约等文档，并列出源码文件清单；这不等同于正式隔离的洁净室流程，后续如用于对外发布，建议由未接触旧源码的独立审查者复核。');
if (exactMatches.length) {
  md.push('', '## 完全哈希相同的文件（需逐项处置）', '');
  for (const item of exactMatches) md.push(`- \`${item.path}\` ← ${item.legacy.map((p) => `\`${p}\``).join(', ')} (\`${item.sha256}\`)`);
}
if (similarMatches.length) {
  md.push('', '## 相似度候选（仅辅助，需人工复核）', '');
  for (const item of similarMatches) md.push(`- \`${item.path}\` ↔ \`${item.legacyPath}\`：Jaccard(5-gram)=${item.jaccard5}`);
}
if (markerHits.length) {
  md.push('', '## 旧仓库标识命中', '');
  for (const hit of markerHits) md.push(`- \`${hit.path}\`: ${hit.pattern}`);
}
md.push('', '## 处置结论', '');
md.push('- 本项目当前采用 Apache-2.0 作为新项目原创代码的候选开源许可证；许可证不覆盖旧项目或其衍生内容，也不授予 WorkBuddy、Codex、DeepSeek Harness 等名称/商标权。');
md.push('- 若未来引入旧项目文件、测试数据、截图、文档或第三方代码，必须先补充来源、作者、许可证、修改说明并重新运行本审计。');
md.push('- 发布前建议：由独立审查者核对本报告、许可证文件和第三方依赖声明，并保留审计日志。', '');
fs.writeFileSync(path.join(OUT_DIR, 'provenance-audit.md'), `${md.join('\n')}\n`, 'utf8');

console.log(JSON.stringify({ ok: Object.values(checks).every((value) => value === true || value === 0), checks, outputs: [jsonPath, path.join(OUT_DIR, 'provenance-audit.md')] }, null, 2));
if (checks.packageLicenseApache2 !== true || checks.legacyMarkersInCode !== 0) process.exitCode = 2;
