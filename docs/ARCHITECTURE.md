# 系统总体设计

## 1. 设计目标与边界

系统把“任务协调”与“模型执行”解耦：

- **控制面**：Node.js 服务负责契约校验、持久状态机、调度、行为约束、检查、审查、HTTP/MCP/CLI 入口与 Web 工作台；
- **执行面**：local / CLI 子进程 / HTTP Bridge 执行器，只接收一次 attempt 的输入并返回结构化结果；
- **客户端**：Web 工作台、Windows WinForms 工作台、MCP 客户端、命令行与未来 SDK。

默认单机部署、回环监听、SQLite 持久化，无运行时 npm 依赖。所有代码为独立实现；兼容需求来自公开文档与任务书，不复制旧项目源码。

## 2. 逻辑架构

```mermaid
flowchart TB
  subgraph Clients["客户端"]
    CLI["wbx CLI"]
    WEB["Web 工作台 (HTML/CSS/JS)"]
    DESK["Windows 桌面客户端 (.NET WinForms)"]
    MCPC["MCP 客户端"]
  end
  subgraph Host["Gateway 进程"]
    HTTP["HTTP/SSE Server"]
    MCPS["MCP stdio Server"]
    CLI --> RUNTIME
    HTTP --> SVC["TaskService 控制面"]
    MCPS --> SVC
    SVC --> SCHED["Scheduler"]
    SVC --> GUARD["WorkspaceGuard"]
    SVC --> CHECKS["CommandChecks"]
    SVC --> DB[("SQLite (WAL)")]
    SCHED --> EXEC["Executor Registry"]
    EXEC --> LOCAL["LocalDemoExecutor"]
    EXEC --> PROC["ProcessExecutor"]
    EXEC --> BRIDGE["HttpBridgeExecutor"]
    SVC --> LOG["Structured Logger"]
  end
  WEB --> HTTP
  DESK --> HTTP
  MCPC <--> MCPS
  LOG --> FILES[("Log File")]
  PROC --> CHILD["外部 CLI / 模型服务"]
  BRIDGE --> REMOTE["兼容 HTTP Bridge"]
```

## 3. 模块划分

| 层 | 模块 | 职责 |
| --- | --- | --- |
| 入口 | `bin/wbx.mjs`, `src/cli.mjs` | 命令解析、init/serve/workbench/mcp/doctor/任务操作、确认门 |
| 运行时 | `src/runtime.mjs` | 配置加载、实例锁、数据库/guard/executor/scheduler/service 组装与关闭 |
| 配置 | `src/config.mjs` | 默认值、合并、校验、模型目录与价格语义、选择策略 |
| 核心 | `src/core/contract.mjs` | 任务契约规范化、哈希、完整性校验 |
| 核心 | `src/core/task-service.mjs` | 状态机、幂等操作、attempt、审查/验收、恢复、事件 |
| 核心 | `src/core/scheduler.mjs` | 并发槽位、取队列、租约、取消、截止、等待空闲 |
| 核心 | `src/core/workspace.mjs` | 路径安全、根目录约束、快照、差异/作用域 |
| 核心 | `src/core/checks.mjs`, `quota.mjs` | 命令检查与停止证据校验；额度聚合 |
| 执行 | `src/executors/*` | local、子进程、HTTP Bridge 适配；统一 run/cancel/quota 接口 |
| 持久化 | `src/db/database.mjs` | SQLite 打开/迁移、同步查询接口、事务、关闭 |
| 接口 | `src/gateway/http-server.mjs`, `mcp.mjs` | REST/SSE、鉴权、静态资源、stdio JSON-RPC 工具 |
| 前端 | `src/web/*`, `desktop/*` | 浏览器管理台与 WinForms 客户端（均调用同一 HTTP API） |
| 辅助 | `src/util.mjs`, `logger.mjs`, `doctor.mjs` | 错误类型、ID/哈希、脱敏、JSON、日志、健康检查 |

