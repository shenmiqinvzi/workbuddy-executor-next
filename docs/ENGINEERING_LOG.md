# 研发日志

> 记录实际发生的设计、实现、失败、修复与验证。日期使用本地时间（Asia/Shanghai）；命令结果以 `docs/reports/` 中保存的产物为准。未完成或未验证事项不得在此写成已通过。

## 2026-12-22

### 阶段 1：任务启动与历史基线审计

- 负责人下达全自主重建任务：新建 `workbuddy-executor-next`，保留外部功能兼容，独立实现存在授权问题的模块，交付源码、测试、文档、审计与真实 Git 仓库。
- 读取旧项目 `workbuddy-executor-community` 及本机参考副本的公开文档、验收场景、接口契约与目录清单，梳理功能边界（任务契约、异步状态、调度、取消/恢复、模型与额度、工作台、审查验收、安装/部署等）。
- 确认历史上游没有明确开源许可证；确定以下原则：不复制旧仓库源码、测试、文档正文和静态资源；不继承旧 `.git` 历史；新项目在独立目录执行 `git init`。
- 检查本机环境：Windows 11 x64、Node.js v24.19.0（`node:sqlite` 可用）、npm 11.17.0、.NET SDK 10.0.401、Git 2.54.0。
- 读取项目级规则：涉及新任务派工时需展示执行器/来源/模型/推理强度/已知价格并取得实际选择与确认；源码开发不能替代真实任务派发或部署验收。记录该规则，后续工具/CLI 不静默替用户选择模型，也不把免费或未知价格混淆。

### 阶段 2：独立架构与骨架

- 在独立的 `workbuddy-executor-next` 目录初始化项目；建立 `package.json`，声明 Apache-2.0、零第三方 npm 依赖。
- 设计控制面/执行面/存储面分层：任务契约校验、SQLite 存储、任务服务状态机、轮询调度器、工作空间保护、命令检查、执行器适配、HTTP/SSE、MCP stdio、CLI、Web 工作台与 WinForms 客户端。
- 编写 `LICENSE`、`NOTICE`、`THIRD_PARTY_NOTICES.md`、`.gitignore`。

### 阶段 3：核心模块实现与自测

- 实现配置加载与模型/价格校验、统一错误与脱敏工具、结构化日志。
- 实现 SQLite `DatabaseSync` 持久层：schema 迁移、事务封装、WAL、外键、备份。
- 实现任务契约规范化/哈希、任务服务与幂等操作、任务/attempt/事件/审查/检查/审计/计划表。
- 实现工作空间保护：根目录约束、规范化路径、符号链接/穿越拒绝、快照与范围校验。
- 实现调度与执行器：本地演示、真实子进程、HTTP Bridge；取消与停止证据、超时/输出截断、环境过滤。
- 实现命令检查与系统独立审查，验收绑定最新 revision、最新 attempt、独立审查和检查结果。
- 实现 HTTP/SSE 网关、MCP stdio 网关（15 个 `wbx_*` 工具）、CLI、Web 工作台。
- 实现 Windows WinForms 桌面端及无第三方测试框架的协议测试运行器。
- 编写 Node 自动化测试，覆盖契约、配置、状态机、调度、取消、恢复、进程执行、检查、桥接、HTTP、MCP、SSE。

### 阶段 4：实际发现的缺陷与修复

