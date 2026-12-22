# 最终独立安全验证报告

- 验证日期：2026-12-22（Asia/Shanghai）
- 仓库：`E:\javaproject\workbuddy-executor-next`
- 分支 / HEAD：`feature/full-functional-parity` / `3d92a5793a0137da1c4acc90ddfbf345feefe2f5`
- 工作树：未提交（验证快照时 `git status --short` 为 120 项；未 commit、未 push、未切分支）
- 独立验证快照：2026-12-22 19:06:10 +08:00，225 个文件（`src/`、`test/`、`scripts/`、`desktop/` 全部文件 + `package.json`）规范化为 `相对路径|sha256` 后的聚合 SHA-256 为 `ba279ed05d7da4b7f005e7e36d32d43b05bd8bc516cdb870ce4ecfeb1c6511dd`；全部测试后于 19:14:08 重算仍为同一值。
- 冻结确认：主线程于 19:08:41 确认源码冻结；`docs/reports/source-snapshot-sha256.txt`（138 个文件）的 SHA-256 实测为 `a6fe8bb7ac4fd1b064a42de1e540808ccadee77a785bb79e5d4fd6b24ee1270e`，清单无缺失路径，13 个核心审计文件的实际值与清单一致。冻结范围为源码/测试/脚本/桌面端；`docs/parity` 等文档仍在并行更新，不参与源码安全判定。
- 验证范围：本次只新建本报告文件；未编辑源码、测试、`package.json`、既有审计报告；未提交/推送/切换分支。未执行真实模型、外部宿主或付费模型调用；测试使用本地替身和临时 SQLite/工作区。
- 证据标记：`[V]` 已复现或直接读取证据；`[I]` 基于实现的合理推断；`[T]` 待验证。行号均对应上述冻结快照；未单独说明时，测试结果以冻结后独立重跑为准。

## 总体结论：**NO-GO**

C-01、C-02、H-01、H-02 已修复并可关闭，M-06 已关闭；但 **H-04 与 H-05 仍为 High 未关闭**，H-03 仍为 Medium 残余，M-01～M-05 五项 Medium 均未修复。当前不具备放行条件。

| 编号 | 原始/当前严重级别 | 当前状态 | 判定 |
|---|---|---|---|
| C-01 | Critical | 已修复 | 关闭；执行器不能再靠无绑定 `not_running` 伪造停止 |
| C-02 | Critical（边界条件） | 已修复 | 关闭；默认配置下非 loopback 连接不能用 `127.0.0.1`/`localhost` Host 取会话 |
| H-01 | High | 已修复 | 关闭；无绑定停止证据时不消耗过期/不产生成功停止 |
| H-02 | High | 已修复 | 关闭；取消保留容量、保留任务并通知取消处理器 |
| H-03 | Medium | 部分修复 | **未关闭，Medium**：CLI `--independent` 仍是操作者人工断言 |
| H-04 | High | 部分缓解 | **未关闭，High**：已有被排除目录 + narrow scope 的越界写入仍不可检测；无 OS 隔离 |
| H-05 | High | 部分缓解 | **未关闭，High**：artifact 计数型 DoS 和 Windows TOCTOU 仍在；总字节已封顶 |
| M-01 | Medium | 未修复 | **未关闭，Medium**：状态变更前置条件可选导致陈旧 attempt 可丢更新 |
| M-02 | Medium | 未修复 | **未关闭，Medium**：无速率/并发 SSE 限制，session 上限软化 |
| M-03 | Medium | 未修复 | **未关闭，Medium**：Windows `cmd.exe` 参数转义不完整 |
| M-04 | Medium | 未修复 | **未关闭，Medium**：兼容路由/`/v1` 仍接受查询参数令牌 |
| M-05 | Medium | 未修复 | **未关闭，Medium**：计划推进内层错误仍留下 active run + blocked step |
| M-06 | Low | 已修复 | 关闭；当前文档与冻结测试一致，历史 32/32 已标明历史 |

## 逐条发现

### C-01 `not_running` 停止证据可被接受 — Critical — **已关闭**

