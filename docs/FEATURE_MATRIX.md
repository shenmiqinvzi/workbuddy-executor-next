# 功能对照表

本表对照“任务书要求”“旧项目公开文档/验收场景”与 `workbuddy-executor-next` 的实际实现。状态含义：**已实现并验证**、**部分实现**、**未实现**。未实现项不是静默删除；它们受平台、授权或本轮时间约束，后续需在明确许可后重新设计。

## 1. 任务书功能清单

| 能力 | 状态 | 新项目实现/证据 | 与旧系统/目标差异 |
| --- | --- | --- | --- |
| MCP Gateway | 已实现并验证 | `src/gateway/mcp.mjs`：`initialize`、`tools/list`、`tools/call`，15 个 `wbx_*` 工具；`test/mcp.test.mjs` 2 项通过 | 旧 `workbuddy_*`/`agent_hub_*` 工具名与参数不兼容；旧 MCP 配置自动安装未实现 |
| WorkBuddy 通信与任务执行 | 部分实现 | Executor 配置 `type: workbuddy/http-bridge` 可调用外部 CLI 或兼容 HTTP Bridge；任务、取消、额度接口齐备 | 未实现旧版 macOS 原生 WorkBuddy 桌面队列、会话/工作区探测、原生停止与唤醒；需要外部 WorkBuddy/CLI 配合，本轮无真实 WorkBuddy 联调 |
| Codex 协作 | 部分实现 | Executor `type: codex` 以子进程命令运行，显式模型/推理参数来自契约；可接本地 `codex` CLI/包装脚本 | 无旧版专用 Codex Bridge 自动发现与会话规则；未对真实 Codex CLI 联调（环境无对应安装/凭据） |
| DSH 多智能体协作 | 部分实现 | Executor `type: dsh` 子进程适配；任务要求 `collaboration.planId/expectedPlanRevision/sessionId`；实现计划登记 `registerPlan` 与创建时单次消费逻辑（当前无专项自动化测试） | 无 DSH 原生协议/子代理编排/模型提供方级联；仅执行参数化命令与计划门 |
| 异步任务调度 | 已实现并验证 | `TaskService` + `Scheduler`：排队、槽位、租约、并发上限、等待输入与重排；`test/scheduler.test.mjs`、`test/lifecycle.test.mjs` | 单进程轮询调度；无分布式队列/多 Gateway 共享队列 |
| 任务状态管理 | 已实现并验证 | 10 个状态与显式转换表；`revision` 乐观并发；事件日志、attempt 分层 | 无活动状态通知/Webhook |
| 任务取消与恢复 | 已实现并验证 | 排队取消、运行中确认停止、等待输入恢复、重启恢复、失败重试/返工；多测试覆盖 | 停止证据需执行器提供；本地演示之外的执行器停止确认依赖适配器实现；迟到报告的原生语义未全面验证 |
| 模型管理 | 部分实现 | 执行的模型目录来自配置：执行器/连接/提供方/模型/推理强度、价格（known/unknown）、白名单与 requireFree；CLI/HTTP/MCP 目录已由测试覆盖，`requireFree`/白名单策略见配置代码但未有独立专项测试 | 无运行时模型热切换、无模型供应商 API 自动列举；需手工维护配置 |
| 额度查询 | 已实现并验证 | `aggregateQuota` 聚合执行器；未知额度保持 `null` 不转 0；HTTP/MCP 暴露；`core.test.mjs` | 依赖执行器 `quota()` 实现；local demo 返回未知；无历史额度趋势 |
| Windows 桌面工作台 | 部分实现 | .NET 10 WinForms 客户端：连接、任务列表/详情、新建、取消/确认停止/返工/验收、模型/额度/统计、打开 Web；`desktop/WorkBuddyNext.Desktop.Tests` 7 项通过 | 仅验证 `GatewayClient` 协议层；未做 UI 自动化/人工视觉验收；无 SSE、无热键/托盘/安装包；Windows-only |
| 工作空间保护 | 已实现并验证 | 根目录边界、路径规范化、符号链接逃逸拒绝、前后快照、作用域校验；`test/contract.test.mjs`、`test/workspace-guard.test.mjs`、`test/process.test.mjs` | 无操作系统沙箱/容器隔离；大型工作空间快照成本未基准化；保护不等于文件系统级强制隔离 |
| 自动化审查与验收 | 部分实现 | 命令检查超时/输出/环境过滤；独立 `system:command-checks` 审查；验收要求最新 revision、独立通过审查与检查；`test/lifecycle.test.mjs`、`test/checks.test.mjs` | 无 LLM/语义代码审查；人工审查需外部主体填写；默认无自动审查策略（需在契约中配置 checks） |
| 异常处理 | 已实现并验证 | `WbxError`/统一错误信封；状态冲突、幂等冲突、路径越界、超时、进程失败、`unknown` 收敛；HTTP/MCP/CLI 错误映射 | 未实现全局未捕获异常上报/崩溃转储 |
| 日志与监控 | 部分实现 | 结构化日志文件、`/health`、`/stats`、事件表、SSE；doctor 检查；测试验证 SSE 事件 | 无 Prometheus 指标、日志轮转、告警或追踪 ID 跨进程传播 |
| 安装、启动及部署 | 部分实现 | `wbx init/doctor/serve/workbench/mcp`；配置自动生成；本机回环；测试/文档/审计脚本 | 无 Windows Service/Launchd 安装器、MSI、Docker、反向代理配置或远程部署脚本；未发布到远程仓库 |

