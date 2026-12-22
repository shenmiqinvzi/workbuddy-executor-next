# 功能对照表

本表对照“任务书要求”“旧项目公开文档/验收场景”与 `workbuddy-executor-next` 的当前实现。状态严格区分：

- **已实现 + 自动化**：代码存在，并由本地自动化测试覆盖本地契约/协议/可注入边界；
- **部分实现 / 兼容映射**：只覆盖已声明范围，不宣称完整旧系统等价；
- **真实环境 BLOCKED/未验证**：需要真实 Codex/WorkBuddy/DSH 宿主、外部服务、第二台物理机或人工验收，当前没有通过证据；
- **未实现**：本轮没有实现，不能从对照表或测试通过推断为已有能力。

本分支为 `feature/full-functional-parity` 开发中状态；GitHub `origin` 已配置，不代表全量兼容已经完成或已对外发布。

## 1. 任务书功能清单

| 能力 | 状态 | 新项目实现/自动化证据 | 差异、边界与真实环境验证 |
| --- | --- | --- | --- |
| MCP Gateway | 已实现 + 自动化 | `src/gateway/mcp.mjs`：`initialize`、`tools/list`、`tools/call`，实际注册 26 个 `wbx_*` 工具；`test/mcp.test.mjs`、`test/legacy-mcp.test.mjs` 覆盖新旧工具和换行 JSON-RPC | 旧 `agent_hub_*`/`workbuddy_*` 工具另有兼容映射；无保守映射的宿主专属旧工具显式返回 `UNSUPPORTED_LEGACY_TOOL`。真实客户端加载 MCP 配置未做宿主级 E2E |
| WorkBuddy 通信与任务执行 | 部分实现 + 自动化；真实环境 BLOCKED | `src/executors/workbuddy.mjs` 原生适配器支持命令或端点传输、显式模型、结构化终止证据与取消；`test/adapter-native.test.mjs` 覆盖只有验证过的终止证据才可确认停止、超时失败关闭 | 不实现旧版 macOS 原生 WorkBuddy 桌面队列/会话唤醒；真实 WorkBuddy 服务或 CLI 的端到端调用未验证 |
| Codex 协作 | 已做一次本机真实 CLI 闭环；其余环境未验证 | `src/executors/codex.mjs` 命令适配器，显式模型参数，验证进程退出/停止证据；`test/adapter-native.test.mjs` 覆盖缺模型失败关闭、不可用可执行文件、取消证据；`docs/reports/real-codex-e2e.txt` 记录真实 Codex CLI 写任务→命令检查→确定性独立 reviewer→accepted | 仅一次本机文件任务闭环；不实现旧版专用 Codex Bridge 自动发现与全部真实会话规则；不覆盖 LLM 审查质量、所有模型或会话复用 |
| DSH 多智能体协作 | 部分实现 + 计划/适配器自动化；真实环境 BLOCKED | `src/executors/dsh.mjs` 端到端仅接受显式计划 `planId` 与已绑定 `sessionId`，报告验证过的 terminal event 证据；`src/plans/*`、`test/plans.test.mjs`、`test/adapter-native.test.mjs` | 计划推进、确认和依赖阻塞已本地验证；不宣称 DSH 原生子代理编排/模型级联或真实 DSH 宿主 E2E |
| 异步任务调度 | 已实现 + 自动化 | `TaskService` + `Scheduler`：排队、槽位、租约、并发、等待输入与重排；`test/scheduler.test.mjs`、`test/task-lifecycle.test.mjs`、验收 V01–V14 相关场景 | 单进程轮询调度；无分布式队列或多 Gateway 共享队列 |
| 任务状态管理 | 已实现 + 自动化 | 状态机与显式转换、`revision` 乐观并发、事件、attempt 分层；`test/task-lifecycle.test.mjs`、`test/acceptance/v01-v03.test.mjs` 等 | 无活动状态推送/Webhook；状态机正确性不等于真实宿主任务行为已验证 |
| 任务取消与恢复 | 已实现 + 自动化（本地） | 排队取消、运行中确认停止、等待输入恢复、重启恢复、失败/返工、停止证据校验；`src/recovery/` 操作级恢复（list/get/show/observe/reconcile/close、乐观版本、幂等、审计、未知任务不伪造关闭）及 HTTP/CLI；V04/V05/V14、`test/recovery-*.test.mjs` 覆盖 unknown、deadline、真实 Windows 子进程取消 | 停止证据按适配器类型与 task/attempt 身份校验；真实 WorkBuddy/DSH 原生停止语义仍 BLOCKED；Codex 仅一次 process_exit 本机证据 |
| 模型管理 | 部分实现 + 自动化 | 配置模型目录（执行器/连接/提供方/模型/推理强度、known/unknown 价格、`requireFree`、`allowedModels`）；CLI/HTTP/MCP 与策略测试见 `test/adapter-config.test.mjs`、验收 V10 | 无运行时模型热切换、真实供应商 API 自动列举或凭据管理；模型目录需手工维护；真实模型选择效果未做 E2E |
| 额度查询与用量归因 | 已实现 + 自动化 | `aggregateQuota` 聚合执行器；未知保持 `null` 不折算为零；HTTP/MCP 暴露；任务视图和资源服务暴露尝试级用量、quotaAdmissionRefs、未归因/缺失清单、去重、币种隔离与账单对账输入（`test/core.test.mjs`、`test/usage-attribution.test.mjs`、资源相关测试） | 依赖执行器报告与 `quota()`；真实供应商额度/账单端点未验证；对账只验证调用方提供的账单行，不代表供应商回执 |
| 协作计划 | 已实现 + 自动化 | `src/plans/{routes,service}.mjs`：revision 不可变、预览无副作用、单次确认/过期/撤销、幂等启动、每步一任务、失败阻塞依赖、取消到终态、确认密钥不泄露；manual/recommended/automatic 路由选择、候选校验、preview/start/status、一次性确认与策略失败关闭（`test/plans.test.mjs`、`test/plans-routing.test.mjs`、验收 `plans-resources-http.test.mjs`） | HTTP 命名空间为 `/workbench/v1/collaboration/plans`（旧式 `/v1` 可别名）；真实 DSH 计划编排未验证；automatic 仍受显式一次性确认与策略约束，不代表无人值守策略引擎 |
| 资源观测 | 已实现 + 自动化 | `src/resources/*`：配额/额度/容量/快照/错误/统计与显式采集；读取不落库、去重、TTL、失败保留 last-known、脱敏、回环/配置来源限制、不跟随重定向、未知保持未知；`test/resources-*.test.mjs`、验收 `plans-resources-http.test.mjs` | 默认关闭需显式配置启用；真实远端配额/计费端点未验证；硬成本上限需要显式能力与已知价格 |
| Windows 桌面工作台 | 已实现 + 自动化（协议层）；UI E2E BLOCKED | .NET 10 WinForms：连接、任务列表/详情、新建、取消/确认停止/返工/验收、模型/额度/统计、打开 Web；约 2 秒定时 HTTP 轮询自动刷新并在失败时退避，**不是 SSE**；`desktop/WorkBuddyNext.Desktop.Tests` 27/27 通过 | 仅协议层自动化；无 UI 自动化、人工视觉验收、热键/托盘/安装包；Windows-only |
| 工作空间保护 | 已实现 + 自动化 | 根目录边界、路径规范化、符号链接逃逸拒绝、前后快照、作用域/只读校验；排除目录被 scope 覆盖时拒绝派发/派发后新增排除目录记 SCOPE_VIOLATION；产物逐个/总量字节预算与有界读取；`test/core.test.mjs`、`test/reliability-hardening.test.mjs`、验收 V04–V08/V14 | 无操作系统级沙箱/容器强制隔离；父目录 symlink 替换等 OS 级 TOCTOU 与超多产物事件数量仍有残余风险；大型快照成本未完整基准化 |
| 自动化检查与独立审查 | 已实现 + 自动化（契约）；真实外部 LLM 审查 BLOCKED | 命令检查超时/输出/环境过滤/输入摘要；`system:command-checks` 不是独立验收，最新命令通过仍需独立通过审查；`src/core/reviewer.mjs` 与 `semantic-review-service.mjs` 支持独立审查命令/适配器、身份隔离、结构化输出与证据哈希校验、失败关闭、审查不可变；可选 HMAC 报告信封认证（`src/core/report-auth.mjs`，严格模式失败关闭）；`test/reviewer-core.test.mjs`、`test/semantic-review-service.test.mjs`、`test/report-auth*.test.mjs`、验收 V08/V09 | 真实外部 LLM 语义审查模型未做 E2E；本地确定性文件审查不等于模型质量证明；HTTP/MCP 不能自证独立审查，本地 CLI `--independent` 是受信操作者显式断言 |
| 旧接口兼容层 | 已实现兼容映射 + 自动化；全量等价未声明 | `src/compat/*`：旧 `/v1` 健康/提供方/模型/工作区/运行/等待/事件/流/取消/返工/验收/产物路由，旧 MCP 工具映射，`AgentHubClient`；`test/compat-http.test.mjs`、`compat-bindings.test.mjs`、`compat-client.test.mjs`、`legacy-mcp.test.mjs` | 映射到共享 `TaskService`/SQLite，不复制旧原生宿主行为；无法安全映射的工具显式 `UNSUPPORTED_LEGACY_TOOL`；不能宣称旧系统全部行为等价 |
| 安装、配置与发布脚本 | 已实现 + 自动化（脚本边界）；真实安装 BLOCKED | `scripts/install`（配置初始化/升级/备份恢复、SQLite 备份校验、MCP JSON/TOML/DSH 配置合并、Windows 计划任务/macOS LaunchAgent/Linux systemd 用户服务的跨平台安装计划与假管理器测试、健康检查）、`scripts/package`（发布清单暂存/校验）、`scripts/migrate`（配置迁移与备份）、`scripts/skills`（技能安装/卸载/备份/恢复/回滚，拒绝 symlink/穿越/未托管覆盖）；`test/installer-*.test.mjs`、`test/acceptance/v13-install-lifecycle.test.mjs` | 未执行真实 Windows 任务计划/macOS LaunchAgent/Linux systemd 安装、管理员环境或两台机器安装/切换；V13 的 D/S 为临时目录/假管理器证据，R 级真实服务与重启仍 BLOCKED；未接入 package.json 的每个脚本仍以文件方式提供 |
| 异常处理 | 已实现 + 自动化 | 统一 `WbxError`/错误信封；状态冲突、幂等冲突、路径越界、超时、进程失败、`unknown` 收敛；HTTP/MCP/CLI 映射 | 未实现全局未捕获异常上报/崩溃转储 |
| 日志与监控 | 部分实现 + 自动化 | 结构化日志、`/health`、`/stats`、事件表、SSE、doctor、资源观测 | 无 Prometheus 指标、日志轮转、告警、跨进程追踪；真实生产负载监控未验证 |
| 可复现工程 | 已实现 + 自动化 | Node 测试、验收测试、来源/许可证/基准脚本、安装/发布脚本测试、文档 | 最终冻结报告为 `docs/reports/npm-test-full.txt`（226 项、224 通过、2 跳过、0 失败）；桌面 27/27；测试通过不等于全部真实宿主 E2E |