| 缺陷/失败现象 | 根因 | 修复与验证 |
|---|---|---|
| 子进程测试后 Node 测试进程提前退出、CLI `--wait` 未等任务完成 | 测试辅助代码中对 `setTimeout` 调用 `.unref()`，事件循环无其他句柄时进程退出 | 调整等待辅助 timer 的引用；CLI 等待逻辑与子进程测试复跑通过 |
| 某些内部调用出现 `assertPlainObject is not defined` | 模块导入遗漏 | 补齐工具函数导入，全量测试通过 |
| 命令检查 `cwd: "."` 被错误拒绝，报 `cwd validation failed: check.cwd contains an empty or traversal segment` | 校验先按路径分段过滤，`.` 被当成无效段，未先归一 | 允许 `cwd='.'` 并归一为工作空间根，其他空段/`..`/绝对路径继续拒绝；`checks.test.mjs` 通过 |
| 在运行任务取消/尝试结果先到而停止未确认时，重启可能错误处理终态 | 缺少持久 pending 状态 | schema 迁移 v2 增加 `pending_status`、`pending_error_json`，恢复流程扫描；恢复测试通过 |
| 验收/操作可被旧 revision、非独立审查或缺少检查证据绕过 | 校验顺序/独立性约束不足 | 任务服务要求最新 revision、最新 attempt、独立且通过审查与检查；新增回归测试 |
| `createTask` 自定义 ID 缺省值/幂等性边界 | 随机 ID 与 operationId 重复请求处理不一致 | 使用基于 `operationId` 的确定性默认任务 ID，并将幂等记录放入事务；核心/生命周期测试通过 |
| MCP 缺少停止确认工具，Web 工作台缺少部分等待/未知状态动作 | 早期工具面按常见路径实现，未覆盖全部状态机动作 | 增加 `wbx_confirm_stop`（MCP 工具总数为 15），前端按 `allowedActions` 增加确认停止等按钮，并补充测试 |
| 来源审计脚本把“根提交无父提交”记为 `null`，导致 `gitRootHasNoParent` 检查为 false | 空父列表被三元表达式误判为未知 | 用 `split(/\s+/).filter(Boolean).length > 0` 计算显式布尔值，并把审计 `ok` 改为覆盖全部检查项；重跑后为 true |
| 部分文档中的目录/测试框架名称与实际不符（`web/`、`src/server/`、xUnit、旧桌面项目名、`PROVENANCE_AUDIT.md`） | 文档初稿基于早期计划命名 | 按实际目录修正为 `src/web/`、`src/gateway/`、`src/db/`、`desktop/WorkBuddyNext.Desktop*`、“自写控制台测试运行器”、`docs/PROVENANCE.md` |

说明：以上只列实际发生过的主要失败与修复；没有被记录为成功的问题均保留为“未实现/未验证”。

### 阶段 5：测试、性能与审计初测

- `npm test`：32 项全部通过（`docs/reports/npm-test.txt`），耗时约 34.9 秒。
- 桌面客户端 `dotnet build desktop/WorkBuddyNext.Desktop.csproj -c Release`：0 警告、0 错误（2026-12-22 最终复核）。
- 桌面协议测试：27 项全部通过（`docs/reports/desktop-test.txt`），命令为 `npm run test:desktop`。
- 性能微基准（`node scripts/benchmark.mjs 200`）：脚本自动把原始 JSON 写入 `docs/reports/benchmark-200.json`；最终记录（`2026-12-22T05:24:45.381Z`）为 createTask p50 3.7262 ms、p95 5.8221 ms、p99 16.7555 ms、mean 4.1310 ms；`listTasks` 85.6277 ms（210 条）。该指标仅代表本地 SQLite 持久化微基准，不代表模型调用或高并发端到端性能。
- 来源审计：精确哈希 0、5-gram 相似度候选 0、旧标识串 0、npm 依赖 0、NuGet 包 0。
- 首次审计时项目尚未初始化 Git，`gitRootHasNoParent=false`；定位并修复上述脚本问题后，在根提交存在时重跑为 true。见 `docs/reports/provenance-audit.*`。
- 许可证清单：`npm run licenses` 生成 `docs/reports/third-party-licenses.*`，npm 包 0、NuGet 包 0。

### 阶段 6：独立 Git 仓库与提交

- 在项目根（`workbuddy-executor-next` 的独立目录）执行 `git init -b main`；确认 `tmp-*`、构建产物、数据库等已被 `.gitignore` 排除。
- 创建根提交 `e0b180b6fe37a087a079fbbb991be7760e59c319`：`feat: 独立重建 workbuddy-executor-next 0.1.0 基线`，共 68 个文件、11654 行新增。
- 在文档与审计脚本修复完成后创建复核提交 `3a3f2f18fbfca13af2cfa29b3927ddec327d760b`：`docs(evidence): 完善毕业设计材料与可复现审计报告`。
- 当时未配置 remote、未推送、未发布。后续状态见阶段 9：GitHub `origin` 已配置，`feature/full-functional-parity` 分支开发进行中；没有已合并或正式发布版本的证据。

### 阶段 7：文档与毕业设计材料

- 完成/校正：`README.md`、`docs/REQUIREMENTS.md`、`docs/ARCHITECTURE.md`、`docs/DATABASE.md`、`docs/INTERFACE.md`、`docs/DESKTOP.md`、`docs/FEATURE_MATRIX.md`、`docs/TEST_REPORT.md`、`docs/DEPLOYMENT.md`、`docs/PERFORMANCE.md`、`docs/PROJECT.md`、`docs/PROVENANCE.md`、`docs/THESIS.md`、`CONTRIBUTING.md`、`docs/ENGINEERING_LOG.md`。
- 记录真实边界：旧平台原生 WorkBuddy 队列/LaunchAgent、DeepSeek 插件、DSH 完整编排、真实外部 CLI 联调、自动审查策略、TLS/RBAC/速率限制、归档与多实例等未实现或未验证。
- 纠正不准确表述：测试报告从“不含 mock”改为“未用 mock 成功结果替代核心路径”；桌面端说明为协议层测试，不是 WinForms 交互自动化；DB 令牌配置相对 `dataDir`；部署说明的 doctor 检查范围与桌面测试构建分离。

