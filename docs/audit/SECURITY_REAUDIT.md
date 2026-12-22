# 独立安全复核报告

- 复核对象：`E:\javaproject\workbuddy-executor-next`，分支 `feature/full-functional-parity`，HEAD `3d92a57`。
- 工作区状态：修复内容仍在未提交工作区（`git status --short` 显示大量 `M`/`??`），本报告仅新增 `docs/audit/SECURITY_REAUDIT.md`，未修改源码或测试，未提交、未推送。
- 复核时间：2026-12-22。
- 环境：Windows，Node `v24.19.0`，npm `11.17.0`。
- 依据：`docs/audit/INDEPENDENT_SECURITY_AUDIT.md`、当前源码、当前测试、本次实际执行的探针与测试。

## 结论

**NO-GO。**

C-01 仍存在可复现的停止证据绑定绕过；C-02 在 `server.host=0.0.0.0` 的非默认绑定下仍可绕过 Host 校验并获得会话；H-04、H-05 仍有关键边界缺口。H-01、H-02 已修复，H-03 的远程入口已收紧但本地 CLI 仍可自证独立，M-01～M-05 仍开放，M-06 仅部分收敛。

| 编号 | 状态 | 严重级别残余 | 结论 |
|---|---|---|---|
| C-01 | 部分修复 | Critical | `not_running`/`not_dispatched` 未绑定 task/attempt，可伪造完成 |
| C-02 | 默认配置修复；非 loopback 绑定可绕过 | Critical（条件） | Host 白名单不校验 socket 对端地址 |
| H-01 | 已修复 | — | 过期/取消无证据时保留容量，不再伪造成功 |
| H-02 | 已修复 | — | `waiting_input` 取消保留槽位并通知 cancel handler |
| H-03 | 部分修复 | Medium | HTTP/MCP 已拒绝未验证独立；CLI `--independent` 可自证 |
| H-04 | 部分修复 | High | 大文件已 fail-closed；排除目录仍可绕过，且无 OS 隔离 |
| H-05 | 部分修复 | High | 单文件上限已加；无总字节上限，Windows 无 `O_NOFOLLOW` |
| M-01 | 未修复 | Medium | `expectedRevision`/`expectedAttemptId` 可省略 |
| M-02 | 未修复 | Medium | 无请求速率限制，SSE 连接无上限 |
| M-03 | 未修复 | Medium | Windows `.cmd/.bat` 参数引用不完整 |
| M-04 | 未修复 | Medium | 兼容路由仍接受 query token，且已挂载 |
| M-05 | 未修复 | Medium | plan advance 内层异常只 block step，不 block run |
| M-06 | 部分修复 | Low | README 已更新，THESIS/ENGINEERING_LOG 仍写 32/32 |

**仍开放的 Critical/High：C-01（Critical）、C-02（条件 Critical）、H-04（High）、H-05（High）。**

## 实际执行的验证命令与结果

### 1. 完整测试

```text
npm test
```

结果：`tests 155, pass 154, fail 0, skipped 1, duration_ms 122851.2615`，退出码 `0`。唯一跳过项为 V15 真实第二台 Windows 物理机证据（未提供 `WBX_SECOND_MACHINE_EVIDENCE`）。本次未运行 `npm run test:desktop`/`dotnet`，桌面 7/7 仅来自仓库报告，不能视为本次已复核。

### 2. C-01：未绑定 `not_running` 证据被接受

命令（内联 Node，临时环境）：

```js
import { createTestEnv, contractFor } from './test/helpers.mjs';
const cleanups = [];
const { runtime, workspace } = createTestEnv({ after(fn) { cleanups.push(fn); } });
await runtime.scheduler.stop({ drain: false });
const task = runtime.service.createTask(contractFor(workspace, { scope: ['out.txt'] }), { operationId: 'c01-probe' });
const claim = runtime.service.claimNextTask('c01-worker', 30);
const view = await runtime.service.submitAttemptResult(task.id, claim.attempt.id, {
  status: 'completed',
  result: { ok: true },
  stopEvidence: { confirmed: true, source: 'not_running', at: new Date().toISOString(), note: 'unbound evidence from another task' }
});
console.log(JSON.stringify({ state: view.state, attemptState: view.currentAttempt.state, stopConfirmed: view.stopConfirmed }));
for (const fn of cleanups) await fn();
```

实际输出：

```json
{"state":"needs_review","attemptState":"completed","stopConfirmed":true}
```

