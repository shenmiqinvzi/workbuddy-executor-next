# 独立安全与可靠性审计报告

- 审计对象：`E:\javaproject\workbuddy-executor-next` 当前工作树（含并行代理尚未提交的新文件）
- 分支：`feature/full-functional-parity`
- HEAD：`3d92a57`
- 审计时间：2026-12-22（Asia/Shanghai）；报告快照时间 2026-12-22 15:15:45 +08:00
- 审计方式：先静态阅读代码、测试与文档，再运行只读验证命令；未修改源代码、测试、配置或旧仓库，未执行 commit/push/switch
- 工作树说明：审计期间工作树持续变化；报告快照时 `git status --short` 为 56 条记录。以下行号对应本次观察到的版本，后续并行修改可能造成漂移

证据标记：`[V]` 已验证（文件/行号、实际命令输出）；`[I]` 基于已验证代码路径的合理推断；`[T]` 待验证。报告严格区分适配器级复现与完整调度链路，不把静态推断写成端到端已验证。

## 1. 总体结论

**不通过（NO-GO），当前不具备安全验收或生产发布条件。**

核心持久化状态机有不少可取的约束：显式状态迁移表、revision CAS、operation 幂等、accept 在单个 SQLite 事务内复核，以及 `unknown` 占用容量等机制已经存在，并有多项核心测试覆盖。但当前存在两类阻断问题：

1. **停止证明（stop evidence）没有与当前 task/attempt/session 绑定，且存在实例级旧证据回退；截止时间到期和 `waiting_input` 取消还会绕过停止证明直接释放容量。** 这会把“远端可能仍在执行”的任务显示为已终止，释放并发槽位，并可能造成重复执行或取消后继续写入。
2. **HTTP 的 Host/Origin 校验可被任意主机名满足，且 GET `/` 会直接签发本地会话 Cookie。** 默认仅监听回环地址不能阻止 DNS rebinding：浏览器可以把攻击者域名重绑定到 127.0.0.1，满足服务端当前的 Origin 比较并取得有效会话，从而访问修改类接口。

此外，独立 review 的独立性仅由调用方布尔值决定；scope 前后快照不是文件系统边界；artifact 读取缺少大小上限；文档与测试证据已明显漂移（README 声称 32/32 通过，本次实际为 101/112 通过、11 失败，且存在阻止升级配置模块加载的语法错误）。

## 2. 发现总览

| ID | 级别 | 发现 | 证据等级 |
| --- | --- | --- | --- |
| C-01 | Critical | 跨任务复用旧 stop evidence，误确认取消 | `[V]` 适配器探针；`[I]` 调度链路 |
| C-02 | Critical | 信任任意 Host/Origin + GET 签发会话，DNS rebinding 可控制任务接口 | `[V]` 处理器复现；`[I]` 浏览器链路 |
| H-01 | High | deadline 到期无条件释放容量，不等待当前任务停止证明 | `[V]` |
| H-02 | High | `waiting_input` 取消伪造 `not_running` 停止证明，不调用执行器 | `[V]` 代码；`[I]` 远端仍存活影响 |
| H-03 | High | 人工 review 独立性由调用方决定且默认 true；单一 token 可自我审查并验收 | `[V]` |
| H-04 | High | scope 快照仅覆盖工作区且跳过排除目录/大文件，不是执行隔离；存在 TOCTOU | `[V]` 边界缺陷；`[I]` 绕过影响 |
| H-05 | High | artifact 无大小/总量限制，校验后再读存在 TOCTOU | `[V]` |
| H-06 | High | 当前测试 11/112 失败，包含 upgrade 配置模块语法错误与疑似备份恢复丢数据 | `[V]` |
| M-01 | Medium | HTTP/MCP 可省略 expectedRevision/expectedAttemptId，文档要求的乐观锁可被跳过 | `[V]` |
| M-02 | Medium | HTTP 无速率限制，SSE 连接无上限，活动 session map 无主动容量上限 | `[V]` |
| M-03 | Medium | Windows `.cmd/.bat` 检查通过 `cmd.exe` 执行，quoting 不完整；与“无 shell”宣称不一致 | `[V]` |
| M-04 | Medium | 兼容路由接受 `?token=`；token 文件权限处理依赖平台 | `[V]`；路由当前未接入运行时 |
| M-05 | Medium | Plan 推进遇到缺失子任务时只把步骤置 blocked，可能留下永久 active 的 run | `[V]` 代码；`[I]` liveness |
| M-06 | Medium | README/THESIS/REQUIREMENTS/测试报告声称 32/32 通过，与当前结果及代码状态漂移 | `[V]` |

---

## 3. 严重发现

### C-01 Critical：旧 stop evidence 可在任务之间复用，误确认取消并释放容量

**位置**

