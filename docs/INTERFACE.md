# 接口文档

## 1. 通用约定

- 基础地址默认 `http://127.0.0.1:18765`；当前 API 前缀为 `/workbench/v1`。`/v1` 的兼容规则是：先匹配旧 Agent Hub 兼容路由（`/v1/health` 等，见 §3.6），其余 `/v1/...` 才按前缀改写到 `/workbench/v1/...`。`/workbench/v1/collaboration/plans/...` 与 `/v1/collaboration/plans/...` 均可访问协作计划接口；`/recovery` 两前缀同样可用。
- 请求/响应为 UTF-8 JSON；请求最大体由 `limits.bodyBytes` 控制（默认 1 MiB）。
- 现代 API 除 `/health`、`/workbench/v1/health`、`/`、`/app.js`、`/styles.css`、`/favicon.svg` 外需要 `Authorization: Bearer <token>` 或浏览器本地会话 cookie。旧兼容接口公开 `/v1/health`，其余使用配置的兼容 token（`Authorization: Bearer`、`x-wbx-token` 或 `token` 查询参数）；不要把含 token 的 URL 写入日志。
- 跨源请求默认拒绝；可用 `server.allowedOrigins` 显式放行。请求的 Host 必须在白名单内：只接受配置主机、实际连接本地地址、真实回环套接字上的 loopback 名称或 `server.allowedHosts`；伪造 `Host: 127.0.0.1` 的远程连接在鉴权和会话签发前被拒绝（403 `FORBIDDEN`）。浏览器本地会话仅对回环来源签发；非回环远程访问应使用 Bearer token 或经认证代理。
- `server.readOnly`、环境变量 `WBX_READ_ONLY` 或 `serve/workbench --read-only` 开启网关只读模式：拒绝除 GET/HEAD/OPTIONS 外的 HTTP 请求，返回 405 `READ_ONLY_MODE`；不启动后台调度、恢复、计划自动推进或资源采集。Web 禁用写控件；本机 CLI 是另一个受信任操作者入口，不受该 HTTP 开关限制。配置和状态中 `readOnly: true` 明示该模式。
- 可选 `reportAuth`（或 `WBX_REPORT_SECRET`/`WBX_REPORT_KEY_ID`）启用 `wbx-report/1` HMAC 报告信封。`/workbench/v1/config` 仅返回 `{configured,requireEnvelope,windowSeconds,futureSkewSeconds}` 摘要，不返回密钥；严格模式下调度器先验证执行器报告，失败或缺少信封会把结果关闭为 `unknown`（`REPORT_AUTH_FAILED`）并保留执行容量。该功能由配置的执行器/桥接器与调度器共同使用，不替代宿主对真实进程/会话的确认。
- 错误统一为：

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "human readable message",
    "details": {},
    "requestId": "req_xxx"
  }
}
```

常见 HTTP 状态：`400` 校验/状态冲突中的参数问题；`401` 未鉴权；`403` 跨源；`404` 路由/资源不存在；`409` 幂等冲突/非法状态；`428` 缺少必须输入（如 DSH 计划）；`413` 请求过大；`500` 内部/完整性错误。

- `X-Request-Id` 响应头贯穿日志与错误体。
- 任务视图中的时间均为 UTC ISO 字符串；价格单位为每百万 token，`known=false` 必须显示为未知。

## 2. 任务契约

`POST /workbench/v1/tasks` 接受 `{ "operationId": "...", "contract": { ... } }`，也接受把 contract 顶层字段与 `operationId` 平铺的请求体。

```json
{
  "operationId": "op-demo-001",
  "contract": {
    "title": "修复登录问题",
    "objective": "定位并修复故障，补充回归测试。",
    "workspace": "./",
    "scope": ["src/**", "test/**", "package.json"],
    "checks": [
      {
        "name": "unit-tests",
        "executable": "node",
        "args": ["--test", "test/*.test.mjs"],
        "cwd": ".",
        "timeoutSeconds": 120,
        "inputs": ["src/**", "test/**", "package.json"]
      }
    ],
    "timeoutSeconds": 3600,
    "maxAttempts": 3,
    "execution": {
      "executorId": "local-demo",
      "connectionId": "local",
      "providerId": "local",
      "modelId": "demo-model",
      "reasoningEffort": "low"
    },
    "collaboration": {
      "planId": "plan-001",
      "expectedPlanRevision": 1,
      "sessionId": "sess-001",
      "hostId": "host-001"
    },
    "policy": { "selectionMode": "user_choice", "requireFree": false, "allowedModels": [] },
    "metadata": {}
  }
}
```

字段说明：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `operationId` | 是 | 幂等键；同一键同请求返回已保存响应，同键不同载荷报 `OPERATION_CONFLICT` |
| `taskId` | 否 | 自定义 ID；缺省为 `task_<sha256(operationId) 前 20 位>` |
| `title` / `objective` | 是 | 标题与任务说明 |
| `workspace` | 是 | 工作空间路径（可为对象，读 `.path`）；必须在配置根目录内 |
| `scope` | 是 | 允许改动的相对路径模式数组；仅支持精确路径、字面目录尾部 `/**` 或全局 `**` |
| `checks` | 否 | 命令检查数组（默认空）；`name/executable/args/cwd/timeoutSeconds/inputs`，`inputs` 默认等于 `scope` |
| `timeoutSeconds` | 否 | 任务期限，默认 3600，范围 1..86400；超时进入 `expired` |
| `maxAttempts` | 否 | 尝试上限，默认 3，范围 1..8 |
| `execution` | 是 | **显式**：`executorId`、`connectionId`、`providerId`、`modelId`、`reasoningEffort` 均非空 |
| `collaboration` | 否 | 可选计划/会话信息；DSH 执行器要求 `planId`、`expectedPlanRevision`、`sessionId` |
| `policy` | 否 | 仅 `selectionMode=user_choice`；`requireFree` 为真时拒绝未知/非零价格模型；`allowedModels` 为模型白名单 |
| `metadata` | 否 | 任意 JSON 对象，序列化后 ≤16 KiB |

`checks[].inputs` 用于绑定检查输入；`cwd` 必须是工作空间内相对路径（`.` 合法，禁止绝对路径和 `..`）。检查默认在过滤后的最小环境运行。

## 3. 任务视图与动作

`GET /workbench/v1/tasks?state=&executorId=&limit=100&offset=0` 返回 `{ tasks: [...], total? }`（列表项为摘要）；`GET /workbench/v1/tasks/{id}` 返回单任务视图，包含契约、状态、当前 attempt、审查/检查、事件计数与 `allowedActions`，以及 `usage`（任务级用量归因）、`usageAttribution`、`quotaAdmissionRefs` 与 `quotaAdmissionVerification`（配额准入引用校验）。未知用量/价格保持 `null`，不折算为 0。

动作接口（均 POST）：

| 路径 | 主要请求字段 | 语义 |
| --- | --- | --- |
| `/tasks/{id}/cancel` | `operationId`, `expectedRevision`, `expectedAttemptId`（可选）, `reason` | 请求取消；已在运行的任务先进入等待停止确认，不会假装已停止 |
| `/tasks/{id}/confirm-stop` | `attemptId`, `stopEvidence`, `result`（可选） | 对 `waiting_stop` 任务提交停止证据；校验执行器类型/来源，确认后按证据收敛 |
| `/tasks/{id}/rework` | `operationId`, `expectedRevision`, `expectedAttemptId`（可选）, `reason` | 在剩余尝试预算内重新排队；需为当前 revision |
| `/tasks/{id}/resume` | `operationId`, `expectedRevision`, `expectedAttemptId`（可选）, `input` | 为 `waiting_input` 任务提供输入并重新排队 |
| `/tasks/{id}/accept` | `operationId`, `expectedRevision`, `reviewId`（可选） | 仅在最新 revision、独立且通过的最新审查、检查通过及有效停止证据下验收 |
| `/tasks/{id}/reviews` POST | `operationId`, `expectedRevision`, `verdict`=`passed/failed`, `summary`, `reviewer`, `independent`（远程请求仅可为 false）, `expectedAttemptId?` | 记录不可变审查备注；HTTP/MCP 请求体中的 `independent:true` 会以 `REVIEW_NOT_INDEPENDENT` 失败，不能自证独立，不能替代验证过的服务端审查流程 |
| `/tasks/{id}/semantic-review` | `operationId`, `expectedRevision`, `expectedAttemptId?` | 运行配置的独立只读语义审查器（`wbx-reviewer/1`）；要求 `needs_review` 和当前 attempt，结果写入不可变审查记录而不修改 worker attempt；未配置审查器或失败关闭，可阻断验收。此入口及受信任本地文件审查器是独立审查的验证写入路径 |
| `/tasks/{id}/reviews` GET | — | 审查列表 |
| `/tasks/{id}/checks` GET | — | 检查执行记录（含状态、输出、摘要） |
| `/tasks/{id}/attempts` GET | — | 尝试列表 |
| `/tasks/{id}/events?after=0&limit=500` | — | 任务事件记录 |
| `/tasks/{id}/export` GET | — | 导出去敏任务记录（含事件、审查、审计等） |

其他端点：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /health` 或 `/workbench/v1/health` | 进程、队列、DB 完整性与调度器状态；公开 |
| `GET /workbench/v1/config` | 公共配置（不返回 token/密钥），含 `readOnly` 与脱敏的 `reportAuth` 摘要 |
| `GET /workbench/v1/models` | 模型/执行器目录与价格信息 |
| `GET /workbench/v1/quota` | 聚合额度；未知为 `null` |
| `GET /workbench/v1/stats` | 任务/尝试/检查/审查/事件/积压统计，含配额准入引用与用量摘要 |
| `GET /workbench/v1/workspaces` | 配置根目录与任务使用过的工作空间 |
| `POST /workbench/v1/plans` | `{planId, revision}` 登记计划修订 |
| `GET /workbench/v1/plans` | 计划消费记录 |
| `GET /workbench/v1/events?after=0` | 全局 SSE 事件流 |
| `GET /workbench/v1/tasks/{id}/stream?after=0` | 任务 SSE 事件流 |

### 3.1 SSE

响应 `text/event-stream`；首先发送 `hello` 事件，随后以 `id: <event-id>`、`event: message`、`data: <JSON>` 发送任务事件，并周期心跳/支持断线重连的 `after` 游标。连接关闭时服务端清理定时器。事件负载可能包含任务/attempt 状态、检查与审查信息；客户端必须按不可信数据处理。

### 3.2 协作计划 API

`/workbench/v1/collaboration/plans`（以及 `/v1/collaboration/plans`）是面向用户的多步骤协作计划接口，与 `/workbench/v1/plans` 登记的 DSH 授权计划不是同一语义，不能混用。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /collaboration/plans` | 列出计划及当前确认/运行状态 |
| `POST /collaboration/plans` | 创建或重放计划修订（`planId`, `revision`, `title`, `steps` 等） |
| `GET /collaboration/plans/{planId}/{revision}` | 预览该修订，不创建任务、不消耗确认 |
| `GET /collaboration/plans/{planId}/{revision}/status` | 读取确认、步骤状态及各步骤路由决策 |
| `GET /collaboration/plans/{planId}/{revision}/routes` | 路由提案：`manual`/`recommended`/`automatic` 模式的合格性、推荐、自动候选与理由 |
| `POST /collaboration/plans/{planId}/{revision}/confirmations` | 生成短时一次性确认挑战，响应中包含仅此时返回的 `secret` |
| `POST /collaboration/plans/{planId}/{revision}/confirmations/confirm` | 用 `confirmationId` 与 `secret` 确认 |
| `POST /collaboration/plans/{planId}/{revision}/start` | 用确认凭据启动；可带 `routeSelections`（stepId→routeId）或 `applyRecommendations:true`（仅 recommended 模式），未知/不再合格的候选失败关闭 |
| `POST /collaboration/plans/{planId}/{revision}/advance` | 推进当前执行状态 |
| `POST /collaboration/plans/{planId}/{revision}/cancel` | 取消（需 `operationId`，可选 `reason`） |

确认 secret 只出现在创建挑战的响应中，不会由读取接口返回；服务端从认证上下文取 actor，请求体中的 `actor` 不作为操作归属依据。每次计划修订不可变，运行状态与幂等操作见响应字段。

### 3.3 资源观测 API

仅 `/workbench/v1/resources/...`；未配置资源监测时返回 `503 NOT_CONFIGURED`。读取接口不联系外部 provider：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /resources/quotas?includeStale=true` | 观察到的额度快照；未知值保持 `null` |
| `GET /resources/credits?includeStale=true` | 观察到的积分余额；未知值保持 `null` |
| `GET /resources/capacity` | 由权威 SQLite 任务状态推导的共享容量 |
| `GET /resources/snapshots?limit=200&kind=&sourceKey=` | 快照列表（含过期/被拒绝记录，`limit` 1–5000） |
| `GET /resources/stats` | 采集统计，含配额准入统计 |
| `GET /resources/errors?sourceKey=&limit=100` | 采集错误记录（`limit` 1–1000） |
| `POST /resources/collect` | 显式采集 `{ "force": true }`；可能访问本机配置的 provider，读取接口不会 |

### 3.4 操作恢复 API

恢复路由同时支持 `/workbench/v1/recovery/...` 与 `/v1/recovery/...`，使用现代 API 鉴权。服务端从认证上下文取 actor；操作者不能通过请求体伪造归属。恢复操作记录在 `recovery_actions`，使用 `recoveryId`、幂等/乐观版本与审计；观察和检查只返回证据，不凭空关闭未知任务。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /recovery/operations` | 列出有操作记录的任务及其恢复概览 |
| `GET /recovery/operations/{id}` / `.../{id}/show` | 读取指定操作的状态、停止证据与可用动作 |
| `POST /recovery/operations/{id}/observe` | 记录一次观察（`operationId?`, `reason?`）；不改变任务 |
| `POST /recovery/operations/{id}/reconcile` | 对账并记录证据状态/可恢复性（`operationId?`, `reason?`） |
| `POST /recovery/operations/{id}/close` | 用证据或显式确认关闭（`operationId`, `expectedRevision`, `confirmStop?`, `reason?`）；无法证明时返回 `409 CONFIRMATION_REQUIRED` 等阻断 |
| `GET /recovery/operations/{id}/history` | 该操作的恢复审计历史 |
| `GET /recovery/actions/{recoveryId}` | 读取单条恢复动作 |
| `GET /recovery/actions/{recoveryId}/verify` | 复核保存的审计/恢复记录完整性 |

### 3.5 任务/尝试状态

任务状态：`queued`、`running`、`waiting_input`、`waiting_stop`、`needs_review`、`accepted`、`cancelled`、`failed`、`expired`、`unknown`。仅下述转换允许（其余拒绝）：

- queued → running / cancelled / failed / expired
- running → waiting_input / waiting_stop / needs_review / failed / cancelled / unknown / expired
- waiting_input → queued / waiting_stop / cancelled / failed / expired
- waiting_stop → cancelled / needs_review / unknown / failed / expired
- needs_review → accepted / queued / cancelled / failed / expired
- failed → queued
- unknown → queued / failed / cancelled / expired
- accepted / cancelled / expired 为终态

`revision` 是乐观并发控制令牌；动作必须携带当前 `expectedRevision`，否则返回冲突错误。

### 3.6 旧 Agent Hub HTTP 兼容接口

以下路由由 `src/compat/router.mjs` 在通用 `/v1` 重写之前接管，使用兼容 token 鉴权；`/v1/health` 公开。兼容层复用 `TaskService`，但旧请求/响应是投影，不表示所有旧字段或宿主能力都已实现：

- `GET /v1/health`，`GET /v1/providers`，`GET /v1/providers/{provider}`，`GET /v1/providers/{provider}/models`，`GET|POST /v1/providers/{provider}/workspaces`，`POST /v1/providers/{provider}/bind`，`GET /v1/models`，`GET /v1/workspaces`。
- `GET|POST /v1/runs`，`GET /v1/runs/{id}`，`GET /v1/runs/{id}/status|wait|events|stream`，`POST /v1/runs/{id}/cancel|rework|accept`，`GET /v1/runs/{id}/artifacts/{index}`。
- 这些接口映射到共享任务、尝试和审查模型：旧工作区绑定持久化到 `legacy_workspace_bindings`，旧运行元数据在 `legacy_runs`；需要任务契约不支持的能力时返回 `UNSUPPORTED_CONTRACT`/`DSH_UNSUPPORTED` 等明确错误，而不是假装执行。例如旧 submit 不提供 DSH 所需的计划/会话契约，`requiredChecks`/语义检查也无法无损映射，见 `src/compat/legacy-service.mjs`。

## 4. MCP stdio 接口

启动：`node bin/wbx.mjs mcp --config wbx.config.json`。协议为换行分隔 JSON-RPC 2.0，stdout 只输出协议消息；日志写 stderr/文件。支持：

- `initialize`、`notifications/initialized`、`ping`；
- `tools/list`、`tools/call`；未识别的请求返回 `-32601`，解析失败 `-32700`。

工具（共 26 个 `wbx_*`，另注册 39 个旧命名兼容工具）：

| 工具 | 入参 | 说明 |
| --- | --- | --- |
| `wbx_health` | `{}` | 健康、队列与统计 |
| `wbx_list_tasks` | `state?`, `executorId?`, `limit?`, `offset?` | 任务列表 |
| `wbx_get_task` | `taskId` | 任务完整视图 |
| `wbx_create_task` | `operationId`, `contract` | 创建任务；契约必须显式选择模型 |
| `wbx_cancel_task` | `taskId`, `operationId`, `expectedRevision`, `expectedAttemptId?`, `reason?` | 请求取消 |
| `wbx_confirm_stop` | `taskId`, `attemptId?`, `stopEvidence`, `result?` | 确认停止 |
| `wbx_rework_task` | `taskId`, `operationId`, `expectedRevision`, `expectedAttemptId?`, `reason?` | 返工 |
| `wbx_resume_task` | `taskId`, `operationId`, `expectedRevision`, `expectedAttemptId?`, `input?` | 等待输入后恢复 |
| `wbx_accept_task` | `taskId`, `operationId`, `expectedRevision`, `expectedAttemptId?`, `reviewId?` | 验收 |
| `wbx_create_review` | `taskId`, `operationId`, `expectedRevision`, `verdict`, `summary`, `reviewer?`, `expectedAttemptId?` | 记录非独立审查备注；MCP 请求不能设置 `independent:true` |
| `wbx_semantic_review` | `taskId`, `operationId`, `expectedRevision`, `expectedAttemptId?` | 独立语义审查并持久化结果；不改变 worker attempt |
| `wbx_list_models` | `{}` | 模型与价格目录 |
| `wbx_quota` | `{}` | 额度聚合 |
| `wbx_stats` | `{}` | 统计 |
| `wbx_list_workspaces` | `{}` | 根目录/任务工作空间 |
| `wbx_export_task` | `taskId` | 导出脱敏记录 |
| `wbx_create_collaboration_plan` | `planId`, `revision`, `title`, `steps`, `description?`, `policy?` | 创建/重放不可变协作计划修订 |
| `wbx_list_collaboration_plans` | `{}` | 计划与确认/运行状态 |
| `wbx_preview_collaboration_plan` | `planId`, `revision` | 预览，不创建任务 |
| `wbx_plan_status` | `planId`, `revision` | 确认与步骤状态 |
| `wbx_request_plan_confirmation` | `planId`, `revision`, `ttlSeconds?` | 生成一次性确认挑战 |
| `wbx_cancel_collaboration_plan` | `planId`, `revision`, `operationId`, `reason?` | 取消已确认计划运行 |
| `wbx_resource_quotas` | `includeStale?` | 观察到的额度快照，不访问 provider |
| `wbx_resource_credits` | `includeStale?` | 观察到的积分快照，不访问 provider |
| `wbx_resource_capacity` | `{}` | 由权威任务状态推导的容量 |
| `wbx_resource_collect` | `force?` | 显式采集，可能访问配置的本地 provider |

兼容工具包括 15 个 `agent_hub_*` 与 24 个 `workbuddy_*`，其 schema 允许扩展，映射到同一 `TaskService`/兼容服务；其中 `workbuddy_prepare_worker`、`workbuddy_observe_operation_recovery`、`workbuddy_record_inspection`、`workbuddy_run_review_command`、`workbuddy_reconcile_report` 在没有原生宿主时明确返回 `UNSUPPORTED_LEGACY_TOOL`（`isError=true`），不声称已对接原生宿主。

`tools/call` 成功返回 `result.content[0].text`（JSON 字符串）和 `isError=false`；业务错误同样放入 `content`，`isError=true`。

## 5. CLI 接口

```text
wbx init       [--config PATH] [--workspace PATH] [--force]
wbx serve      [--config PATH] [--host HOST] [--port PORT] [--data-dir DIR] [--no-scheduler] [--read-only]
wbx workbench  [--config PATH] [--host HOST] [--port PORT] [--no-scheduler] [--read-only]
wbx mcp        [--config PATH]
wbx doctor     [--config PATH]
wbx models     [--config PATH] [--executor ID]
wbx quota      [--config PATH]
wbx stats      [--config PATH]
wbx task list  [--config PATH] [--state STATE] [--executor ID] [--limit N]
wbx task show  TASK_ID [--config PATH]                 # 视图含 usage/quotaAdmissionRefs
wbx task create [--config PATH] --title T --objective O --workspace W --executor E --connection C --provider P --model M --reasoning R [--scope PATTERN]... [--check-json JSON]... [--max-attempts N] [--timeout S] [--operation-id ID] [--plan-id ID] [--plan-revision N] [--session-id S] [--confirm] [--wait] [--wait-seconds N]
wbx task cancel|rework|resume|accept TASK_ID --revision N [--operation-id ID] [...]
wbx task semantic-review TASK_ID --revision N --operation-id ID [--attempt ID] [--json]
wbx task review TASK_ID --revision N [--verdict passed|failed] [--summary TEXT] [--independent]
wbx task confirm-stop TASK_ID --confirm [--attempt ID] [--stop-source NAME] [--note TEXT] [--result-file FILE]
wbx task export TASK_ID
wbx resources quotas|credits [--include-stale]
wbx resources capacity|stats
wbx resources snapshots [--kind K] [--source-key K] [--limit N] [--include-stale]
wbx resources errors [--source-key K] [--limit N]
wbx resources collect --force
wbx recovery list|get|show|history|observe|reconcile|close|action|verify [OPERATION_OR_RECOVERY_ID] [options]
wbx collab create --file PLAN.json
wbx collab list
wbx collab preview|status|request-confirmation|confirm|start|advance|cancel PLAN_ID REVISION [...]
wbx plan register --plan-id ID --revision N
wbx version
```

`serve`/`workbench --read-only` 只限制 HTTP 网关写请求并禁用后台循环；直接在本机终端运行 CLI 是单独的操作者路径。`task create` 缺少任一选择字段时列出可选模型并以 `MODEL_SELECTION_REQUIRED` 失败；未加 `--confirm` 时展示选择/价格并以 `CONFIRMATION_REQUIRED` 失败。`--wait` 会启动调度并等待任务到达终态或 `needs_review`。`task semantic-review` 必须带 `--operation-id` 以保证重试幂等；`task review --independent` 是本地操作者的显式声明，不替代服务端语义审查器验证；HTTP/MCP 的审查备注不具备独立性。`resources collect` 必须显式加 `--force`，否则返回 `CONFIRMATION_REQUIRED`。`recovery close` 需提供 `--operation-id`、`--revision`、`--reason` 与显式 `--confirm`，未知任务不会凭空关闭；路由选择的 `routeSelections`/`applyRecommendations` 目前经 HTTP `collab start` 提供，CLI `collab start` 仍使用确认凭据启动。`collab confirm`/`start` 需要 `--confirmation-id` 和 `--secret`（或 `--secret-file`）；`ttl` 以秒计，缺省 300。

## 6. 执行器适配器契约

执行器实现：

```js
{
  async run(context) // context: { taskId, attemptId, contract, selection, workspace, signal, ... }
  // 返回 { status: 'completed'|'waiting_input'|'waiting_stop'|'failed'|'cancelled'|'unknown',
  //        output?, error?, artifacts?, stopEvidence?, externalId?, sessionId?, ... }
  async cancel(context) // 返回/抛出停止确认证据；用于运行中取消
  async quota() // 返回 { known: boolean, ... } 或 null/unknown；未知不得写成 0
}
```

- 子进程结果必须携带可验证停止证据（退出码/终止信号或已确认无在途进程），来源与执行器类型必须匹配。
- 原生适配器位于 `src/executors/codex.mjs`、`workbuddy.mjs`、`dsh.mjs`，共享 `native-common.mjs`（协议 `wbx-native-bridge/1`）。`codex` 可通过命令或 endpoint 传输，命令模式默认 `exec ... --json -` 并注入模型/推理强度参数；`workbuddy` 仅支持已绑定会话，原生 UI 自动化当前不可用；`dsh` 要求 `collaboration.planId` 和已绑定会话，拒绝默认/最新/新建未绑定会话。三者的宿主/真实环境端到端均未验证，宿主能力字段如实报告 `hostVerified:false`。
- `src/core/reviewer.mjs` 实现独立语义审查器协议 `wbx-reviewer/1`，由 `semantic-review-service.mjs` 只读审查当前 `needs_review` 任务并把结果写成不可变审查；失败关闭，不改变 worker attempt，`independent` 由审查器结果而非请求自称决定。
- HTTP Bridge 协议及请求/响应映射以 `src/executors/http-bridge.mjs` 和测试为准；Bridge 必须实现约定的运行、取消与额度端点。
- 本地演示执行器只用于测试和教学，不调用任何模型。

## 7. 版本与兼容性

- API 以 `/workbench/v1` 为稳定前缀；`/v1` 在未命中旧 Agent Hub 兼容路由时改写到 `/workbench/v1`。
- MCP 提供 26 个 `wbx_*` 工具，并注册旧命名的 `agent_hub_*`/`workbuddy_*` 兼容工具（见 §4）；其中无法安全映射到共享模型的操作明确返回 `UNSUPPORTED_LEGACY_TOOL`。
- 旧 `/v1` 对象与旧项目工具名只有上述有限兼容层，不是全量 parity；真实 WorkBuddy/Codex/DSH 宿主端到端未验证（见 `FEATURE_MATRIX.md`）。
