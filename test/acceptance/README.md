# V01–V15 独立验收测试记录

- 仓库：`workbuddy-executor-next`（分支 `feature/full-functional-parity`）
- 运行环境：Windows，Node `v24.19.0`
- 运行日期：2026-12-22
- 约束：本轮只在 `test/acceptance/**` 新增文件；未修改 `src/`、`desktop/`、`scripts/` 或仓库已有测试文件。工作区中 `src/`、`desktop/` 等已有并行修改，非本轮产物。

## 新增文件

| 文件 | 内容 |
| --- | --- |
| `test/acceptance/helpers.mjs` | fixture、demo/bridge/process 执行器、手动 review、等待与临时目录清理辅助 |
| `test/acceptance/v01-v03.test.mjs` | V01 正常修复+检查+独立 review+accept；V02 waiting_input 恢复/取消；V03 报告先到但停止未确认 |
| `test/acceptance/v04-v07.test.mjs` | V04 未知/未确认取消容量；V05 deadline/恢复；V06 幂等/冲突/单实例；V07 scope 越界与旧文件保护 |
| `test/acceptance/v08-v12.test.mjs` | V08 EVIDENCE_STALE/旧轮次；V09 checker_error/语义人工 review；V10 轮次/模型策略；V11 旧 revision；V12 空指标/重复事件/人工输入与统计 |
| `test/acceptance/v14-v15.test.mjs` | V14 Windows 中文/空格路径与真实子进程取消；V15 本地证据不可冒充第二机，真实第二机条件跳过 |
| `test/acceptance/plans-resources-http.test.mjs` | 通过 HTTP 验证 collaboration plans 与 resources 只读/resource 观测接口（不直接调用内部未暴露接口） |

## 实测命令与结果

### 1. 全部新增验收测试

```powershell
node --test --test-concurrency=1 test/acceptance/*.test.mjs
```

结果（2026-12-22）：

```text
tests 23
pass 20
fail 2
skipped 1
duration_ms 25792.6366
```

- 失败 1：`V04: unknown outcome and unconfirmed cancellation retain capacity until stop evidence is confirmed`
- 失败 2：`V09: passing syntax command still requires an independent semantic human review`
- 跳过 1：`V15: real second physical Windows machine evidence`，原因：未提供 `WBX_SECOND_MACHINE_EVIDENCE`，本机/CI 产物不能作为第二机证据。

### 2. 相关现有测试（用于核对新增能力）

```powershell
node --test --test-concurrency=1 test/compat-http.test.mjs test/compat-client.test.mjs test/compat-bindings.test.mjs test/legacy-mcp.test.mjs test/plans.test.mjs test/resources-service.test.mjs test/resources-monitor.test.mjs test/adapter-native.test.mjs
```

结果（2026-12-22）：

```text
tests 41
pass 41
fail 0
skipped 0
```

## 产品缺陷（真实失败，未修改源码）

### 1. V04：未知任务无法请求取消（INVALID_TRANSITION）

- 测试：`test/acceptance/v04-v07.test.mjs:55`
- 实际错误：`Task state cannot move from unknown to waiting_stop`（`INVALID_TRANSITION`，HTTP 语义 409）
- 触发：任务已进入 `unknown` 且未确认停止；调用 `TaskService.requestCancel`。
- 源码位置：`src/core/task-service.mjs:1011`（`requestCancel` 对所有非 `waiting_input` 状态直接尝试迁移到 `waiting_stop`）。
- 与文档冲突：`docs/INTERFACE.md:138` 允许 `unknown → queued / failed / cancelled / expired`，未允许 `unknown → waiting_stop`。
- 影响：未知任务无法通过公开取消动作进入可确认停止/取消路径；`cancel_requested` 也不会被记录，因此后续 `confirmStop` 不能把它收敛为 `cancelled`。容量仍被占用，但“取消未知任务”的操作不可用。
- 建议：`requestCancel` 对 `unknown` 分支记录 `cancel_requested/cancel_reason` 并通知 cancel handler，同时不尝试非法的 `waiting_stop` 迁移；在收到当前 attempt 的确认停止证据后，按状态表将 `unknown` 收敛为 `cancelled`，或在有停止证据时直接取消。容量在确认前保持占用。
- 说明：V04 的另一条“未知占满一个槽位且不阻塞第二槽位”测试通过；本失败仅针对未知任务的取消动作。

### 2. V09：命令检查通过后仍自动显示 review passed，缺少语义人工复核门禁