**实现证据**
- `src/core/checks.mjs:229-247`：`disproofSources` 包含 `not_dispatched`/`not_running`；停止证据必须带 `taskId`；存在当前 attempt 时还必须带匹配的 `attemptId`；DSH/WorkBuddy 会话类来源还要求对应 `sessionId`。
- `src/core/task-service.mjs:374-381`：`requireIdentity` 默认开启，执行器结果路径不能跳过身份校验。
- `src/core/task-service.mjs:669-673`：执行器提交结果路径直接走校验，不做缺失身份归一化。
- `src/core/task-service.mjs:1182-1197`、`:1217`：只有显式 `confirmStop` 人工确认路径会把缺失的 task/attempt/session 绑定到所选对象；已有但错误的身份仍被拒绝，绑定后的停止证据会持久化。

**实测证据 [V]**
- 冻结后独立探针输出：无 `taskId`/`attemptId` 的 `not_running` 结果被拒绝，任务状态为 `waiting_stop`；只有显式人工确认路径接受并归一化为绑定身份，随后进入 `needs_review`，任务视图中已带绑定后的 `taskId`/`attemptId`。
- 聚焦测试 `test/reliability-hardening.test.mjs:531-545` 通过；冻结后独立重跑 45/45 通过。

**判定**：错误身份的停止证据不能伪造终态；显式人工确认是产品设计中的操作者断言路径，未发现越权路径。关闭。

### C-02 非 loopback 连接伪造 Host 获取会话 — Critical — **已关闭**

**实现证据**
- `src/gateway/http-server.mjs:97-128` 导出 `hostHeaderAllowed(rawHost, { configuredHost, localAddress, allowedHosts })`：主机名规则绑定 `socket.localAddress`；`127.0.0.1`/`localhost` 只有在实际本地 socket 为 loopback 时才接受；`allowedHosts` 是显式配置的豁免项（`:120-127`）。
- `src/gateway/http-server.mjs:158` 在请求入口使用该函数；`:443-448` 的 `createHttpApp` wrapper 传入 `configuredHost`、`localAddress`、`allowedHosts`。

**实测证据 [V]**
- 纯函数：`configuredHost='0.0.0.0'`、`localAddress='192.168.1.5'` 时，`Host: 127.0.0.1:<port>` 与 `Host: localhost:<port>` 均拒绝；显式 `allowedHosts` 包含时才接受。
- 真实 HTTP：绑定 `0.0.0.0` 的临时服务从非 loopback 地址 `172.19.0.1` 连接，伪造 `Host: 127.0.0.1:<port>` 返回 **403**；使用真实主机名 Host 返回 **200**。
- `test/http.test.mjs:128-142` 覆盖非 loopback、loopback、IPv6 `::1` 和显式 `allowedHosts`，通过。

**判定**：默认配置下阻断；显式 `allowedHosts` 是操作者的受信配置，需在部署中保持最小化。关闭。

### H-01 过期/取消在无有效停止证据时消耗容量或伪造成功 — High — **已关闭**

**实现证据**
- `src/core/task-service.mjs:1480-1502`：`expireTask` 只在停止证据通过绑定校验后执行过期终端化；校验失败走 `holdExpiry`/pending expiry，不落成成功/终态、不释放容量。
- `test/reliability-hardening.test.mjs:407-425` 覆盖“无绑定停止证据时保持 pending expiry 且不每 tick 改写 revision”。

**实测证据 [V]**：上述聚焦测试通过；独立全量测试中该用例通过。

**判定**：关闭。

### H-02 取消 `waiting_input`/未知任务时未释放槽位或未通知 — High — **已关闭**

**实现证据**
- `src/core/task-service.mjs:1136-1150`：`unknown` 分支只记录 `cancel_requested` 意图，不尝试非法迁移，不伪造停止确认。
- `src/core/task-service.mjs:1152-1161`：`running`/`waiting_input` 取消迁移至 `waiting_stop`，保留调度容量占用。
- `src/core/task-service.mjs:1163-1169`：`waiting_stop`/`unknown` 通知 `cancelHandler`，避免无通知悬挂。
- `test/reliability-hardening.test.mjs:407-425`、`test/task-lifecycle.test.mjs:123` 等覆盖容量保持、取消通知与等待输入取消。