## 4. 关键设计决策

| 决策 | 理由 | 代价 |
| --- | --- | --- |
| 使用 Node 内置 `node:sqlite` | 零 npm 依赖，便于审计与交付；API 同步 | 需要 Node ≥ 22.13；不适合超高并发 |
| 轮询式 Scheduler + 单进程锁 | SQLite 便于一致性；避免多进程争抢同一数据目录 | 多实例需不同 `dataDir`/端口；轮询延迟由 `pollIntervalMs` 决定 |
| 任务契约哈希 + 操作幂等表 | 保证重试安全与“同 operationId 不可更换载荷” | 契约需可规范化 |
| 明确模型选择/确认门 | 避免默认昂贵模型、未知价格当免费；符合任务书要求 | 自动化调用方必须显式提交选择并确认 |
| 执行前/后快照与作用域校验 | 防护越界写入与路径穿越 | 大型工作空间快照有 I/O 成本，可配置忽略项 |
| 本地检查生成独立审查 | 审查者与实现者分离；验收依赖最新审查与检查 | 当前自动审查仅检查命令，无 LLM 语义审查 |
| HTTP + SSE + MCP 双入口 | 浏览器/桌面与 Agent 共享控制面 | 两套协议需分别鉴权/校验；MCP 仅本地 stdio |

## 5. 任务状态机

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running
  queued --> cancelled
  queued --> failed
  queued --> expired
  running --> waiting_input
  running --> waiting_stop
  running --> needs_review
  running --> failed
  running --> cancelled
  running --> unknown
  running --> expired
  waiting_input --> queued : resume
  waiting_input --> waiting_stop
  waiting_input --> cancelled
  waiting_input --> failed
  waiting_input --> expired
  waiting_stop --> cancelled
  waiting_stop --> needs_review
  waiting_stop --> unknown
  waiting_stop --> failed
  waiting_stop --> expired
  needs_review --> accepted
  needs_review --> queued : rework
  needs_review --> cancelled
  needs_review --> failed
  needs_review --> expired
  failed --> queued : retry/rework within policy
  unknown --> queued : resume/rework
  unknown --> failed
  unknown --> cancelled
  unknown --> expired
  accepted --> [*]
  cancelled --> [*]
  expired --> [*]
```

终态：`accepted`、`cancelled`、`failed`、`expired`。`unknown` 表示“执行可能已发生但无法确认停止/结果”，不会自动重试以免重复副作用。

### 5.1 成功执行与验收时序

```mermaid
sequenceDiagram
  participant U as 用户/客户端
  participant S as TaskService
  participant Q as Scheduler
  participant E as Executor
  participant G as WorkspaceGuard
  U->>S: createTask(contract, operationId, confirm)
  S->>S: 校验模型选择/价格/契约哈希；写任务与事件
  S-->>U: task(queued)
  Q->>S: claimNext()
  S->>G: 执行前快照
  S->>E: run(attemptContext)
  E-->>S: result(status, output, artifacts, stopEvidence)
  S->>G: 作用域校验 + 差异快照
  S->>S: 校验停止证据；写 attempt/result
  alt result=completed 且证据有效
    S->>S: 运行契约命令检查 → system:command-checks 审查
    S->>S: 任务进入 needs_review
  else waiting_input
    S->>S: 任务进入 waiting_input，保存 pending 输入状态
  else failed/cancelled/unknown
    S->>S: 按策略重试或进入终态/unknown
  end
  S-->>U: 事件/SSE
  U->>S: accept(expectedRevision, expectedAttemptId)
  S->>S: 验证最新 revision/attempt、审查 verdict 与检查通过
  S-->>U: task(accepted)
