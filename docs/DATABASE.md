# 数据库设计

## 1. 存储与事务策略

- 实现：`src/db/database.mjs`，使用 Node.js 内置 `node:sqlite` 的 `DatabaseSync`，不引入 ORM/第三方包。
- 文件位置：`<dataDir>/wbx.sqlite`（`dataDir: ':memory:'` 时内存库，仅用于测试）。
- 打开参数：`PRAGMA foreign_keys=ON`、`busy_timeout=5000`；文件库启用 `journal_mode=WAL` 与 `synchronous=NORMAL`。
- 迁移：`schema_migrations(version, applied_at)`，按版本顺序在事务中执行；当前版本 2。
- 事务：`WbxDatabase.transaction(fn)` 使用 `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`，可嵌套（内层复用当前事务）。TaskService 将状态、attempt、事件和幂等操作放在同一事务中提交。
- 时间：UTC ISO 8601 字符串（`YYYY-MM-DDTHH:mm:ss.sssZ`）；deadline 等做字典序比较。
- 并发：单进程写入；WAL 允许读并发。实例锁阻止同一数据目录被两个 gateway 同时写入（见 `src/runtime.mjs`）。

## 2. ER 图

```mermaid
erDiagram
  TASKS ||--o{ EVENTS : emits
  TASKS ||--o{ ATTEMPTS : has
  TASKS ||--o{ REVIEWS : reviewed_by
  TASKS ||--o{ CHECK_RUNS : checked_by
  TASKS ||--o{ ARTIFACTS : produces
  ATTEMPTS ||--o{ REVIEWS : targets
  ATTEMPTS ||--o{ CHECK_RUNS : validates
  ATTEMPTS ||--o{ ARTIFACTS : outputs
  OPERATIONS }o--o| TASKS : idempotent_request
  PLANS }o--o| TASKS : consumed_by
```

## 3. 表结构

### 3.1 `tasks` — 任务聚合根

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | TEXT PK | 任务 ID |
| `contract_json` / `contract_hash` | TEXT | 规范化契约与 SHA-256；用于完整性/幂等校验 |
| `revision` | INTEGER | 任务修订号；每次重要变更递增；操作需带 expectedRevision（适用处） |
| `state` | TEXT | `queued/running/waiting_input/waiting_stop/needs_review/accepted/cancelled/failed/expired/unknown` |
| `attempt_count` / `max_attempts` | INTEGER | 已用尝试次数与上限 |
| `selection_json` | TEXT | 显式执行器/连接/提供方/模型/推理强度快照 |
| `workspace_path` | TEXT | 规范化工作空间绝对路径 |
| `deadline_at` | TEXT | 截止时间 |
| `result_json` / `error_json` / `stop_json` | TEXT | 最终/中间结果、错误、停止证据 |
| `cancel_requested` / `cancel_reason` | INTEGER/TEXT | 取消请求及理由 |
| `accepted_review_id` | TEXT | 验收所依据的审查 ID |
| `lease_owner` / `lease_expires_at` | TEXT | 当前 attempt 租约；用于中断/过期恢复 |
| `last_operation_id` | TEXT | 最近幂等操作 ID（辅助追踪） |
| `resume_attempt_id` / `resume_input_json` | TEXT | 等待输入恢复所需上下文 |
| `pending_status` / `pending_error_json` | TEXT | 迁移 v2：已收到但尚未完成停止确认的终态意图 |
| `created_at` / `updated_at` / `started_at` / `finished_at` | TEXT | 生命周期时间 |

索引：`(state, created_at)` 支持队列/列表，`(lease_owner, lease_expires_at)` 支持租约恢复。

### 3.2 `events` — 任务事件流

`id INTEGER PK AUTOINCREMENT`，`task_id`，`seq`（任务内单调），`type`，`payload_json`，`actor`，`attempt_id`，`created_at`。唯一约束 `(task_id, seq)` 防止重复序号；外键到 tasks。HTTP SSE 与 Web 工作台读取此表。

### 3.3 `attempts` — 执行尝试

记录每次派发：`id`、`task_id`、`number`（任务内唯一）、`state`、`selection_json`、`external_id`、`session_id`、`workspace_path`、`started_at`、`ended_at`、`heartbeat_at`、`result_json`、`error_json`、`stop_json`、`created_at`。`UNIQUE(task_id, number)` 保证尝试编号一致。

### 3.4 `operations` — 幂等操作日志

主键 `operation_id`，记录 `task_id`、`kind`、`request_hash`、`response_json`、`created_at`。同一 operationId 重放时：
- 请求哈希一致 → 返回持久化响应；
- 哈希不同 → `OPERATION_CONFLICT`（409），不会覆盖原结果。

### 3.5 `reviews` — 审查

`id`、`task_id`、`attempt_id`、`verdict`（`passed/failed/manual_required`）、`summary`、`reviewer`、`independent`（0/1）、`checks_json`、`created_at`。命令检查生成的审查者固定为 `system:command-checks`、`independent=1`，但仅在检查全部通过时 `verdict=passed`。人工审查可选择 independent=false，不能用于授权验收。

### 3.6 `check_runs` — 命令检查执行结果

`id`、`task_id`、`attempt_id`、`name`、`status`（`passed/failed/unknown/not_applicable/checker_error`）、`exit_code`、`duration_ms`、`output`、`created_at`、`evidence_hash`、`input_digest`。`output` 受长度上限截断；`evidence_hash` 是检查证据摘要，`input_digest` 绑定检查输入（例如文件快照/代码状态）。

### 3.7 `artifacts` — 产物索引

`id`、`task_id`、`attempt_id`、`name`、`path`、`sha256`、`size`、`created_at`。仅记录工作空间内的声明产物；用于验收与导出清单，不存储文件内容。

### 3.8 `audit_log` — 审计流水

`id`、`ts`、`actor`、`action`、`task_id`、`detail_json`。保存敏感操作（确认、创建审查、验收、返工、取消等）的审计线索，便于问题追踪。

### 3.9 `plans` — 计划 revision 消费记录

`plan_id` + `revision` 主键，关联 `task_id` 与 `consumed_at`，任务 ID 唯一。用于确保计划修订只能被消费一次，并关联到任务。

## 4. 迁移策略

| 版本 | 内容 |
| --- | --- |
| 1 | 初始 schema：tasks、events、attempts、operations、reviews、check_runs、artifacts、audit_log、plans 及索引 |
| 2 | tasks 增加 `pending_status`、`pending_error_json`，支持“报告先到但停止确认未完成”的恢复 |

迁移在单个事务中完成。新增列/表只做向后兼容扩展；改变约束或重命名需新增迁移并增加升级/回滚测试。不支持自动降级：备份后再回退代码版本。

## 5. 一致性、恢复与备份

- **一致性**：状态更新、attempt 更新、event 追加、幂等响应在同一事务内；失败自动回滚。
- **运行中崩溃**：若任务处于 running 且租约/心跳失效，恢复流程询问停止证据；无法确认则收敛为 `unknown` 并记录原因，保留证据供人工处理。
- **等待输入**：保留状态与 `resume_attempt_id/resume_input_json`，重启后仍可恢复。
- **备份**：`WbxDatabase.backup()` 使用 `VACUUM INTO` 生成一致性副本；实现不提供自动定时备份，部署方应使用文件系统快照或定期调用备份。
- **数据清理**：当前无自动过期删除；事件和审计日志随任务长期保留，生产使用需按合规要求规划归档。
