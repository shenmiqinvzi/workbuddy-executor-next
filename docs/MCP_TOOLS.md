# MCP 工具参考

`wbx mcp` 是一个基于标准输入/输出（stdio）的 MCP server，把网关任务、语义审查、协作计划和资源视图暴露给 MCP 客户端。它不监听 TCP 端口，也不实现额外的 MCP 认证层：**任何能启动该进程并成为其 stdio 客户端的本机主体，都能调用所列工具**。MCP 客户端应按操作者权限管理，不要把不受信任的模型/插件接到具有写权限的 MCP server 上。

当前分支版本为 `0.1.0`。工具列表由代码生成：26 个 `wbx_*` 工具加 39 个旧兼容工具，共 65 个；以客户端实际 `tools/list` 结果为准。

## 1. 启动与客户端配置

直接启动：

```powershell
node bin/wbx.mjs mcp --config <gateway-config>
```

MCP server 通过 JSON-RPC 2.0 行协议在 stdin/stdout 上工作；日志属于诊断输出，不应混入协议流。客户端的 MCP 配置应把 `<node>`、`bin/wbx.mjs` 和 `--config <gateway-config>` 作为 stdio 命令启动。`wbx mcp` 默认会恢复/清理运行时状态、启动调度器并取得该数据目录的实例锁；因此**网关和 MCP 不要同时使用同一个数据目录**，两个 MCP 客户端也不要分别启动同一配置的独立进程。需要同时访问时，让所有客户端复用同一个 server 进程，或在停止网关时使用 MCP。

可用辅助脚本生成客户端配置：

```powershell
node scripts/mcp/configure.mjs --client vscode --gateway-config <gateway-config> --dry-run
node scripts/mcp/configure.mjs --client vscode --gateway-config <gateway-config>
```

支持的 `--client`：`json`、`vscode`、`cursor`、`claude`、`codex`、`dsh`；`json` 需要 `--client-config`，`dsh` 需要/可使用 `--plugin-dir`。脚本默认把网关入口写成包内的 `bin/wbx.mjs`，并以 `mcp --config ...` 启动。其他选项包括 `--server-name`、`--node`、`--entry`、`--force`、`--dry-run`、`--backup-root`、`--json`。它只更新命名的 server 项/生成的 bundle，不重写不相关配置；JSONC 注释不是受支持的目标格式。修改后需要重启对应客户端。`dsh` 客户端 bundle 及任何真实宿主 E2E 均未在此仓库验证，不能把生成文件等同于宿主已加载成功。

## 2. 协议与通用约定

支持 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`、`prompts/list`、`resources/list`。工具返回一个文本 content block，其中是 JSON 序列化的结果；工具级业务错误返回 `isError: true` 和 `{ "error": { "code": ..., "message": ..., "details": ... } }`，不是 JSON-RPC 错误。解析/请求格式错误才是 JSON-RPC error。

示例：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"local-example","version":"0.1.0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"wbx_health","arguments":{}}}
```

变异工具通常要求：

- `taskId` 或 `planId`；
- `operationId`（重试幂等键；同一 operation 复用相同请求时返回保存的结果，换请求会冲突）；
- `expectedRevision`，部分工具还接受 `expectedAttemptId`，用于乐观并发控制；
- 明确的执行器/模型选择；工具不会自动补全模型。`wbx_create_task` 必须提供 `operationId` 和完整的 `contract`。

工具不带 HTTP 的 `readOnly` 开关、Bearer 令牌或浏览器会话。判断权限时按“stdio 客户端 = 本机操作者”处理。

## 3. 现代工具（26）

### 查询与导出

| 工具 | 作用与关键输入 |
|---|---|
| `wbx_health` | 运行实例、队列/active worker 数、数据库状态和任务统计；无输入。 |
| `wbx_list_tasks` | 按 `state`、`executorId` 过滤，支持 `limit`（1–500）、`offset`。 |
| `wbx_get_task` | 读取任务合同、当前尝试、审查、检查及允许动作。 |
| `wbx_list_models` | 列出配置中的模型选择和定价；未知价格保留为 unknown。 |
| `wbx_quota` | 聚合配额适配器结果；未知配额为 `null`，不表示为 0。 |
| `wbx_stats` | 任务、尝试、检查统计及其样本量。 |
| `wbx_list_workspaces` | 已配置根目录和任务持久化过的工作区路径。 |
| `wbx_export_task` | 导出脱敏任务记录（含事件/尝试/审查/审计）。 |

### 任务生命周期

