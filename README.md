# workbuddy-executor-next

一个独立实现的本地优先任务网关：把 Codex、WorkBuddy、DSH 或其他命令执行器接入统一的异步任务 API，并通过 HTTP 工作台、MCP stdio 网关和 Windows 桌面客户端进行协作、检查、审查与验收。

> **状态**：`0.1.0`，可本地运行与测试；尚未公开发布。项目声明 Apache-2.0，独立性证据与仍存在的兼容缺口见 [独立性与来源审计](docs/PROVENANCE.md) 与 [功能对照表](docs/FEATURE_MATRIX.md)。

## 特性

- **零运行时 npm 依赖**：Node.js 内置 HTTP、SQLite（`node:sqlite`）与 `fetch`。桌面客户端使用 .NET 10 WinForms。
- **持久异步任务**：SQLite 持久化任务、attempt、事件、操作幂等与检查/审查记录；重启后恢复会话并安全标记不可确认的在途任务。
- **明确调度边界**：并发上限、排队、取消/恢复、executor 停止确认、截止期限、返工与最大尝试次数。
- **执行器适配**：本地确定性演示执行器、真实子进程执行器（Codex/WorkBuddy/DSH 等 CLI）、HTTP Bridge、可注入的测试执行器。
- **工作空间保护**：根目录约束、符号链接与路径穿越检查、执行前后文件快照、作用域与只读范围校验。
- **自动化检查与独立审查**：命令检查、超时与输出限制、干净环境过滤、审查独立于实施者、以最新 revision 为准的验收。
- **三种入口**：HTTP/SSE API 与 Web 工作台、MCP stdio 网关、命令行 `wbx`；另有 Windows 桌面工作台。
- **可复现工程**：自动化测试、来源审计脚本、许可证清单、性能微基准和毕业设计支撑文档。

## 快速开始

要求：Windows 10/11（桌面客户端）或可运行 Node.js 的系统；Node.js **≥ 22.13**（开发验证于 v24.19.0），.NET **10 SDK**（仅桌面客户端）。

```powershell
cd E:\javaproject\workbuddy-executor-next
node .\bin\wbx.mjs init --config .\wbx.config.json
node .\bin\wbx.mjs doctor --config .\wbx.config.json
node .\bin\wbx.mjs serve --config .\wbx.config.json
```

打开终端输出的 Workbench 地址（默认 `http://127.0.0.1:18765`）。浏览器端是本地管理台；API 基址为 `/workbench/v1`，也接受旧式 `/v1` 前缀。

`init` 会生成仅启用本地演示执行器的配置，并附带 Codex/WorkBuddy/DSH 的注释化示例（JSON 文件本身不能写注释，因此示例以禁用条目写入）。**每次派工必须在可选执行器、连接、模型和推理强度中显式选择**，命令会先展示已知价格并要求确认。

```powershell
node .\bin\wbx.mjs models --config .\wbx.config.json --executor local-demo
node .\bin\wbx.mjs task create --config .\wbx.config.json `
  --title "本地演示" --objective "验证任务生命周期" --workspace . `
  --executor local-demo --connection local --provider local --model demo-model --reasoning low `
  --confirm --wait
