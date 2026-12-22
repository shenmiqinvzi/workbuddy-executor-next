# 接口文档

## 1. 通用约定

- 基础地址默认 `http://127.0.0.1:18765`；API 前缀 `/workbench/v1`，兼容别名 `/v1`（仅替换前缀后路由）。
- 请求/响应为 UTF-8 JSON；请求最大体由 `limits.bodyBytes` 控制（默认 1 MiB）。
- 除 `/health`、`/workbench/v1/health`、`/`、`/app.js`、`/styles.css`、`/favicon.svg` 外，API 需要 `Authorization: Bearer <token>` 或浏览器本地会话 cookie。
- 跨源请求默认拒绝；可用 `server.allowedOrigins` 显式放行。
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

`GET /workbench/v1/tasks?state=&executorId=&limit=100&offset=0` 返回 `{ tasks: [...], total? }`（列表项为摘要）；`GET /workbench/v1/tasks/{id}` 返回单任务视图，包含契约、状态、当前 attempt、审查/检查、事件计数与 `allowedActions`。

动作接口（均 POST）：

| 路径 | 主要请求字段 | 语义 |
| --- | --- | --- |
| `/tasks/{id}/cancel` | `operationId`, `expectedRevision`, `expectedAttemptId`（可选）, `reason` | 请求取消；已在运行的任务先进入等待停止确认，不会假装已停止 |
| `/tasks/{id}/confirm-stop` | `attemptId`, `stopEvidence`, `result`（可选） | 对 `waiting_stop` 任务提交停止证据；校验执行器类型/来源，确认后按证据收敛 |
| `/tasks/{id}/rework` | `operationId`, `expectedRevision`, `expectedAttemptId`（可选）, `reason` | 在剩余尝试预算内重新排队；需为当前 revision |
| `/tasks/{id}/resume` | `operationId`, `expectedRevision`, `expectedAttemptId`（可选）, `input` | 为 `waiting_input` 任务提供输入并重新排队 |
| `/tasks/{id}/accept` | `operationId`, `expectedRevision`, `reviewId`（可选） | 仅在最新 revision、独立且通过的最新审查、检查通过及有效停止证据下验收 |
| `/tasks/{id}/reviews` POST | `operationId`, `expectedRevision`, `verdict`=`passed/failed`, `summary`, `reviewer`, `independent` | 记录不可变人工审查；`independent=false` 不能用于验收 |
| `/tasks/{id}/reviews` GET | — | 审查列表 |
| `/tasks/{id}/checks` GET | — | 检查执行记录（含状态、输出、摘要） |
| `/tasks/{id}/attempts` GET | — | 尝试列表 |
| `/tasks/{id}/events?after=0&limit=500` | — | 任务事件记录 |
| `/tasks/{id}/export` GET | — | 导出去敏任务记录（含事件、审查、审计等） |

其他端点：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /health` 或 `/workbench/v1/health` | 进程、队列、DB 完整性与调度器状态；公开 |
| `GET /workbench/v1/config` | 公共配置（不返回 token） |
| `GET /workbench/v1/models` | 模型/执行器目录与价格信息 |
| `GET /workbench/v1/quota` | 聚合额度；未知为 `null` |
| `GET /workbench/v1/stats` | 任务/尝试/检查/审查/事件/积压统计 |
| `GET /workbench/v1/workspaces` | 配置根目录与任务使用过的工作空间 |
| `POST /workbench/v1/plans` | `{planId, revision}` 登记计划修订 |
| `GET /workbench/v1/plans` | 计划消费记录 |
| `GET /workbench/v1/events?after=0` | 全局 SSE 事件流 |
| `GET /workbench/v1/tasks/{id}/stream?after=0` | 任务 SSE 事件流 |

### 3.1 SSE

响应 `text/event-stream`；首先发送 `hello` 事件，随后以 `id: <event-id>`、`event: message`、`data: <JSON>` 发送任务事件，并周期心跳/支持断线重连的 `after` 游标。连接关闭时服务端清理定时器。事件负载可能包含任务/attempt 状态、检查与审查信息；客户端必须按不可信数据处理。

### 3.2 任务/尝试状态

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

## 4. MCP stdio 接口

启动：`node bin/wbx.mjs mcp --config wbx.config.json`。协议为换行分隔 JSON-RPC 2.0，stdout 只输出协议消息；日志写 stderr/文件。支持：

- `initialize`、`notifications/initialized`、`ping`；
- `tools/list`、`tools/call`；未识别的请求返回 `-32601`，解析失败 `-32700`。

工具（共 15 个）：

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
| `wbx_create_review` | `taskId`, `operationId`, `expectedRevision`, `verdict`, `summary`, `reviewer?`, `independent?`, `expectedAttemptId?` | 人工审查 |
| `wbx_list_models` | `{}` | 模型与价格目录 |
| `wbx_quota` | `{}` | 额度聚合 |
| `wbx_stats` | `{}` | 统计 |
| `wbx_list_workspaces` | `{}` | 根目录/任务工作空间 |
| `wbx_export_task` | `taskId` | 导出脱敏记录 |

`tools/call` 成功返回 `result.content[0].text`（JSON 字符串）和 `isError=false`；业务错误同样放入 `content`，`isError=true`。

## 5. CLI 接口

```text
wbx init       [--config PATH] [--workspace PATH] [--force]
wbx serve      [--config PATH] [--host HOST] [--port PORT] [--data-dir DIR] [--no-scheduler]
wbx workbench  [--config PATH] [--host HOST] [--port PORT] [--no-scheduler]
wbx mcp        [--config PATH]
wbx doctor     [--config PATH]
wbx models     [--config PATH] [--executor ID]
wbx quota      [--config PATH]
wbx stats      [--config PATH]
wbx task list  [--config PATH] [--state STATE] [--executor ID] [--limit N]
wbx task show  TASK_ID [--config PATH]
wbx task create [--config PATH] --title T --objective O --workspace W --executor E --connection C --provider P --model M --reasoning R [--scope PATTERN]... [--check-json JSON]... [--max-attempts N] [--timeout S] [--operation-id ID] [--plan-id ID] [--plan-revision N] [--session-id S] [--confirm] [--wait] [--wait-seconds N]
wbx task cancel|rework|resume|accept TASK_ID --revision N --operation-id ID [...]
wbx task export TASK_ID
wbx plan register --plan-id ID --revision N
wbx version
```

`task create` 缺少任一选择字段时列出可选模型并以 `MODEL_SELECTION_REQUIRED` 失败；未加 `--confirm` 时展示选择/价格并以 `CONFIRMATION_REQUIRED` 失败。`--wait` 会启动调度并等待任务到达终态或 `needs_review`。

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
- HTTP Bridge 协议及请求/响应映射以 `src/executors/http-bridge.mjs` 和测试为准；Bridge 必须实现约定的运行、取消与额度端点。
- 本地演示执行器只用于测试和教学，不调用任何模型。

## 7. 版本与兼容性

- API 以 `/workbench/v1` 为稳定前缀；`/v1` 为兼容别名。
- MCP 工具以 `wbx_` 为当前命名空间；旧项目工具名和旧 Agent Hub 全量 `/v1` 对象不保证兼容（见 `FEATURE_MATRIX.md`）。
