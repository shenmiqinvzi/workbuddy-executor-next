# 系统总体设计

## 1. 设计目标与边界

系统把“任务协调”与“模型执行”解耦：

- **控制面**：Node.js 服务负责契约校验、持久状态机、调度、行为约束、检查、审查、HTTP/MCP/CLI 入口与 Web 工作台；
- **执行面**：local / CLI 子进程 / HTTP Bridge 执行器，只接收一次 attempt 的输入并返回结构化结果；
- **客户端**：Web 工作台、Windows WinForms 工作台、MCP 客户端、命令行、旧接口兼容 JS 客户端（`AgentHubClient`）。

默认单机部署、回环监听、SQLite 持久化（数据文件 `tasks.sqlite`），无运行时 npm 依赖。所有代码为独立实现；兼容需求来自公开文档与任务书，不复制旧项目源码。旧 `/v1` 路由、旧 MCP 工具与 JS 客户端是共享控制面的兼容适配层，不代表全量旧系统行为已经复现。

## 2. 逻辑架构

```mermaid
flowchart TB
  subgraph Clients["客户端"]
    CLI["wbx CLI"]
    WEB["Web 工作台 (HTML/CSS/JS)"]
    DESK["Windows 桌面客户端 (.NET WinForms)"]
    MCPC["MCP 客户端"]
    LEGACY["旧 /v1 客户端 / JS SDK"]
    CLI --> RUNTIME
    HTTP --> COMPAT["/v1 兼容路由"]
    COMPAT --> SVC
    HTTP --> SVC["TaskService 控制面"]
    HTTP --> PLANS["Plans 服务"]
    HTTP --> RES["Resources 服务"]
    HTTP --> SEM["SemanticReviewService"]
    MCPS --> SVC
    SVC --> SCHED["Scheduler"]
    SVC --> GUARD["WorkspaceGuard"]
    SVC --> CHECKS["CommandChecks"]
    SVC --> DB[("SQLite (WAL)")]
    SCHED --> EXEC["Executor Registry"]
    EXEC --> LOCAL["LocalDemoExecutor"]
    EXEC --> PROC["ProcessExecutor"]
    EXEC --> BRIDGE["HttpBridgeExecutor"]
    EXEC --> NATIVE["Codex / WorkBuddy / DSH 适配器"]
    SEM --> REVIEWER["独立语义审查者"]
    SVC --> LOG["Structured Logger"]
  end
  WEB --> HTTP
  DESK --> HTTP
  LEGACY --> COMPAT
  MCPC <--> MCPS
  LOG --> FILES[("Log File")]
  PROC --> CHILD["外部 CLI / 模型服务"]
  BRIDGE --> REMOTE["兼容 HTTP Bridge"]
  NATIVE --> HOST["外部 CLI / 本地适配端点"]
  RES --> OBS["配额/额度/容量观测（可选）"]
  REVIEWER --> RCHILD["审查命令 / 独立适配器"]
```

## 3. 模块划分

