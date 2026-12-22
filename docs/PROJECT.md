# 项目说明与毕业设计总体材料

## 1. 项目定位

`workbuddy-executor-next` 是一个独立实现、本地优先的任务网关与工作台，用于把 Codex、WorkBuddy、DSH 或其他命令行执行器接入统一异步任务 API，并提供 Web、MCP stdio、CLI 与 Windows 桌面入口。项目目标是替代历史 WorkBuddy/Codex 网关中来源与授权不明确的工程，同时形成可继续维护、可测试、可用于本科毕业设计的独立软件基线。

- 当前版本：`0.1.0`（未正式发布；GitHub `origin` 已配置，`feature/full-functional-parity` 分支功能对齐开发进行中）
- 许可证：Apache-2.0（仅覆盖本项目原创内容；见 `LICENSE`、`NOTICE`、`THIRD_PARTY_NOTICES.md`）
- 项目结构：当前仓库根（以下路径均相对于仓库根）
- 技术栈：Node.js ≥22.13（ES Modules、`node:http`、`node:sqlite`、`fetch`、内置 `node:test`）、.NET 10 WinForms、原生 HTML/CSS/JS 工作台
- 核心原则：零运行时 npm 依赖、显式模型/价格选择、不可确认的在途任务不伪装成功、执行范围与文件变更可核对

## 2. 背景与独立性边界

历史仓库 `workbuddy-executor-community` 及其上游 `codex-workbuddy-gateway` 缺少明确开源许可证，无法据以复制/改编源码。本次交付在全新目录中初始化独立 Git 仓库，不继承旧仓库历史，未复制旧仓库源码、测试或文档正文。需要如实说明的限制：

- 本会话在需求分析阶段阅读了旧项目的公开 README、验收场景、接口契约与目录/文件名，用于梳理功能边界；因此**不能声称这是从未接触旧资料的正式隔离洁净室**。
- 代码来源审计是工程证据（哈希/相似度/标识串/Git 根提交），不是法律意见或授权证明。详见 `docs/PROVENANCE.md`。
- 原仅为本机独立基线（初始未配置远程）。当前已配置 GitHub `origin`，`feature/full-functional-parity` 分支的开发工作仍在进行；不声称已完成对旧平台的完整兼容或已对外发布。旧系统依赖的部分原生平台能力（macOS 上 WorkBuddy 桌面队列/LaunchAgent、DeepSeek 插件安装、原生会话唤醒）未在当前环境复现，旧 Agent Hub 的 HTTP/MCP/JS 客户端兼容只有有限实现；逐项列在 `docs/FEATURE_MATRIX.md`。

## 3. 已实现能力