- `src/executors/native-common.mjs:857-862`：中止时回退到实例级 `this.lastCancelEvidence`
- `src/executors/native-common.mjs:896,945`：取消成功后把证据写入实例字段
- `src/core/checks.mjs:208-224`：`validateStopEvidence` 只校验来源、结构和“未来时间”，不校验 task/attempt/request/session 绑定
- `src/core/scheduler.mjs:289-298`：`waiting_stop` + `cancelRequested` 时用 `result.stopEvidence?.confirmed` 决定确认停止

**证据（已验证）**

`src/executors/native-common.mjs:857`：

```js
const evidence = entry.cancelEvidence ?? this.lastCancelEvidence ?? null;
...
return { status: 'cancelled', stopEvidence: evidence, ... };
```

适配器探针（仅在内存中注入 fetch stub，未写文件、未访问远端）：先模拟“上一任务成功取消后适配器保留了 `OTHER_TASK/OTHER_ATTEMPT/OTHER_REQUEST` 的 confirmed 证据”，再对当前 `T2/A2` 发起一次在途 endpoint 请求并 abort。结果为：

```json
{"status":"cancelled","stopEvidence":{"confirmed":true,"source":"dsh_terminal_event","taskId":"OTHER_TASK","attemptId":"OTHER_ATTEMPT","requestId":"OTHER_REQUEST","sessionId":"s1"},"matchesCurrentTask":false}
```

即当前任务取消时返回了另一个任务的停止证明。

**影响（调度链路部分为推断）**

1. 任务 B 使用没有 cancel endpoint、或 cancel handler 未获得证据的 native executor，取消后本应保持 `waiting_stop/unknown`；
2. 适配器回退到任务 A 留下的 confirmed 证据；
3. `stopEvidence` 通过 `validateStopEvidence`（没有身份字段约束）；
4. scheduler 调用 `confirmStop`，任务 B 进入 cancelled，释放并发槽位；
5. 远端任务 B 可能仍在运行并继续写工作区，后续任务可以并行启动，导致重复执行、归属混乱、停止保证失效。

`confirmStop` 的调用构造与 TaskService 接受条件已在代码层确认未做 task/attempt 绑定复核；完整调度器端到端探针未运行，故该环节标为 `[I]`。

**建议修复**

- 删除实例级 `lastCancelEvidence` 回退；证据必须由**本次**取消请求、本次 task/attempt/session/requestId 直接产生。
- stop evidence 校验必须核对当前任务绑定的 executor、taskId、attemptId、requestId、sessionId；拒绝其他任务、旧 attempt 或超时证据。
- `cancelTask` 返回的 evidence 必须带 correlation tuple，否则调度器不能进入 terminal。
- 保持 `waiting_stop` 占用容量，直到获得当前请求的确认或显式人工确认（人工确认也要绑定对象与时间）。

**回归测试**

- 连续取消两个任务，第二个任务取消返回旧证据时必须被适配器/调度器/服务三层拒绝。
- 伪造 `taskId/attemptId` 的 confirmed evidence 调用 `confirmStop` 必须失败。
- 无证据时取消后任务保持 `waiting_stop`，容量计数不下降；收到当前任务的正确证据后才释放。

### C-02 Critical：HTTP 接受任意 Host/Origin 并为未认证 GET 签发会话，DNS rebinding 可接管 API

**位置**

- `src/gateway/http-server.mjs:48-54`：Origin 与 `http://${req.headers.host}` 比较，没有固定 Host 白名单
- `src/gateway/http-server.mjs:68-70`：GET `/` 调用 `ensureSession`
- `src/gateway/http-server.mjs:286-313`：Bearer 或 `wbx_session` Cookie 鉴权；Cookie 仅 `HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`
- `src/gateway/http-server.mjs:316-354`：SSE 长连接

**证据（已验证）**

服务端以请求自带的 Host 计算允许的 Origin：

```js
const origin = req.headers.origin;
...
const expected = `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`;
```

没有 `allowedHosts` 或固定 loopback hostname 校验。内存中启动处理器后，对 `127.0.0.1:<port>` 发送：

```http
Host: evil.test:<port>
Origin: http://evil.test:<port>
GET /
```

观察到：

```json
{"status":200,"sessionIssued":true}
```

响应签发了 `wbx_session=...; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`。

**影响（浏览器利用链为推断）**

1. 受害者浏览器访问攻击者控制的 `http://evil.test:<gateway-port>/`，初始 DNS 指向攻击者；
2. DNS TTL 过后重绑定至 `127.0.0.1`，浏览器同源仍是 `http://evil.test:<gateway-port>`；
3. 攻击页 fetch 同源的 `/`，服务端接受 `Host: evil.test` 和 `Origin: http://evil.test`，并在该域名下设置 `wbx_session`；
4. 后续同源 fetch 自动携带 Cookie，访问创建任务、取消、confirm-stop、提交 review/accept 等修改接口。

