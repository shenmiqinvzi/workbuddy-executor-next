# 性能评测（本地持久化微基准）

## 1. 结论（本次实测）

在 Windows 11、Node.js v24.19.0 上，新建独立临时数据库并预热 10 次后，连续创建 200 个任务（每个任务通过一次 `operationId` 幂等写入 SQLite）的结果：

| 指标 | 实测值 |
|---|---:|
| createTask 最小 | 2.2740 ms |
| createTask 中位数（p50） | 3.7262 ms |
| p95 | 5.8221 ms |
| p99 | 16.7555 ms |
| 最大 | 27.2394 ms |
| 平均 | 4.1310 ms |
| `listTasks({limit:500})`（210 条任务） | 85.6277 ms |
| 列表返回/任务总数 | 210 / 210 |

原始记录：`docs/reports/benchmark-200.json`（生成时间 `2026-12-22T05:24:45.381Z`）。

解释：这是本地任务持久化/幂等写入的微基准，不是端到端执行器、模型推理或 Web UI 性能评测。数据只代表一次短时运行，未做多轮置信区间、并发写入、低配机型或大规模任务评测。

## 2. 运行环境

- CPU：13th Gen Intel(R) Core(TM) i7-13700H
- 平台：`win32 10.0.26100 x64`
- Node.js：`v24.19.0`
- 存储：系统临时目录下的新的临时数据库（脚本结束后删除）
- 未启用 HTTP 服务器、调度器、桌面 UI；日志级别 `silent`

## 3. 方法与可复现性

脚本：`scripts/benchmark.mjs`，命令 `npm run benchmark`（等价于 `node scripts/benchmark.mjs 200`）。

1. 创建独立临时根目录、工作空间和数据目录；
2. 以 `startScheduler:false, acquireLock:false` 创建 runtime，只注册本地 `bench` 执行器目录（不实际执行任何任务）；
3. 使用固定任务契约调用 `service.createTask(contract, {operationId, actor:'bench'})` 10 次预热；
4. 对 200 次调用逐次用 `process.hrtime.bigint()` 计时；
5. 随后计时一次 `listTasks({limit:500})` 并读取 `getStats()`；
6. 关闭 runtime 并删除临时目录；stdout 输出 JSON。

复现命令：

```powershell
cd path\to\workbuddy-executor-next
node scripts/benchmark.mjs 200
```

脚本支持参数 10..5000，并自动把结果写入 `docs/reports/benchmark-200.json`（可用第二个参数指定输出路径）。重新运行得到的数值会随机器负载/文件系统/杀软扫描变化。

## 4. 指标定义与限制

- `createTaskMs`：单次同步 SQLite 写事务加服务逻辑耗时，包含任务主记录以及当前实现的状态/事件写入。
- `p50/p95/p99`：对 200 个样本排序后的最近秩分位数（脚本使用 `floor((n-1)*q)`）。
- `listTasksMs`：一次读取 500 上限的列表 API，不是分页 JSON 序列化或网络传输时间。
- 未测量：并发创建（当前单 Node 事件循环 + SQLite `DatabaseSync` 同步调用）、真实执行器子进程、HTTP/SSE 吞吐、浏览器渲染、内存占用、数据库体积、任务清理/归档、磁盘满/锁等待等故障场景。
- 本轮新增的旧接口兼容层（`src/compat`）、协作计划（`src/plans`）、资源观测与采集（`src/resources`）、独立语义审查（`src/core/reviewer.mjs`、`semantic-review-service.mjs`）以及 Codex/WorkBuddy/DSH 原生适配器（`src/executors/codex.mjs`、`workbuddy.mjs`、`dsh.mjs`）均不在该微基准内；这些路径的吞吐、内存和资源采集耗时仍需单独压测。

## 5. 工具链版本

| 工具 | 版本 |
|---|---|
| Node.js | v24.19.0 |
| npm | 11.17.0 |
| .NET SDK | 10.0.401（仅桌面构建/测试；未参与本基准） |
| Git | 2.54.0.windows.1 |

## 6. 后续改进项

1. 使用 `autocannon`/`k6` 等工具对 HTTP `/tasks` 创建与 `/events` SSE 做并发负载测试（需新增测试依赖，当前零 npm 依赖）。
2. 增加多轮运行、MySQL/PostgreSQL 等对比或进程内并发日志写入（若未来引入数据库适配层）。
3. 对 1 万条以上任务的分页、索引查询、归档与删除策略做性能/容量测试；当前没有成熟归档功能。
4. 将性能预算纳入 CI（需先确认 Runner 硬件与 Node 版本，避免不稳定阈值）。
