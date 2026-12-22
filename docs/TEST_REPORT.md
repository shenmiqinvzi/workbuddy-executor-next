# 测试报告

## 1. 测试环境

- 日期：2026-12-22（Asia/Shanghai）
- OS：Windows 11（`win32 10.0.26100 x64`）
- CPU：13th Gen Intel(R) Core(TM) i7-13700H
- Node.js：v24.19.0
- .NET SDK：10.0.401
- Git：2.54.0.windows.1（见工程记录）
- 项目位置：当前仓库根（以下路径均相对于仓库根）
- 数据库：`node:sqlite` 内置 SQLite；测试使用临时目录/内存数据库

## 2. 执行命令与结果

```powershell
npm test
# tests 32 | pass 32 | fail 0 | cancelled 0 | skipped 0 | duration_ms 34947.7185

npm run test:desktop
# 7/7 PASS（GatewayClient 协议/请求测试）

npm run audit:legacy
# ok=true；exactLegacyMatches=0；similarMatchesAbove055=0；legacyMarkersInCode=0

npm run licenses
# ok=true；npmPackages=0；nugetPackages=0

npm run benchmark
# 200 次 createTask：p50=3.7262ms，p95=5.8221ms，p99=16.7555ms（详见 PERFORMANCE.md，以 docs/reports/benchmark-200.json 为准）
```

原始 Node 测试输出保存在 `docs/reports/npm-test.txt`；审计/许可证/基准 JSON 见 `docs/reports/`。桌面测试为 `dotnet run --project desktop/WorkBuddyNext.Desktop.Tests/WorkBuddyNext.Desktop.Tests.csproj -c Release`，输出见 `docs/reports/desktop-test.txt`。

## 3. Node.js 测试覆盖（32 项，均通过）

| 文件 | 覆盖内容 |
| --- | --- |
| `test/core.test.mjs` | 工作空间路径/符号链接/穿越拒绝；快照差异与作用域；额度聚合未知值不变零；SHA-256 与错误信封；停止证据校验；Windows `.cmd/.bat` 参数转义；scope/contract 规范化与完整性；检查环境变量过滤 |
| `test/executor-process.test.mjs` | 真实子进程执行、快照与作用域验证、越界写失败、非零退出与 stderr、取消杀进程及停止证据 |
| `test/bridge.test.mjs` | 真实本地 HTTP Bridge 执行任务、额度、协议错误映射 |
| `test/checks.test.mjs` | 命令检查成功、cwd `.`、输出捕获；超时终止并返回 `checker_error` |
| `test/http.test.mjs` | 鉴权（401/200）、静态工作台、任务 HTTP 生命周期；SSE `hello` 与任务事件 |
| `test/mcp.test.mjs` | stdio JSON-RPC initialize/tools/list/health；工具模型/未知额度/显式模型创建任务 |
| `test/recovery.test.mjs` | 运行时重启后状态保留、中断运行任务标记 `unknown`、恢复后拒绝/允许行为 |
| `test/scheduler.test.mjs` | operationId 幂等/载荷冲突；maxConcurrent 约束、队列不消耗 attempt；取消排队任务；waitUntilIdle |
| `test/task-lifecycle.test.mjs` | 成功检查-审查-验收；检查失败阻塞验收与返工新 attempt；失败终态/attempt 预算；人工非独立审查不能验收；waiting_input 恢复/取消；queued/running 取消确认；deadline 过期与槽位释放 |

> 测试使用真实 HTTP 服务器、SSE、SQLite、子进程和 stdio JSON-RPC，不使用“mock 返回成功”替代核心路径。Bridge 测试使用测试内本地 HTTP 服务模拟 Bridge 协议（适配器测试），并不等于真实 WorkBuddy/Codex 服务联调。

## 4. 桌面端测试（7 项，均通过）

`desktop/WorkBuddyNext.Desktop.Tests/Program.cs` 使用自定义 `HttpMessageHandler` 捕获请求并断言：

1. `HealthUsesBearer` — `/health`、Bearer 头与响应字段；
2. `ListTasksBuildsQuery` — `/workbench/v1/tasks?limit=...`；
3. `CreateTaskSendsExplicitSelection` — POST `/tasks` 带显式执行器/模型选择；
4. `ConfirmStopSendsEvidence` — POST `/confirm-stop` 带 `stopEvidence.confirmed=true`；
5. `ActionsSendRevisionAndAttempt` — cancel/rework/accept 携带 `expectedRevision`、`expectedAttemptId`、`operationId`；
6. `ErrorResponseMapsToGatewayException` — 错误信封映射为 `GatewayException`；
7. `InvalidUrlIsRejected` — 非 http(s) URL 被拒绝。