同一 token 权限下，这会把“仅本机用户可通过浏览器操作的 loopback 网关”暴露为任意恶意网页可操作的服务。DNS rebinding 需要攻击者域名与本地端口可达，但它绕过的是当前唯一的 browser trust boundary。

**建议修复**

- Gateway 启动时固定允许的 Host/Origin 集合（如 `127.0.0.1:<port>`、`localhost:<port>`、`[::1]:<port>`）；对缺失或不匹配的 Host 一律 400，对跨源/不受信 Origin 的修改请求返回 403。
- 绝不能从 `req.headers.host` 推导可信 Origin；若配置反向代理，只信任显式配置的代理 Host，并校验转发头。
- `GET /` 不应仅凭 Host/Origin 自动建立可修改状态的会话；可把会话建立绑定到显式登录/受信管理页，或修改请求统一要求 Bearer token。
- 保持 loopback 绑定，同时增加 Host 校验与独立请求头（如自定义 `X-WBX-CSRF`），让普通网页无法跨域伪造。

**回归测试**

- 非允许 Host 的 GET `/`、POST 修改接口、SSE 必须返回 400/403 且不签发 Cookie。
- `Host` 与 `Origin` 匹配但为攻击域名的请求必须被拒绝。
- 模拟 Rebinding 场景：浏览器 Origin 为 `evil.test` 时，即使 Host 改为该域名也无法获取或使用会话。
- 正规 `localhost/127.0.0.1` 浏览器流程保持通过。

---

## 4. 高严重度发现

### H-01 High：deadline 到期直接把任务置为 expired，不等待停止证明

**位置**

- `src/core/scheduler.mjs:273-282`：执行器返回后若 `deadlineExceeded`，无条件调用 `expireTask` 并返回
- `src/core/scheduler.mjs:83-104`：DB-only 到期任务直接 `expireTask`；在途任务才 abort
- `src/core/task-service.mjs:1198-1215`：`expireTask` 不校验、不要求任何 stopEvidence

**证据**

在 `_runClaim` 中，deadline 检查先于 `waiting_stop`/unknown 停止握手：

```js
if (entry.deadlineExceeded && !TERMINAL_TASK_STATES.has(current.state)) {
  this.service.expireTask(current.id, ...);
  return;
}
```

`expireTask` 只做状态和 attempt 更新，最终状态是 terminal 的 `expired`，随后 scheduler 结束该 claim 并释放容量。

**影响**

- 执行器忽略 abort、取消尚未完成或根本没有取消 endpoint 时，所有 slot 仍被释放；
- 原任务在 native/外部系统可能继续执行，新的排队任务可以在同一工作区并发写入；
- “expired”会掩盖真实状态为 unknown/stopping 的事实，违背项目自己定义的“未确认停止不能释放容量”。

现有测试 `task deadline expires a running task and releases the slot` 已验证并固化了这一行为，说明这不只是遗漏测试，而是当前契约的一部分；需要连同测试语义一起修正。

**建议修复**

- deadline 只触发取消请求和状态标记；任务保持在 `waiting_stop`/`unknown` 并继续占用容量。
- 只有获得当前 attempt 的绑定 stop evidence 后，才从 `stop pending` 转为 `expired`；无法确认时不得通过自动流程转终态。
- 对 DB-only 的 queued 任务可以因 `not_dispatched` 到期，但必须证明没有派工记录/无在途请求，而不是用通用 `expireTask`。

**回归测试**

- 执行器不响应 abort 或返回无证据 unknown 时，deadline 过后任务仍为 `waiting_stop/unknown`，maxConcurrent 容量不下降。
- 收到当前任务正确证据后才进入 expired，并释放容量。
- 取消后迟到结果到达时不可覆盖 expired 或再次执行。

### H-02 High：`waiting_input` 取消伪造 `not_running` 证据，未调用 executor.cancel

**位置**

- `src/core/task-service.mjs:941-1000`，核心为 992-1000

**证据**

`requestCancel` 对 `waiting_input` 直接：

```js
return this._transition(..., 'cancelled', {
  stop_evidence_json: JSON.stringify({
    confirmed: true,
    source: 'not_running',
    at: this.now().toISOString()
  })
});
```

该分支没有调用 scheduler/executor 的 cancel，也没有询问当前 attempt 是否仍有远端会话。注释/测试将 `waiting_input` 视为“可无停止握手取消”（测试名：`waiting_input can be resumed and cancelled without a stop handshake`）。

**影响**