## 2. 旧项目公开能力对照

以下对照基于旧仓库公开 README/Agent Hub 文档/验收场景，只用于需求覆盖检查，不代表复制其实现。

| 旧能力 | 新项目状态 | 说明 |
| --- | --- | --- |
| Agent Hub HTTP 服务（127.0.0.1:18492）与浏览器界面 | 部分实现（新网关 + 兼容路由） | 新网关默认 18765、主前缀 `/workbench/v1` 并提供新 Web 工作台；另实现旧 `/v1` 兼容路由，但不还原旧页面结构或旧端口，不宣称旧 UI 兼容 |
| `/v1/runs` 运行、等待、事件、SSE、产物、取消、返工、验收 | 已实现兼容映射 + 自动化；全量语义未声明 | `src/compat/router.mjs` 与 `legacy-service.mjs` 提供 `/v1/runs` 及 wait/status/events/stream/cancel/rework/accept/artifacts 等映射，支持 Last-Event-ID；`test/compat-http.test.mjs` 覆盖 HTTP、SSE 游标、幂等与未确认停止语义。共享任务模型仍以新 API 为准 |
| Agent Hub JS SDK / CLI | SDK 兼容映射已实现 + 自动化；旧 CLI 未实现 | `src/compat/client.mjs` 导出 `AgentHubClient` 与 `AgentHubClientError`，支持 `submit/run/wait/events/cancel/rework/accept/models/workspaces/bindWorkspace` 等；`test/compat-client.test.mjs` 覆盖真实 HTTP/SSE/SQLite 与注入 fetch。新 CLI 为 `wbx`，未复制旧 CLI 全部命令行为 |
| 注册/切换 provider、实时模型列表 | 部分实现（配置模型目录 + 兼容读视图） | provider/workspace 旧式读视图与工作区绑定可映射；模型来自显式配置，无真实供应商实时发现、凭证管理或运行时热切换 |
| 工作区保证/绑定、会话绑定、连接/主机管理 | 部分实现 | 有旧式 workspace 绑定持久表与路由（`test/compat-bindings.test.mjs` 验证重启保留）；仅有新任务模型所需的会话/计划绑定，不等价于完整 host/connection 管理 |
| `<workbuddy-os>` 原生桌面触发/队列（macOS） | 未实现 | 需要 macOS 原生 WorkBuddy 与授权研究；当前 Windows 环境没有实现或验收证据 |
| LaunchAgent 持久服务、每日同步、多实例、macOS 包签名/DMG | 部分实现（用户级服务脚本）；真实服务安装 BLOCKED | `scripts/install/service-core.mjs` 为 Windows 计划任务、macOS 用户级 LaunchAgent（plist/`launchctl`）与 Linux 用户 systemd 生成安装/卸载/启停/状态计划；`test/installer-service.test.mjs` 覆盖假管理器/平台分支。真实系统服务安装未验证；每日同步、多实例、macOS 签名/DMG 未实现 |
| DeepSeek 原生工具插件、Skill 安装、Marketplace | 部分实现（技能安装脚本 + 宿主动作边界） | `scripts/skills/` 提供受管技能安装/卸载/备份/恢复/回滚与 manifest/哈希校验；仓库含 DSH 插件/技能包和 MCP/DSH 配置合并脚本；`test/installer-skills.test.mjs` 验证安全拒绝与事务式回滚 | 不等于完整 Marketplace；真实宿主加载、插件 RPC 与多用户权限未验证 |
| 原生任务输入等待、原生停止证据、未知状态 | 已实现新状态机 + 自动化；原生互操作 BLOCKED | `waiting_input`、`waiting_stop`、`confirm-stop`、`unknown` 与按适配器类型的停止证据校验；V02–V05、V14 覆盖本地场景；真实 WorkBuddy 原生输入协议互操作未验证 |
| 同任务返工保留原会话 | 部分实现 | 返工保留任务契约与可选 `collaboration.sessionId`，但执行器是否复用原生会话取决于适配器；真实 WorkBuddy/Codex 会话复用未验证 |
| 三轮尝试/未知价格/非免费模型策略 | 已实现 + 自动化 | `maxAttempts`、`requireFree`、`allowedModels`、未知价格；验收 V10 与 `adapter-config` 测试覆盖阻断/不回退/未知不当免费 |
| 工作区修改范围/旧修改检测/检查后源码变化 | 已实现 + 自动化 | 作用域与快照差异校验；V07 验证旧文件预置脏/未跟踪状态保留与越界 `SCOPE_VIOLATION`；V08 验证输入变化使检查/验收证据失效；对应测试见 `test/acceptance/v04-v07.test.mjs`、`v08-v12.test.mjs` |
| 语义审查与独立审查 | 已实现审查管线 + 自动化；真实模型审查 BLOCKED | 命令检查、独立语义审查者命令/适配器、人工审查分轨；审查身份不可与 worker 相同，输出/证据不合格失败关闭，审查记录绑定 attempt/revision；真实外部审查服务未见 E2E 证据 |
| 两个 Windows 安装/构建/版本切换 | 部分实现（脚本 + 本地 D/S 验收） | 配置升级、SQLite 备份恢复、服务安装规划、技能备份/恢复和发布清单有自动化；V13 D/S 在临时目录和假服务管理器下通过；没有两台物理 Windows 机、真实管理员服务安装或真实重启证据 |