| 能力 | 实现位置 | 验证状态 |
|---|---|---|
| 任务契约校验、模型目录、价格状态（known/unknown）、配置加载 | `src/core/contract.mjs`、`src/config.mjs`、`src/util.mjs` | `test/core.test.mjs` |
| SQLite 持久化、schema 迁移 v1→v2、操作幂等、实例锁、事件/备份 | `src/db/database.mjs`、`src/util.mjs` | `npm test` 多个测试 + 重启恢复测试 |
| 状态机：queued→running→needs_review→accepted，rework/waiting_input/waiting_stop/unknown/terminal states | `src/core/task-service.mjs` | `test/task-lifecycle.test.mjs`、`test/scheduler.test.mjs` |
| 调度：并发上限、排队、deadline/lease 过期、取消确认、占位恢复 | `src/core/scheduler.mjs`、`src/runtime.mjs` | `test/scheduler.test.mjs`、`test/recovery.test.mjs` |
| 执行器：本地演示、真实子进程（Codex/WorkBuddy/DSH 原生适配器与通用进程）、HTTP Bridge | `src/executors/*.mjs`、`src/executors/native-common.mjs` | `test/executor-process.test.mjs`、`test/bridge.test.mjs`、原生适配器协议测试；真实 CLI 联调未验证 |
| 工作空间保护：根目录、符号链接/穿越、快照、scope 校验 | `src/core/workspace.mjs` | `test/core.test.mjs`、`test/executor-process.test.mjs` |
| 命令检查：clamp、超时、输出限制、环境过滤、checker 错误证据 | `src/core/checks.mjs` | `test/checks.test.mjs` |
| 独立审查与验收：review 绑定 attempt/revision，worker 不能验收自己审查，检查失败阻塞验收；独立语义审查与隔离执行 | `src/core/task-service.mjs`、`src/core/reviewer.mjs`、`src/core/semantic-review-service.mjs` | `test/task-lifecycle.test.mjs`、`test/reviewer-core.test.mjs`、`test/semantic-review-service.test.mjs` |
| 旧 Agent Hub 兼容层：`/v1` 路由、映射、旧 MCP 工具与 JS 客户端 | `src/compat/*.mjs` | `test/compat-bindings.test.mjs`、`test/compat-client.test.mjs`、`test/compat-http.test.mjs`、`test/legacy-mcp.test.mjs`（有限兼容，不等于全量对等） |
| 协作计划：创建/预览/确认/启动/推进/取消与运行步状态 | `src/plans/*.mjs` | `test/plans.test.mjs` |
| 资源观测与采集：额度/信用/容量/快照/错误、TTL 与采集源状态 | `src/resources/*.mjs` | `test/resources-monitor.test.mjs`、`test/resources-service.test.mjs` |
| HTTP/SSE API、静态 Web 工作台、Bearer/HttpOnly 会话；新增语义审查、计划与资源路由和旧 `/v1` 兼容路由 | `src/gateway/http-server.mjs`、`src/compat/router.mjs`、`src/web/*` | `test/http.test.mjs`、兼容/计划/资源测试 |
| MCP stdio 网关（换行分隔 JSON-RPC；26 个 `wbx_*` 工具及旧工具兼容层） | `src/gateway/mcp.mjs`、`src/compat/mcp-tools.mjs` | `test/mcp.test.mjs`、旧 MCP 兼容测试 |
| CLI `wbx`（init/serve/workbench/mcp/doctor/models/quota/stats/task（list/show/create/cancel/rework/resume/review/semantic-review/confirm-stop/accept/export）/resources/collab/plan register/version 等） | `bin/wbx.mjs`、`src/cli.mjs` | 冒烟运行与测试间接覆盖 |
| Windows 桌面客户端（WinForms；2 秒自动刷新、过滤/搜索、审查/停止/恢复/验收/导出） | `desktop/*.cs` | `npm run test:desktop`（27 项协议/请求层，未做 UI 交互自动化） |
| 来源/许可证清单/性能微基准/文档；配置升级、SQLite 备份、用户级服务与发布清单脚本 | `scripts/*`、`docs/*` | 自动化测试与已留存报告；真实系统服务安装/部署未做端到端验收 |

## 4. 尚未实现或仅部分实现（必须如实列出）

1. 旧系统兼容为有限范围：旧 Agent Hub `/v1` 路由、旧 MCP 工具及 JS 客户端封装已有实现，但部分原生宿主动作明确不受支持，不能宣称“完整旧平台对等”；macOS 原生 WorkBuddy 桌面队列/LaunchAgent、DeepSeek 插件等内容仍未实现或未验证。
2. 真实 WorkBuddy/DSH CLI/服务的登录、鉴权和端到端联调未在当前环境验证；Codex 已在本机完成一次真实 CLI 写任务闭环（`docs/reports/real-codex-e2e.txt`），但不覆盖全部模型、会话复用或 LLM 审查。现有原生适配器与协议测试不能替代真实环境全量验证。
3. 协作计划模块（`src/plans`）已实现计划创建、确认、启动/推进等 API/CLI，并登记到数据库；DSH 原生适配器要求既有会话/计划绑定。真实 DSH 多智能体编排、ACP/子代理执行及完整桥接运行仍未做端到端验证。
4. 自动审查策略入口（`automation.enabled/armed`）仍以 `per_task_confirmed` 为主，未实现由策略自动触发独立语义审查；独立语义审查可通过显式 HTTP/CLI/MCP 操作调用，需配置审查命令/适配器，未配置时会失败而不是生成通过记录。
5. 任务恢复支持中断状态标记、操作级恢复记录与人工恢复/确认停止，不是进程级断点续跑或自动重放未知任务。
6. 任务删除/归档/清理、跨机多实例、远程认证/多用户 RBAC、TLS 终止、速率限制仍未实现或未验证。
7. 桌面 UI 为轻量工作台：已实现 2 秒定时器自动刷新（不是 SSE）、过滤/搜索、恢复、提交人工审查和导出；仍无计划/资源/语义审查专用界面，无签名安装包；仅有 27 项协议客户端测试，未做 UI 交互自动化。
8. 本环境 V15 真实第二台物理 Windows 主机证据缺失；另一项跳过是本机允许删除只读文件导致 Skill 回滚分支未触发。Node 与桌面测试不等同真实多机或真实执行器 E2E。
9. 本机仅在 Windows 上测试；Linux/macOS 运行未验证。无第三方 npm 依赖，但 Node/Windows/.NET 运行时自身安全性不在本仓库测试范围。