- 对 process 适配器而言 `waiting_input` 可能只是本地等待输入；但对 native DSH/WorkBuddy 等外部执行器，`waiting_input` 可能代表仍存活的远端 session waiting 用户输入；
- 单方面生成 `not_running` 后任务进入 cancelled 并释放容量，远端会话可能继续存在、后续仍可产生写入或事件；
- 与 C-01/H-01 结合，进一步扩大“数据库认为停止、实际仍运行”的窗口。

这是契约和平台语义问题；即使当前 intent 是“等待输入即无进程”，也必须按 executor capability 区分，而非在所有适配器上统一伪造证据。

**建议修复**

- 删除通用 `not_running` 伪造证据；向当前 executor 查询/发送 cancel，只有适配器明确证明该 attempt 无在途请求或会话已终止时才可终止。
- 如果某适配器能证明 waiting_input 时没有活跃进程，应由该适配器返回带 task/attempt 绑定的 `not_running` 证据，而不是 TaskService 生成。
- 对不支持取消的适配器，任务保持 waiting_stop/unknown 并占容量。

**回归测试**

- mock 一个 `waiting_input` 但远端仍存活的 native adapter，取消必须调用它的 cancel 且任务保持 waiting_stop，直到提供当前 attempt 证据。
- 只有 process adapter 的“明确无子进程”路径允许无需握手的取消。
- 取消期间迟到 result 不能重新打开任务。

### H-03 High：人工 review 的独立性是调用方可控布尔值且默认 true

**位置**

- `src/core/task-service.mjs:870-889`：`createManualReview` 默认 `independent = true`，直接接受调用方字段
- `src/core/task-service.mjs:909` 起 `acceptTask`：只检查存储的 `independent` 和最新 review
- `src/gateway/mcp.mjs:112-123`：MCP 传入 independent
- `src/compat/mcp-tools.mjs:225-245`：兼容工具根据调用方 items 计算 passed，且 `independent: args.independent !== false`
- `src/gateway/http-server.mjs:244-246`：review POST 将 body 字段传给服务

**证据**

```js
createManualReview(taskId, { reviewer, independent = true, verdict, ... } = {}, actor)
```

accept 只验证该 review 行 `independent === true`，并不验证 reviewer 与 worker、task 创建者或 reviewer 身份之间是否真实独立。当前认证模型基本是一个共享 bearer token；持有该 token 的调用方既能创建任务、提交“独立” review，也能 accept。自动语义审查路径虽然有 reviewer 与 worker adapter 不同实例的检查（测试通过），人工 review 路径没有该约束。

**影响**

- “独立 review 后才能 accept”的保证退化为调用方自证；可以提交 `reviewer: "x", independent: true, verdict: "passed"` 后直接 accept；
- 兼容 MCP 工具甚至不要求调用方显式声明 independent，缺省自动为 true，降低误用门槛；
- 审计记录中的 `independent=true` 无法作为可信证据，容易误导运维和后续决策。

**建议修复**

- 人工 review 默认 `independent=false`；`independent=true` 只能由可信调度器根据已验证的主体隔离（不同 principal、不同 adapter、不同 OS user 等）生成。
- 将 reviewer 身份绑定到认证 principal，而不是请求 body；禁止同 principal 自审。单 token 模式应把 independent 能力显式设为 unavailable。
- 兼容工具默认 false 并对缺少独立证明的 review 拒绝验收。

**回归测试**

- 省略 independent 的 legacy MCP review 不能用于 accept。
- 任务创建者/worker 的 principal 提交 `independent=true` 被拒绝。
- 不同、受信 reviewer principal 的自动/人工 review 可通过。
- 验证验收者与 review 提交者/worker 的身份关系，而不仅是 task 状态。

### H-04 High：scope 快照不是执行边界，排除项/大文件/TOCTOU 可绕过变更检测

**位置**

- `src/core/workspace.mjs:35-46`：默认 exclude `.git`, `node_modules`, `dist`, `coverage`；maxScanFiles=20000、maxFileBytes=8 MiB
- `src/core/workspace.mjs:130-202`：listFiles 跳过排除项；超过 maxFileBytes 不纳入哈希
- `src/core/scheduler.mjs:181-202, 239-271`：只在执行前后对工作区做快照 diff，合并 unsafeLinks/changesOutsideScope
- `src/executors/process.mjs:151-158`：`spawn(spec.executable, spec.args, { cwd, env, shell:false })`，没有 OS sandbox/namespace/job object 限制

**证据**

- 修改 `.git/hooks/*`、`node_modules/*`、`dist/*`、`coverage/*` 不会出现在常规快照中；即使任务 scope 写 `**`，这些目录也会被默认跳过。
- 创建/修改 >8 MiB 文件时，快照代码在 `stat.size > maxFileBytes` 处跳过，不会形成 hash 项，scope 违规无法由 diff 发现。
- 前后快照之间的窗口不是文件系统隔离：子进程可写工作区之外任何 gateway 用户有权访问的路径；gateway 只检查自身工作区快照，无法看到外部写入。
- 快照本身存在并发写入归属问题：用户与 executor 同时修改时，无法把变更准确归属给 executor；`docs/parity/FEATURE_PARITY_MATRIX.md:36-37` 也把 WS-02 标为 PARTIAL/V 证据缺口。

