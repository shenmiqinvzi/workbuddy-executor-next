# 毕业设计支撑材料目录与论文写作底稿

> 本文件是工程支撑材料，不是已经通过答辩或查重的论文正文。所有数据与实现结论应继续以仓库实际代码、自动化测试输出和 Git 记录为准。

## 1. 题目建议

**《基于 Node.js 与 SQLite 的本地优先多执行器任务网关设计与实现——以 `workbuddy-executor-next` 为例》**

可替换方向：任务状态机与独立审查机制、Windows 桌面工作台与 Web 工作台协同、无第三方运行时依赖的轻量网关工程实践。

## 2. 摘要（写作底稿）

本课题面向开发辅助与多智能体协作场景，设计并实现一个本地优先的任务网关 `workbuddy-executor-next`。系统把任务契约、显式模型选择、异步调度、持久状态机、命令检查、独立审查与验收拆分为清晰的控制面模块，通过 HTTP/SSE、MCP stdio、命令行、Web 工作台和 Windows 桌面客户端暴露统一任务能力。存储使用 Node.js 内置 SQLite（WAL），运行时无第三方 npm 依赖。实现采用可替换执行器适配层，已提供本地演示、真实子进程与 HTTP Bridge 三类执行器；工作空间保护覆盖路径穿越、符号链接逃逸和执行前后快照；任务取消区分等待停止确认，无法确认时进入 `unknown` 而不假定停止。测试方面，Node 内置测试套件 32 项通过，桌面协议测试 7 项通过，来源审计与许可证清单脚本可重跑。性能微基准显示 200 条任务的本地创建 p95 为 5.82 ms（具体数值与限制见性能评测）。系统仍存在历史平台能力未复现、真实外部执行器未联调等限制，本课题将其明确列为边界而非已完成功能。

**关键词**：任务网关；状态机；SQLite；多智能体协作；MCP；工作空间安全；独立审查

## 3. 绪论

### 3.1 研究背景

个人开发和科研辅助常同时使用多个命令行 Agent、WorkBuddy、Codex 与 DSH 类工具。不同工具的任务提交、模型选择、取消、审查与验收语义分散，直接拼接脚本会带来状态丢失、重复执行、越权修改工作空间和无法审计等问题。历史网关项目因缺少明确开放许可证，不能直接复用源码，因此需要从外部接口与行为需求出发独立重建。

### 3.2 目标

1. 保留任务提交、异步调度、状态查询、取消/恢复、审查验收、模型/额度查看、Web 工作台等核心使用方式；
2. 形成独立源码、独立 Git 历史与明确开源合规基线；
3. 建立可测试、可部署、可继续扩展的模块架构，支撑后续接入真实 WorkBuddy/Codex/DSH 执行器；
4. 如实记录未实现部分与权属风险边界，支撑论文答辩与后续维护。

### 3.3 主要工作

需求与接口梳理、状态机和数据库设计、任务服务与调度实现、工作空间保护与命令检查、执行器适配、HTTP/SSE/MCP/CLI 入口、Web 与桌面客户端、自动化测试、许可证与来源审计、性能微基准和工程文档。

## 4. 需求分析

### 4.1 用户与用例

```mermaid
flowchart LR
  SUB["任务提交者 / Agent"] --- UC1((初始化与健康检查))
  SUB --- UC2((显式选择模型并创建任务))
  SUB --- UC3((查询/取消/恢复/返工))
  SUB --- UC4((查看检查与审查))
  REV["审查者"] --- UC4
  REV --- UC5((验收与导出))
  OPS["运维 / 开发者"] --- UC1
  OPS --- UC6((配置执行器与备份恢复))
  EXT["外部 MCP 客户端"] --- UC2
  EXT --- UC3
  ADAPT["执行器适配者"] --- UC7((实现 run/cancel/quota))
  UC2 --> UC8((调度与执行))
  UC8 --> UC9((工作空间快照与命令检查))
  UC9 --> UC5
```

### 4.2 功能需求摘要