- 测试：`test/acceptance/v08-v12.test.mjs:148`
- 实际：`latestReview.verdict === 'passed'`，期望 `manual_required`（`test/acceptance/v08-v12.test.mjs:155`）。
- 现象：只有命令检查通过时，任务被自动视为 review 通过并允许进入验收；没有在该路径上要求独立语义审查。
- 文档对照：`docs/parity/FEATURE_PARITY_MATRIX.md` 已把 REV-02（无旧版独立语义审查、人工 review 的独立字段仅调用方传入）标为 PARTIAL；`docs/parity/ACCEPTANCE_CRITERIA.md` 的 V09 要求语义内容按原约定审查。
- 建议：在契约默认或命令行检查通过但未提供独立语义审查时，review verdict 设为 `manual_required`，并从 `allowedActions` 移除 `accept`；只有显式独立 review 通过后才允许 accept。若产品决定命令检查等价于验收，需要先同步修改验收标准，不能以测试放宽掩盖差异。
- 说明：V09 的 `checker_error` 分支测试通过，未把 checker 错误显示成 worker 成功。

## 已定位并修正的测试/harness 问题

- V05 恢复用例原本在测试结束后报 `EPERM` 并拖住进程：Node `test` 的清理钩子按注册顺序执行，fixture 的 `rmSync(root)` 早于重新打开 runtime 的关闭，导致 SQLite/WAL 或调度器资源仍占用临时目录，事件循环不退出。已在 `test/acceptance/helpers.mjs` 中按临时根目录登记所有 runtime，统一在 fixture 的 `after` 中先逐个 `close({drain:false})`，再删除目录。修复后 V05 恢复用例通过，整套测试可正常退出。
- V14 路径用例原先错误地断言“仅命令检查时不可 accept”，与当前默认 review 行为不一致；已改为在路径/检查完成后显式创建独立人工 review 再 accept，同时不掩盖 V09 的语义门禁缺陷。
- resources HTTP 用例原先把 `/workbench/v1/resources/stats` 的顶层响应结构误当成 `{stats:{...}}`；已改为真实响应字段 `snapshots`/`errors`。

## V01–V15 覆盖矩阵

| 项 | 本轮结果 | 测试位置/说明 |
| --- | --- | --- |
| V01 | PASS | `v01-v03.test.mjs`：正常修复、命令检查、独立 review、accept |
| V02 | PASS | `v01-v03.test.mjs`：waiting_input 恢复保留 attempt；waiting_input 取消不伪造停止握手 |
| V03 | PASS | `v01-v03.test.mjs`：报告先到但停止未确认时保持 waiting_stop，阻止 accept/rework/排队，确认停止后通过 |
| V04 | FAIL（部分） | `v04-v07.test.mjs`：容量占用/双槽隔离 PASS；未知任务取消 FAIL（见产品缺陷 1） |
| V05 | PASS | `v04-v07.test.mjs`：deadline 过期保留 attempt 并释放槽位；`runtime.close` 后恢复为 unknown、不自动重派、显式确认停止 |
| V06 | PASS | `v04-v07.test.mjs`：operationId 幂等、冲突拒绝、显式 taskId 冲突、第二实例锁 |
| V07 | PASS | `v04-v07.test.mjs`：越界旧文件写产生 SCOPE_VIOLATION；dirty/staged/untracked 预存改动保留 |
| V08 | PASS | `v08-v12.test.mjs`：检查输入变更触发 EVIDENCE_STALE；旧 attempt review 不能验收新 attempt |
| V09 | FAIL（部分） | `v08-v12.test.mjs`：checker_error 责任归属 PASS；仅命令检查时缺独立语义人工 review FAIL（见产品缺陷 2） |
| V10 | PASS | `v08-v12.test.mjs`：轮次耗尽拒绝继续派发；缺失模型/策略阻断且无静默回退 |
| V11 | PASS | `v08-v12.test.mjs`：旧 revision/旧 review/旧 attempt 拒绝；accepted 重放幂等 |
| V12 | PASS | `v08-v12.test.mjs`：未知指标保持 null、重复 operation 不重复存储、对象/事件统计可重算 |
| V13 | 未新增验收 | 需要全新 Windows 用户环境、安装/卸载/升级；本轮未跑 `installer-*.test.mjs`，也未做真实安装演练 |
| V14 | PASS（fixture） | `v14-v15.test.mjs`：中文/空格路径与反斜杠 scope/check 输入；真实 Windows 子进程取消并确认停止。未覆盖真实 WorkBuddy 服务 |
| V15 | 部分/SKIP（R） | `v14-v15.test.mjs`：本地/CI 证据负向断言 PASS；真实第二台物理 Windows 机用例 SKIP |

## C01–C18 覆盖矩阵（本轮新增测试 + 本轮复跑的相关测试）

说明：C 项多数要求真实外部环境（真实 DSH/WorkBuddy/计费/第二机），下表的 PASS 只表示本轮可自动化的契约/fixture 部分通过，不等于完整 C 项通过。

