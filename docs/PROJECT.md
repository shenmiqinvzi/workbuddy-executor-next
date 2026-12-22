# 项目说明与毕业设计总体材料

## 1. 项目定位

`workbuddy-executor-next` 是一个独立实现、本地优先的任务网关与工作台，用于把 Codex、WorkBuddy、DSH 或其他命令行执行器接入统一异步任务 API，并提供 Web、MCP stdio、CLI 与 Windows 桌面入口。项目目标是替代历史 WorkBuddy/Codex 网关中来源与授权不明确的工程，同时形成可继续维护、可测试、可用于本科毕业设计的独立软件基线。

- 当前版本：`0.1.0`（未公开发布）
- 许可证：Apache-2.0（仅覆盖本项目原创内容；见 `LICENSE`、`NOTICE`、`THIRD_PARTY_NOTICES.md`）
- 主目录：`E:\javaproject\workbuddy-executor-next`
- 技术栈：Node.js ≥22.13（ES Modules、`node:http`、`node:sqlite`、`fetch`、内置 `node:test`）、.NET 10 WinForms、原生 HTML/CSS/JS 工作台
- 核心原则：零运行时 npm 依赖、显式模型/价格选择、不可确认的在途任务不伪装成功、执行范围与文件变更可核对

## 2. 背景与独立性边界

历史仓库 `workbuddy-executor-community` 及其上游 `codex-workbuddy-gateway` 缺少明确开源许可证，无法据以复制/改编源码。本次交付在全新目录中初始化独立 Git 仓库，不继承旧仓库历史，未复制旧仓库源码、测试或文档正文。需要如实说明的限制：

- 本会话在需求分析阶段阅读了旧项目的公开 README、验收场景、接口契约与目录/文件名，用于梳理功能边界；因此**不能声称这是从未接触旧资料的正式隔离洁净室**。
- 代码来源审计是工程证据（哈希/相似度/标识串/Git 根提交），不是法律意见或授权证明。详见 `docs/PROVENANCE.md`。
- 旧系统依赖的部分原生平台能力（macOS 上 WorkBuddy 桌面队列/LaunchAgent、DeepSeek 插件安装、原生会话唤醒、旧 Agent Hub 完整接口）未在当前环境复现，也未静默宣称已兼容；逐项列在 `docs/FEATURE_MATRIX.md`。

## 3. 已实现能力

| 能力 | 实现位置 | 验证状态 |
|---|---|---|
| 任务契约校验、模型目录、价格状态（known/unknown）、配置加载 | `src/core/contract.mjs`、`src/config.mjs`、`src/util.mjs` | `test/core.test.mjs` |
| SQLite 持久化、schema 迁移 v1→v2、操作幂等、实例锁、事件/备份 | `src/core/database.mjs`、`src/core/util.mjs` | `npm test` 多个测试 + 重启恢复测试 |
| 状态机：queued→running→needs_review→accepted，rework/waiting_input/waiting_stop/unknown/terminal states | `src/core/task-service.mjs` | `test/task-lifecycle.test.mjs`、`test/scheduler.test.mjs` |
| 调度：并发上限、排队、deadline/lease 过期、取消确认、占位恢复 | `src/core/scheduler.mjs`、`src/runtime.mjs` | `test/scheduler.test.mjs`、`test/recovery.test.mjs` |
| 执行器：本地演示、真实子进程（Codex/WorkBuddy/DSH 配置为命令）、HTTP Bridge | `src/executors/*.mjs` | `test/executor-process.test.mjs`、`test/bridge.test.mjs` |
| 工作空间保护：根目录、符号链接/穿越、快照、scope 校验 | `src/core/workspace.mjs` | `test/core.test.mjs`、`test/executor-process.test.mjs` |
| 命令检查：clamp、超时、输出限制、环境过滤、checker 错误证据 | `src/core/checks.mjs`、`src/core/process.mjs` | `test/checks.test.mjs` |
| 独立审查与验收：review 绑定 attempt/revision，worker 不能验收自己审查，检查失败阻塞验收 | `src/core/task-service.mjs` | `test/task-lifecycle.test.mjs` |
| HTTP/SSE API、静态 Web 工作台、Bearer/HttpOnly 会话 | `src/gateway/http-server.mjs`、`src/web/*` | `test/http.test.mjs` |
| MCP stdio 网关（换行分隔 JSON-RPC） | `src/gateway/mcp.mjs` | `test/mcp.test.mjs` |
| CLI `wbx`（init/doctor/serve/task/models/quota/stats/review 等） | `bin/wbx.mjs`、`src/cli.mjs` | 冒烟运行与测试间接覆盖 |
| Windows 桌面客户端（WinForms，HTTP API 任务/模型/额度/统计） | `desktop/*.cs` | `npm run test:desktop`（协议层） |
| 来源/许可证清单/性能微基准/文档 | `scripts/*`、`docs/*` | 实际运行并留存报告 |