| 工具 | 行为 |
|---|---|
| `wbx_create_task` | 使用显式合同创建工作区任务；要求 `operationId`、`contract`。 |
| `wbx_cancel_task` | 请求取消；运行中的任务先进入 `waiting_stop`，获得有效停止证据后才取消。要求任务、操作、修订号。 |
| `wbx_confirm_stop` | 人工提交停止证据（`stopEvidence`），可选最终 `result`、`attemptId`。这是**操作者断言**：校验证据结构、任务/尝试/会话身份和允许来源，不检查真实 OS 进程是否已退出。 |
| `wbx_rework_task` | 在剩余尝试次数和截止时间内重新排队。 |
| `wbx_resume_task` | 仅对等待输入的尝试提交恢复输入并排队。 |
| `wbx_accept_task` | 在独立通过审查、所有命令检查通过、证据新鲜且停止已确认时接受任务。 |
| `wbx_create_review` | 记录不可变人工审查；MCP 上强制 `independent: false`，不能独自满足接受条件。 |
| `wbx_semantic_review` | 用本地配置的独立审查命令/适配器审查当前快照并持久化结果；要求 `operationId`、`expectedRevision`，不改变 worker 尝试。 |

### 协作计划与资源

| 工具 | 行为 |
|---|---|
| `wbx_create_collaboration_plan` | 创建或回放不可变计划修订；需要 `planId`、`revision`、`title`、`steps`。只保存/校验/哈希计划，不创建任务或开始执行。 |
| `wbx_list_collaboration_plans` | 列出计划和确认/运行状态。 |
| `wbx_preview_collaboration_plan` | 预览计划、步骤、策略、阻塞项和路由评估；不创建任务、不消耗确认。 |
| `wbx_plan_status` | 读取指定确认、运行和步骤状态。 |
| `wbx_request_plan_confirmation` | 生成短期一次性确认挑战；返回的 secret 只显示一次。**MCP 没有 confirm 或 start 工具**，纯 MCP 客户端不能完成确认/启动；本机用户须在工作台或 CLI 完成。 |
| `wbx_cancel_collaboration_plan` | 使用稳定 `operationId` 请求取消计划运行，接受用户确认后的授权。 |

| 工具 | 行为 |
|---|---|
| `wbx_resource_quotas` | 读取已观测配额快照，支持 `includeStale`；**不联系 provider**。 |
| `wbx_resource_credits` | 读取已观测信用额度快照，支持 `includeStale`；不联系 provider。 |
| `wbx_resource_capacity` | 从权威 SQLite 状态读取共享任务容量；无输入。 |
| `wbx_resource_collect` | 显式触发采集，可传 `force`；可能联系配置的本地 provider 端点并写入快照。 |

资源“读取”工具只读本地快照/状态，未知值保持 `null`。`wbx_resource_collect` 是显式外向动作，调用前确认配置的目标端点、配额/信用探测方式及其凭据。

## 4. 旧兼容工具（39）

这些名称保留在 `tools/list` 中，以减少旧 MCP 客户端迁移改动。它们的输入 schema 允许额外字段，但只有能保守映射到共享运行时的字段才会生效；不会模拟原生 WorkBuddy 宿主，也不迁移旧数据。完整 schema 以 `tools/list` 为准。

### Agent Hub 兼容（15）

`agent_hub_providers`、`agent_hub_submit`、`agent_hub_get`、`agent_hub_list`、`agent_hub_wait`、`agent_hub_events`、`agent_hub_cancel`、`agent_hub_rework`、`agent_hub_accept`、`agent_hub_models`、`agent_hub_workspaces`、`agent_hub_bind_workspace`、`agent_hub_health`、`agent_hub_status`、`agent_hub_get_operation`。

关键映射：

- `id`、`taskId`、`runId` 可互换作为任务/运行 ID；`idempotencyKey` 映射为确定性任务和 operation 身份（`operationId` 可替代）。
- `agent_hub_wait` 等待任务达到终止/需处理状态，返回 `{ run, timedOut }`；`timeoutSeconds` 只控制调用方等待，不会取消任务。
- `agent_hub_health` 中未知配额为 `null`；`bind_workspace` 返回 `nativeHost: false`。
- `agent_hub_accept` 仍走共享接受规则；它不能关闭独立审查、检查结果或未确认停止的门槛。

### WorkBuddy 兼容（24）

`workbuddy_health`、`workbuddy_list_models`、`workbuddy_list_workspaces`、`workbuddy_ensure_workspace`、`workbuddy_send_task`、`workbuddy_wait`、`workbuddy_get_task`、`workbuddy_list_tasks`、`workbuddy_get_messages`、`workbuddy_continue_task`、`workbuddy_respond_task`、`workbuddy_cancel_task`、`workbuddy_accept_task`、`workbuddy_check_task`、`workbuddy_get_reviews`、`workbuddy_review_task`、`workbuddy_get_task_projection`、`workbuddy_get_operation`、`workbuddy_get_operation_recovery`、`workbuddy_prepare_worker`、`workbuddy_observe_operation_recovery`、`workbuddy_record_inspection`、`workbuddy_run_review_command`、`workbuddy_reconcile_report`。

