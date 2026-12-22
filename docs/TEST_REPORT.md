# 测试报告

## 1. 测试环境与证据快照

- 日期：2026-12-22（Asia/Shanghai）
- OS：Windows 11（`win32 10.0.26100 x64`）
- CPU：13th Gen Intel(R) Core(TM) i7-13700H
- Node.js：v24.19.0
- .NET SDK：10.0.401
- 项目位置：当前仓库根（以下路径均相对于仓库根）
- 数据库：`node:sqlite` 内置 SQLite；测试使用临时目录/内存数据库
- 最终源码冻结清单：[docs/reports/source-snapshot-sha256.txt](reports/source-snapshot-sha256.txt)（138 个 `src/test/scripts/desktop/skills/plugins/package*` 文件，清单 SHA-256 `a6fe8bb7ac4fd1b064a42de1e540808ccadee77a785bb79e5d4fd6b24ee1270e`）。测试与文档在未提交的 `feature/full-functional-parity` 工作树上运行；清单可用于核对后续提交是否只包含文档变化。

## 2. 执行命令与最终结果

以下结果来自源码冻结后的真实命令输出，原始日志保存在 `docs/reports/`。

```powershell
node --disable-warning=ExperimentalWarning --test --test-concurrency=1 test/*.test.mjs test/acceptance/*.test.mjs
# tests 226 | pass 224 | fail 0 | cancelled 0 | skipped 2 | duration_ms 169670.0556 | exit 0

dotnet run --project desktop/WorkBuddyNext.Desktop.Tests/WorkBuddyNext.Desktop.Tests.csproj -c Release --no-restore
# All 27 desktop gateway client tests passed. | exit 0

dotnet build desktop/WorkBuddyNext.Desktop.csproj -c Release --no-restore --nologo --verbosity minimal
# 0 Warning(s), 0 Error(s) | exit 0

npm run audit:legacy
# ok=true；packageLicenseApache2/zeroNpmDependencies/noSymlinksInProject/gitRootHasNoParent=true；
# exactLegacyMatches=0；similarMatchesAbove055=0；legacyMarkersInCode=0

npm run licenses
# ok=true；npmPackages=0；nugetPackages=0
```

- Node 原始输出：[docs/reports/npm-test-full.txt](reports/npm-test-full.txt)
- 桌面测试原始输出：[docs/reports/desktop-test.txt](reports/desktop-test.txt)
- 桌面构建输出：[docs/reports/desktop-build.txt](reports/desktop-build.txt)
- 来源/许可审计：[docs/reports/provenance-audit.md](reports/provenance-audit.md)、[docs/reports/provenance-audit.json](reports/provenance-audit.json)、[docs/reports/third-party-licenses.md](reports/third-party-licenses.md)
- 两项跳过的原因：V15 需要真实第二台物理 Windows 主机证据（未提供 `WBX_SECOND_MACHINE_EVIDENCE`）；Skill manifest 的只读文件 `unlink` 失败回滚分支因本机环境允许删除只读文件而未触发。跳过原因不是测试通过。

> 测试使用真实 HTTP 服务器、SSE、SQLite、子进程、stdio JSON-RPC、Chromium 浏览器冒烟和 .NET 客户端协议层；外部 WorkBuddy/DSH 服务及供应商计费接口使用本地协议替身或不执行。一次真实 Codex CLI 闭环见第 5 节。

## 3. Node.js 测试覆盖

| 测试范围 | 文件 | 覆盖内容 |
| --- | --- | --- |
| 契约、配置、工作空间 | `test/core.test.mjs`、`test/adapter-config.test.mjs` | 路径/符号链接/穿越拒绝、快照差异、scope/contract、停止证据校验、Windows 批处理转义、显式模型/额度策略、原生适配器配置 |
| 生命周期与调度 | `test/task-lifecycle.test.mjs`、`test/scheduler.test.mjs`、`test/reliability-hardening.test.mjs` | 幂等、队列/槽位、取消握手、waiting_input/waiting_stop/unknown、deadline 保留容量、身份绑定停止证据、失败恢复、过期与重试预算、artifact 预算、Workspace 排除目录 |
| 执行器与桥接 | `test/executor-process.test.mjs`、`test/bridge.test.mjs`、`test/adapter-native.test.mjs` | 真实子进程、HTTP bridge 取消/超时、原生适配器缺配置失败关闭、取消证据与进程退出后确认 |
| 检查与独立审查 | `test/checks.test.mjs`、`test/reviewer-core.test.mjs`、`test/semantic-review-service.test.mjs` | 检查超时/输出/环境、检查器错误归属、独立 reviewer 身份/证据/哈希校验、失败关闭与不可变审查；命令检查不再充当独立验收 |
| 恢复与安全边界 | `test/recovery.test.mjs`、`test/recovery-operations.test.mjs`、`test/recovery-http.test.mjs`、`test/http.test.mjs`、`test/http-readonly.test.mjs` | 重启恢复、操作级恢复 API/HTTP/CLI、unknown 不伪造关闭、Host/Origin 防护、Bearer/SSE、只读 405 与本地会话签发边界 |
| 旧系统兼容 | `test/compat-http.test.mjs`、`test/compat-bindings.test.mjs`、`test/compat-client.test.mjs`、`test/legacy-mcp.test.mjs`、`test/mcp.test.mjs` | `/v1` 兼容路由/SSE/幂等、旧客户端、旧 MCP 工具映射、现代 MCP 工具；不支持的原生宿主工具显式失败 |
| 计划、资源与用量 | `test/plans.test.mjs`、`test/plans-routing.test.mjs`、`test/resources-service.test.mjs`、`test/resources-monitor.test.mjs`、`test/usage-attribution.test.mjs` | 计划 revision/确认/幂等/依赖、manual/recommended/automatic 路由、观测采集/TTL/脱敏、任务级用量、未知保持 null、币种隔离、准入引用与对账输入 |
| 报告认证 | `test/report-auth.test.mjs`、`test/report-auth-integration.test.mjs` | HMAC 报告信封、digest/时间/nonce/重放/task-attempt 绑定、严格模式缺失或篡改失败关闭、secret 不进入公共配置 |
| 安装与发布 | `test/installer-*.test.mjs`、`test/installer-skills.test.mjs` | 配置/数据/MCP/服务/发布 staging、幂等与冲突保护、技能 manifest 哈希、安装/卸载/恢复/回滚、symlink/穿越拒绝 |
| Web 工作台 | `test/web-ui.test.mjs`、`test/web-readonly.test.mjs` | 静态资产、真实浏览器启动/注入防护/显式模型选择、只读 banner/禁用写控件/深链；静态只读断言不替代人工 UI 验收 |

