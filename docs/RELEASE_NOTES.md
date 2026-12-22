# 分支发布说明：feature/full-functional-parity

> **状态：开发分支说明，不是正式稳定版本发布。** 仓库包版本仍为 `0.1.0`；本分支没有正式发布标签、预构建分发包、稳定 API/数据格式承诺或生产支持承诺。功能、配置字段和兼容边界仍可能变化。

本说明以当前分支源码的已检查行为为依据，尤其是任务服务、计划服务、资源监控、CLI、HTTP/MCP 网关和兼容层。它不重复测试计数；仓库中的 [对齐报告](parity/PARITY_REPORT.md) 是标注日期的快照，不能代替发布前重跑，也不代表真实宿主验收。

## 1. 本分支带来的能力

### 任务生命周期与停止安全

- 任务状态显式区分 `queued`、`running`、`waiting_input`、`waiting_stop`、`needs_review`、`unknown` 和终态 `accepted`、`cancelled`、`failed`、`expired`。
- 取消、超时、租约过期和重启后无法证明停止的尝试不会被当作成功；`unknown` 任务继续占用并发容量，直到操作者提供绑定到正确任务/尝试/会话的停止证据，或任务按超时规则进入已确认的终态。
- `task confirm-stop` 是显式操作者断言，不是操作系统进程证明。人工确认前应独立核实执行器/宿主，错误确认可能导致旧执行器与新尝试重叠。
- 任务接受要求当前尝试的独立通过审查、全部命令检查通过、输入摘要匹配、状态/revision 一致以及必要的停止确认。排队取消和未确认停止有不同的处理路径。

### 审查与验收

- 命令检查与独立语义审查分开记录。任务结束后自动运行合同里的命令检查；审查器可配置为本地命令或适配器，并校验身份、输出协议、证据路径与 SHA-256、超时和输出上限。
- `task semantic-review <id> --revision N --operation-id OP`（MCP 对应 `wbx_semantic_review`）走已验证语义审查管线，保存不可变审查记录；失败关闭，不会把 worker 尝试改写为成功。
- 本地 CLI 的 `task review --independent` 可记录操作者声明的独立人工审查；这是本地受信任操作者的声明，不是换了另一模型或另一台机器的技术证明。HTTP/Web/MCP 的人工审查接口不能自行打开该已验证独立标记。
- 同一任务的新尝试不会继承旧尝试的审查；接受时重新核对当前 revision、attempt、证据摘要和检查输入。

### 多 Agent 协作计划

- 新增不可变协作计划修订、步骤任务、一次性确认 secret、启动/推进/取消与审计记录。计划修订以哈希校验完整性；启动前要分别经过 `preview`、`request-confirmation`、`confirm` 和 `start`。
- 步骤以 `dependsOn` 表达依赖图，只有前置步骤被接受才派发下一步；失败、取消、过期或 `unknown` 子任务会使计划阻塞，不静默跳过。
- 计划策略支持显式模型选择、免费模型要求和允许模型范围；步骤和任务可声明候选路由。实现中存在 `manual`、`recommended`、`automatic` 路由模式，预览会给出候选评估：`automatic` 启动时选择合格的自动候选，`recommended` 需要启动请求带 `applyRecommendations: true` 才应用推荐，`manual` 使用步骤默认选择或 `selectedRouteId`。CLI 的 `collab start` 没有逐次 `routeSelections`/`applyRecommendations` 参数；这些启动选项由 HTTP 启动接口接受，或在计划本身配置。
- DSH 步骤必须使用已存在绑定的 `sessionId`，系统生成并一次性消费子授权计划；不会选择默认/最新会话。真实宿主端到端行为仍未验证。

### 资源观测与成本可见性

- 配额、信用额度、容量、快照、错误和统计视图从本地 SQLite 读取；读者接口不联系 provider，未知值保持 `null` 而非 `0`。
- `wbx resources collect --force`（HTTP 的 collect 也要求显式 force）才联系已配置的提供方/端点，采集原始响应、源状态、TTL、退避和错误。
- 资源容量来自执行队列/任务状态，不计作预算断路器。当前调度器不强制执行费用硬上限，任务级用量归因和真实账单对账仍未完成。

### 接口与兼容