证据：`src/core/checks.mjs:228-240` 的 `requireIdentity` 分支只对 `process_exit/native_idle/dsh_terminal_event/remote_terminal/local_terminal` 强制 `taskId`/`attemptId`；`not_running` 与 `not_dispatched` 不在 `boundSources` 中。`src/core/task-service.mjs:591-595` 对提交结果调用 `_validateStopEvidence`，默认 `requireIdentity=true`（`:308`），但上述两个 source 仍只校验 `confirmed` 和时间。`src/core/task-service.mjs:1072-1084` 的 `confirmStop` 使用同一验证器。

### 3. C-02：非 loopback 绑定下的 Host 绕过

命令（内联 Node，临时环境；设置 `server.host='0.0.0.0'`，从本机 LAN 地址连接但发送 `Host: 127.0.0.1:<port>`）：

核心代码（省略 `http.request` 包装；`get` 以 LAN 地址连接、显式设置 Host 头）：

```js
runtime.config.server.host = '0.0.0.0';
const app = createHttpApp(runtime);
const root = await get('/', { Host: `127.0.0.1:${port}` });
const cookie = root.headers['set-cookie'][0].split(';')[0];
const api = await get('/workbench/v1/config', { Host: `127.0.0.1:${port}`, Cookie: cookie });
```

实际输出：

```json
{"lan":"172.19.0.1","rootStatus":200,"setCookie":true,"apiStatus":200,"apiBody":"{\"config\":{\"version\":1,\"server\":{\"host\":\"0.0.0.0\"..."}
```

证据：`src/gateway/http-server.mjs:282-305` 的 `isAllowedHost` 在 `configured === '0.0.0.0' || configured === '::'` 时接受 loopback Host（`:296`），且无条件接受 loopback Host（`:297`）；未检查 `req.socket.remoteAddress`。`src/gateway/http-server.mjs:351` 的会话 Cookie 仍由该请求签发。默认 `127.0.0.1` 绑定下任意 Host 已被拒绝（`test/http.test.mjs:92-124` 通过），但非 loopback 绑定是配置允许的路径（`src/gateway/http-server.mjs:296` 明确处理）。

### 4. H-04：排除目录绕过与超大文件 fail-closed

排除目录探针：在临时工作区创建 `.git/hooks/post-checkout`、`node_modules/pkg/index.js`、`normal.txt`，调用 `WorkspaceGuard.snapshot(root, ['**'])`。实际输出：

```json
{"files":["normal.txt"],"skipped":[]}
```

证据：`src/core/workspace.mjs:35` 默认 `exclude = ['.git','node_modules','dist','coverage']`；`:191` 在遍历时直接 `continue`。`src/core/scheduler.mjs:184` 与 `:241-245` 只对快照 diff 做 scope 检查，因此排除目录内的修改不会进入 diff，也不会有 `skipped` 记录。

超大文件探针：创建 9 MiB 文件（默认上限 8 MiB），`snapshot(root, ['**'])` 实际抛出：

```text
WbxError: File big.bin exceeds hash limit (9437184 bytes)
code: WORKSPACE_FILE_UNVERIFIABLE, status: 409
```

证据：`src/core/workspace.mjs:141-142` 在读取前拒绝，`:238` 在遍历中调用 `readFileBounded`。因此原 H-04 的“大文件静默漏报”子项已收敛为 fail-closed，但排除目录与“无 OS 隔离、工作区外写入不可见”仍存在。

### 5. H-05：单文件上限存在，总上限与 Windows TOCTOU 仍存在

`node -e "const fs=require('node:fs'); console.log(JSON.stringify({platform:process.platform, O_NOFOLLOW: fs.constants.O_NOFOLLOW ?? null}))"` 实际输出：

```json
{"platform":"win32","O_NOFOLLOW":null}
```

证据：`src/core/task-service.mjs:793-815` 对每个 artifact 调用 `readFileBounded` 并传入 `maxBytes`，但 `:796` 只 `slice(0, 100)`，没有总字节上限，超过 100 个的 artifact 被静默忽略。`src/core/workspace.mjs:138-177` 先 `lstat`，再以 `O_RDONLY | (O_NOFOLLOW ?? 0)` 打开；Windows 上 `O_NOFOLLOW` 为 `undefined`，`?? 0` 退化为普通打开，`lstat` 与 `open` 之间仍存在符号链接替换窗口。读取后 `fstat` 能发现大小/mtime 变化，但不能阻止已跟随链接读取目标内容。

### 6. 其他验证