**实测证据 [V]**：聚焦测试、验收测试与独立全量测试均通过。

**判定**：关闭。

### H-03 `--independent` 由调用者自证 — Medium — **未关闭（残余 Medium）**

**实现证据**
- `src/cli.mjs:34` 帮助文本明确写有 `--independent is a trusted operator assertion`。
- `src/cli.mjs:462`：`independent` 直接来自 CLI 参数；`:473`：`reviewerIndependentVerified: independent` 写入审阅记录/任务效果。
- 探针行匹配确认：CLI 赋值路径中 `reviewerIndependentVerified` 直接取 `independent`，没有外部审阅者签名、信任根或身份校验。
- HTTP/MCP 的收紧不等于 CLI 收紧；CLI 本地操作者仍可自行把审阅标记为独立。本次未单独执行完整的 CLI→accept 链；该结论基于源码与探针行匹配，属静态证据 `[V]`。

**风险与接受判断**
- 它不再冒充一个独立的远程认证机制；在“本机操作者完全受信”的威胁模型下可视为已声明的信任边界。
- 但若产品以“独立审阅”作为放行保证，本地操作者/共享账号即可自证，不能称为独立验证。故保留为 **Medium**，不能算修复完成。
- 建议：从验收门禁移除该 CLI 自证路径，或引入受保护的审阅者身份/签名；若必须保留，需在用户文档与威胁模型中明确“本地操作者受信”并确保远端 API 永远不接受该字段。

### H-04 被排除目录/越界写入绕过 scope — High — **未关闭（残余 High）**

**已取得的缓解**
- `src/core/workspace.mjs:51-61` 新增 `assertScopeVerifiable`：若本次 scope 可匹配到被排除路径，列目录记录 `excluded by workspace configuration`，任务创建/调度预检拒绝，避免静默宣称已验证。
- `src/core/workspace.mjs:280-287` 将 `skipped` 纳入快照；`:290-325` `diffSnapshots` 返回 `skippedChanged`；`src/core/scheduler.mjs:275-289` 把后快照的 `skippedChanged` 视为 `SCOPE_VIOLATION`。
- `test/reliability-hardening.test.mjs:548-575` 覆盖执行器新建被排除 `.git` 目录被检出；独立探针也确认运行时新建 `.git` 导致 `failed`/`SCOPE_VIOLATION`。

**仍可复现的绕过 [V]**
- 场景：工作区中预先存在 `.git/hooks/pre-commit`（也适用于预先存在的 `.git`、`node_modules` 等）；任务声明 `scope: ['out.txt']`。`listFiles` 只遍历 scope 内文件，且按 scope 剪枝；`.git` 虽然命中默认排除，但 `canMatchAtOrBelow('out.txt', '.git/...')` 为假，因此既不进入文件集合，也不产生 `skipped` 记录（`src/core/workspace.mjs:202-220`、`:254-256`）。执行器把 `.git/hooks/pre-commit` 改写为 `pwned` 并写合法的 `out.txt` 后，独立探针得到：任务 `needs_review`、`error=null`，无 `SCOPE_VIOLATION`，hook 内容已是 `pwned`。
- 原因：`assertScopeVerifiable` 只在本次 scope 能匹配被排除路径时拒绝；对窄 scope 的预存排除目录没有基线文件哈希/目录身份，`diffSnapshots` 也没有可比较的旧条目。快照中“不在集合”被当成“未变化”。
- 另一个可复现行为：工作区已有 `.git` 时声明 `scope: ['**']`，`createTask` 抛 `SCOPE_VIOLATION`，`details` 为被排除的 `.git` 路径（独立探针 `H-04-globstar`）。这是 fail-closed，安全上优于静默放行，但使常见带 `.git` 的仓库无法使用 `**`；同时会诱导调用者改为窄 scope，而窄 scope 正好落入上面的漏检路径。
- 无 OS 边界：`src/executors/process.mjs:175-182` 只以 `cwd`/`env`/`spawn` 启动进程，没有文件系统命名空间、容器或 Windows 作业对象隔离；工作区根之外的写入/读取天然不在快照内。