### 阶段 8：最终复核（截至 `3a3f2f18fbfca13af2cfa29b3927ddec327d760b`）

- 修复来源审计脚本统计与展示问题后重跑：`npm run audit:legacy` 返回 `ok: true`，8 项检查均通过（`packageLicenseApache2`、`zeroNpmDependencies`、`noSymlinksInProject`、`gitRootHasNoParent`、`noRemoteConfigured` 为 true；精确匹配、相似候选、旧标识均为 0）。审计报告在复核提交后生成，记录项目文件 72 个、源码类文件 45 个、Git 提交 2 个，结果以 `docs/reports/provenance-audit.json` 为准；生成时尚未包含其后的报告快照提交，属正常时点差异。
- `npm run licenses` 返回 `ok: true`，npm 包 0、NuGet 包 0（`docs/reports/third-party-licenses.*`）。
- `npm test`：32/32 通过，原始输出保存于 `docs/reports/npm-test.txt`（本次 `duration_ms 34947.7185`，机器负载会影响耗时）；`npm run test:desktop`：7/7 通过（`docs/reports/desktop-test.txt`，当时快照；该报告现已刷新为 27 项）；`dotnet build desktop/WorkBuddyNext.Desktop.csproj -c Release`：0 警告、0 错误。
- 修正 `scripts/benchmark.mjs` 自动写入 JSON 报告后重跑：200 次本地创建 p50 3.7262 ms、p95 5.8221 ms、p99 16.7555 ms、mean 4.1310 ms；`listTasks` 85.6277 ms（210 条），见 `docs/reports/benchmark-200.json`。
- 文档清理本机绝对路径；文档相对链接检查 36 条无失效；测试报告与工程日志只引用实际保存的证据。
- 交付状态：源码、自动化测试、桌面客户端与协议测试、文档/毕设材料、审计脚本、真实 Git 提交均已就绪；未验证/未实现事项保留在功能对照表、项目报告与本文末尾。最终报告快照将包含本轮报告刷新结果；审计快照对应的代码/文档复核基线为 `3a3f2f18fbfca13af2cfa29b3927ddec327d760b`。

### 阶段 9：全功能对齐分支的功能扩展（`feature/full-functional-parity`）

