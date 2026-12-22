# workbuddy-executor-next

一个独立实现的本地优先任务网关：把 Codex、WorkBuddy、DSH 或其他命令执行器接入统一的异步任务 API，并通过 HTTP 工作台、MCP stdio 网关和 Windows 桌面客户端进行协作、检查、审查与验收。

> **状态**：`0.1.0`，可本地运行与测试；GitHub `origin` 已配置，当前在 `feature/full-functional-parity` 分支补齐功能。最终冻结快照的独立安全复核为 **NO-GO**（H-04/H-05 High 与 H-03/M-01..M-05 残余，详见 [最终安全报告](docs/audit/FINAL_SECURITY_VERIFICATION.md)）；真实 WorkBuddy/DSH 宿主、LLM 语义审查、第二台物理机、真实计费与干净机服务安装仍未验证。项目声明 Apache-2.0，独立性证据、兼容缺口与真实验证边界见 [独立性与来源审计](docs/PROVENANCE.md)、[功能对照表](docs/FEATURE_MATRIX.md) 与 [接口文档](docs/INTERFACE.md)。

## 特性

- **零运行时 npm 依赖**：Node.js 内置 HTTP、SQLite（`node:sqlite`）与 `fetch`。桌面客户端使用 .NET 10 WinForms。
- **持久异步任务**：SQLite 持久化任务、attempt、事件、操作幂等与检查/审查记录；重启后恢复会话并安全标记不可确认的在途任务。
- **明确调度边界**：并发上限、排队、取消/恢复、executor 停止确认、截止期限、返工与最大尝试次数。
- **执行器适配**：本地确定性演示执行器、真实子进程执行器、HTTP Bridge、可注入的测试执行器，以及原生命令/端点适配器 `codex`、`workbuddy`、`dsh`。命令/端点适配器有自动化契约测试；真实 Codex/WorkBuddy/DSH 宿主或远端环境 E2E 尚未验证。
- **工作空间保护**：根目录约束、符号链接与路径穿越检查、执行前后文件快照、作用域与只读范围校验。
- **自动化检查与独立审查**：命令检查、超时与输出限制、干净环境过滤、独立审查者（可配置命令或适配器执行），审查与验收绑定当前 revision/attempt；配置缺失或证据不可验证时失败关闭。
- **协作计划与资源观测**：协作计划先预览、一次确认后按步骤推进；资源配额/额度/容量/快照/错误可查询与采集，未知值保留为空，不把未知价格折算为零。
- **多入口与旧接口兼容**：`/workbench/v1` HTTP API、SSE、Web 工作台、MCP stdio 网关、命令行 `wbx`、Windows 桌面工作台；另提供旧式 `/v1` 兼容路由、旧 MCP 工具映射与 JS `AgentHubClient`。
- **可复现工程**：自动化测试、来源审计脚本、许可证清单、性能微基准和毕业设计支撑文档。

## 快速开始

要求：Windows 10/11（桌面客户端）或可运行 Node.js 的系统；Node.js **≥ 22.13**（开发验证于 v24.19.0），.NET **10 SDK**（仅桌面客户端）。