**判定与接受性**：**不接受为已闭合的残余风险。** `assertScopeVerifiable` 对 `**` + 已有 `.git` 的行为是安全的失败关闭，可作为功能/可用性权衡说明，但它与窄 scope 的漏检组合后，既打破常见 git 仓库的使用，又没有封住原有绕过。只有两种可接受方向：一是把执行器置于 OS 级隔离/只读挂载下；二是对所有 tasks 无条件对“被排除目录”的持久化基线做检测（包括预存内容、目录项和链接/reparse point），不能仅依赖当前的 scope 可匹配性。若产品明确限定“任务只在无任何被排除目录的专用工作区运行”，则应在创建任务前强制验证并明确文档，不能把默认无 `.git` 之外的所有现实仓库当作安全输入。

### H-05 artifact 总字节/100 计数截断/TOCTOU — High — **未关闭（残余 High）**

**已取得的缓解**
- `src/core/task-service.mjs:883`：`totalLimit = config.workspace.maxArtifactBytes ?? 64 MiB`；`:891-898` 在 100 件上限内按剩余额度计算 `maxBytes`；`:900-902` 通过 `readFileBounded`/剩余预算读取并累计；超总预算的条目拒绝并记事件，不再无界读取全部文件内容。
- `src/config.mjs:20` 默认 `maxArtifactBytes: 64 * 1024 * 1024`；`:18-20` 默认 `maxScanFiles`/`maxFileBytes` 存在。
- 探针显示 5000 个 artifact 输入只记录 100 个 artifact 行，其余 4900 个逐个落 `artifact.rejected` 事件；单次调用约 702 ms，状态 `needs_review`。总字节封顶属于有效修复。

**仍成立的风险**
1. **计数型 DoS 未封顶（实测 [V]）**：`src/core/task-service.mjs:885-890` 对 `artifacts.slice(100)` 的每项执行一次 `_emit`，没有输入数组长度、请求体大小或事件数量上限。独立探针 5000 项 → 4900 条数据库事件，约 702 ms；`_emit` 未截断路径字符串，因此路径字段也随输入放大。`src/executors/http-bridge.mjs:57` 的 `await response.text()` 在 JSON 解析前无字节上限，`:97` 还把远端 `artifacts` 数组原样交给记录路径；`src/gateway/http-server.mjs` 的 2 MiB API body 限制不覆盖 bridge 响应路径。对手可先用大响应体耗尽内存，再用大量条目放大 SQLite/事件写放大。
2. **64 MiB 预算只约束第 100 件以内的文件内容**：不会限制超限条目的 JSON 路径字段、事件负载或 bridge 响应体；把 `workspace.maxArtifactBytes` 设为极大值属于配置权限（`src/config.mjs:125-137` 未对 `workspace.maxArtifactBytes` 做数值范围校验），非默认行为，配置/部署需列入信任边界。
3. **Windows TOCTOU 未关闭（静态 [I]，未执行竞争利用）**：`src/core/workspace.mjs:142-189` 的 `readFileBounded` 使用 `lstat` 预查、`O_NOFOLLOW`（Windows 为 `null`）打开、`fstat` 后验，并在读取后比较大小/mtime。Windows 缺少 `O_NOFOLLOW` 等效语义时，检查后被替换成 symlink/junction/reparse point 的路径仍可能在打开时指向工作区外文件；`fstat` 看到的是目标文件自身的大小/mtime，不能证明“打开句柄就是检查过的目录项”。父目录或中间目录被替换时也未用目录句柄锁定身份。`lstat`→`open` 窗口存在。
4. **拒绝后的任务语义**：计数/总字节拒绝只记 `artifact.rejected` 事件，任务仍走 `needs_review`，不会因滥用直接 fail。对审计可用性有利，但也让攻击者可以较便宜地留下大量事件与待审任务。

**判定**：总字节修复有效，但不能据此关闭 H-05；计数 DoS 已实测，Windows TOCTOU 是尚未做竞争利用但代码路径仍存在的 High 残余。**不接受关闭。**