```

### 5.2 调度与租约

- `Scheduler` 定时调用 `claimNext()`；可用槽位数 = `maxConcurrent - 活跃 attempt 数`。
- 若槽位不足，状态保持 `queued`，不执行任务也不消耗 attempt。
- 已派发 attempt 带租约所有者/过期时间；运行时心跳或调度检查超时任务。
- 取消使用 `cancelHandler` 通知运行中执行器；确认停止后释放槽位，否则进入 `unknown`。
- 进程重启：等待输入任务保留；带未完成 attempt 的运行任务标记为 `unknown`（或按持久 pending 状态安全收敛），绝不假定“脚本一定没运行”。

## 6. 安全设计

1. **监听面**：默认 `127.0.0.1`；默认无 CORS 放行；鉴权 token 自动生成于数据目录，权限应仅本机用户可读。
2. **路径安全**：规范化并 `realpath` 解析；根目录边界使用路径分段比较；拒绝绝对路径、`..`、NUL 与符号链接逃逸；`cwd` 必须在工作空间内。
3. **子进程**：使用 `spawn` 参数数组而非 shell 字符串拼接（Windows `.cmd/.bat` 需显式经 `cmd.exe` 且参数校验）；取消时终止进程树/等待退出并验证。
4. **环境隔离**：检查命令默认使用最小环境变量；显式 allowlist 之外不传入可导致凭据泄漏的变量。
5. **输入校验**：手写 schema/断言；不信任外部 JSON、事件和审查字段；输出脱敏与截断。
6. **权限边界**：操作幂等检查绑定 `operationId + kind + taskId + 请求哈希`；非法状态转换拒绝。
7. **静态资源**：Web 资源仅从内置目录服务；不执行用户上传脚本；前端对所有服务端字符串进行 HTML 转义。
8. **桌面端**：验证 URL 协议为 http/https；本地存储仅保存连接与 token；SSE 断线后可重连。

## 7. 错误处理与可观测性

- 统一 `WbxError(code, message, { status, details })`；HTTP 映射到 4xx/5xx；MCP 返回 JSON-RPC error；CLI 以非零退出并写 stderr。
- attempt 结果中的错误保存为结构化 JSON，任务与 attempt 分层记录；检查错误不会伪装为 worker 失败。
- 事件表记录 `task.*`、`attempt.*`、`check.*`、`review.*`、`report.*` 等，带 actor、attemptId、revision、payload；SSE 支持心跳与断开清理。
- 日志按级别写入数据目录；`doctor` 汇总 Node 版本、配置、SQLite、工作空间与执行器可用性。

## 8. 扩展点

- **新执行器**：实现 `run(context)`、`cancel(taskId/attempt)`、`quota()` 的适配器，并在 `src/executors/index.mjs` 注册；结果必须包含标准字段与停止证据。
- **新检查**：当前仅命令检查类型；可在契约检查归一化与 `runCommandCheck` 调度处扩展，但须保持证据结构与超时/环境安全约束。
- **新入口**：复用 `TaskService` 与契约校验即可添加 CLI、SDK、MCP 工具。
- **存储迁移**：`Database` 通过 `PRAGMA user_version` 管理版本；新迁移必须向后兼容并写测试。

## 9. 代码规模与目录（实际）

```text
bin/wbx.mjs                  CLI 入口
src/{config,util,logger,runtime,doctor,cli}.mjs
src/core/{contract,task-service,scheduler,workspace,checks,quota}.mjs
src/db/database.mjs
src/executors/{index,base,local,process,http-bridge}.mjs
src/gateway/{http-server,mcp}.mjs
src/web/{index.html,styles.css,app.js,favicon.svg}
desktop/WorkBuddyNext.Desktop.csproj              WinForms 客户端项目
desktop/WorkBuddyNext.Desktop.Tests/              控制台协议测试项目
test/*.test.mjs                               Node 测试（32 项）
docs/*                                        设计、测试、报告
scripts/*                                     审计、许可证清单、微基准
```

完整接口见 [INTERFACE.md](INTERFACE.md)，数据库表见 [DATABASE.md](DATABASE.md)。