```

### MCP

```powershell
node .\bin\wbx.mjs mcp --config .\wbx.config.json
```

MCP 使用换行分隔 JSON-RPC（stdio），不向 stdout 写日志。支持 `initialize`、`ping`、`tools/list`、`tools/call`；工具覆盖任务创建/查询/列表、取消/恢复/确认停止、返工/验收、事件导出、模型、配额、统计、健康检查与工作空间列表。完整清单见 [接口文档](docs/INTERFACE.md)。

### Windows 桌面工作台

```powershell
dotnet build .\desktop\WorkBuddyNext.Desktop.csproj -c Release
dotnet run --project .\desktop\WorkBuddyNext.Desktop.csproj -c Release
```

启动后在连接栏填写 Gateway URL 与可选 token（可加载本机 token 文件）；客户端调用 HTTP API，支持任务列表/详情、创建、取消、确认停止、返工、验收、模型、额度、统计与打开 Web 工作台。桌面端是工作台客户端，不内嵌网关进程，也不实现 SSE 自动刷新；当前以手动刷新查看更新。详见 [Windows 桌面客户端](docs/DESKTOP.md)。

## 配置

完整配置字段与说明见 [项目文档](docs/PROJECT.md)。关键字段：

| 字段 | 说明 |
| --- | --- |
| `server.host` / `server.port` | 监听地址。默认仅本机回环。 |
| `dataDir` | SQLite 数据库、日志目录；相对于配置文件或运行时 cwd 解析。 |
| `workspaceRoots` | 允许运行任务的根目录；任务工作空间必须在某根目录内。 |
| `auth.token` / `auth.tokenFile` | 客户端 Bearer token；未配置时自动生成本机 token 文件。 |
| `executors` | 按 `executorId` 声明的执行器、模型目录与价格。 |
| `automation` | 默认检查、审查策略；任务契约可覆盖。 |
| `logging.level` | `debug` / `info` / `warn` / `error` / `silent`。 |

模型价格只有三种状态：`known: true` 且明确单价；`known: false`（未知）；或未配置。**未知价格不会被显示为免费**；免费模型必须显式把所有价格设为 0 且 `known: true`。

### 执行器类型

- `local`：确定性演示执行器；必须显式设置 `enableDemoExecutor: true`。它不调用任何外部模型。
- `http-bridge`：向兼容的本地 Bridge 发送 HTTP 请求；需配置 `endpoint` 与可选 `token`。
- 其他 `type`（如 `codex`、`workbuddy`、`dsh`）：作为子进程命令执行，配置 `command`、`args`、`env`、`cwd`。必须以显式模型/推理参数由外部命令解释。
- 自动化审查目前是本地命令检查生成的独立 `system:command-checks` 审查；人工审查由 API 显式创建，不能伪装为独立审查。

## 测试与审计

```powershell
npm test
npm run test:desktop
npm run audit:legacy
npm run licenses
npm run benchmark
```

本轮实际执行结果、环境与未覆盖缺口见 [测试报告](docs/TEST_REPORT.md)；测试套件实际调用 HTTP、SQLite、子进程、SSE、MCP 及桌面客户端协议层，未用 mock 成功结果替代核心路径。当前结果：Node 32/32 通过，桌面协议测试 7/7 通过，审计脚本与许可证清单成功运行；最终复跑结果以 `docs/reports/` 与 `docs/TEST_REPORT.md` 为准。

## 独立性、许可与限制

- 本项目是独立目录中的新实现，Git 根提交由本项目自身创建，不继承旧仓库历史。
- `LICENSE` 为 Apache-2.0。历史旧仓库和上游基线**没有明确开源许可证**；本次任务仅将旧文档/目录用于兼容性需求梳理。**这是基于现有证据的独立性声明，不是法律意见或正式洁净室认证**：同一会话曾阅读旧文档/目录树，因此不能声称"从未接触旧源码的隔离洁净室"。
- 旧系统的原生 WorkBuddy 桌面队列、macOS LaunchAgent 持久服务、DeepSeek 插件安装、原生会话即时唤醒及旧 Agent Hub 的完整旧接口/JS SDK 未在新项目中一比一复现。其授权与平台前提无法在当前环境验证；这不是静默删减，逐项状态见 [功能对照表](docs/FEATURE_MATRIX.md)。
- 尚未创建任何远程仓库、提交 PR 或对外发布；如需发布，应先由项目负责人复核授权与来源审计。

## 文档

- [需求分析](docs/REQUIREMENTS.md)
- [系统总体设计](docs/ARCHITECTURE.md)
- [数据库设计](docs/DATABASE.md)
- [接口文档](docs/INTERFACE.md)
- [Windows 桌面客户端](docs/DESKTOP.md)
- [功能对照表](docs/FEATURE_MATRIX.md)
- [测试报告](docs/TEST_REPORT.md)
- [性能评测](docs/PERFORMANCE.md)
- [安装与部署](docs/DEPLOYMENT.md)
- [独立性与来源审计](docs/PROVENANCE.md)
- [工程记录](docs/ENGINEERING_LOG.md)
- [毕业设计材料索引](docs/THESIS.md)
- [贡献指南](CONTRIBUTING.md)