### M-01 状态变更前置条件可选 — Medium — **未关闭**

- `src/core/task-service.mjs:353-371` 的 `_assertExpected` 在缺省 `expectedRevision`/`expectedAttemptId` 时直接返回；`:364-371` 只在调用者提供 attemptId 时校验当前 attempt；`src/gateway/http-server.mjs:414-430` 将二者作为可选字段透传。
- 结果：陈旧 worker 省略 `expectedAttemptId` 时仍可对被新 attempt 取代的任务提交结果，导致覆盖/丢失更新。属于已认证调用者/陈旧 worker 的完整性问题，非未认证远程漏洞，保留 Medium。
- 建议：所有状态变更接口将 `expectedRevision` 设为必填，或由服务端为 attempt 生成单调栅栏令牌（fencing token），拒绝缺失/过期令牌。

### M-02 API 无速率限制、SSE 无连接上限 — Medium — **未关闭**

- `src/gateway/http-server.mjs:502-512`：仅当 `sessions.size > 1000` 时清理过期 session；`/v1` SSE 路径 `:514-541` 每 400 ms 轮询、15 s 心跳，未设置每令牌/每 IP 的连接数、速率或并发上限。
- 已认证客户端可批量建立流连接和轮询，耗尽连接/CPU/文件描述符。保留 Medium。
- 建议：按令牌/来源 IP 做令牌桶限流；为 SSE 设置全局及每主体并发上限、空闲超时和背压；session 达到硬上限即拒绝新会话而非仅清过期项。

### M-03 Windows `cmd.exe` 参数转义不完整 — Medium — **未关闭**

- `src/core/checks.mjs:148-164`：`cmd.exe /d /s /c` 调用 `quoteCmdArg`，仅做外层包裹和 `"`→`\"`；Windows 命令行中 `%VAR%` 会展开、`!` 在延迟展开下特殊、`^` 是转义符，未做对应处理。
- 当参数由任务/模型/外部输入控制时，存在命令注入/变量篡改风险。保留 Medium。
- 建议：避免经 `cmd.exe` 传不可信参数；必须使用 shell 时拒绝/转义 `%!^` 并按 Windows `CommandLineToArgvW`/批处理规则实现并测试，优先改成直接 `CreateProcess` 参数数组。

### M-04 查询参数令牌 — Medium — **未关闭**

- `src/compat/router.mjs:129-138` 的 `authorized` 接受 `?token=`；`src/gateway/http-server.mjs:133` 已挂载兼容路由，`:490-499` 的 `/v1` 鉴权也接受查询参数或请求头令牌。
- 查询串会进入访问日志、代理日志、浏览器历史和 Referer，扩大令牌泄露面。保留 Medium。
- 建议：移除 query token，或仅允许短期一次性引导令牌；对必须保留的旧客户端，限制路由、绑定来源并禁止日志记录查询串。

### M-05 计划推进内层错误被吞 — Medium — **未关闭**

- `src/plans/service.mjs:1105-1122` 的 `_advanceTransaction` 内层 catch 只把当前 step 置 `blocked` 并继续/返回，不阻断 run；`:1252-1268` 的 `advance` 外层 catch 只捕获事务真正抛出的错误。
- 实测 [V]：注入 `getTaskView` 失败后，run 仍为 `active`，`step_a` 为 `blocked`，`step_b` 仍 `pending`；轮询/推进可能继续在损坏计划上运行。
- 建议：步骤读取/校验失败应使本次推进抛出并使 run 原子地转 `blocked`/失败，或在同一事务内回滚；补一个 active run 必须被阻断的回归测试。

### M-06 安全测试数量文档漂移 — Low — **已关闭**

- 当前快照文档已记录 226 tests / 224 pass / 2 skip / 0 fail：`README.md:98`、`docs/REQUIREMENTS.md:85`、`docs/THESIS.md:13,369`、`docs/ENGINEERING_LOG.md:90`、`docs/TEST_REPORT.md:20`。
- `docs/ENGINEERING_LOG.md:72-76` 的 32/32 明确标注为阶段 8 历史快照，不与当前总数冲突。文档由并行文档代理更新，未改动源码；关闭。

