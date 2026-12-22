# 已知问题与验证缺口

本文件记录当前分支 `feature/full-functional-parity` 尚未解决或尚未验证的事项。状态依据当前源码检查以及仓库内标注日期的对齐报告；它不是正式稳定版发布缺陷清单，也不重复测试计数。标为“待验证”的项目在完成相应环境验收前，不应被写成已通过。

## 1. 高优先级验证缺口

### 1.1 真实宿主端到端验证缺失

WorkBuddy、DSH 和 Codex 的原生命令/端点适配器、结构化停止证据和失败关闭路径可以在本机受控命令/测试适配器上验证，但当前没有可核验的真实宿主端到端验收结果：

- **WorkBuddy**：没有真实桌面宿主创建原生会话、队列项、工具调用和原生停止的证据。适配器能力响应声明 `hostVerified: false`，`nativeHost` 兼容层不是原生宿主证明。
- **DSH**：需要外部预先绑定的 `sessionId`；仓库插件目前注册的是技能提供者，未见完整宿主的健康、会话、队列、取消等 RPC 生命周期验证，也没有真实插件加载/升级/停用 E2E。`hostVerified` 为 `false`。
- **Codex**：本机已使用真实登录的 Codex CLI 0.179.0 完成一次文件任务闭环（`scripts/e2e/real-codex-smoke.mjs`：执行 → 命令检查 → 确定性独立文件 reviewer → 接受；证据见 `docs/reports/real-codex-e2e.txt`）。这证明本机适配器、停止证据、检查、审查和接受链路可工作，但只有一个低风险写文件任务，且 reviewer 是确定性本地脚本，不是真实 LLM 语义审查；不覆盖 WorkBuddy/DSH，也不足以宣称全部宿主 E2E 完成。
- **计费和资源**：资源监控测试使用受控端点和合成快照，没有真实供应商余额、配额延迟、权限或账单对账证据。

目标是补齐一条带宿主版本、适配器类型、停止证据、事件来源和结果校验的真实运行记录；在此之前保持 `E2E_VERIFIED` 未达成，而不是推断兼容。

### 1.2 第二机与干净机证据缺失

- `test/acceptance/v14-v15.test.mjs` 中的 V15 真实第二台物理 Windows 机器测试需要 `WBX_SECOND_MACHINE_EVIDENCE`。当前未提供外部证据时该测试被跳过；它包含的“拒绝把本地/CI 证据冒充第二机证据”通过项不能替代真实第二机通过。
- 已有 `test/acceptance/v13-install-lifecycle.test.mjs` 覆盖配置初始化、重复安装、备份恢复、升级不重放、旧任务保留、未托管文件不覆盖、模拟服务管理与卸载边界；其证据是临时目录/假管理器（D/S 级）。干净 Windows 用户环境下的真实服务注册、重启恢复、升级切换和卸载回滚（R 级）仍无实际证据。现有服务注册脚本测试/模拟不能替代干净机器验收。
- 服务安装按当前设计使用用户级机制（Windows 计划任务、systemd `--user`、LaunchAgent），不是系统级常驻 Windows Service 的等价验证。

### 1.3 操作级恢复只覆盖本地观测与人工核对

操作级恢复 API 已实现：`src/recovery/*` 提供 list/get/show、observe、reconcile、人工 close（带确认/幂等/乐观版本和 `recovery_actions` 审计），HTTP 路由与 CLI `recovery` 已接线。它仍不是对真实宿主的自动恢复：reconcile 不查询 WorkBuddy/DSH/远端进程，不伪造 `stopConfirmed`；真实停止闭环依赖已修复的绑定停止证据和操作者确认。真实宿主的操作级恢复联调仍待验证。

## 2. 功能与兼容性缺口

### 2.1 工作区与范围保护是检测，不是隔离

- 运行结束后会检查工作区内声明的 `scope` 外变更并使任务失败，但不会阻止写入、回滚文件或发现工作区之外的修改。
- 没有工作区级锁；并行任务、外部进程或其他机器可在执行器运行和检查之间修改同一文件。检查输入摘要用于使旧检查失效，不能消除 TOCTOU。
- 没有 Git 分支/工作树隔离或自动合并。多步骤计划只编排任务和依赖，不保证并行步骤之间无文件冲突。
- 符号链接/路径穿越和范围检查是重要的检测控制；它们不等于 OS 沙箱或内核级文件权限控制。

### 2.2 真实账单与硬费用控制未完成