限制：验证的是客户端协议层，不包含 WinForms 界面控件交互或真实 Gateway 的桌面 E2E；需在交互式桌面手动验收。

## 5. 测试用例覆盖矩阵（需求 → 测试）

| 需求 | 测试证据 | 置信度/注记 |
| --- | --- | --- |
| 状态机/队列/并发 | `scheduler.test.mjs`、`task-lifecycle.test.mjs` | 已验证核心路径；无压力长稳测试 |
| MCP gateway | `mcp.test.mjs` | 已验证 initialize/list/call；无所有工具逐项测试 |
| HTTP API/SSE | `http.test.mjs` | 已验证鉴权/创建/SSE；无浏览器 UI E2E |
| 进程取消/停止证据 | `executor-process.test.mjs`、`core.test.mjs`、`task-lifecycle.test.mjs` | Windows 实测通过 |
| 工作空间保护 | `core.test.mjs`、`executor-process.test.mjs` | 路径/符号链接/越界写已验证；不构成 OS 级隔离证明 |
| 审查/验收/返工 | `task-lifecycle.test.mjs` | 通过 |
| 命令检查超时/环境 | `checks.test.mjs`、`core.test.mjs` | 通过 |
| 重启恢复 | `recovery.test.mjs` | 单进程重启模拟通过；无断电/磁盘故障测试 |
| 桌面客户端 | `docs/reports/desktop-test.txt` | 协议层通过；UI 未自动化 |
| 来源/许可审计 | `docs/reports/provenance-audit.json`、`third-party-licenses.json` | 脚本结果；哈希相似度为辅助证据，非法律意见 |

## 6. 本轮发现并修复的真实缺陷

以下缺陷均在测试/冒烟期间实际暴露并修复；记录用于工程透明，不保证列出全部过程细节。

1. **配置 token 合并错误**：`src/config.mjs` 中 `token` 被错误地从默认值而非合并后对象读取，显式 `auth.token`/文件 token 可能被覆盖。已修正合并顺序。
2. **数据迁移与状态恢复**：新增 `pending_status/pending_error_json` 迁移，区分“已收到报告但停止未确认”与普通运行状态，修复重启恢复误判。
3. **状态机操作与审查绑定**：修复创建任务/accept 的幂等与审查校验（`assertPlainObject` 导入、`checks` 与 `checkDefinitions` 字段），并加入独立/最新 review 约束。
4. **CLI 等待过早返回**：`src/util.mjs` 的 sleep 定时器 `unref` 导致 `wbx task create --wait` 进程提前退出；移除 `unref` 并修正 CLI 等待条件，6 秒级任务可等至完成。
5. **CLI 等待与停止确认动作**：为 `waiting_stop` 补充 `allowedActions` 与 `confirm_stop` 规则，避免 UI/CLI 无法确认停止；补充 MCP `wbx_confirm_stop` 工具与测试。
6. **桌面/前端与工具链**：构建输出目录重名冲突通过分离项目目录与 `.gitignore` 清理；`app.js`/`styles.css` 等静态资源补充；桌面 csproj 路径修正。
7. **恢复分支 `allowedActions` 缺 `confirm_stop`**：`recoverInterrupted({all:true})` 恢复的 `waiting_stop` 任务最初不显示确认停止操作；已修复并新增生命周期回归测试。
8. **来源审计脚本根提交判定错误**：空父列表被误记为 `null` 并使 `gitRootHasNoParent=false`；已修复为显式布尔值，并把 `ok` 改为覆盖全部审计检查项，重跑后通过。

## 7. 未验证/风险项

- 真实 WorkBuddy（macOS）、Codex、DSH CLI 的端到端联调：本机/本环境缺少对应服务与凭据，未执行；仅测试了进程适配器与本地演示/Bridge 协议。
- 原生 WorkBuddy 队列/LaunchAgent/DeepSeek 插件：未实现，因此无测试。
- 两个 Gateway 进程争抢同一数据目录：实例锁代码存在；没有专项双进程端到端测试。
- 安全：未做 fuzzing、依赖漏洞扫描（零 npm 依赖，但 .NET 运行时/系统库不在扫描范围）、TLS/反向代理部署测试；默认仅回环 HTTP。
- 浏览器 UI 与 WinForms UI 视觉/交互：未做 Playwright/WinAppDriver 自动化；仅服务端接口和客户端协议测试。
- 来源/相似度脚本对未监听的第三方代码、生成式模型输出相似性不做司法级判定。