## 2. 旧项目公开能力对照（按要求保留外部行为）

以下对照基于旧仓库公开 README/Agent Hub 文档/验收场景，用作需求覆盖检查；不代表复制其实现。

| 旧能力 | 新项目状态 | 说明 |
| --- | --- | --- |
| Agent Hub HTTP 服务（127.0.0.1:18492）与浏览器界面 | 未实现（替代方案） | 新网关默认 18765、前缀 `/workbench/v1`，提供新的 Web 工作台；不提供旧页面结构/端口/路由兼容 |
| `/v1/runs` 运行模型、等待、事件、SSE、产物、取消、返工、验收 | 部分实现（新对象模型） | 新项目用 `/workbench/v1/tasks` 与 `/tasks/{id}/...`；`/v1/*` 仅作前缀别名，不等于旧 `/runs` 对象协议；无 `/runs/{id}/wait` 长轮询 |
| Agent Hub JS SDK / CLI | 未实现 | 提供 `wbx` CLI 与桌面 `GatewayClient`；没有旧 JS SDK 文件或同名 API |
| 注册/切换 provider、实时模型列表 | 未实现 | 模型仅来自静态配置；无 provider 注册、凭证管理或实时模型发现 |
| 工作区保证/绑定、会话绑定、连接/主机管理 | 未实现 | 仅有 `workspaceRoots` 与任务工作空间；无独立 workspace/session/host 持久注册与绑定表 |
| `<workbuddy-os>` 原生桌面触发/队列（macOS） | 未实现 | 需 macOS 原生 WorkBuddy 与授权研究，当前 Windows 环境无法实现/验收 |
| LaunchAgent 持久服务、每日同步、多实例、包签名/DMG | 未实现 | 无 macOS 服务与打包脚本；新项目仅提供跨平台 Node 进程与 Windows 客户端构建 |
| DeepSeek 原生工具插件、Skill 安装、Marketplace | 未实现 | 仅提供 MCP stdio 工具；未编写或安装 DeepSeek 插件包 |
| 原生任务输入等待、原生停止证据、未知状态 | 部分实现（新实现） | 新状态机支持 `waiting_input`、`waiting_stop`、`confirm-stop`、`unknown` 与停止证据校验；`test/lifecycle.test.mjs` 验证等待输入/取消；没有 WorkBuddy 原生输入协议互操作 |
| 同任务返工保留原会话 | 部分实现 | 返工保留任务契约与可选的 `collaboration.sessionId`，但执行器是否复用原生会话取决于适配器；未验证真实 WorkBuddy/Codex 会话复用 |
| 三轮尝试/未知价格/不免费模型策略 | 已实现并验证 | `maxAttempts`、`requireFree`、`allowedModels`、未知价格；测试覆盖预算与策略（详见测试报告） |
| 工作区文件修改范围/旧修改检测/检查后源码变化 | 部分实现 | 作用域与快照差异校验已验证；未见完整的“用户在执行期间改动也拒绝”及检查后源码变化专项端到端测试，不能声称与旧 V07/V08 等价 |
| 语义审查与独立审查 | 部分实现 | 仅有命令检查自动审查与人工审查；无“执行者不能自审”之外的原生模型语义审查 |
| 两个 Windows 安装/构建/版本切换（旧 V13） | 未实现 | 只在本机完成一次 .NET 构建与测试，无安装包与版本切换机制 |