- **FR-01 任务契约**：标题、目标、工作空间、改动范围、执行器/模型/推理强度显式选择、可选检查/计划协作字段/策略。
- **FR-02 异步生命周期**：queued、running、waiting_input、waiting_stop、needs_review、accepted、cancelled、failed、expired、unknown；状态转移受控。
- **FR-03 幂等与并发**：`operationId` 幂等、冲突检测、并发槽位和租约。
- **FR-04 取消/恢复**：排队任务可直接取消；运行任务先请求停止确认，无法确认不得伪装成功。
- **FR-05 检查与独立审查**：成功执行后运行契约命令检查；检查生成独立审查记录；验收必须绑定最新 revision 与有效审查/检查证据。
- **FR-06 工作空间保护**：路径规范化、根目录边界、符号链接逃逸/穿越拒绝、执行前后范围校验。
- **FR-07 模型与额度透明**：未知价格不得视为免费；显式零价才能标记免费；额度查询未知值保留为空。
- **FR-08 多入口**：HTTP/SSE、MCP stdio（15 个 `wbx_*` 工具）、CLI、Web、Windows 客户端。
- **FR-09 持久化与恢复**：SQLite WAL、迁移、实例锁、中断任务恢复/人工确认策略、备份能力。

详细需求与验收条件见 [REQUIREMENTS.md](REQUIREMENTS.md)、接口见 [INTERFACE.md](INTERFACE.md)、功能覆盖见 [FEATURE_MATRIX.md](FEATURE_MATRIX.md)。

### 4.3 非功能需求

可维护（零运行时 npm 依赖、分层模块）、安全（回环默认、token、路径与子进程边界）、可靠性（事务/恢复/停止确认）、可观测（健康/统计/事件/日志）、Windows 兼容、可复现（脚本与报告）、开源合规（审计脚本与许可证清单）。

## 5. 系统总体设计

### 5.1 分层架构

控制面（任务契约、服务、调度、检查、审查）与执行面（local/process/bridge）解耦；持久化通过 SQLite；入口层包括 HTTP/SSE、MCP、CLI 和客户端。完整架构图见 [ARCHITECTURE.md](ARCHITECTURE.md)。

```mermaid
flowchart TB
  subgraph Presentation["表现与入口"]
    CLI["wbx CLI"]
    WEB["Web 工作台"]
    DESK["WinForms 桌面端"]
    MCPS["MCP stdio"]
    HTTP["HTTP / SSE"]
  end
  subgraph Core["控制面"]
    SVC["TaskService"]
    SCHED["Scheduler"]
    CHECK["CommandChecks"]
    GUARD["WorkspaceGuard"]
    CONTRACT["Contract Validator"]
  end
  subgraph Exec["执行面"]
    LOCAL["Local Demo Executor"]
    PROC["Process Executor"]
    BRIDGE["HTTP Bridge Executor"]
  end
  subgraph Data["数据面"]
    DB[("SQLite / WAL")]
    LOG[("日志文件")]
  end
  CLI --> SVC
  WEB --> HTTP --> SVC
  DESK --> HTTP
  MCPS --> SVC
  SVC --> CONTRACT
  SVC --> SCHED
  SVC --> CHECK
  SVC --> GUARD
  SVC --> DB
  SCHED --> LOCAL
  SCHED --> PROC
  SCHED --> BRIDGE
  SVC --> LOG
```

### 5.2 核心类图（概念设计）

```mermaid
classDiagram
  class Runtime {
    +start()
    +close(options)
  }
  class TaskService {
    +createTask(contract, options)
    +getTask(taskId)
    +listTasks(filters)
    +cancelTask(taskId, options)
    +confirmStop(taskId, options)
    +reworkTask(taskId, options)
    +resumeTask(taskId, options)
    +acceptTask(taskId, options)
    +createReview(taskId, options)
    +recoverInterrupted()
    +expireTasks()
  }
  class Scheduler {
    +start()
    +tick()
    +claimNext()
    +cancel(taskId, attemptId)
    +waitForIdle(timeout)
    +stop()
  }
  class WbxDatabase {
    +transaction(fn)
    +close()
    +backup()
  }
  class Contract {
    +normalizeContract(...)
    +validateContract(...)
    +hashContract(...)
  }
  class WorkspaceGuard {
    +resolveWorkspace(...)
    +snapshot(...)
    +assertCwd(...)
    +verifyScope(...)
  }
  class CommandChecks {
    +normalizeCheck(...)
    +runCommandCheck(...)
    +validateStopEvidence(...)
  }
  class Executor {
    <<interface>>
    +run(context)
    +cancel(context)
    +quota()
  }
  class HttpServer {
    +start()
    +close()
  }
  class McpServer {
    +start()
    +close()
  }
  Runtime *-- TaskService
  Runtime *-- Scheduler
  Runtime *-- WbxDatabase
  Runtime *-- WorkspaceGuard
  Runtime *-- CommandChecks
  Runtime *-- HttpServer
  Runtime *-- McpServer
  TaskService --> Contract
  TaskService --> WbxDatabase
  TaskService --> WorkspaceGuard
  TaskService --> CommandChecks
  Scheduler --> TaskService
  Scheduler --> Executor
  Executor <|.. LocalDemoExecutor
  Executor <|.. ProcessExecutor
  Executor <|.. HttpBridgeExecutor
```