## 验证命令与结果

以下命令均在不运行真实模型的前提下执行。全量套件使用 Node 24.19.0，Windows 平台，无 `O_NOFOLLOW`。日志为本次会话临时文件（仓库外），未作为仓库产物提交。

| 检查 | 命令 | 结果 |
|---|---|---|
| 独立全量 | `node --disable-warning=ExperimentalWarning --test --test-concurrency=1 test/*.test.mjs test/acceptance/*.test.mjs` | **226 tests / 224 pass / 0 fail / 2 skip，exit 0**，duration 171664.6232 ms；日志 SHA-256 `08f65590ee84bbfd5887f5cd340050bd189435b68f00587ce88790b610ffa1fd` |
| 主线程冻结全量 | 同上（主线程 19:08 运行） | 226 / 224 pass / 0 fail / 2 skip，exit 0；`docs/reports/npm-test-full.txt` |
| 安全聚焦 | `node --disable-warning=ExperimentalWarning --test --test-concurrency=1 test/bridge.test.mjs test/checks.test.mjs test/executor-process.test.mjs test/http.test.mjs test/reliability-hardening.test.mjs test/semantic-review-service.test.mjs test/task-lifecycle.test.mjs` | **45 tests / 45 pass / 0 fail / 0 skip，exit 0**，duration 37310.9148 ms |
| 独立安全探针 | `node --test --test-concurrency=1 "$env:TEMP\wbx-security-probe.test.mjs"`（会话临时脚本，未写入仓库） | **9 tests / 9 pass / 0 fail，exit 0** |
| 验收 | `node --disable-warning=ExperimentalWarning --test --test-concurrency=1 test/acceptance/*.test.mjs` | **31 tests / 30 pass / 0 fail / 1 skip，exit 0**，duration 31290.3391 ms；skip 为 V15 需要第二台 Windows 物理机 |
| 冻结清单核对 | 比对 `docs/reports/source-snapshot-sha256.txt` 的 138 个文件及 13 个核心文件哈希 | 缺失 0；核心文件全部 match=true；验证树摘要前后均为 `ba279ed05d7da4b7f005e7e36d32d43b05bd8bc516cdb870ce4ecfeb1c6511dd` |

已验证的探针输出摘要：

- C-01：无绑定 `not_running` → `waiting_stop`；显式确认后 → `needs_review`，带绑定 task/attempt；错误绑定不通过。
- C-02：非 loopback 主机 Host 伪造 → 403；真实主机 Host → 200；`hostHeaderAllowed` 纯函数输出与之一致。
- H-04：窄 scope 预存 `.git` hook 被改写 → `needs_review`、`error=null`、hook 内容已变为 `pwned`；`**` + 已有 `.git` → 创建时 `SCOPE_VIOLATION`；运行中新 `.git` → `failed`/`SCOPE_VIOLATION`。
- H-05：5000 个 artifact → 100 条 artifact 记录 + 4900 条 `artifact.rejected` 事件，约 702 ms，任务 `needs_review`。
- M-05：`run=active`、`step_a=blocked`、`step_b=pending`。
- H-03：CLI 源码行 `reviewerIndependentVerified: independent` 仍直接取参数（静态证据，未跑 CLI 全链路）。

说明：中间验证快照曾出现全量失败（17:48 快照 214/207/5 fail/2 skip；18:57 快照 222/219/1 fail/2 skip，后者为 report-auth 签名测试的 base64url 末位断言问题），主线程修复后在 19:08 冻结并达到上述 226/0 fail，本报告只将冻结后独立结果作为最终证据，未隐藏历史失败。

## 仍然成立的风险与理由