**影响**

- “scope 变更检查通过”不等于“任务只在声明范围发生了修改”；
- 可持久化写 `.git/hooks`、依赖目录或工作区外路径而不被检测；对于把 gateway 当受控执行边界的部署，这是完整性边界漏洞；
- 由于没有任何系统级隔离，恶意/不可信 model/worker 以 gateway 进程身份运行，可访问该用户其他文件。

**建议修复**

- 对安全边界至少使用独立 OS 用户/容器/只读挂载和受限写目录，不能只依赖事后快照。
- 若保留快照机制：排除目录必须在 scope 明确声明时仍可见或使任务失败；大文件应记录元数据变化（size/mtime）并在超限时失败关闭；对并发归属不可判定时标注无法证明而非通过。
- 对所有外部可写目录/挂载点做显式隔离声明，禁止 executor 获取 gateway 用户全权限。

**回归测试**

- 在 `.git/hooks` 写文件、在 `node_modules` 写文件、创建 >8 MiB 文件，分别验证系统显式 blocked 或完整计入 diff，而非静默漏报。
- 工作区外写文件应因 OS 沙箱拒绝；若未实现沙箱，测试必须断言产品不宣称此保证。
- 执行前后并发用户编辑时验收标记为不确定，不得生成“scope verified”。

### H-05 High：artifact 读取无大小/总量限制，验证与读取非原子

**位置**

- `src/core/task-service.mjs:768-789`，核心 777

**证据**

```js
const full = path.join(workspace, resolvedRelative);
const stat = fs.statSync(full);
...
const hash = sha256(fs.readFileSync(full));
```

`_recordArtifacts` 对每个 artifact 独立 `resolveInside` 后执行 stat/readFileSync；没有 `maxFileBytes`/总字节上限。resolve 与实际 read 之间存在路径替换窗口（TOCTOU），且 `readFileSync` 一次性把整个文件读入内存。artifact 数量上限只看到业务局部，未见对总大小的约束。

**影响**

- 一个 native endpoint/model 返回工作区内大文件路径即可导致 gateway 内存耗尽、事件体膨胀或进程长时间卡住；
- 多个 artifact 可叠加；若工作区内存在稀疏文件或其他大文件，影响更明显；
- 在允许符号链接/竞争写入时，校验之后替换文件可让实际读取的对象偏离校验路径（当前默认 allowSymlinks=false，但 TOCTOU 仍存在）。

**建议修复**

- 打开文件后基于打开的 fd 执行 fstat、类型/大小校验和流式 hash；拒绝 symlink、非常规文件以及超过单文件/总字节上限的 artifact。
- 拆分 artifact ingestion 的内存阈值，不可能 hash 时 fail closed；不要把整个文件读成内存 Buffer。
- 对总数和总字节都设置硬上限，并记录拒绝原因到任务事件。

**回归测试**

- artifact 指向超过上限的文件时任务进入 checker_error/失败，不发生大内存分配。
- 多个小 artifact 总大小超限时同样失败。
- 校验后替换为超大文件或 symlink 的竞态必须被 fd 校验拒绝。
- 正常小 artifact 的 hash/事件事务一致性保持通过。

### H-06 High：当前测试 11/112 失败，包含 upgrade 配置模块语法错误与备份恢复疑似丢数据

**验证命令（本次已运行，`[V]`）**

```text
node --disable-warning=ExperimentalWarning --test --test-concurrency=1 test/*.test.mjs
```

环境/结果：Node v24.19.0；`tests 112, pass 101, fail 11, cancelled 0, skipped 0, duration_ms 74826.234`；命令退出码 1。

失败清单：

1. `test/installer-config.test.mjs`（1 项）：模块加载失败。`scripts/upgrade/config-store.mjs:152` 报
   `SyntaxError: Identifier 'loaded' has already been declared`，与第 145 行的 `const loaded` 重复。
2. `test/installer-data.test.mjs:163`（1 项）：备份恢复断言失败，期望 `['one','three','four']`，实际 `['one','four']`，疑似恢复/回滚丢失 `three`。
3. `test/installer-mcp.test.mjs`（4 项）：
   - :62 `Cannot read properties of undefined (reading 'kind')`
   - :152 “malformed/non-object target”未抛异常
   - :178 `Cannot read properties of undefined (reading 'client')`
   - :306 期望 POSIX 路径，模拟平台下得到 Windows 反斜杠路径