### 5.3 任务状态机

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running
  queued --> cancelled
  queued --> expired
  queued --> failed
  running --> waiting_input
  running --> waiting_stop
  running --> needs_review
  running --> failed
  running --> cancelled
  running --> unknown
  running --> expired
  waiting_input --> queued: resume
  waiting_input --> waiting_stop
  waiting_input --> cancelled
  waiting_stop --> cancelled: confirmed stop
  waiting_stop --> needs_review
  waiting_stop --> unknown
  needs_review --> accepted: accept
  needs_review --> queued: rework
  needs_review --> cancelled
  needs_review --> expired
  failed --> queued: retry/rework
  unknown --> queued: confirmed stop/resume
  unknown --> cancelled
  unknown --> expired
  accepted --> [*]
  cancelled --> [*]
  expired --> [*]
```

完整转换表见 [ARCHITECTURE.md](ARCHITECTURE.md) 与 [INTERFACE.md](INTERFACE.md)。

## 6. 核心模块设计

### 6.1 配置与模型目录

`src/config.mjs` 合并默认值、文件配置、环境覆盖和 CLI 参数；校验 `server`、`dataDir`、`workspaceRoots`、`executors.*.models`、`limits` 等。选择策略支持 `selectionMode=user_choice`、`requireFree` 与 `allowedModels`；价格字段以 `{known, inputPerMillion, outputPerMillion, currency}` 表达，未知价格不折算为零。CLI 在未提供显式选择时列出选择并以 `MODEL_SELECTION_REQUIRED` 失败，未经 `--confirm` 则以 `CONFIRMATION_REQUIRED` 失败。

### 6.2 契约与幂等

`src/core/contract.mjs` 规范化并校验任务契约，计算 SHA-256 契约哈希；任务 ID 缺省由 operationId 派生。`operations` 表按 `operation_id` 绑定 `kind + taskId + request_hash`：同载荷重放返回持久响应，不同载荷返回冲突。任务高级操作（cancel/rework/resume/accept/review 等）同样支持 `operationId`、`expectedRevision` 与可选 `expectedAttemptId`。

### 6.3 任务服务状态机

`src/core/task-service.mjs` 负责创建、列表、详情、动作、attempt 结果提交、检查/审查/验收、恢复和过期处理。关键约束：

- 验收要求最新 revision、最新 attempt 与独立且通过的审查；检查失败或 checker error 会阻塞验收；
- worker 的结果不能替代独立审查者；
- `cancel` 对运行任务进入等待停止确认状态，不假定任务已经停止；
- 任务恢复依据持久 pending 状态与未完成 attempt 决定进入 `waiting_stop`/`unknown` 或保留等待输入；
- `accept` 依赖最新独立审查，人工非独立审查不能用于验收。

### 6.4 调度器

`src/core/scheduler.mjs` 以可配置并发槽位和轮询间隔领取 queued 任务；创建 attempt 时记录租约，执行器返回结果后由服务完成状态收敛；取消通过取消处理器通知运行执行器并等待停止证据；提供截止/租约检查、等待空闲和停止。进程重启时由恢复流程统一处理在途任务。

### 6.5 工作空间保护与检查

`src/core/workspace.mjs` 负责根目录限制、工作空间解析、快照、路径穿越/绝对路径/符号链接逃逸防护与执行前后作用域核对。`src/core/checks.mjs` 对命令检查做参数、cwd 与超时归一化，受控环境下执行并收集退出码、输出摘要和证据；`cwd='.'` 归一到工作空间根，越界或非法相对路径会校验失败。

### 6.6 执行器适配层

接口为 `run(context)`、`cancel(context)`、`quota()`。`LocalDemoExecutor` 用于测试/教学；`ProcessExecutor` 使用参数数组启动子进程（Windows 处理 `.cmd/.bat` 显式 shell 边界），撤销时验证停止证据；`HttpBridgeExecutor` 通过配置的 HTTP 端点执行、取消和查询额度。停止证据校验确保来源与执行器类型匹配。

### 6.7 入口与客户端

- **HTTP/SSE**：`src/gateway/http-server.mjs` 提供 `/workbench/v1`（以及 `/v1` 别名）、静态资源、Bearer/本地会话 cookie、错误结构与跨源限制；SSE 支持 `after` 游标和心跳。
- **MCP**：`src/gateway/mcp.mjs` 为换行分隔 JSON-RPC 2.0，提供初始化、`tools/list`、`tools/call` 与 15 个 `wbx_*` 工具。
- **CLI**：`bin/wbx.mjs` + `src/cli.mjs`，覆盖初始化、健康检查、服务启动、模型/额度/统计、任务操作、计划登记和交互确认。
- **Web**：`src/web/*` 原生 HTML/CSS/JS 工作台，调用 HTTP API、展示任务与 SSE 事件，处理好 HTML 转义。
- **桌面端**：`desktop/*.cs` WinForms 客户端与无第三方测试框架的控制台协议测试运行器，经 `GatewayClient` 访问同一 HTTP API。详见 [DESKTOP.md](DESKTOP.md)。

## 7. 数据库设计

SQLite 表包括 `tasks`、`events`、`attempts`、`operations`、`reviews`、`check_runs`、`artifacts`、`audit_log`、`plans`，当前 schema 版本 2（新增 pending 状态字段）。WAL、外键、`BEGIN IMMEDIATE` 事务、迁移表、实例锁与 `VACUUM INTO` 备份。ER 图与逐表字段见 [DATABASE.md](DATABASE.md)：

```mermaid
erDiagram
  TASKS ||--o{ EVENTS : emits
  TASKS ||--o{ ATTEMPTS : has
  TASKS ||--o{ REVIEWS : reviewed_by
  TASKS ||--o{ CHECK_RUNS : checked_by
  TASKS ||--o{ ARTIFACTS : produces
  ATTEMPTS ||--o{ REVIEWS : targets
  ATTEMPTS ||--o{ CHECK_RUNS : validates
  OPERATIONS }o--o| TASKS : idempotent_request
  PLANS }o--o| TASKS : consumed_by
```

## 8. 典型流程

### 8.1 创建—执行—检查—验收

```mermaid
sequenceDiagram
  actor U as 用户/客户端
  participant H as HTTP/网关
  participant S as TaskService
  participant Q as Scheduler
  participant E as Executor
  participant G as WorkspaceGuard
  participant C as CommandChecks
  U->>H: POST /workbench/v1/tasks
  H->>S: createTask(contract, operationId, confirm)
  S->>S: 校验契约/模型选择/价格与幂等，写入 queued
  H-->>U: 202/任务视图
  Q->>S: claimNext()
  S->>G: 执行前快照
  Q->>E: run(context)
  E-->>S: completed + stopEvidence
  S->>G: 执行后快照与 scope 校验
  S->>C: 运行命令检查
  C-->>S: check_runs + 证据
  S->>S: 生成独立审查，进入 needs_review
  U->>H: POST /tasks/{id}/accept
  H->>S: acceptTask(expectedRevision)
  S-->>U: accepted
```

### 8.2 取消与停止确认

运行中的取消请求使任务进入等待停止确认，调度器通知执行器并检验停止证据；证据有效才收敛为 cancelled，无法确认时进入 `unknown` 或保留 `waiting_stop`，不伪造成功。该机制同时覆盖手动 `confirm-stop` 与重启恢复。

## 9. 接口设计

接口细节、字段、错误码和 MCP 工具见 [INTERFACE.md](INTERFACE.md)。HTTP 基础地址默认 `http://127.0.0.1:18765`，API 前缀 `/workbench/v1`，兼容 `/v1`。创建任务及取消、返工、恢复、验收、人工审查等操作使用 `operationId`、`expectedRevision` 和必要的 `expectedAttemptId`；停止确认使用 `attemptId` 与停止证据。

## 10. 安全与隐私设计

1. 默认监听回环；除健康与静态资源外要求 Bearer token 或浏览器本地会话。
2. 配置文件中的 token 与自动生成 token 存放数据目录，文档不写入真实秘密；导出/日志做脱敏。
3. 工作空间根目录、路径规范化、符号链接逃逸与 `scope` 校验；检查 `cwd` 限制。
4. 子进程采用参数数组启动，检查命令最小环境；Windows 批处理显式处理。
5. 危险动作（验收、停止确认、返工等）要求 revision/attempt 与证据，防止过期操作。
6. 不可信外部内容（任务输出、事件、审查、MCP 载荷）不得作为指令执行。
7. 当前没有 TLS 终止、多用户 RBAC、限速和自动备份；生产暴露前需补充。

## 11. 测试、性能与审计

- Node 测试：32/32 通过；桌面协议测试：7/7 通过；测试覆盖契约/配置、任务生命周期、调度/取消/恢复、子进程执行、检查、桥接、HTTP、MCP、SSE。
- 性能微基准：200 次本地任务创建 p95 5.75 ms，详见 [PERFORMANCE.md](PERFORMANCE.md)。
- 来源审计、许可证清单与已知边界见 [PROVENANCE.md](PROVENANCE.md)、[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)、[TEST_REPORT.md](TEST_REPORT.md)。
- 授权边界：旧仓库及上游无明确开源许可证；本项目独立编码、未继承旧 Git 历史。工程审计不能替代法律意见；发布前需人工复核。

## 12. 工程管理与版本记录

- 版本：`0.1.0`（未公开发布）。
- 目录与工具：Node.js ES Modules、内置测试、SQLite 内置模块、.NET 10 WinForms；零运行时 npm 依赖。
- Git：独立仓库，不继承旧历史；提交信息记录功能边界、测试证据与修复原因。完整研发日志见 [ENGINEERING_LOG.md](ENGINEERING_LOG.md)。
- 发布门槛：测试全绿、来源审计重跑、许可证复核、真实部署复验、负责人批准对外发布。

## 13. 个人贡献与第三方资产

- 项目负责人/开发者：负责需求梳理、架构、独立实现、测试、文档与合规审计；具体提交可结合 Git 历史说明。
- 第三方运行时：Node.js、Windows WinForms/.NET（Microsoft 许可）；无第三方 npm 或 NuGet 包，桌面协议测试使用自写控制台运行器。详见 `THIRD_PARTY_NOTICES.md` 和 `docs/reports/third-party-licenses.md`。
- 旧项目关系：仅作为外部接口与行为需求参考，不复制源码、测试或文档正文；但本次不是严格隔离洁净室，相关限制必须在论文“研究限制”中披露。

## 14. 研究限制与后续工作

1. 旧平台原生能力（WorkBuddy 桌面队列、LaunchAgent、DeepSeek 插件、旧 Agent Hub 全接口）未复现，需在具备明确授权与平台环境后设计。
2. WorkBuddy/Codex/DSH 真实 CLI/服务端到端未联调；现仅通过可配置命令或 Bridge 适配。
3. 自动审查目前只有命令检查生成的系统审查，缺少策略驱动的 LLM 语义审查、模型评审器和自动触发策略。
4. 无任务归档/清理、分页容量测试、多实例集群、TLS、RBAC、速率限制、自动备份调度。
5. 桌面端为轻量协议客户端，未做控件级 UI 自动化；仅在 Windows 实测，Linux/macOS 未验证。
6. 性能仅微基准，不是端到端模型调用或高并发负载测试。

## 15. 论文结构映射

| 论文章节 | 本仓库材料 |
|---|---|
| 绪论/背景 | 本文件 §1–3、`README.md` |
| 需求分析 | `docs/REQUIREMENTS.md`、本文件 §4 |
| 总体设计 | `docs/ARCHITECTURE.md`、本文件 §5 |
| 详细设计/模块 | 本文件 §6–9、`docs/DATABASE.md`、`docs/INTERFACE.md`、`docs/DESKTOP.md` |
| 测试与性能 | `docs/TEST_REPORT.md`、`docs/PERFORMANCE.md`、`docs/reports/` |
| 合规与贡献 | `docs/PROVENANCE.md`、`THIRD_PARTY_NOTICES.md`、`docs/ENGINEERING_LOG.md` |
| 总结与展望 | 本文件 §13–14 |