- 现代 HTTP API 位于 `/workbench/v1`；旧 `/v1` 路由、旧 MCP 工具名和 `AgentHubClient` 提供共享运行时上的兼容映射，无法可靠映射的能力显式失败而不是假装成功。
- MCP stdio 同时暴露现代 `wbx_*` 工具和旧 `agent_hub_*`/`workbuddy_*` 别名；旧 WorkBuddy 审查别名只能产生非独立人工审查记录。工具清单见 [MCP 工具参考](MCP_TOOLS.md)。
- HTTP 增加 Host/Origin 限制、本机回环浏览器会话、只读运行模式（网关拒绝写方法且不启动恢复/调度/计划自动推进/资源采集）和静态资源安全头。只读不是全局 RBAC：本地 CLI/MCP 仍是独立写路径。详见 [安全说明](SECURITY.md)。
- 桌面 Windows 客户端继续作为独立客户端访问网关，接收网关地址和本地令牌文件，不把网关内嵌进桌面进程；它使用定时轮询，不是 SSE。

### 运维、备份与发布辅助

- 配置升级/备份/回滚和 SQLite 快照/校验/恢复脚本；服务安装 CLI、MCP 客户端配置脚本和发布清单暂存/校验脚本。命令与限制见 [迁移指南](MIGRATION_GUIDE.md) 和 [用户指南](USER_GUIDE.md)。
- SQLite 在运行时打开数据库时应用内置向前 schema 迁移；没有自动降级或旧 Agent Hub 数据一键导入。通过新版本写入后，不要假定旧代码能读取该数据库。

## 2. 兼容性和升级注意

- Node.js 要求 `>= 22.13.0`；Windows 桌面端构建/测试需要 .NET 10 SDK。桌面客户端只支持 Windows。
- 当前默认配置启用本地 `demo` 执行器；它只用于本地确定性验证，不是真实模型或工作成果。接入真实执行器前按部署环境审查并替换。
- 旧版/无版本文档化配置可通过 `node scripts/upgrade/config-cli.mjs upgrade --config <gateway-config> --dry-run` 预演，再执行升级；脚本只补齐缺失默认值，不改写已有值/数组，备份默认位于配置目录的 `.wbx-backups/config`。恢复/回滚需要 `--force`，且先停止使用同一数据目录的网关/MCP。
- 升级前备份配置、SQLite，并按实际运行状态处理活动任务；完整命令见 [迁移指南](MIGRATION_GUIDE.md)。停止网关不等于停止外部宿主中的执行器。
- 旧 `/v1` 兼容层接受查询参数令牌以照顾旧客户端，这会进入代理和浏览器历史；新接入优先使用 Bearer 头。旧客户端的主机、取消、计费和原生权限语义没有完整等价保证。

## 3. 发布前需要重新验证

本分支的自动化围绕本机 SQLite、受控 HTTP/SSE、MCP、CLI、进程适配器、计划/资源和桌面协议层展开；以下需在发布前重新运行或补齐：

```powershell
npm run test:unit
npm run test:acceptance
npm run test:desktop
```

并在目标环境验证：

1. 真实 WorkBuddy、DSH、Codex 宿主的登录、会话、工具、取消、停止和原生事件链路；适配器报告 `hostVerified: false`，不能由受控命令测试替代。
2. 真实供应商配额/计费与任务级归因；资源采集的合成端点不等于真实账单。
3. 第二台物理 Windows 机器上的 V15 证据（`WBX_SECOND_MACHINE_EVIDENCE`），以及 V13 干净机器上的服务安装、重启恢复和卸载。
4. Windows 桌面 WinForms UI 流程、单实例行为和真实宿主联合操作；桌面协议测试只覆盖客户端/协议行为。
5. 操作级恢复 API；该历史能力在当前快照中尚未启动（REC-02）。

未验证项和具体残余风险集中列在 [已知问题](KNOWN_ISSUES.md) 与 [安全模型](SECURITY.md)。最终冻结快照的独立安全复核结论为 **NO-GO**（H-04/H-05 High，H-03 Medium 与 M-01..M-05 未关闭，详见 [最终安全验证](audit/FINAL_SECURITY_VERIFICATION.md)）。发布负责人应基于实际运行记录与安全报告作决定，不将本地测试或单个宿主 smoke 结果表述为完整 E2E。