## 4. 验收场景与桌面协议测试

- V01–V14：`test/acceptance/*.test.mjs` 在本地/可注入环境中通过，涵盖正常闭环、等待输入、未确认停止、unknown 容量、deadline/恢复、幂等与实例锁、作用域、输入变化、检查器错误、尝试耗尽、旧证据、重复指标、V13 安装生命周期 D/S 和 Windows 中文空格路径/真实子进程取消。
- V13：`test/acceptance/v13-install-lifecycle.test.mjs` 的 8 项 D/S 本地证据通过；真实 Windows 服务、真实重启、管理员环境与两台物理机版本切换（R 级）仍为 BLOCKED。
- V15：真实第二台物理 Windows 机器证据测试显式跳过；本地/CI 标记被测试判定为不合格证据。
- 桌面端：27 项 `GatewayClient` 协议/客户端行为测试通过；Release 构建 0 警告 0 错误。没有 WinForms 控件级 UI 自动化、人工视觉验收、签名安装包或真实 WorkBuddy 桌面进程接入。

## 5. 真实宿主闭环与性能

- **真实 Codex CLI**：本机 Codex CLI 0.179.0（ChatGPT 登录）通过 `scripts/e2e/real-codex-smoke.mjs` 执行写文件任务，Codex 创建 `answer.txt`；任务经命令检查、确定性独立文件 reviewer (`scripts/e2e/verify-codex-smoke.mjs`) 审查通过并 accepted。停止证据为 `process_exit`、exitCode 0。证据见 [docs/reports/real-codex-e2e.txt](reports/real-codex-e2e.txt)。该 reviewer 是哈希/内容校验脚本，不是 LLM 语义审查；不宣称模型质量、全部模型、会话复用或 WorkBuddy/DSH 宿主已验证。
- **性能微基准**：先前记录 200 条本地任务创建 p95 5.82 ms（见 [PERFORMANCE.md](PERFORMANCE.md)、`docs/reports/benchmark-200.json`）。该结果只描述本地创建吞吐，不覆盖真实执行器、HTTP 并发或本轮新增模块。

## 6. 安全审计与残余风险

- 独立安全审计与复审文档保留在 [docs/audit/INDEPENDENT_SECURITY_AUDIT.md](audit/INDEPENDENT_SECURITY_AUDIT.md)、[docs/audit/SECURITY_REAUDIT.md](audit/SECURITY_REAUDIT.md)；最终冻结快照的独立复核见 [docs/audit/FINAL_SECURITY_VERIFICATION.md](audit/FINAL_SECURITY_VERIFICATION.md)。**最终结论为 NO-GO**：C-01/C-02/H-01/H-02 已关闭，H-03 仍为 Medium（CLI `--independent` 是本地操作者声明）；H-04 仍为 High（窄 scope + 预存 `.git` 的 hook 改写可漏检，无 OS 隔离）；H-05 仍为 High（5000 artifact 触发 4900 条拒绝事件、bridge `response.text()` 无上限、Windows TOCTOU）；M-01～M-05 未修，M-06 已关闭。总计已关闭 5 项，未关闭 8 项。
- 已落地的关键缓解包括：停止证据绑定 task/attempt 身份、Host/Origin 白名单与 loopback 会话限制、deadline 无证据保留容量、独立审查只能由受信 reviewer 管线或本地 CLI 显式断言、工作空间排除目录与产物字节边界、report HMAC 认证与只读模式。
- 残余风险必须按审计报告读取，不能把本地自动测试通过当作无高危问题：OS 级工作区隔离、父目录 symlink TOCTOU、产物事件数量上界、真实外部宿主/计费认证与多租户边界等均不在自动测试的证明范围。当前分支可继续开发/评审，但不具备安全放行条件。

## 7. 未验证/风险项

- 真实 WorkBuddy（Windows/macOS 原生桌面队列）、DSH 宿主会话/插件 RPC、真实外部 LLM 语义审查服务、真实供应商额度/计费端点：未验证。
- 第二台物理 Windows 机器、真实系统服务安装/重启、管理员权限、签名分发与反向代理/离线部署：未验证。
- 两个 Gateway 进程争抢同一数据目录、断电/磁盘故障、长期压力与多租户隔离：未验证；SQLite WAL 与单实例锁仍是部署边界。
- 浏览器只读模式有自动化冒烟与静态断言，但 WinForms/Web 人工视觉与可访问性验收未完成。
- 来源/相似度脚本是工程辅助证据，不构成法律意见或正式洁净室认证。
