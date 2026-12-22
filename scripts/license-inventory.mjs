#!/usr/bin/env node
/** Inventory third-party packages and platform runtime dependencies. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'docs', 'reports');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function version(command, args) {
  try { return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)[0].trim(); }
  catch { return 'unavailable'; }
}

function findCsproj(dir) {
  const output = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (['bin', 'obj', '.git'].includes(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith('.csproj')) output.push(full);
    }
  }
  return output.sort();
}

const csprojs = findCsproj(path.join(ROOT, 'desktop')).map((file) => {
  const text = fs.readFileSync(file, 'utf8');
  const refs = [...text.matchAll(/<PackageReference\s+Include="([^"]+)"/g)].map((match) => match[1]);
  const frameworks = [...text.matchAll(/<TargetFramework>([^<]+)<\/TargetFramework>/g)].map((match) => match[1]);
  return { path: path.relative(ROOT, file).replaceAll('\\', '/'), packageReferences: refs, targetFrameworks: frameworks };
});

const npmDeps = Object.keys(pkg.dependencies ?? {});
const npmDevDeps = Object.keys(pkg.devDependencies ?? {});
const nugetRefs = csprojs.flatMap((item) => item.packageReferences);
const nodeVersion = version('node', ['--version']);
const dotnetVersion = version('dotnet', ['--version']);
const gitVersion = version('git', ['--version']);

const result = {
  generatedAt: new Date().toISOString(),
  project: { name: pkg.name, version: pkg.version, license: pkg.license },
  npm: { dependencies: npmDeps, devDependencies: npmDevDeps, thirdPartyPackageCount: npmDeps.length + npmDevDeps.length },
  dotnet: { projects: csprojs, packageReferenceCount: nugetRefs.length },
  platform: [
    { name: 'Node.js', version: nodeVersion, license: 'MIT', role: 'runtime; bundled third-party components use licenses shipped with Node.js' },
    { name: '.NET SDK / Windows Desktop Runtime', version: dotnetVersion, license: 'MIT', role: 'build and desktop runtime platform' },
    { name: 'Windows Forms', version: 'included in Windows Desktop Runtime', license: 'MIT', role: 'desktop UI framework reference' },
    { name: 'node:sqlite', version: 'bundled with Node.js', license: 'Node.js license (SQLite component is public domain where applicable)', role: 'embedded SQLite database' },
    { name: 'Git', version: gitVersion, license: 'GPL-2.0-only (tooling)', role: 'version control tooling, not linked or distributed' }
  ]
};

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'third-party-licenses.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
const lines = [
  '# 第三方依赖与许可证清单', '',
  `生成时间：${result.generatedAt}`, '',
  `**新项目原创代码许可证**：${pkg.license}（详见根目录 \`LICENSE\`）。`, '',
  '## 随仓库分发的依赖', '',
  `- npm \`dependencies\`：${npmDeps.length ? npmDeps.join(', ') : '无'}`,
  `- npm \`devDependencies\`：${npmDevDeps.length ? npmDevDeps.join(', ') : '无'}`,
  `- .NET \`PackageReference\`：${nugetRefs.length ? nugetRefs.join(', ') : '无'}`,
  '- 仓库未拷贝或 vendor 第三方源代码、二进制包、字体或图标。', '',
  '## 构建与运行平台（不随仓库分发）', '',
  '| 组件 | 本机验证版本 | 许可证 | 角色 |',
  '|---|---|---|---|',
  ...result.platform.map((item) => `| ${item.name} | ${item.version} | ${item.license} | ${item.role} |`),
  '', '## .NET 工程目标框架', ''
];
for (const csproj of csprojs) {
  lines.push(`- \`${csproj.path}\`：${csproj.targetFrameworks.join(', ') || '未指定'}；PackageReference=${csproj.packageReferences.length}`);
}
lines.push(
  '', '## 外部互操作目标（非依赖、非捆绑）', '',
  '- WorkBuddy、Codex、DeepSeek Harness/DSH：通过配置的本地命令或 HTTP bridge 互操作；其程序、模型、服务与商标不随本项目分发，也不受本项目许可证覆盖。',
  '- 使用者的模型/API 服务：由用户显式配置，本仓库不内置凭据、不代付费用、不对未知价格作零价推定。',
  '', '## 复核方式', '',
  '- `npm run licenses` 重新生成本清单；`package.json`、桌面 `.csproj` 变化后必须重新复核。',
  '- 发布二进制或安装包时，将平台运行时自身的许可证文本一并按平台许可要求提供。',
  '- 本清单是工程记录，不构成对任何第三方商标或平台授权的证明。', ''
);
fs.writeFileSync(path.join(OUT_DIR, 'third-party-licenses.md'), lines.join('\n'), 'utf8');
console.log(JSON.stringify({ ok: true, npmPackages: npmDeps.length + npmDevDeps.length, nugetPackages: nugetRefs.length, outputs: [path.join(OUT_DIR, 'third-party-licenses.md'), path.join(OUT_DIR, 'third-party-licenses.json')] }, null, 2));