- 代码新增模块：`src/compat/`（旧 `/v1` Agent Hub 路由兼容、schema/profile 映射、旧 MCP 工具、旧 JS 客户端封装）、`src/plans/`（协作计划的创建、预览、确认、启动、推进与取消）、`src/resources/`（额度/信用/容量/快照/错误观测与采集）、`src/core/reviewer.mjs` 与 `semantic-review-service.mjs`（独立语义审查器及审查服务）。
- 执行器新增原生协议适配：`src/executors/codex.mjs`、`workbuddy.mjs`、`dsh.mjs`（共用 `native-common.mjs`）。要求显式执行身份与必要会话/计划绑定，不从默认或最新会话回退；停止证据按执行器类型校验。
- 新增 HTTP 面：任务 `POST /workbench/v1/tasks/{id}/semantic-review`，协作计划 `/workbench/v1/collaboration/plans`（或 `/v1` 前缀），资源读取/采集 `/workbench/v1/resources/{quotas,credits,capacity,snapshots,stats,errors,collect}`；旧 `/v1` Agent Hub 路由由兼容层优先接管。
- MCP 工具扩展到 26 个 `wbx_*`，并保留旧 `agent_hub_*`/`workbuddy_*` MCP 工具兼容面（部分原生宿主动作明确返回不支持）；CLI 增加语义审查、协作计划和资源观测/采集子命令。
- 运行时数据库文件为 `tasks.sqlite`（取代早期文档中的 `wbx.sqlite` 说法）。核心 schema 仍为 v1→v2，兼容/协作计划/资源表由模块 `ensureSchema` 创建。
- 桌面端 `MainForm.cs` 改为 2 秒定时器自动刷新（不是 SSE）；支持状态过滤与搜索、Review/Checks/Events 页签、恢复、提交人工审查、验收与导出；语义审查、协作计划和资源面板仍主要经由 Web/REST/CLI/MCP 使用。
- 收尾阶段新增：`src/recovery/` 操作级恢复 API（HTTP/CLI、乐观版本、幂等与审计、不伪造未知任务关闭）、HTTP/Web 只读模式（写请求 `405 READ_ONLY_MODE`、禁用调度与写控件、深链）、协作计划 manual/recommended/automatic 路由（一次性确认与策略失败关闭）、任务级用量归因与配额准入引用（未知保持 null、不混币种）、独立报告 HMAC 信封认证（`src/core/report-auth.mjs`，严格模式失败关闭）、`scripts/skills/` 安全安装/备份/恢复/卸载工具、V13 安装生命周期本地验收、报告认证/只读/恢复/用量/Skill 测试。
- 自动化验证：最终冻结报告 `docs/reports/npm-test-full.txt` 记录 Node 测试 **226 项：224 pass、2 skip、0 fail**（约 169.7 秒；跳过项为真实第二台物理 Windows 主机证据 V15，以及因本机允许删除只读文件而未触发的 Skill 回滚条件分支）；`npm run test:desktop` 为 27/27 通过，Release 构建 0 警告、0 错误（`docs/reports/desktop-test.txt`、`docs/reports/desktop-build.txt`）。`package.json` 的 `test`/`test:unit`/`test:acceptance`/`test:all`/`test:desktop` 与审计、许可、基准、桌面构建脚本均已对齐本轮文档。
- 最终安全验证：独立复核 [docs/audit/FINAL_SECURITY_VERIFICATION.md](audit/FINAL_SECURITY_VERIFICATION.md) 结论 **NO-GO**；C-01/C-02/H-01/H-02 与 M-06 关闭，H-03 残余 Medium，H-04/H-05 残余 High，M-01..M-05 未修复。不能把 226 项自动测试全绿当作安全放行。
- 真实宿主证据：本机已用真实 Codex CLI 0.179.0 完成一次写文件任务的 runtime 闭环（进程退出证据 → 命令检查 → 确定性独立文件审查 → accepted），记录在 `docs/reports/real-codex-e2e.txt`。该 reviewer 是确定性脚本，不是 LLM 语义模型；WorkBuddy/DSH、真实计费与多机证据仍未验证。
- 版本库状态：GitHub `origin`（`https://github.com/shenmiqinvzi/workbuddy-executor-next.git`）已配置，当前分支 `feature/full-functional-parity` 的开发进行中；尚无“完整旧平台对等”或已发布版本的结论。来源审计的 `noRemoteConfigured` 因存在远程而会是 false，不能把旧日志中的审计全绿当作当前结论。
- 明确边界（real-environment BLOCKED）：真实 WorkBuddy/DSH 宿主、真实外部 LLM 语义审查、真实计费/远端配额、第二台机器、干净机服务安装与全部旧系统行为等价未验证；旧 Agent Hub HTTP/MCP/JS 客户端只做有限兼容，不代表全量语义对等；真实系统服务安装、桌面交互 UI 人工验收、多机部署与故障恢复仍属未验证项。

## 当前未解决与后续事项

1. 真实 WorkBuddy/DSH 宿主联调尚未完成；真实 Codex 已在本机完成一次写文件任务的确定性闭环（`docs/reports/real-codex-e2e.txt`），但不覆盖全部模型、会话复用或 LLM 审查质量。原生适配器与审查命令的本地协议测试不等于真实宿主全量联调。
2. 旧 Agent Hub 路由、旧 MCP 工具与 JS 客户端为有限兼容，不能写成完整旧平台对等；旧 WorkBuddy 桌面队列/LaunchAgent/DeepSeek 插件等仍未实现或未验证。
3. 由自动策略触发语义审查尚未实现；当前语义审查是可显式调用的独立审查，自动策略仅支持现有 `per_task_confirmed` 语义。
4. 认证仍以本机 token/本地会话为主，尚无 HTTPS、多用户 RBAC、速率限制与多租户隔离；保护工作区不是 OS 沙箱。
5. 缺少任务删除/归档/自动清理、跨机多实例支持；SQLite WAL 与单实例锁仍是部署边界，备份/恢复主要依赖显式脚本。
6. 桌面端仅做协议层自动化测试；未做 WinForms 控件级 UI 自动化、签名安装包或跨平台验证。测试报告 `docs/reports/desktop-test.txt` 仅说明 27 项客户端测试通过。
7. 来源审计为工程辅助证据，不构成法律意见或严格洁净室认证；当前存在 GitHub `origin`，发布前仍需独立复核与负责人批准。
8. 真实第二台物理 Windows 主机的 V15 验收证据缺失；另一项跳过是本机允许删除只读文件导致 Skill 卸载回滚分支未触发。全量 Node 测试结果以 `docs/reports/npm-test-full.txt` 为准。