| 层 | 模块 | 职责 |
| --- | --- | --- |
| 入口 | `bin/wbx.mjs`, `src/cli.mjs` | 命令解析、init/serve/workbench/mcp/doctor/任务、计划、资源、协作操作与确认门 |
| 运行时 | `src/runtime.mjs` | 配置加载、实例锁、数据库/guard/executor/scheduler/service、plans、resources、recovery、semantic reviewer、reportAuth 组装与关闭；只读模式不启动调度器/恢复/自动采集 |
| 配置 | `src/config.mjs` | 默认值、合并、校验、原生适配器与 reviewer 配置、模型目录与价格/策略语义 |
| 核心 | `src/core/contract.mjs` | 任务契约规范化、哈希、完整性校验 |
| 核心 | `src/core/task-service.mjs` | 状态机、幂等操作、attempt、审查/验收、恢复、事件 |
| 核心 | `src/core/scheduler.mjs` | 并发槽位、取队列、租约、取消、截止、等待空闲 |
| 核心 | `src/core/workspace.mjs` | 路径安全、根目录约束、快照、差异/作用域 |
| 核心 | `src/core/checks.mjs`, `quota.mjs` | 命令检查与停止证据校验；额度聚合 |
| 核心 | `src/core/reviewer.mjs`, `semantic-review-service.mjs` | 独立语义审查者协议校验与执行；把审查结果写入不可变审查记录并关联验收证据；命令检查结果不具独立性 |
| 核心 | `src/core/report-auth.mjs` | 可选 `wbx-report/1` HMAC 报告信封：canonical payload digest、keyId、时间窗、nonce 重放与 task/attempt 绑定；严格模式验证失败由调度器转为 `unknown` 且不释放容量 |
| 恢复 | `src/recovery/*` | 操作级恢复记录、观察/对账/显式关闭、幂等与乐观版本、审计；未知任务不伪造关闭 |
| 执行 | `src/executors/*` | local、子进程、HTTP Bridge 与 `codex` / `workbuddy` / `dsh` 原生命令/端点适配器；统一 run/cancel/quota 接口与各类型停止证据规则 |
| 计划 | `src/plans/{routes,service}.mjs` | 协作计划 revision、预览、单次确认、步骤推进、依赖阻塞与取消；manual/recommended/automatic 路由、候选校验、显式应用与策略失败关闭；独立 `/workbench/v1/collaboration/plans` 命名空间 |
| 资源 | `src/resources/*` | 配额/额度/容量/快照/错误读取与采集；脱敏、来源校验、TTL、失败保留 last-known、硬成本上限能力门；任务级用量归因、配额准入引用与调用方账单对账输入（未知保持 null、币种隔离） |
| 兼容 | `src/compat/{router,legacy-service,mapping,client,mcp-tools,schema}.mjs` | 旧 `/v1` HTTP、旧 MCP 工具与 JS 客户端映射到共享 `TaskService`/SQLite；无安全映射的宿主工具显式报 `UNSUPPORTED_LEGACY_TOOL` |
| 持久化 | `src/db/database.mjs` | SQLite 打开/迁移、同步查询接口、事务、关闭；运行时数据文件 `tasks.sqlite` |
| 接口 | `src/gateway/{http-server,mcp}.mjs` | `/workbench/v1` REST/SSE、鉴权、Host/Origin 白名单、静态资源、新资源/计划/语义审查/恢复端点、可选严格只读模式与回环会话限制、stdio JSON-RPC 工具 |
| 前端 | `src/web/*`, `desktop/*` | 浏览器管理台与 WinForms 客户端（均调用同一 HTTP API；桌面端约 2 秒定时轮询刷新，非 SSE） |
| 安装与发布 | `scripts/{install,migrate,package,upgrade,skills,mcp}/` | 配置初始化/升级/备份恢复、SQLite 备份、MCP 配置合并、服务注册规划、发布清单、受管 Skill 安装/卸载/备份/恢复/回滚 |
| 辅助 | `src/util.mjs`, `logger.mjs`, `doctor.mjs` | 错误类型、ID/哈希、脱敏、JSON、日志、健康检查 |

## 4. 关键设计决策