## 5. 架构概览

```mermaid
flowchart LR
  U[CLI / Web / Desktop / MCP] --> H[HTTP API / SSE / MCP stdio]
  H --> C[Compat：旧 /v1 / 旧 MCP 工具 / JS 客户端]
  H --> P[Collaboration Plans]
  H --> R[Resources 观测与采集]
  H --> S[TaskService 状态机/幂等/审查]
  S --> RV[Semantic Reviewer 隔离审查]
  S --> DB[(SQLite WAL / tasks.sqlite)]
  S --> Q[Scheduler 租约/并发/取消]
  Q --> E1[Process Executor]
  Q --> E2[Local Demo]
  Q --> E3[HTTP Bridge]
  Q --> E4[Native Adapters codex / workbuddy / dsh]
  E1 --> W[WorkspaceGuard 快照/scope]
  S --> C2[Checks 命令检查]
  C2 --> RA[Review/Acceptance]
```

模块划分：

- `src/core/`：业务核心（`contract`, `checks`, `database`, `scheduler`, `task-service`, `workspace`, `quota`, `reviewer`, `semantic-review-service`, `executor-base/util`）。
- `src/compat/`：旧 Agent Hub `/v1` 路由与 schema/profile 映射、旧 MCP 工具、旧 JS 客户端封装。
- `src/plans/`：协作计划服务与路由（创建、预览、确认、启动、推进、取消）。
- `src/resources/`：额度/信用/容量/快照/错误观测服务、采集状态与视图。
- `src/executors/`：本地演示、子进程、HTTP Bridge，以及 `codex.mjs`、`workbuddy.mjs`、`dsh.mjs`、`native-common.mjs` 原生协议适配器与统一注册。
- `src/gateway/`：`http-server.mjs`（HTTP/SSE/静态资源）、`mcp.mjs`（stdio JSON-RPC）。
- `src/runtime.mjs`：组装配置、数据库、服务、语义审查、执行器、调度与锁；统一关闭。
- `src/cli.mjs`、`bin/wbx.mjs`：命令行入口与交互确认。
- `src/web/`：无框架单页工作台（`index.html`, `app.js`, `styles.css`, `favicon.svg`）。
- `desktop/`：WinForms 客户端与协议测试项目（定时轮询，不是 SSE）。
- `scripts/`：来源审计、许可证清单、性能基准、配置升级、SQLite 备份、用户级服务与发布清单脚本。
- `test/`：Node 内置测试；`docs/`：需求/架构/接口/数据库/部署/测试/来源与毕业材料。

## 6. 配置字段说明

配置文件为 UTF-8 JSON（允许 BOM），并通过 `--config` 指定。字段可被环境变量覆盖并在加载时展开字符串中的 `$VAR`/`${VAR}`：

- `version`: 必须为 `1`
- `server.host`, `server.port`: HTTP 监听；默认 `127.0.0.1:18765`；端口 0 可用（由实际 `app.listen()` 选择）
- `dataDir`: 数据目录（SQLite、WAL、日志、token），相对配置文件目录解析
- `maxConcurrent`: 调度并发上限（1..64）
- `queue.pollIntervalMs`（≥20）、`queue.leaseSeconds`（≥10）
- `workspaceRoots`: 至少一个已存在目录；任务 workspace 必须位于其内
- `workspace.exclude`、`maxScanFiles`、`maxFileBytes`: 快照扫描控制
- `auth.token` / `auth.tokenFile`: Bearer token；优先级 `WBX_TOKEN` 环境变量 > 配置 `token` > `tokenFile` 内容 > 自动生成；`tokenFile` 相对 `dataDir`
- `logging.level`（debug/info/warn/error/silent）、`logging.file`、`rotateBytes`
- `executors.<executorId>`:
  - `type`: `local` / `http-bridge` / `codex` / `workbuddy` / `dsh` / `process`
  - `enabled`（默认 true）、`providerId`、`connectionId`
  - `models[]`: `id`, `label`, `providerId`, `reasoningEfforts[]`, `pricing {known, inputPerMillion, outputPerMillion, currency, notes}`, `contextWindow`
  - 子进程类型：`command`, `args`, `env`, `cwd`；原生 `codex`/`workbuddy`/`dsh` 还可设 `transport: command|endpoint`、`endpoint`、`headers`、`inputMode: prompt|json|none`、`jsonLines` 等，按适配器要求显式传入执行身份和会话/计划绑定；`http-bridge`：`endpoint`, 可选 `cancelEndpoint`, `quotaEndpoint`, `token`, `timeoutSeconds`
  - `local`: 必须 `enableDemoExecutor: true`；用于演示/测试，不调用外部模型