1. **H-04 仍是 High，不能放行**：`assertScopeVerifiable` 仅覆盖“当前 scope 能匹配到排除路径”的情形；默认 `.git` 预先存在且 scope 为窄文件集时，被排除目录既不进快照也不进 skipped，执行器对 `.git/hooks` 的写入可通过 `needs_review`。这不是理论边界：独立探针已实际改写 hook 且未触发 `SCOPE_VIOLATION`。同时，`**` + 已有 `.git` 会直接拒绝，使正常 git 工作区无法使用全 scope。加上 `spawn` 无 OS 隔离，工作区外写入也没有检测面。
2. **H-05 仍是 High，不能放行**：64 MiB 总预算解决了“总内容字节无界读取”，但 `response.text()`、`artifacts` 数组和逐项拒绝事件均不受该预算约束；已实测 5000 项产生 4900 条事件。Windows 上没有 `O_NOFOLLOW`，`lstat` 与 open/fstat 之间的 reparse point 替换路径仍在，文件读取的完整性/越界读取保证不成立。
3. **H-03 仍是 Medium 信任边界**：CLI 的 `--independent` 没有可信审阅者身份，只是本地操作者断言；若“独立审阅”是验收安全属性，则不能视为已实现。若明确由本机操作者对其余整个状态库拥有完全权限，则该残余可在书面威胁模型中接受，但不改变本次 NO-GO 判定。
4. **M-01～M-05 仍需在放行前排期**：它们是 Medium，不是当前的最高阻断项，但五者叠加会让已认证/陈旧执行者、并发 API 客户端、Windows shell 参数、日志泄露和计划管理分别产生完整性或可用性风险。
5. **已关闭项的边界**：C-02 的安全性依赖 `allowedHosts` 由受信配置维护；任何显式加入 `127.0.0.1` 的配置都会按设计重新开放对应 Host。C-01 的 `confirmStop` 是显式人工断言路径，HTTP 鉴权与 actor 记录必须继续保持。关闭这些项，不等于 H-04/H-05 被测试“全绿”覆盖。

## 建议

**放行前必须（P0）**
1. **H-04**：对所有被排除目录建立与 scope 无关的持久化基线（内容哈希、目录项、链接/reparse point），每次任务前后不论 scope 都做差分；`skippedChanged` 只作补充，不再作为唯一检测。或者在 OS 层隔离执行器并限制工作区外写入（容器/受限令牌/文件系统策略），在此期间拒绝不可信执行器直接在普通仓库上运行。补测：窄 scope 预存 `.git` 改写、预存 `node_modules` 改写、工作区外写入、目录 junction 替换。
2. **H-05**：在 HTTP bridge 的 `response.text()` 前施加上限或流式限额；对 `artifacts` 的数组长度、单路径长度、事件总数和服务端事件写入设硬上限，失败时直接拒绝整个结果而非继续逐项落数据库事件；将大批量拒绝汇总为有界计数。Windows 使用带 reparse point 限制的打开方式并按目录句柄/文件 ID 验证路径身份，不能依赖 `lstat`→open 的检查后使用。补测竞争替换场景（Windows 专项，允许条件跳过但必须记录）。
3. **H-03**：若要保留“独立审阅”语义，移除本地 CLI 自证字段，接入外部审阅者身份/签名或服务端信任根；否则将其降级为“本地操作者确认”，并从验收门禁的独立审阅承诺中剥离。

**修复 Medium**
4. **M-01**：状态变更强制 `expectedRevision`/fencing token；移除服务端静默接受缺省 attempt 的路径。
5. **M-02**：增加令牌/来源限流、SSE 全局与每主体并发上限、硬 session 上限及背压。
6. **M-03**：优先取消经 `cmd.exe` 的不可信参数传递；必须保留时按 Windows 规则完整转义 `%`、`!`、`^` 并加入回归用例。
7. **M-04**：移除查询参数令牌；若兼容必须保留，限一次性短时效令牌并禁止查询串进入日志。
8. **M-05**：内层步骤失败时让 run 原子阻断并记录原因，禁止留下 active run + blocked/pending 步骤。

**放行后**
9. 为本次关闭的 C-01、C-02、H-01、H-02、H-04、H-05 保留现有回归用例，并新增上述 P0 反例用例；每次强制安全验证使用冻结哈希重跑，避免文档变更或并行重构使证据失效。
10. 文档继续与最终测试计数同步；旧阶段数字保持“历史快照”标签，避免重新引发 M-06 漂移。

---

报告路径：`docs/audit/FINAL_SECURITY_VERIFICATION.md`