- `test/http.test.mjs:92-124`：Host 头 `attacker.example:<port>` 对 `/` 与 `/v1/health` 均返回 403、无 Set-Cookie；`test/http.test.mjs:65-70`：恶意 Origin 返回 403。随 `npm test` 通过。
- `test/reliability-hardening.test.mjs:407`：无绑定停止证据的 deadline 保持 pending expiry 并保留容量；`:103`：`waiting_stop` 取消只记录请求并通知一次；`:500`：超大 artifact 在无界读取前被拒绝。随 `npm test` 通过。
- H-03 CLI 自证：`src/cli.mjs:457` 读取 `--independent`，`:468` 直接传 `reviewerIndependentVerified: independent`；这是静态代码确认，本次未单独执行 CLI 验收命令。

## 逐条复核

### C-01 Critical：停止证据绑定仍可绕过

已修复部分：

- 适配器层旧的 `lastCancelEvidence` 回退已删除；`src/executors/native-common.mjs:853-867` 只使用 `entry.cancelEvidence`，`:884-898` 无证据时返回 `confirmed:false`，`:926-945` 对 cancel endpoint 响应校验 `request_id` 并写入 `entry.cancelEvidence`。
- 对 `process_exit`、`native_idle`、`dsh_terminal_event`、`remote_terminal`、`local_terminal`，`src/core/checks.mjs:228-240` 强制 `taskId`/`attemptId`；`dsh_terminal_event` 还强制 `sessionId`。
- `src/core/task-service.mjs:620-687` 对 completed 结果要求 `stopValidation.ok`，否则进入 `waiting_stop`；`:717-760` 对 failed/cancelled 同样要求停止证据。

仍开放：

- `not_running` 与 `not_dispatched` 不在 `boundSources` 中，`requireIdentity` 对它们不检查 `taskId`/`attemptId`。`src/core/checks.mjs:225-227` 只在证据字段“存在且不匹配”时拒绝；字段缺失时通过。上述探针用 `source:'not_running'`、无 `taskId`/`attemptId` 即让任务进入 `needs_review`、attempt 进入 `completed`。
- `process_exit` 等绑定 source 只校验调用方提供的 `taskId`/`attemptId` 字符串，没有验证实际进程身份（如 pid/启动时间/执行器句柄）。能够提交 attempt 结果的执行器知道这些 ID，可伪造“已停止”。这不是本次新增，但说明“绑定”仍弱于“可验证的停止事实”。
- 影响：任务可在原执行仍运行时被标记为已完成并进入验收，破坏并发槽位与“先停止后完成”的约束；若后续接受，可能把仍在写文件的执行结果当成稳定证据。

建议：把 `not_running`/`not_dispatched` 从可接受 source 中移除，或仅在 queued/未派发路径由服务端生成并绑定；对所有 source 强制 `taskId`/`attemptId`；对 `process_exit` 增加 pid/进程启动标识或执行器侧不可伪造的 stop token。

### C-02 Critical（条件）：Host/Origin 会话绕过

已修复部分：

- `src/gateway/http-server.mjs:48` 对所有请求执行 `isAllowedHost`；`:282-305` 拒绝任意 `attacker.example` Host；`:65-70` 的测试覆盖恶意 Origin。
- 默认 `127.0.0.1` 绑定下，GET `/` 不再向任意 Host 签发会话。

仍开放：

- `:296-297` 在 `0.0.0.0`/`::` 或任意 loopback Host 下直接放行，不校验连接对端地址。服务允许配置 `server.host='0.0.0.0'`，此时远程客户端可发送 `Host: 127.0.0.1:<port>` 获得会话，再用 Cookie 访问 `/workbench/v1/config` 等 API。
- 影响：非 loopback 绑定场景下，未认证远程客户端可获得完整会话；这是默认配置之外的部署路径，但代码显式支持该配置，不能视为“仅误配置”。

建议：若监听非 loopback 地址，拒绝 loopback Host 或要求显式 `allowedHosts`；把会话绑定到 `req.socket.remoteAddress` 的 loopback 判断；或对非 loopback 绑定强制 Bearer token 才能创建会话。

### H-01 High：deadline 伪造成功已修复

证据：`src/core/task-service.mjs:1278-1389` 的 `expireTask` 在 `running/waiting_input` 且无有效停止证据时调用 `holdExpiry(row, { moveToWaitingStop: true })`，写入 `pending_status='expired'` 并转 `waiting_stop`，不释放容量；`waiting_stop/unknown/needs_review` 也只持久化 pending expiry。`src/core/scheduler.mjs:273-283` 只把 `result.stopEvidence.confirmed` 的 evidence 传入。测试 `test/reliability-hardening.test.mjs:407` 通过。

状态：**已修复**。

### H-02 High：取消 `waiting_input` 不通知、不保留槽位已修复