## 3. 旧验收场景映射（V01–V13）

| 场景 | 覆盖状态 | 证据/缺口 |
| --- | --- | --- |
| V01 正常修复与必需测试 | 已实现并验证 | 成功执行→命令检查→独立审查→验收（`lifecycle.test.mjs`）；但“修复”由演示/外部执行器产生 |
| V02 原生输入等待/未知详情 | 部分实现 | `waiting_input`/`resume`、`unknown` 状态与视图已实现并测试；原生 WorkBuddy 输入互操作未实现 |
| V03 报告先到但原生忙 | 部分实现 | `waiting_stop`/`pending_status`/`confirm-stop` 支持；旧原生队列时序未联调 |
| V04 已取消/停止不明/忙碌会话 | 部分实现 | 取消确认与 `unknown` 行为已测试；忙碌会话原生检测未实现 |
| V05 截止后恢复与迟到报告 | 部分实现 | deadline 过期与重启恢复已测；迟到报告在停止后到达的完整场景未有专项自动化 |
| V06 同键重试/不同约定/双进程 | 部分实现 | operationId 幂等与冲突测试通过；实例锁代码存在，但双 gateway 争抢 SQLite 的端到端进程测试未执行 |
| V07 文件越界/额外 metadata/用户旧修改 | 部分实现 | 越界/符号链接/作用域有测试；metadata 16 KiB 校验在代码中；用户旧修改的完整场景未专项验证 |
| V08 检查后源码改变/旧轮次 | 部分实现 | revision 与 attempt 绑定已测试；检查后源码改变使 review 失效的专项测试未见 |
| V09 语义审查/checker_error 非 worker 失败 | 部分实现 | `checker_error` 路径与测试；无语义审查 |
| V10 三轮耗尽/模型未知或非免费 | 部分实现 | `maxAttempts` 校验与失败终态测试；“三轮耗尽”完整场景、`requireFree`/未知价格派工拒绝未有专项自动化 |
| V11 浏览器刷新/掉线/旧 revision | 部分实现 | SSE/与会话/乐观锁已实现并测试；浏览器视觉与刷新恢复未做 E2E 浏览器自动化 |
| V12 数值缺失/重复事件/人工回复 | 部分实现 | 未知额度为 null、事件 seq 唯一、人工审查已实现；人工回复/重复事件专项恢复场景未完整覆盖 |
| V13 两台 Windows 安装构建及版本切换 | 未实现 | 单机 .NET 构建/测试完成，无安装包、无第二台机器、无版本切换验证 |

## 4. 未完成项与后续优先级

1. **许可前提**：旧版原生 macOS WorkBuddy/LaunchAgent/DeepSeek 插件和旧 Agent Hub 兼容层在授权不清前提下暂不迁移；若未来获得书面许可，应在新的许可范围内重新设计并验证。
2. **兼容层**：如需旧 `/v1/runs`、JS SDK、provider/workspace/session 注册，可新增独立 `compat/` 模块做协议翻译，不应复制旧源码。
3. **测试缺口**：双进程 SQLite、检查后源码变化、V05 迟到报告、V06/V07/V12 完整端到端、真实浏览器交互、WinForms UI 自动化与真实 Codex/WorkBuddy/DSH CLI 联调。
4. **部署能力**：Windows Service、macOS LaunchAgent、Docker、反向代理、签名分发与升级机制均需另立里程碑。