- 任务级用量归因、配额准入引用、去重/跨币种隔离与账单行对账输入已实现（`src/resources/usage.mjs`、`test/usage-attribution.test.mjs`），未知值保持 `null`；但有实际供应商账单/额度的对账、延迟/权限差异和预扣—结算—退款尚未真实验证。资源视图、信用额度和 `hardCostCap` 能力标记不构成调度器的强制预算断路器。
- `requireFree` 与未知价格策略能阻止部分不合规选择，但不能证明实际消耗或实际费用没有超出预期；未知价格不等于免费。
- 已配置的资源采集端点仅限回环或与执行器 endpoint 同源；HTTP 采集拒绝重定向并跳过自定义 `Authorization` 头。需要该认证头的配额端点需要额外适配或另行配置；采集到的原始负载会落库，应控制数据目录权限。

### 2.3 兼容层并非全量旧产品行为

- 旧 `/v1` 路由、旧 MCP 工具名和 `AgentHubClient` 是共享运行时的协议投影，不提供旧系统数据库/历史自动导入，也不保证旧桌面宿主的原生权限、会话、计费或取消能力。
- 旧 MCP 的 `workbuddy_prepare_worker`、`workbuddy_observe_operation_recovery`、`workbuddy_record_inspection`、`workbuddy_run_review_command`、`workbuddy_reconcile_report` 固定返回 `UNSUPPORTED_LEGACY_TOOL`。
- 旧审查工具不能形成经验证独立审查；旧人工接受仍受当前审查、检查和停止门槛约束。
- 旧 `/v1` 兼容层接受查询参数令牌；这会进入 URL、代理日志和浏览器历史。使用 Bearer 头或浏览器会话仍是更安全的接口路径。
- 未对真实旧 SDK 二进制、真实 Hub 后端和生产反向代理做全面互通验证。

### 2.4 桌面工作台覆盖有限

- `npm run test:desktop` 测试的是桌面协议/客户端行为，不驱动 WinForms 窗体，因而不能证明连接栏、任务表单、确认对话框、关闭重开和后台等待的真实 UI 流程。
- `desktop/Program.cs` 没有单实例互斥逻辑；启动多个客户端可能同时连接同一网关。
- 桌面端使用约 2 秒定时轮询及失败退避，不是 SSE 订阅；没有真实 WorkBuddy/宿主联合验收。
- 仓库要求 .NET 10 SDK 才能构建/测试桌面端；它不是跨平台桌面客户端。

### 2.5 计划、路由和宿主兼容边界

- 计划的 `manual`/`recommended`/`automatic` 路由模式与候选路由评估已在计划服务中存在；启动时通过 HTTP 可传 `routeSelections`/`applyRecommendations`，CLI 没有对应的逐次启动覆盖参数。CLI 下 `automatic` 会在启动时选合格候选，`manual` 使用计划内的 `selectedRouteId` 或步骤默认 execution；`recommended` 的应用推荐需通过 HTTP 选项，不能把“已有路由实现”理解为“所有入口都提供完整路由 UI/CLI 选项”。
- 计划的选择只约束网关发出的任务合同；真实宿主是否按合同执行、是否产生真实原生事件仍取决于宿主适配器。
- DSH 的 `sessionId`/`hostId` 是绑定/协调信息，不构成经过独立验证的宿主身份；共享会话仍可能被其他任务改变。

## 3. 安全与运行残余风险

### 3.1 执行和审查没有 OS 沙箱

- 执行器、命令检查、审查器都可能在网关进程账户权限下运行。项目提供的 `sanitizedEnvironment` 会去掉继承环境中的敏感名称并限制基础环境，但配置中特意注入的适配器/审查器环境仍会传给子进程；不能把它当作防止恶意配置或恶意脚本的保护。
- reviewer 只能基于快照和声明的输入包进行协议校验，但其本地可执行文件仍可访问快照之外的文件、网络和子进程。它必须由受信任操作者配置和审计。
- 本地 reviewer 的独立性是配置/身份声明：系统拒绝明显使用同一执行器 ID/适配器对象的情况，但不能证明不同进程、不同模型、不同供应商或不同宿主机。

### 3.2 人工声明不是技术证明

- `task review --independent` 是本地受信任操作者的声明；不在攻击者不可控的硬件/远程证明范围内。HTTP/Web/MCP 的人工审查不能自行声明独立。
- `task confirm-stop` 的人工停止证据是操作者断言；错误确认会释放容量并可能造成旧/新执行器重叠。对远程宿主，网关不能代替打开宿主界面核实。
- 计划一次性 secret 绑定修订/策略/过期时间，但持有 API 权限和 secret 的自动化代理也能确认/启动。不要把“本应由人确认”的流程说明当作针对恶意本地代理的隔离。