## 3. 旧验收场景映射（V01–V15）

V01–V14 的通过记录来自 `test/acceptance/*.test.mjs` 与 `docs/reports/npm-test-full.txt`，属于本地/可注入环境自动化；V15 真实第二台物理机场景为显式跳过，属于 BLOCKED。V13 的本地 D/S 证据不等同于 R 级真实服务/重启。

| 场景 | 覆盖状态 | 证据/缺口 |
| --- | --- | --- |
| V01 正常修复与必需测试 | 已实现 + 自动化 | `v01-v03.test.mjs`：正常修复 → 命令检查 → 独立审查 → 验收 |
| V02 输入等待/恢复/取消 | 已实现 + 自动化 | `v01-v03.test.mjs`：waiting_input 恢复保留同一 attempt，取消不伪造停止握手 |
| V03 报告先到但停止未确认 | 已实现 + 自动化 | `v01-v03.test.mjs`：等待 `waiting_stop`、阻断验收/容量，确认后验收 |
| V04 未知结果/未确认取消占用容量 | 已实现 + 自动化 | `v04-v07.test.mjs`：unknown 保留容量直至停止证据确认，且不误停其余槽位 |
| V05 截止与恢复 | 已实现 + 自动化 | `v04-v07.test.mjs`：deadline 过期保留 attempt 并运行队首；恢复不自动重派 unknown，显式确认停止 |
| V06 幂等、冲突与实例锁 | 已实现 + 自动化 | `v04-v07.test.mjs`：创建幂等、载荷冲突拒绝、第二 runtime 锁拒绝 |
| V07 作用域/脏文件 | 已实现 + 自动化 | `v04-v07.test.mjs`：越界写 `SCOPE_VIOLATION`；预先存在的 dirty/staged/untracked 文件保留 |
| V08 输入变化/旧 attempt | 已实现 + 自动化 | `v08-v12.test.mjs`：输入变化使验收证据失效，旧 attempt 审查不得用于新 attempt |
| V09 checker_error 与独立审查 | 已实现 + 自动化 | `v08-v12.test.mjs`：错误归属 checker；语法检查通过仍需独立语义审查 |
| V10 尝试耗尽/策略阻断 | 已实现 + 自动化 | `v08-v12.test.mjs`：耗尽与模型策略阻断停止执行，不回退 |
| V11 旧 revision/审查/attempt 与重放 | 已实现 + 自动化 | `v08-v12.test.mjs`：旧证据拒绝；accepted 重放幂等 |
| V12 指标缺失/重复/统计 | 已实现 + 自动化 | `v08-v12.test.mjs`：未知指标 null；重复操作不重复存储；验收统计重算 |
| V13 两台 Windows 安装/版本切换 | D/S 本地自动化通过；R 级真实环境 BLOCKED | `test/acceptance/v13-install-lifecycle.test.mjs`（8 项）：临时目录/真实 SQLite/配置与备份/发布清单/技能安装包、假服务管理器与服务生命周期、重复安装/升级恢复/不重放；没有管理员 Windows 服务、真实重启或两台物理机安装切换证据 |
| V14 Windows 中文空格路径与子进程取消 | 已实现 + 自动化 | `v14-v15.test.mjs`：中文/空格路径、作用域/检查输入、真实 Windows 子进程取消在退出后确认停止 |
| V15 第二台真实 Windows 物理机证据 | 证据分类自动化；真实环境 BLOCKED | `v14-v15.test.mjs` 验证本地/CI 产物不能冒充第二台物理机；真实第二台机测试因无 `WBX_SECOND_MACHINE_EVIDENCE` 显式跳过 |