```powershell
cd path\to\workbuddy-executor-next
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

MCP 使用换行分隔 JSON-RPC（stdio），不向 stdout 写日志。支持 `initialize`、`ping`、`tools/list`、`tools/call`；当前注册的 `wbx_*` 工具覆盖健康检查、任务创建/查询/列表/取消/恢复/确认停止/返工/验收、模型、额度、统计、工作空间、导出、独立语义审查、协作计划与资源查询/采集；另有旧式 `agent_hub_*` / `workbuddy_*` 工具映射，宿主专属且无法安全映射的工具返回 `UNSUPPORTED_LEGACY_TOOL`。完整清单见 [接口文档](docs/INTERFACE.md)。

### Windows 桌面工作台

```powershell
dotnet build .\desktop\WorkBuddyNext.Desktop.csproj -c Release
dotnet run --project .\desktop\WorkBuddyNext.Desktop.csproj -c Release
```

启动后在连接栏填写 Gateway URL 与可选 token（可加载本机 token 文件）；客户端调用 HTTP API，支持任务列表/详情、创建、取消、确认停止、返工、恢复、提交审查、验收、模型、额度、统计、打开 Web 工作台与导出。桌面端是工作台客户端，不内嵌网关进程；它以约 2 秒的定时轮询自动刷新（失败时退避），不是 SSE 订阅。详见 [Windows 桌面客户端](docs/DESKTOP.md)。

## 配置

完整配置字段与说明见 [项目文档](docs/PROJECT.md)。关键字段：

| 字段 | 说明 |
| --- | --- |
| `server.host` / `server.port` | 监听地址。默认仅本机回环。 |
| `dataDir` | SQLite 数据库、日志目录；相对于配置文件或运行时 cwd 解析。 |
| `workspaceRoots` | 允许运行任务的根目录；任务工作空间必须在某根目录内。 |
| `auth.token` / `auth.tokenFile` | 客户端 Bearer token；未配置时自动生成本机 token 文件。 |
| `executors` | 按 `executorId` 声明的执行器、模型目录与价格。 |
| `automation` | 默认检查、审查策略；当前仅支持 `per_task_confirmed` 自动推进模式，且默认关闭。 |
| `reviewer` | 独立语义审查者配置（命令或适配器、超时与输出限制）；未配置时审查失败关闭。 |
| `resources` | 资源观测、采集与容量查询；默认关闭，显式启用后才启动周期采集。 |
| `logging.level` | `debug` / `info` / `warn` / `error` / `silent`。 |

模型价格只有三种状态：`known: true` 且明确单价；`known: false`（未知）；或未配置。**未知价格不会被显示为免费**；免费模型必须显式把所有价格设为 0 且 `known: true`。

### 执行器类型

- `local`：确定性演示执行器；必须显式设置 `enableDemoExecutor: true`。它不调用任何外部模型。
- `http-bridge`：向兼容的本地 Bridge 发送 HTTP 请求；需配置 `endpoint` 与可选 `token`。
- `codex`、`workbuddy`、`dsh`：原生适配器，支持命令传输（`command`、`args`、`env`、`cwd`）或端点传输（本地 Bridge/适配器端点及取消/探测/配额端点）；必须以显式模型选择派工，停止证据只接受各适配器允许的来源。命令可用性探测不等于宿主验证，真实宿主 E2E 仍是 BLOCKED。
- 其他自定义执行器类型可作为受控命令/测试执行器注入，但不得绕过显式模型、工作空间与停止证据校验。
- 自动化检查由命令检查生成 `system:command-checks` 审查；独立语义审查通过显式配置的 `reviewer` 执行，人工审查由 API 显式创建，三者不能互相冒充。真实外部审查模型/服务的端到端质量尚未验证。

## 测试与审计

```powershell
npm test                 # 全部 Node 测试（单元 + 验收）
npm run test:unit        # test/*.test.mjs
npm run test:acceptance  # test/acceptance/*.test.mjs
npm run test:all         # Node 全部测试 + Windows 桌面测试
npm run test:desktop     # Windows 桌面协议层测试
npm run audit:legacy
npm run licenses
npm run benchmark
```

最近一次冻结快照的完整 Node 测试结果记录在 [docs/reports/npm-test-full.txt](docs/reports/npm-test-full.txt)：226 项中 224 项通过、2 项跳过、0 项失败；两项跳过分别是需要真实第二台 Windows 物理机的 V15，以及因本机允许删除只读文件而未触发的 Skill manifest 卸载回滚分支。桌面协议测试 27/27 通过（见 `docs/reports/desktop-test.txt`），桌面 Release 构建 0 警告、0 错误。测试实际调用 HTTP、SQLite、子进程、SSE、MCP 与桌面客户端协议层，测试替身只用于外部服务边界。本机另完成一次真实 Codex CLI 写任务 → 命令检查 → 确定性独立文件审查 → 验收的闭环（见 `docs/reports/real-codex-e2e.txt`；审查者不是 LLM，不代表模型质量评审）。真实 WorkBuddy/DSH 宿主、真实外部语义审查模型、真实计费、第二台机器、干净机服务安装与全部旧 Agent Hub 行为等价仍为 BLOCKED 或未验证，详见 [功能对照表](docs/FEATURE_MATRIX.md) 与 [测试报告](docs/TEST_REPORT.md)。

## 独立性、许可与限制

- 本项目是独立目录中的新实现，Git 根提交由本项目自身创建，不继承旧仓库历史。
- `LICENSE` 为 Apache-2.0。历史旧仓库和上游基线**没有明确开源许可证**；本次任务仅将旧文档/目录用于兼容性需求梳理。**这是基于现有证据的独立性声明，不是法律意见或正式洁净室认证**：同一会话曾阅读旧文档/目录树，因此不能声称"从未接触旧源码的隔离洁净室"。
- 旧系统的原生 WorkBuddy 桌面队列、macOS LaunchAgent 持久服务、DeepSeek 插件安装、原生会话即时唤醒、TLS/RBAC 等未在新项目中一比一复现；旧 Agent Hub 的 `/v1` 路由、旧 MCP 工具与 JS 客户端只是兼容映射层，不宣称完整旧接口/全量行为等价。其授权与平台前提不在当前环境验证。逐项状态见 [功能对照表](docs/FEATURE_MATRIX.md)。
- GitHub `origin` 已配置，当前在 `feature/full-functional-parity` 分支开发；完整旧平台行为等价、正式发布及真实 WorkBuddy/DSH、第二台机器等环境的 E2E 仍未完成或核实，不能把本地测试或一次本机 Codex 闭环表述为端到端全部完成。发布或合并前应由项目负责人复核授权、来源审计与测试记录。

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