## 4. 尚未实现或仅部分实现（必须如实列出）

1. 旧系统原生 WorkBuddy 桌面队列协议、macOS LaunchAgent 持久服务、原生 turn 附件唤醒、旧 Agent Hub 完整 HTTP/MCP/JS SDK 兼容层。
2. WorkBuddy/Codex/DSH 真实 CLI/服务的端到端联调；当前通过可配置命令或 HTTP Bridge 接入，需使用者在本地验证参数与鉴权。
3. DSH 多智能体编排/计划登记仅有任务契约字段与创建时计划校验；无 DSH 原生 ACP/子代理执行适配。
4. 自动化审查策略（`automation.enabled/armed`）当前仅支持 `per_task_confirmed` 配置，未实现自动触发策略/自动独立 reviewer 选择；实际独立审查来自任务显式 checks 生成的 `system:command-checks` 审查。
5. 任务恢复只支持中断状态标记与人工恢复/确认停止，不是进程级断点续跑。
6. 任务删除/归档/清理、跨机多实例、远程认证/多用户 RBAC、TLS 终止、速率限制尚未实现或未验证。
7. 桌面 UI 为轻量工作台：无 SSE 自动刷新、无 review/profile 管理界面、无安装包/签名；仅协议客户端测试，未做 UI 自动化。
8. 桌面测试 7 项为 HTTP 客户端协议测试，不等同 WinForms 控件交互或真实 Gateway E2E。
9. 本机仅在 Windows 上测试；Linux/macOS 运行未验证。无第三方 npm 依赖，但 Node/Windows/.NET 运行时自身安全性不在本仓库测试范围。

## 5. 架构概览

```mermaid
flowchart LR
  U[CLI / Web / Desktop / MCP] --> H[HTTP API / SSE / MCP stdio]
  H --> S[TaskService 状态机/幂等/审查]
  S --> DB[(SQLite WAL)]
  S --> Q[Scheduler 租约/并发/取消]
  Q --> E1[Process Executor]
  Q --> E2[Local Demo]
  Q --> E3[HTTP Bridge]
  E1 --> W[WorkspaceGuard 快照/scope]
  S --> C[Checks 命令检查]
  C --> R[Review/Acceptance]
```

模块划分：

- `src/core/`：业务核心（`contract`, `checks`, `database`, `scheduler`, `task-service`, `workspace`, `quota`, `executor-base/util`）。
- `src/executors/`：本地演示、子进程、HTTP Bridge 适配及统一注册。
- `src/gateway/`：`http-server.mjs`（HTTP/SSE/静态资源）、`mcp.mjs`（stdio JSON-RPC）。
- `src/runtime.mjs`：组装配置、数据库、服务、执行器、调度与锁；统一关闭。
- `src/cli.mjs`、`bin/wbx.mjs`：命令行入口与交互确认。
- `src/web/`：无框架单页工作台（`index.html`, `app.js`, `styles.css`, `favicon.svg`）。
- `desktop/`：WinForms 客户端与协议测试项目。
- `scripts/`：来源审计、许可证清单、性能基准。
- `test/`：Node 内置测试；`docs/`：需求/架构/接口/数据库/部署/测试/合规/毕业材料。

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
  - 子进程类型：`command`, `args`, `env`, `cwd`；`http-bridge`：`endpoint`, 可选 `cancelEndpoint`, `quotaEndpoint`, `token`, `timeoutSeconds`
  - `local`: 必须 `enableDemoExecutor: true`；用于演示/测试，不调用外部模型
- `automation`: `enabled`, `armed`, `mode`（当前仅 `per_task_confirmed`）
- `limits`: `bodyBytes`, `outputBytes`, `maxAttempts`, `taskTimeoutSeconds`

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

本项目是一个可运行、可测试、可审计的独立 0.1.0 基线，不是对历史系统的无条件“全功能一比一复刻”。判断完成度应以 `docs/FEATURE_MATRIX.md` 和 `docs/TEST_REPORT.md` 的逐项证据为准；对未实现内容不得在论文、宣传或提交材料中写为已实现。