4. `test/installer-package.test.mjs`（4 项）：
   - :75 release staging 的布尔断言失败
   - :162 跳过自身 output 目录场景抛 `OUTPUT_NOT_EMPTY`
   - :210 CLI 期望退出码 1，实际 0
   - :283 plugin manifest exports 结构期望 `'./index.mjs'`，实际为对象映射
5. `test/web-ui.test.mjs:598`（1 项）：任务创建后生命周期事件检查失败（`task lifecycle adds events after creation` 为 false）。

**影响**

- `scripts/upgrade/config-store.mjs` 的语法错误会让依赖它的配置升级/恢复入口直接无法加载；这是已观察到的硬失败，不是测试环境偶发。
- SQLite 恢复断言显示数据缺失，须作为数据完整性问题优先定位，不能仅视为测试维护。
- 当前发布说明和多处文档仍然宣称 `32/32` 通过；测试结果不可作为发布门禁证据。
- 未运行的桌面协议测试（dotnet）本次没有验证，不能据 README 的 7/7 记录视为当前通过。

**建议修复**

- 删除/修复 `scripts/upgrade/config-store.mjs:145,152` 重复声明。
- 对恢复路径逐条定位数据丢失根因并补充破坏性备份恢复回归测试。
- 将 installer MCP/package 的路径、manifest 结构断言与实现对齐；若实现是兼容性回归则修实现。
- 把测试结果写入可复现的 CI 产物，禁止“32/32”旧摘要继续作为当前证据。

---

## 5. 中严重度与其他发现

### M-01 Medium：文档要求的 optimistic lock 可被调用方省略

**位置**

- `src/core/task-service.mjs:284-303`：`expectedRevision === undefined || null` 时 `_assertRevision` 直接 return；`_assertAttempt` 对缺失 `expectedAttemptId` 也直接 pass
- `docs/INTERFACE.md:141`：动作请求必须携带 `expectedRevision`，否则冲突
- `src/gateway/http-server.mjs:217-247`：HTTP action 路由直接透传 body，未强制字段存在

**影响**

- 文档宣称的防丢失更新约束可被 HTTP/兼容接口省略；单个进程内的 SQL CAS 仍防止同一 revision 的竞态覆盖，但旧客户端/并行用户操作可以无感知地作用于更新后的 task/attempt；
- 结合 H-03，调用方可以跳过乐观锁并自审，降低操作可追踪性。

**建议**

- 所有状态修改 API 强制要求 `expectedRevision`；创建 attempt 的操作要求 `expectedAttemptId`（或明确仅有创建动作例外）。
- MCP 工具 schema、HTTP 手写解析、compat 层都在进入 TaskService 前统一做存在性验证；缺失返回 400，过期返回 409。
- 增加 HTTP、MCP、CLI 三个入口的缺失字段与过期字段回归测试。

### M-02 Medium：HTTP 缺少限流、SSE 连接上限和活动 session 容量管理

**位置**

- `src/gateway/http-server.mjs:304-313`：会话表只在 size>1000 时清理过期条目
- `src/gateway/http-server.mjs:316-354`：SSE 每连接 400ms 轮询，无并发连接上限
- `src/gateway/http-server.mjs:427-448`：有请求体上限，但无速率/并发限制

**证据/影响**

- 未认证 GET `/` 可反复创建 session 并写入 `sessions` 内存表；在大量会话尚未过期时，1000 条阈值不保证容量上限，恶意循环请求可增长内存。
- 单个 ID 会话可并发建立任意 SSE 连接，每个连接持有定时器、响应流、数据库查询；没有按 token/IP 或全局连接上限，也没有背压/超时策略。
- 没有速率限制或失败计数，本地恶意网页/进程可耗尽事件循环与文件描述符。
- SSE 将内部 `error.message` 直接写入事件流（连接已鉴权，因此是信息泄露面而非未认证泄露）。

**建议**

- 设置最大 session 数并采用 LRU/过期清理；对 `/events` 设置全局和每会话连接上限、心跳、空闲关闭、背压断开。
- 对未认证端点与认证端点分别配置令牌桶/速率限制；监控并发连接和队列深度。
- 对 SSE 错误使用稳定公开错误码，内部 message 仅在服务端日志（脱敏）。

**回归测试**

- 重复 GET `/` 达到 session 上限后不无限增长。
- 200 个并发 SSE 请求被拒绝/限额并清理资源。
- 限流阈值内正常任务流和 SSE 仍通过。

### M-03 Medium：Windows `.cmd/.bat` 检查实际经 cmd.exe 解释，quoting 不完整

**位置**

- `src/core/checks.mjs:148-164`：`buildSpawnSpec` 在 Windows 对 `.cmd/.bat` 返回 `cmd.exe /d /s /c "..."`
- `src/core/checks.mjs:160-164`：`quoteCmdArg` 用 `\"` 替换双引号，并直接拼接 `%`/`!` 参数