证据：`src/core/task-service.mjs:1050-1058` 把 `running` 与 `waiting_input` 都转入 `waiting_stop` 并保留槽位；`:1061-1068` 对 `waiting_stop`/`unknown` 通知 `cancelHandler`；`:1034-1048` 的 `unknown` 只记录取消意图，不伪造 stop。测试 `test/reliability-hardening.test.mjs:103` 通过。

状态：**已修复**。

### H-03 High→Medium：独立人工复核入口已收紧，但 CLI 仍可自证

已修复部分：

- `src/core/task-service.mjs:897-907` 默认 `independent=false`；`independent===true` 且 `reviewerIndependentVerified!==true` 时抛出 `REVIEW_NOT_INDEPENDENT`。
- `src/core/task-service.mjs:943` 验收要求 review 的 `independent` 为真；`:944` 要求 `verdict==='passed'`。
- HTTP `src/gateway/http-server.mjs:252-262` 不把请求体的 `reviewerIndependentVerified` 传入；MCP `src/gateway/mcp.mjs:343-351` 同样只传 `independent`，不传 verified。远程调用方不能直接伪造独立标记。

仍开放：

- `src/cli.mjs:441-470` 的 `taskManualReview` 接受 `--independent`，并在 `:468` 直接把 `reviewerIndependentVerified` 设为同一个布尔值。本地 CLI 调用方可用 `--independent` 创建“已验证独立”的 review，随后 `acceptTask` 通过。`reviewer` 也只是 `:466` 的字符串，未做身份隔离验证。
- 影响：拥有本地 CLI 权限的操作者可以绕过“独立 reviewer”语义，把同一操作者的复核标成独立。远程 HTTP/MCP 已关闭，因此残余风险降为 Medium；但在多操作者共用本机账号/脚本的部署中仍是真实的门禁绕过。

建议：删除 CLI 的 `--independent` 自证入口，或仅允许由 `src/core/reviewer.mjs`/`semantic-review-service.mjs` 等受信任 reviewer 管线写入 `reviewerIndependentVerified`；CLI 只能提交 `independent:false` 的人工意见。

### H-04 High：scope 快照仍不是执行边界

已修复部分：

- 大于 `maxFileBytes` 的文件不再静默跳过；`src/core/workspace.mjs:141-142`、`:238` 在快照时 fail-closed（本次 9 MiB 探针抛出 `WORKSPACE_FILE_UNVERIFIABLE`）。
- `readFileBounded` 使用 fd `fstat` 和读后大小/mtime 校验（`:155-172`）。

仍开放：

- 默认排除 `.git`、`node_modules`、`dist`、`coverage`（`src/core/workspace.mjs:35`），遍历时直接跳过（`:191`）。即使 scope 为 `**`，这些目录的修改也不会进入快照 diff（本次探针输出仅 `normal.txt`，`skipped:[]`）。可持久化写 `.git/hooks/*`、`node_modules/*` 等而不被 scope 检查发现。
- 执行器仍以 gateway 进程用户身份运行，没有 OS 用户/容器/只读挂载/Job Object 隔离；`src/core/scheduler.mjs:184` 与 `:241-245` 只做事后工作区快照，工作区外写入不可见。`src/executors/process.mjs` 的 `spawn` 也没有系统级沙箱。
- 影响：任务通过 scope 检查不等于“只在声明范围发生修改”；不可信模型/worker 可写工作区外路径、持久化钩子或依赖目录。

建议：对排除目录在 scope 显式包含时仍纳入快照，或任务声明 `**` 时直接失败；引入独立 OS 用户/容器/只读挂载；工作区外写入必须由 OS 拒绝，而不是依赖事后 diff。

### H-05 High：artifact 单文件上限已加，总上限与 TOCTOU 仍开放

已修复部分：

- `src/core/task-service.mjs:793-815` 对每个 artifact 使用 `readFileBounded` 和 `maxFileBytes`；`src/core/workspace.mjs:138-177` 使用 fd `fstat`、读后大小/mtime 检查，并在 POSIX 上使用 `O_NOFOLLOW`。
- 测试 `test/reliability-hardening.test.mjs:500` 覆盖超大单文件拒绝。

仍开放：

- 没有总字节上限；最多 100 个 artifact（`:796`）每个可达 `maxFileBytes`（默认 8 MiB），合计约 800 MiB，仍可造成内存/事件体压力。
- 超过 100 个 artifact 被 `slice(0, 100)` 静默丢弃，没有拒绝事件或错误；调用方无法知道有 artifact 未记录。
- Windows 上 `O_NOFOLLOW` 不存在（本次输出 `null`），`src/core/workspace.mjs:144` 退化为普通 `open`；`lstat`（`:138` 之前）与 `open` 之间可被替换为符号链接，`fstat` 只能看到目标文件，无法证明路径未变。
- 影响：多文件/大文件组合仍可放大资源消耗；Windows 上的竞争窗口可让 artifact 读取偏离校验路径。

