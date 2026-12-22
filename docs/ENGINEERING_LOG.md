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
- 桌面协议测试：7 项全部通过（`docs/reports/desktop-test.txt`），命令为 `npm run test:desktop`。
- 性能微基准（`node scripts/benchmark.mjs 200`）：脚本自动把原始 JSON 写入 `docs/reports/benchmark-200.json`；最终记录（`2026-12-22T05:24:45.381Z`）为 createTask p50 3.7262 ms、p95 5.8221 ms、p99 16.7555 ms、mean 4.1310 ms；`listTasks` 85.6277 ms（210 条）。该指标仅代表本地 SQLite 持久化微基准，不代表模型调用或高并发端到端性能。
- 来源审计：精确哈希 0、5-gram 相似度候选 0、旧标识串 0、npm 依赖 0、NuGet 包 0。
- 首次审计时项目尚未初始化 Git，`gitRootHasNoParent=false`；定位并修复上述脚本问题后，在根提交存在时重跑为 true。见 `docs/reports/provenance-audit.*`。
- 许可证清单：`npm run licenses` 生成 `docs/reports/third-party-licenses.*`，npm 包 0、NuGet 包 0。

### 阶段 6：独立 Git 仓库与提交

- 在项目根（`workbuddy-executor-next` 的独立目录）执行 `git init -b main`；确认 `tmp-*`、构建产物、数据库等已被 `.gitignore` 排除。
- 创建根提交 `e0b180b6fe37a087a079fbbb991be7760e59c319`：`feat: 独立重建 workbuddy-executor-next 0.1.0 基线`，共 68 个文件、11654 行新增。
- 在文档与审计脚本修复完成后创建复核提交 `3a3f2f18fbfca13af2cfa29b3927ddec327d760b`：`docs(evidence): 完善毕业设计材料与可复现审计报告`。
- 未配置 remote、未推送、未发布。

### 阶段 7：文档与毕业设计材料

- 完成/校正：`README.md`、`docs/REQUIREMENTS.md`、`docs/ARCHITECTURE.md`、`docs/DATABASE.md`、`docs/INTERFACE.md`、`docs/DESKTOP.md`、`docs/FEATURE_MATRIX.md`、`docs/TEST_REPORT.md`、`docs/DEPLOYMENT.md`、`docs/PERFORMANCE.md`、`docs/PROJECT.md`、`docs/PROVENANCE.md`、`docs/THESIS.md`、`CONTRIBUTING.md`、`docs/ENGINEERING_LOG.md`。
- 记录真实边界：旧平台原生 WorkBuddy 队列/LaunchAgent、DeepSeek 插件、DSH 完整编排、真实外部 CLI 联调、自动审查策略、TLS/RBAC/速率限制、归档与多实例等未实现或未验证。
- 纠正不准确表述：测试报告从“不含 mock”改为“未用 mock 成功结果替代核心路径”；桌面端说明为协议层测试，不是 WinForms 交互自动化；DB 令牌配置相对 `dataDir`；部署说明的 doctor 检查范围与桌面测试构建分离。

### 阶段 8：最终复核（截至 `3a3f2f18fbfca13af2cfa29b3927ddec327d760b`）

- 修复来源审计脚本统计与展示问题后重跑：`npm run audit:legacy` 返回 `ok: true`，8 项检查均通过（`packageLicenseApache2`、`zeroNpmDependencies`、`noSymlinksInProject`、`gitRootHasNoParent`、`noRemoteConfigured` 为 true；精确匹配、相似候选、旧标识均为 0）。审计报告在复核提交后生成，记录项目文件 72 个、源码类文件 45 个、Git 提交 2 个，结果以 `docs/reports/provenance-audit.json` 为准；生成时尚未包含其后的报告快照提交，属正常时点差异。
- `npm run licenses` 返回 `ok: true`，npm 包 0、NuGet 包 0（`docs/reports/third-party-licenses.*`）。
- `npm test`：32/32 通过，原始输出保存于 `docs/reports/npm-test.txt`（本次 `duration_ms 34947.7185`，机器负载会影响耗时）；`npm run test:desktop`：7/7 通过（`docs/reports/desktop-test.txt`）；`dotnet build desktop/WorkBuddyNext.Desktop.csproj -c Release`：0 警告、0 错误。
- 修正 `scripts/benchmark.mjs` 自动写入 JSON 报告后重跑：200 次本地创建 p50 3.7262 ms、p95 5.8221 ms、p99 16.7555 ms、mean 4.1310 ms；`listTasks` 85.6277 ms（210 条），见 `docs/reports/benchmark-200.json`。
- 文档清理本机绝对路径；文档相对链接检查 36 条无失效；测试报告与工程日志只引用实际保存的证据。
- 交付状态：源码、自动化测试、桌面客户端与协议测试、文档/毕设材料、审计脚本、真实 Git 提交均已就绪；未验证/未实现事项保留在功能对照表、项目报告与本文末尾。最终报告快照将包含本轮报告刷新结果；审计快照对应的代码/文档复核基线为 `3a3f2f18fbfca13af2cfa29b3927ddec327d760b`。

## 当前未解决与后续事项

1. 与真实 WorkBuddy/Codex/DSH 服务联调尚未完成；当前仅提供可配置命令与 HTTP Bridge 适配及相关协议层测试。
2. 历史平台特性（原生桌面队列/LaunchAgent/DeepSeek 插件/旧 Agent Hub 全量兼容）未实现；见 `docs/FEATURE_MATRIX.md`。
3. 认证仅为本机 token/本地会话，尚无 HTTPS、用户体系、RBAC、速率限制与多租户隔离。
4. 缺少任务删除/归档/自动清理和多实例支持；SQLite WAL 与单实例锁是当前部署边界。
5. 自动审查只有命令检查生成的系统审查；LLM 语义审查及策略触发未实现。
6. 桌面端仅协议层自动化测试；未做 UI 自动化、签名安装包与跨平台验证。
7. 来源审计为工程辅助证据，不构成法律意见或严格洁净室认证；发布前需独立复核。
8. 当前没有远程仓库或正式发布版本；任何对外发布需负责人明确批准。