**证据/影响**

- 该路径明确启动 `process.env.ComSpec || 'cmd.exe'`，与 `[V]` 已观察到的 POSIX/executor `shell:false` 不同；检查命令经 cmd 语义解释。
- `%VAR%` 在双引号内仍可展开，`\"` 不是 cmd 约定的引号转义，参数中双引号可截断参数并注入命令片段；含 `!` 是否展开取决于 delayed expansion，不能依赖。
- 如果 check 命令/参数来自不可信任务契约、模型输出或兼容层输入，这构成命令注入/参数混淆风险；即使命令由已认证用户控制，也让“无 shell 执行”的声明失真。

**建议**

- 对 `.cmd/.bat` 使用显式 shell 语义并记录风险，限制允许的 executable/参数来源；尽量直接调用无需 shell 的二进制。
- 使用经过验证的 Windows 参数库（如针对 `CreateProcess` 的 quoting）处理 argv，不使用字符串拼接后送入 `cmd /c`。
- 对 `%`、`"`、`!`、换行、`&|<>` 等做逐项拒绝/编码测试；在命令契约中声明 shell 模式。

**回归测试**

- 参数包含 `" & echo pwned & "`、`%PATH%`、`a|b`、换行时必须作为普通 argv 传给目标或无 shell 拒绝，不能执行第二条命令。
- 与普通 `.exe` 路径一致验证 argv 不被拆分。

### M-04 Medium：兼容路由可携带 query token；token 文件权限处理不加固已有文件

**位置**

- `src/compat/router.mjs:129-140`：authorized 接受 `Authorization`、`x-wbx-token`，以及 `url.searchParams.get('token')`
- `src/config.mjs:300-318`：token 解析/文件创建，已有 token 文件仅读取；chmod/mode 是尽力而为
- `src/util.mjs:169-184`：redact 主要按键名/字符串中的 Bearer 模式脱敏，不是通用 token 内容清扫

**说明**

- 兼容 router 当前未被 `src/runtime.mjs` 等运行时入口引用（本次 grep 只找到 router 自身导出），因此是条件性风险；一旦挂载，`?token=` 会把凭证放入浏览器历史、代理日志和可能的 Referer。
- token 文件创建为 0600 对 POSIX 新文件有效；已有文件更宽权限不会在启动时拒绝/收紧，Windows 上 chmod 权限语义也不等同于 ACL。本次未在真实 Windows ACL 上验证拒绝。
- `publicConfig` 不暴露 token/headers/env（已验证），日志路径未发现直接打印 token；风险集中于 query token 和平台 ACL。

**建议**

- 兼容路由直接禁止 query token，只允许 Authorization 或自定义头；确需兼容时至少设置一次性短时交换机制并记录使用事件。
- 启动时检查 token 文件权限/所有者，不符合策略时拒绝启动或原子重写；Windows 使用 ACL 校验/加固。
- logger 对请求 URL、错误 message 做结构化脱敏测试，覆盖 `?token=`。

**回归测试**

- `?token=secret` 必须 400/401 且日志不含 secret。
- POSIX 已有 0644 token 文件被拒绝或收紧；Windows ACL 用例标为 `[T]` 并实际执行。
- 脱敏测试覆盖嵌套值、URL query、异常堆栈。

### M-05 Medium：Plan 自动推进遇到缺失子任务只阻塞步骤，可能留下永久 active run

**位置**

- `src/plans/service.mjs:669-686`：`_advanceTransaction` 在 catch 中把步骤标为 blocked；未看到对 run 的 `_blockRun` 调用（与常规失败步骤不同）

**证据/影响**

- 当 dispatched step 的 `taskId` 指向不存在的 task，或提交/查询任务时抛异常，代码会更新步骤 blocked，但 run 仍处于 active；自动推进/人工查询可能看到 run 永远不结束。
- 该路径可能是并发生成/删除等异常场景，影响运维 liveness 与清理逻辑；具体可达性未构造端到端反例，标记为 `[I]`。

**建议**

- catch 中同时将 run 置为 blocked/failed，并写入结构化原因/审计事件；若有意允许重试，必须提供可恢复的 retry 状态和超时策略。
- 对 step 到 task 的外键/缺失状态做前置校验与一致性巡检。

**回归测试**

- 人为删除或使子 task 查询失败，断言 run 进入 blocked 并可查询原因。
- 修复后 plan 可重新推进而不留下 active orphan。

### M-06 Medium：测试与文档证据漂移，当前结果不能支撑“全部通过”宣称

**证据**