建议：增加总字节/总数量硬上限并对超限 fail-closed；超过 100 个时显式拒绝而非静默丢弃；Windows 上用 `CreateFile` + `FILE_FLAG_OPEN_REPARSE_POINT` 或打开后校验最终路径/文件 ID，或拒绝符号链接/重解析点。

### M-01 Medium：并发前置条件可省略

`src/core/task-service.mjs:287-305` 的 `_assertRevision` 在 `expectedRevision === undefined || null` 时直接返回；`_assertAttempt` 在 `!expectedAttemptId` 时直接返回。HTTP `src/gateway/http-server.mjs:255-269` 透传可选字段，因此调用方可省略 `expectedRevision`/`expectedAttemptId`，失去乐观并发与 stale-attempt 保护。状态：**未修复**。

### M-02 Medium：无速率限制与 SSE 连接上限

`src/gateway/http-server.mjs:352-355` 仅在 session 数量超过 1000 时清理过期项；`:358-389` 的 `streamEvents` 没有并发连接上限；HTTP 路由没有请求速率限制。状态：**未修复**。

### M-03 Medium：Windows `.cmd/.bat` 参数引用不完整

`src/core/checks.mjs:148-164` 仍用 `cmd.exe /d /s /c` 执行 `.cmd/.bat`，`quoteCmdArg` 只对空白和 `"&|<>^()%!` 做包裹并把 `"` 替换为 `\"`；未处理 `%VAR%` 展开、`!` 延迟展开、`^` 转义等 cmd 语义。状态：**未修复**。

### M-04 Medium：兼容路由仍接受 query token

`src/compat/router.mjs:129-139` 的 `authorized` 仍接受 `?token=`（`:138`），且 `src/gateway/http-server.mjs:10,26` 已挂载 `createCompatRouter`。query token 可进入访问日志、浏览器历史、Referer。状态：**未修复**。

### M-05 Medium：plan advance 内层异常不 block run

`src/plans/service.mjs:669-687` 在读取子任务状态失败时只把该 step 置 `blocked`（`:684`），run 仍为 `active`；`:702` 只在 run 已 `blocked` 时提前返回；`:801-817` 的外层 catch 虽会 `_blockRun`，但内层已吞掉异常，继续走后续 dispatch 逻辑。状态：**未修复**。

### M-06 Medium→Low：文档漂移部分收敛

当前 `README.md:98` 已写 155 项中 154 通过、1 跳过；`docs/REQUIREMENTS.md:85-86` 也已更新。但 `docs/THESIS.md:346` 仍写 `Node 测试：32/32 通过`，`docs/ENGINEERING_LOG.md:76` 仍写 `npm test：32/32 通过`。状态：**部分修复**。建议统一从 `docs/reports/npm-test-full.txt` 生成文档数字，并标注历史记录。

## 未验证与限制

- 未运行 `npm run test:desktop`/`dotnet build`；桌面 7/7 仅引用仓库报告，未在本次复核中重新执行。
- 未运行真实 Codex/WorkBuddy/DSH 宿主、真实第二台 Windows 物理机（V15 跳过）、外部语义审查服务。
- H-05 的 Windows 符号链接竞态为静态分析 + `O_NOFOLLOW=null` 验证，未构造实际竞争利用。
- H-03 的 CLI 自证为静态代码确认，未单独执行 CLI 验收流程。
- 未对 `0.0.0.0` 绑定下的所有路由做完整未认证扫描；已用 `/` 会话签发 + `/workbench/v1/config` 读取验证核心影响。

## 最终判断

- **是否存在仍开放的 Critical/High：是。**
  - C-01：Critical，未绑定 `not_running`/`not_dispatched` 证据可让运行中任务进入完成/验收。
  - C-02：Critical（条件），`server.host=0.0.0.0` 时 loopback Host 可远程伪造并获得会话。
  - H-04：High，排除目录与无 OS 隔离仍使 scope 快照不是执行边界。
  - H-05：High，无总字节上限、100 个静默截断、Windows 无 `O_NOFOLLOW`。
- H-03 残余为 Medium（本地 CLI 自证），H-01/H-02 已修复，H-06 测试失败已收敛，M-01～M-05 未修复，M-06 部分修复。
- 建议在修复 C-01、C-02 非 loopback 路径、H-04、H-05 后重新复核，再考虑 GO。