- `reviewer`: 可选的独立语义审查器配置（`id`、`command`、`args`、`env`、`timeoutSeconds`、`maxOutputBytes`、`maxSnapshotFiles`、`maxSnapshotBytes`）；为空时显式语义审查请求会报 `REVIEWER_NOT_CONFIGURED`，可在审查请求中指定审查执行身份/适配器，但不能与任务执行器相同
- `automation`: `enabled`, `armed`, `mode`（当前仅 `per_task_confirmed`）
- `limits`: `bodyBytes`, `outputBytes`, `maxAttempts`, `taskTimeoutSeconds`
- 数据目录：数据库文件为 `tasks.sqlite`；日志/审计与事件用于追踪幂等操作、审查、计划与资源采集

未知价格不得按免费处理；免费模型必须显式 `known: true` 且单价都为 0。派工必须在 CLI 中展示候选执行器/模型/推理强度与已知价格并请求确认；未经确认不得以默认模型派工。

## 7. 交付物导航

- 需求分析：`docs/REQUIREMENTS.md`
- 架构与 UML：`docs/ARCHITECTURE.md`
- 数据库：`docs/DATABASE.md`
- 接口与协议：`docs/INTERFACE.md`
- 桌面端：`docs/DESKTOP.md`
- 功能迁移/兼容对照：`docs/FEATURE_MATRIX.md`
- 测试报告：`docs/TEST_REPORT.md`
- 性能评测：`docs/PERFORMANCE.md`
- 部署：`docs/DEPLOYMENT.md`
- 来源/权属：`docs/PROVENANCE.md`
- 第三方许可证：`THIRD_PARTY_NOTICES.md`、`docs/reports/third-party-licenses.*`
- 工程日志：`docs/ENGINEERING_LOG.md`
- 毕业设计材料索引：`docs/THESIS.md`
- 贡献指南：`CONTRIBUTING.md`

## 8. 完成度声明

本项目是一个可运行、可测试、可审计的独立 0.1.0 基线，已包含一批后续功能扩展（旧接口有限兼容、协作计划及路由模式、资源观测与任务级用量归因、独立语义审查、原生适配器、操作级恢复、HTTP/Web 只读模式、报告签名认证、扩展 MCP/CLI/HTTP 端点与安装脚本）。最终冻结报告记录 Node 测试 226 项（224 pass、2 skip、0 fail，来自 `docs/reports/npm-test-full.txt`），桌面协议测试 27 项通过；跳过项是真实第二台物理 Windows 主机证据，以及本机允许删除只读文件而未触发的 Skill 回滚分支。它仍**不是对历史系统的无条件“全功能一比一复刻”**：真实 WorkBuddy/DSH 宿主、完整旧 Agent Hub 行为等价、真实外部 LLM 审查、真实计费和多机部署均未验证；Codex 仅有一次本机真实 CLI 写任务→命令检查→确定性独立 reviewer→验收闭环（`docs/reports/real-codex-e2e.txt`）。判断完成度应以 `docs/FEATURE_MATRIX.md`、`docs/parity/PARITY_REPORT.md`、`docs/reports/` 的逐项证据和明确标注为准；对未实现/未验证内容不得在论文、宣传或提交材料中写为已实现。最终冻结快照的独立安全复核结论为 **NO-GO**（H-04/H-05 High、H-03 Medium 与 M-01..M-05 未关闭，见 `docs/audit/FINAL_SECURITY_VERIFICATION.md`），因此本分支的本地测试通过与功能对等百分比不等于可发布或可安全放行。
