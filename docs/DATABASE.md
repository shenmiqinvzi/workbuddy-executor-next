# 数据库设计

## 1. 存储与事务策略

- 实现：`src/db/database.mjs`，使用 Node.js 内置 `node:sqlite` 的 `DatabaseSync`，不引入 ORM/第三方包。
- 文件位置：`<dataDir>/tasks.sqlite`（`dataDir: ':memory:'` 时内存库，仅用于测试）。运行时在 `src/runtime.mjs` 打开该文件。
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
  LEGACY_RUNS ||--|| TASKS : projects
  LEGACY_WORKSPACE_BINDINGS ||--o{ LEGACY_RUNS : binds
  COLLABORATION_PLAN_REVISIONS ||--o{ COLLABORATION_PLAN_RUNS : runs
  COLLABORATION_PLAN_RUNS ||--o{ COLLABORATION_PLAN_RUN_STEPS : steps
  COLLABORATION_PLAN_CONFIRMATIONS }o--o| COLLABORATION_PLAN_RUNS : authorizes
  RESOURCE_SNAPSHOTS }o--o| RESOURCE_LATEST : latest
  RESOURCE_SNAPSHOTS ||--o{ RESOURCE_RAW : provenance
  RESOURCE_SOURCE_STATE ||--o{ RESOURCE_COLLECTION_ERRORS : records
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

### 3.10 旧 Agent Hub 兼容层

由 `src/compat/schema.mjs` 初始化，带独立 `compat_schema_migrations` 表，不改核心任务表结构：

- `legacy_workspace_bindings`：`(provider, workspace)` 主键，`session_id` 唯一，保存绑定的 `model_id`、标题与修订。
- `legacy_runs`：`task_id` 主键并外键关联 `tasks`，保存 `provider`、`output`、`idempotency_key`、`session_id`、`model_id`；按 provider 和幂等键建索引。
- `legacy_accept_evidence`、`legacy_feedback`：保存旧验收说明/证据和反馈，以 `operation_id` 主键保证幂等。
- 该兼容层只映射共享任务模型；不支持的旧能力不写入伪造结果。

### 3.11 资源观测

由 `src/resources/schema.mjs` 创建：`resource_raw`（采集原始载荷/哈希与来源）、`resource_snapshots`（规范化额度/积分快照及 `amount/remaining/limit_value/used/unit` 等值域字段）、`resource_latest`（每个来源最新快照）、`resource_source_state`（来源状态、失败次数、退避）、`resource_collection_errors`（采集错误）。原始/快照数据保留来源和过期信息；未知额度以空值表示，不写 0。读取接口不触发 provider 调用，采集由显式 `collect` 执行。

### 3.12 协作计划

由 `src/plans/service.mjs` 创建：

- `collaboration_plan_revisions`：`(plan_id, revision)` 主键，保存 `plan_hash/plan_json`，修订不可变。
- `collaboration_plan_confirmations`：一次性确认挑战、哈希后的 secret、计划/策略摘要及 `issued/confirmed/consumed/revoked/expired` 状态。
- `collaboration_plan_runs`：运行状态 `active/cancelling/completed/blocked/cancelled`。
- `collaboration_plan_run_steps`：步骤与已派发任务的绑定，状态含 `pending/dispatched/accepted/blocked/skipped`。
- `collaboration_plan_audit`：计划创建、确认、启动、推进和取消审计。

确认通过后才能启动并把步骤转成任务；步骤状态与任务状态由服务显式同步，不假定外部计划必然成功。

### 3.13 任务级用量与配额准入

由 `src/resources/schema.mjs` 一并创建：

- `task_usage_attribution`：按 task/attempt/阶段/执行器/模型/币种等记录用量快照与来源，支持去重与幂等更新；未知用量保持空值/null，不写成 0，不同币种分开聚合。
- `task_quota_admission_refs`：任务与配额准入引用的绑定和校验摘要；资源服务可列出缺失引用并验证调用方提供的对账行，不宣称供应商回执。
- 资源/计划/兼容/用量表由各自模块初始化；核心 `schema_migrations` 仍记录版本 1、2。

### 3.14 操作级恢复记录

由 `src/recovery/service.mjs` 创建 `recovery_actions`（`recoveryId`、目标 task/operation、动作类型、状态、版本、操作者、原因、证据/结果摘要、时间戳）及目标/任务/审计索引。恢复操作采用乐观版本与幂等键，保存审计；观察不伪造关闭，未知任务必须通过证据或显式确认收敛，不能仅靠删除记录或重放未知任务。

## 4. 迁移策略

| 版本 | 内容 |
| --- | --- |
| 1 | 初始 schema：tasks、events、attempts、operations、reviews、check_runs、artifacts、audit_log、plans 及索引 |
| 2 | tasks 增加 `pending_status`、`pending_error_json`，支持“报告先到但停止确认未完成”的恢复 |

迁移在单个事务中完成。新增列/表只做向后兼容扩展；改变约束或重命名需新增迁移并增加升级/回滚测试。不支持自动降级：备份后再回退代码版本。`src/compat/schema.mjs`、`src/plans/service.mjs`、`src/resources/schema.mjs`、`src/recovery/service.mjs` 还会在运行时初始化各自模块的辅助表和索引；核心 `schema_migrations` 仍只记录上述核心版本 1、2。

## 5. 一致性、恢复与备份

- **一致性**：状态更新、attempt 更新、event 追加、幂等响应在同一事务内；失败自动回滚。
- **运行中崩溃**：若任务处于 running 且租约/心跳失效，恢复流程询问停止证据；无法确认则收敛为 `unknown` 并记录原因，保留证据供人工处理。
- **等待输入**：保留状态与 `resume_attempt_id/resume_input_json`，重启后仍可恢复。
- **备份**：`WbxDatabase.backup()` 使用 `VACUUM INTO` 生成一致性副本；另提供本地脚本 `node scripts/migrate/sqlite-backup.mjs backup|list|verify|restore|rollback`（`--data-dir DIR` 或 `--config PATH`，恢复需 `--force`，恢复前应停止 gateway）。脚本对 `tasks.sqlite` 做校验和与 `PRAGMA integrity_check`，备份默认位于 `<dataDir>/backups/sqlite`。无自动定时备份，部署方应使用文件系统快照或定期运行该脚本。
- **数据清理**：当前无自动过期删除；事件和审计日志随任务长期保留，生产使用需按合规要求规划归档。