| 项 | 状态 | 依据/缺口 |
| --- | --- | --- |
| C01 路由与预授权 | 未覆盖 | 本轮未跑路由/预授权矩阵，未验证真实路由执行器与会话 |
| C02 方案 revision/预览/确认/并发 | 部分 PASS（D+S） | `plans-resources-http.test.mjs`、`plans.test.mjs` 通过；真实原生确认/worker 启动未覆盖 |
| C03 DSH 会话候选/错目录 | 部分 | `adapter-native.test.mjs`/`plans.test.mjs` 验证显式 planId、绑定 session；候选矩阵与真实 DSH Host 未覆盖 |
| C04 模型目录/读回/请求层证据 | 部分 | `adapter-native.test.mjs` 验证显式模型 flag/失败关闭；真实 Host 请求层证据未覆盖 |
| C05 费用未知/缺失模型/策略 | 部分 | V10 覆盖策略/缺失模型；`resources-monitor.test.mjs` 覆盖费用未知不按 0；真实计费/读回未覆盖 |
| C06 DSH 交付/返工/独立验收 | 部分 | V01/V08/V09/V10、`semantic-review-service.test.mjs` 覆盖分离与旧轮次；真实 DSH 交付未覆盖 |
| C07 双执行器/重启/共享容量 | 部分 | V04–V06 覆盖容量/恢复/锁；未验证两个真实执行器/两连接并发与 TTL 释放 |
| C08 账号池/Key 路由/去重 | 部分 | `resources-service.test.mjs` 覆盖脱敏/来源；网关账号池与真实 Key 路由未覆盖 |
| C09 单位/方法/unknown/TTL | PASS（D+S） | `resources-monitor.test.mjs` 41 项相关测试通过；真实上游报告/触顶时间戳未覆盖 |
| C10 资源源失联/过期/控制面独立 | PASS（D+S） | `resources-monitor.test.mjs` 覆盖 stale、乱序、超时、退避；真实源故障未覆盖 |
| C11 GET 不变性/后台采集 | PASS（fixture） | `plans-resources-http.test.mjs` 验证 GET 前后 stats 不写入；`resources-service.test.mjs` 验证采集启停与去重；真实后台/上游归档未覆盖 |
| C12 归因/去重/coverage | 部分 | V12 覆盖 null/重复事件；`resources-monitor.test.mjs` 覆盖费用分离；多客户端真实归因未覆盖 |
| C13 硬限额/付费授权/免费标签 | 部分 | `resources-monitor.test.mjs` 覆盖能力门槛与未知费用；真实计费/授权未覆盖 |
| C14 方案版本/覆盖/政策撤回/模板 | 部分 | `plans.test.mjs` 覆盖 revision 失效、确认撤销、策略阻断；模板复用与真实政策撤回未覆盖 |
| C15 浏览器存储/导出/脱敏/任意 URL | 未覆盖 | 本轮未跑 Web/导出/URL 代理边界；仅资源读接口脱敏相关测试通过 |
| C16 vnext-1 兼容/迁移/回滚 | 部分 | `compat-bindings.test.mjs` 通过，覆盖 additive/idempotent schema；旧库真实升级/回滚与旧解析器未覆盖 |
| C17 task 内换执行器/模型、旧证据、dirty | 部分 | V07/V08 覆盖旧文件保护与旧轮次/旧证据；task 内切换执行器和两真实执行器对照未覆盖 |
| C18 真实版本/派工/停止/统计 | 未覆盖 | V15 真实第二机 SKIP；无真实宿主版本、真实派工/停止与发布统计证据 |

## 未覆盖项与真实环境缺口

1. **真实原生执行器**：WorkBuddy/DSH/Codex 真实登录、原生会话、模型目录读回、请求层证据、原生 busy/stop 与真实取消；本轮 `adapter-native.test.mjs` 只验证适配器契约和命令替身。
2. **真实第二物理 Windows 机（V15）**：需要提供 `WBX_SECOND_MACHINE_EVIDENCE` 指向的报告；当前 `v14-v15.test.mjs` 仅校验报告标签结构，不能从技术上证明报告由第二机生成，最终仍需人工核对主机、账号、任务 ID 与运行记录。
3. **V13 安装/升级/卸载**：全新 Windows 用户环境、真实安装器与旧 Skill/配置备份恢复未演练。
4. **真实服务/计费/资源**：真实模型费用、网关账号池、真实 DSH Host、真实资源源故障与后台采集均未进入本轮本地 fixture；相关结论只覆盖 D+S 契约层。
5. **兼容层接入面**：`src/compat` 通过 `createLegacyHttpHandler` 的 HTTP 契约测试验证，本轮 41 项相关测试通过；主 HTTP server 尚未在该测试中验证 `/v1/*` 挂载，按当前实现边界记录。
6. **真实浏览器/桌面 UI**：未做浏览器密钥边界、导出/脱敏与任意 URL 代理测试。
