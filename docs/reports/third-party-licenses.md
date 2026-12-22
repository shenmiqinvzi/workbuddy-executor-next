# 第三方依赖与许可证清单

生成时间：2026-12-22T05:21:31.654Z

**新项目原创代码许可证**：Apache-2.0（详见根目录 `LICENSE`）。

## 随仓库分发的依赖

- npm `dependencies`：无
- npm `devDependencies`：无
- .NET `PackageReference`：无
- 仓库未拷贝或 vendor 第三方源代码、二进制包、字体或图标。

## 构建与运行平台（不随仓库分发）

| 组件 | 本机验证版本 | 许可证 | 角色 |
|---|---|---|---|
| Node.js | v24.19.0 | MIT | runtime; bundled third-party components use licenses shipped with Node.js |
| .NET SDK / Windows Desktop Runtime | 10.0.401 | MIT | build and desktop runtime platform |
| Windows Forms | included in Windows Desktop Runtime | MIT | desktop UI framework reference |
| node:sqlite | bundled with Node.js | Node.js license (SQLite component is public domain where applicable) | embedded SQLite database |
| Git | git version 2.54.0.windows.1 | GPL-2.0-only (tooling) | version control tooling, not linked or distributed |

## .NET 工程目标框架

- `desktop/WorkBuddyNext.Desktop.Tests/WorkBuddyNext.Desktop.Tests.csproj`：net10.0-windows；PackageReference=0
- `desktop/WorkBuddyNext.Desktop.csproj`：net10.0-windows；PackageReference=0

## 外部互操作目标（非依赖、非捆绑）

- WorkBuddy、Codex、DeepSeek Harness/DSH：通过配置的本地命令或 HTTP bridge 互操作；其程序、模型、服务与商标不随本项目分发，也不受本项目许可证覆盖。
- 使用者的模型/API 服务：由用户显式配置，本仓库不内置凭据、不代付费用、不对未知价格作零价推定。

## 复核方式

- `npm run licenses` 重新生成本清单；`package.json`、桌面 `.csproj` 变化后必须重新复核。
- 发布二进制或安装包时，将平台运行时自身的许可证文本一并按平台许可要求提供。
- 本清单是工程记录，不构成对任何第三方商标或平台授权的证明。