- `README.md:91`、`docs/THESIS.md:346`、`docs/REQUIREMENTS.md:78`、`docs/ENGINEERING_LOG.md:51,76`：仍写 Node 32/32 通过、桌面 7/7 通过。
- `docs/parity/FEATURE_PARITY_MATRIX.md:36-37,48` 等仍含旧的 PARTIAL/NOT_STARTED 与旧测试行号，而当前树已出现 `scripts/install`、`scripts/upgrade`、`scripts/mcp`、`plugins` 等并行新文件。
- 本次实测当前 Node 套件为 101/112 通过、11 失败；见 H-06。
- `package.json:31-32` 的 `dependencies`/`devDependencies` 为空；两个 `.csproj` 未发现 `PackageReference`。因此“Node 零第三方依赖、NuGet 无外部包”的声明在静态清单层成立（`[V]`）；这不等价于桌面构建/运行已在本环境验证。
- `docs/reports/npm-test.txt` 仍保留 32 项通过的历史记录；它可作为历史证据，但不是当前快照的测试结果。

**建议**

- CI/测试报告按 HEAD/工作树快照生成带时间、命令、Node 版本、退出码和失败清单的产物；README 只引用“当前快照最近一次”报告。
- 明确区分历史报告、未运行项（桌面 dotnet、真实 native session）和已验证项；不要用旧 `32/32` 作为当前发布门禁。

---

## 6. 未验证与范围外/环境依赖

- 未运行 `dotnet run` 桌面协议测试，也未验证 Windows ACL、Windows service 安装、真实 WorkBuddy/Codex/DSH 原生会话和实际取消行为。
- 未运行真正外部浏览器 DNS-rebinding 攻击；只验证了服务端对 Host/Origin 的接受和 Cookie 下发。浏览器链按代码路径推为 `[I]`。
- 未完整运行调度链路中旧证据被 `confirmStop` 接受的端到端测试；适配器层已用探针复现，校验/调度路径由静态代码确认，整体影响为 `[I]`。
- 未审计旧仓库（按要求不读改旧仓库）；未验证外部 MCP 客户端、真实 token ACL 或生产负载行为。
- `src/compat` 目前均未挂入运行时；其严重问题需在启用前修复。

## 7. 已验证的正面控制（避免只列问题）

- `src/executors/process.mjs:151-158` 使用 `spawn(..., { shell:false })`（普通可执行文件）；check 超时路径调用 `killTree`，Windows 使用 taskkill 进程树，POSIX 使用负 pid 信号组。
- `src/core/workspace.mjs:13-109` 拒绝绝对路径、`..`、NUL/冒号等穿越形式，并对 symlink 做 realpath 边界检查；相关测试通过。
- `src/core/task-service.mjs:305-355` 使用 SQLite transaction + CAS 更新与 operation 哈希幂等；accept 会在同一事务内重新读取最新 review/check/stop 证据并核对 input digest。
- unknowns 保持容量：`scheduler` 的 `unknown outcomes retain scheduler capacity until a terminal stop decision` 测试通过；queued cancel 使用 `not_dispatched`，shutdown 转入 unknown。
- HTTP 使用安全比较（safeEqual）校验 token；Cookie 为 HttpOnly + SameSite=Strict（缺 Secure 仅是 loopback HTTP 的权衡）；请求体有上限，静态响应带安全头（已读代码路径）。
- `package.json` 无第三方 JS 依赖，桌面 `.csproj` 未使用 NuGet 外部包；该静态供应链面目前干净。

## 8. 复现命令

```text
# 测试（只读运行；会使用系统临时目录）
node --disable-warning=ExperimentalWarning --test --test-concurrency=1 test/*.test.mjs

# 仓库快照
git status --short
git branch --show-current
git rev-parse --short HEAD
```

本次 Node 测试原始结果可复查到 `docs/reports/` 历史报告，但当前结果必须以上述命令重跑为准；本次结果为 101/112 通过、11 失败、退出码 1。

## 9. 发布前必须闭环的动作

1. 修复 C-01（证据绑定、删除实例回退）与 C-02（固定 Host/Origin、会话签发边界），并以新增安全回归测试证明。
2. 统一停止语义：deadline、`waiting_input`、unknown、confirm-stop 都只能在绑定当前任务证据下释放容量（H-01/H-02）。
3. 把独立 review 的独立性与认证主体绑定，关闭共享 token 自审路径（H-03）。
4. 将执行边界落到 OS/容器隔离，补全 scope 快照盲区、artifact 上限与 fd-safe hash（H-04/H-05）。
5. 修复当前 11 个测试失败，尤其 `config-store` 语法错误和 SQLite 恢复丢数据（H-06），更新所有与当前快照不符的通过声明（M-06）。
6. 补齐乐观锁强制校验、HTTP 限流/SSE 上限、Windows cmd quoting 与兼容 query token 策略（M-01/M-02/M-03/M-04）。
7. 对真实桌面构建/协议测试、真实 native 取消和 Windows ACL 做独立环境验证，未运行项继续标为 `[T]`。