| 决策 | 理由 | 代价 |
| --- | --- | --- |
| 使用 Node 内置 `node:sqlite` | 零 npm 依赖，便于审计与交付；API 同步 | 需要 Node ≥ 22.13；不适合超高并发 |
| 轮询式 Scheduler + 单进程锁 | SQLite 便于一致性；避免多进程争抢同一数据目录 | 多实例需不同 `dataDir`/端口；轮询延迟由 `pollIntervalMs` 决定 |
| 任务契约哈希 + 操作幂等表 | 保证重试安全与“同 operationId 不可更换载荷” | 契约需可规范化 |
| 明确模型选择/确认门 | 避免默认昂贵模型、未知价格当免费；符合任务书要求 | 自动化调用方必须显式提交选择并确认 |
| 执行前/后快照与作用域校验 | 防护越界写入与路径穿越 | 大型工作空间快照有 I/O 成本，可配置忽略项 |
| 命令检查生成 `system:command-checks` 审查；独立语义审查由显式配置的命令/适配器执行 | 审查者与实现者分离；验收依赖最新 attempt 的独立审查与当前输入检查 | 外部审查者缺失或输出/证据不合格时失败关闭；真实外部模型审查效果尚未做 E2E |
| HTTP + SSE + MCP + CLI + 兼容层 | 浏览器/桌面/Agent 与旧客户端共享控制面 | 各协议需分别鉴权与校验；MCP 仅本地 stdio；兼容层只覆盖已映射行为 |
| 计划与资源独立服务/表 | 协作计划有单次确认和推进审计；资源只读查询不产生写副作用，采集与失败状态可追踪 | 引入更多状态表与后台周期；默认关闭资源采集，真实外部配额端点未验证 |
| 桌面端定时 HTTP 轮询刷新 | 不依赖 SSE，连接失败可退避并重试 | 有固定刷新延迟与请求开销；不是服务端推送 |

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
  participant SEM as SemanticReviewService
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
  opt 配置了独立语义审查者并由调用方触发
    U->>S: semantic review（绑定 expectedRevision/attempt）
    S->>SEM: 独立语义审查（与 worker 执行器不同）
    SEM-->>S: 结构化 verdict + 证据哈希（异常失败关闭）
    S->>S: 追加独立审查记录（不修改 attempt）
  end
  S-->>U: 事件/SSE
  U->>S: accept(expectedRevision, expectedAttemptId)
  S->>S: 验证最新 revision/attempt、最新独立审查 verdict、检查通过且输入未变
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
8. **桌面端**：验证 URL 协议为 http/https；本地存储仅保存连接与 token；桌面协议层无 SSE 自动刷新，使用约 2 秒定时 HTTP 轮询并在失败时退避。真实桌面端与真实网关进程的完整 E2E 仍未列为已验收。
9. **兼容层与新增能力**：旧 `/v1`、旧 MCP 工具与 JS 客户端共享 `TaskService`/SQLite 状态；不能保守映射到原生宿主行为的旧工具返回 `UNSUPPORTED_LEGACY_TOOL`。协作计划确认密钥不出现在读接口，计划确认一次性且绑定 revision；资源观测只在显式启用后周期采集，读取不落库，凭据脱敏，来源只允许回环或配置端点，未知值保持未知。真实 Codex/WorkBuddy/DSH 宿主、第二台物理机和外部审查服务的 E2E 仍标记为 BLOCKED/未验证。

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
src/core/{contract,task-service,scheduler,workspace,checks,quota,reviewer,semantic-review-service,report-auth}.mjs
src/compat/{router,legacy-service,mapping,client,mcp-tools,schema,legacy-check}.mjs
src/plans/{routes,service}.mjs
src/resources/{index,service,monitor,schema,normalize,sanitize,pricing,usage}.mjs
src/recovery/*.mjs
src/executors/{index,base,local,process,http-bridge,codex,workbuddy,dsh,native-common}.mjs
src/db/database.mjs
src/gateway/{http-server,mcp}.mjs
src/web/{index.html,styles.css,app.js,favicon.svg}
desktop/WorkBuddyNext.Desktop.csproj              WinForms 客户端项目
desktop/WorkBuddyNext.Desktop.Tests/              协议层测试项目
test/*.test.mjs                                   Node 单元/集成测试
test/acceptance/*.test.mjs                        Node 验收测试（含真实环境跳过项）
scripts/*                                         审计、许可证清单、微基准与安装/配置/备份/MCP/Skill/发布脚本
docs/*                                            设计、测试、报告与审计文档
```

Node 自动化测试最终数字与跳过原因以完整的 `docs/reports/npm-test-full.txt` 为准（当前为 226 项、224 pass、2 skip、0 fail）；测试结果不等于全部真实 WorkBuddy/DSH 环境验证，真实 Codex 仅有一次本机文件任务闭环。

完整接口见 [INTERFACE.md](INTERFACE.md)，数据库表见 [DATABASE.md](DATABASE.md)。