## 4. 未完成项与后续优先级

1. **真实环境 E2E**：真实 Codex 已有一次本机文件任务闭环（确定性 reviewer）；真实 WorkBuddy/DSH 宿主、真实外部 LLM 审查者、真实远端资源/计费端点与第二台物理 Windows 机器的证据仍未完成；应在受控环境记录版本、命令、日志与复现步骤后再更新状态。
2. **旧系统全量等价**：`/v1`、旧 MCP、JS SDK 只是映射层；未映射的宿主专属工具显式失败。provider 发现、原生会话、macOS 原生队列/LaunchAgent、Marketplace 与真实安装升级仍不能宣称兼容。
3. **安装/部署实测**：Windows 服务真实安装、管理员环境、两台机器安装升级切换、签名分发、反向代理与离线部署没有通过证据。
4. **界面与运行观测**：Web 浏览器交互/可访问性、WinForms 视觉/UI 自动化、生产日志轮转/指标/告警仍缺人工或 E2E 验收。
5. **维护测试基线**：测试数字只从完整报告读取；最终冻结报告 `docs/reports/npm-test-full.txt` 为 226 项（224 通过、2 跳过、0 失败），桌面 27/27。独立最终安全复核为 NO-GO（H-04/H-05 High、H-03 与 M-01..M-05 残余），因此本矩阵的“已实现/自动化通过”不等于可发布或可安全放行；完整旧系统对照和真实环境验证仍需后续补齐。