行为限制：

- `workbuddy_send_task` 需要 `idempotencyKey`（或兼容 ID 字段），创建的是共享运行时的确定性任务；不表示已经连接到真实 WorkBuddy 桌面/宿主。
- `workbuddy_get_messages` 返回共享任务事件，不是宿主本地消息数据库。
- `workbuddy_continue_task`/`respond_task` 按状态和输入映射为恢复或返工；不提供“默认/最新会话”。
- `workbuddy_check_task` 只运行任务合同里的检查，不能注入任意命令。
- `workbuddy_review_task` 虽接受 `independent` 和 `items`，但无论传入什么，都记录为**非独立**人工审查；`items` 至少一项，任一非 `passed` 即失败。
- `workbuddy_accept_task` 需要 `reviewId`，且仍必须满足所有原生接受门槛；提交的备注/证据不能替代审查或停止条件。

五个明确不支持的旧工具固定返回 `UNSUPPORTED_LEGACY_TOOL`（不会伪装成功）：

1. `workbuddy_prepare_worker`：需要原生宿主动作。
2. `workbuddy_observe_operation_recovery`：原生事件观察不可用。
3. `workbuddy_record_inspection`：必须走现代审查/证据 API。
4. `workbuddy_run_review_command`：检查只来自不可变任务合同。
5. `workbuddy_reconcile_report`：原生报告对账不可用。

## 5. 典型工作流

以 MCP 驱动的任务为例（每个 operationId 只复用相同请求）：

1. `wbx_list_models` 选择执行器、provider、模型、推理档位和计费信息。
2. `wbx_create_task` 提交完整合同（接口/字段见 [使用指南](USER_GUIDE.md)；MCP 无 `--confirm` 交互）。
3. 轮询 `wbx_get_task` 或让客户端等待；需要输入时用 `wbx_resume_task`，需要取消时用 `wbx_cancel_task`。
4. 停止不明确时核实真实进程/宿主会话，再用 `wbx_confirm_stop` 记录证据和结果；没有确认前不要用 `wbx_accept_task` 绕过状态。
5. 命令检查由网关在运行尝试结束并确认停止后自动执行并保存结果；现代 MCP 和 CLI 没有单独的“运行检查”命令。仅旧接口 `workbuddy_check_task` 可不按自动流程再次执行合同检查。按需触发 `wbx_semantic_review`；人工 MCP 审查只能作为非独立记录。
6. 获取独立通过审查并核对检查/证据后 `wbx_accept_task`。任务不满足门槛会返回错误，而不是降级接受。

协作计划：

1. `wbx_create_collaboration_plan` 创建修订；
2. `wbx_preview_collaboration_plan` 核对计划 hash、策略、步骤和阻塞项；
3. `wbx_request_plan_confirmation` 让本机操作者取得确认挑战；
4. 本机操作者在 CLI/工作台确认（`wbx collab confirm ...`，secret 不入日志/命令历史）并启动（`wbx collab start ...`）；
5. `wbx_plan_status` 查看步骤；纯 MCP 客户端不能替用户完成步骤 4。

## 6. 信任边界与故障排查

- **独立性的来源**：MCP `wbx_create_review` 和所有旧审查别名都记录非独立结论。独立结论来自配置的服务端语义审查器（本地受信命令/适配器），或本机 CLI 受信操作者显式使用 `task review --independent` 的声明；HTTP/MCP 不能自行设置该独立标记。MCP 审查工具只是触发或记录，不是隔离沙箱。
- **停止证据**：`wbx_confirm_stop` 的 `stopEvidence` 是操作者断言；它不是操作系统对进程/会话状态的证明。错误身份会失败，但“`not_running`/`not_dispatched`”等来源本身仍依赖操作者正确性。
- **确认挑战不是 MCP 审批**：`wbx_request_plan_confirmation` 会把一次性 secret 返回给调用方；本仓库没有 `wbx_confirm_plan`/`start` MCP 工具，这只能阻止纯 MCP 客户端直接完成流程。如果同一 agent 另有 shell、浏览器或拥有网关 Bearer 令牌，它可能自行确认；不要把“无 MCP 确认工具”当作不可绕过的审批边界。
- **并发/锁失败**：`INSTANCE_LOCKED` 通常表示网关或另一个 MCP 使用了相同数据目录；先确认实例，不能删锁文件后并发写同一个 SQLite。
- **工具数量与客户端缓存**：升级后重启客户端刷新工具列表；不要依赖旧客户端缓存中的 schema。
- **未连接真实宿主**：`nativeHost: false`、`hostVerified: false` 和 unsupported 工具是明确的兼容边界。真实 WorkBuddy/DSH/Codex 宿主的 E2E 结果未在此分支验证，见 [已知问题](KNOWN_ISSUES.md)。