### 3.3 HTTP、令牌和只读边界

- 网关不内置 TLS；非回环使用需要额外的 TLS 终止代理、Bearer 认证和网络访问控制。Host/Origin 允许列表防浏览器重绑定/跨源调用，不是网络认证或防火墙替代品。
- 浏览器会话只在真实回环连接的 `GET /` 建立，cookie 为内存会话；非回环浏览器会话未验收。不要把绑定 `0.0.0.0` 后的公开端口当成安全安管台。
- 令牌文件 `0600` 写入在 POSIX 系统上是尽力限制；Windows 的 NTFS ACL 取决于运行账户/父目录。配置备份、SQLite 快照、日志和导出不含应用层加密。
- `--read-only`/`server.readOnly` 只约束网关 HTTP 写方法与后台任务；本地 CLI、MCP 或带写权限的进程仍是受信任操作者路径，不是全局 RBAC。
- 网关和 MCP 使用同一 `dataDir` 时受实例锁互斥；不同进程并发写同一 SQLite、删锁文件或联网共享工作区都可能破坏一致性。

### 3.4 资源采集是网络动作

`resources`.collect 以及显式 HTTP collect 会联系已配置端点并可被已认证操作者触发。内置 HTTP 采集限制 URL 来源、拒绝重定向并跳过 `Authorization` 头，但其他配置的 header 仍可能携带秘密；应对端点和配置权限进行审查。采集数据可能含供应商敏感信息，按敏感数据存储。

## 4. 安全放行与文档快照状态

以下约束决定当前分支不能当作可发布版本：

- 最终冻结快照的独立安全复核结论为 **NO-GO**，详见 [最终安全验证](audit/FINAL_SECURITY_VERIFICATION.md)。H-03 残余 Medium（本地 CLI `--independent` 是操作者声明，HTTP/MCP 不能自证独立）；H-04 残余 High（预存 `.git` + 窄 scope 的 hook 改写可漏检，默认排除目录与快照是检测边界、没有 OS 隔离）；H-05 残余 High（大量 artifact 输入触发逐条 `artifact.rejected` 事件放大，bridge 读取 `response.text()` 不受 64MiB 产物预算约束，Windows 缺少 `O_NOFOLLOW` 的 lstat→open TOCTOU）；M-01..M-05 未修。C-01/C-02/H-01/H-02 与 M-06 已关闭。
- `--read-only`/`server.readOnly` 与 `src/plans/service.mjs` 路由模式已实现并有测试；`docs/parity/FEATURE_PARITY_MATRIX.md` 是日期化快照，仍把这两项中的部分能力记为 PARTIAL/未验证（例如桌面单实例缺失、路由 UI 不全），不要把它当作当前源码的逐行状态证明。
- 对齐报告、README 和矩阵都标注了真实宿主/计费的验证边界；文档中的测试数字只代表 `docs/reports/npm-test-full.txt` 的冻结快照，代码修改后必须重跑，自动测试通过不等于安全放行。

## 5. 可执行的验证与收敛顺序

1. 每次改动后重跑本机单元、验收和桌面协议测试，并保留真实命令输出；不要把历史计数写进新结论。
2. 完成并记录真实 WorkBuddy/DSH 宿主测试：版本、适配器、请求/任务 ID、会话、停止证据、检查结果和退出状态。真实 Codex 已有一个文件任务闭环，但需要更多任务类型与真实 LLM reviewer 验证。
3. 提供真实第二台 Windows 机器的 `WBX_SECOND_MACHINE_EVIDENCE`，补 V13 干净机器安装/重启/卸载证据。
4. 验证操作级恢复与真实宿主的 observe/reconcile/确认停止联调，不把本地恢复 API 当作远端进程已停止的证明。
5. 实现并验证供应商账单/额度对账与硬预算控制设计；在此之前把资源面板当作观测信息。
6. 按最终安全报告修复或接受 H-03/H-04/H-05 与 M-01..M-05 风险，重新审计后再评估是否放行。

相关背景和操作边界见 [用户指南](USER_GUIDE.md)、[安全说明](SECURITY.md)、[MCP 工具](MCP_TOOLS.md)、[多 Agent 协作指南](MULTI_AGENT.md) 和 [迁移指南](MIGRATION_GUIDE.md)。
