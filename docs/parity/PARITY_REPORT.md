# WorkBuddy Executor Next 功能对齐报告（2026-12-22 刷新）

- 日期：2026-12-22（UTC+08:00）
- 分支 / HEAD：`feature/full-functional-parity` / `3d92a57`
- 工作树：包含未提交实现；本报告对应当前工作树。
- 参考基线：`docs/parity/ACCEPTANCE_CRITERIA.md`、`docs/parity/LEGACY_FEATURE_INVENTORY.md`
- 当前矩阵：`docs/parity/FEATURE_PARITY_MATRIX.md`
- 最终全量计数：**最终全量计数以 `docs/reports/npm-test-full.txt` 冻结快照为准。**

## 1. 结论与状态统计

本轮刷新后，26 个 ID 保持稳定，状态统计为：

| 状态 | 数量 | ID |
| --- | ---: | --- |
| `NOT_STARTED` | 0 | — |
| `PARTIAL` | 13 | GOV-01、GOV-02、EXE-01、EXE-02、WS-01、WS-02、REC-01、HTTP-03、UI-01、SEC-01、OPS-01、PLG-01、OBS-01 |
| `IMPLEMENTED` | 0 | — |
| `VERIFIED` | 13 | TSK-01、TSK-02、TSK-03、TSK-04、REV-01、REV-02、REC-02、HTTP-01、HTTP-02、QTA-01、QTA-02、SKL-01、COLLAB-01 |
| `E2E_VERIFIED` | 0 | — |
| `BLOCKED` | 0 | — |
| **合计** | **26** | |

旧快照的 `NOT_STARTED 1 / PARTIAL 18 / VERIFIED 7 / E2E_VERIFIED 0` 已刷新为 `0 / 13 / 0 / 13 / 0 / 0`（顺序为 `NOT_STARTED / PARTIAL / IMPLEMENTED / VERIFIED / E2E_VERIFIED / BLOCKED`）。

需要明确口径：

- 13 个 `VERIFIED` 表示当前实现子集已在自动化或本机运行中通过，**不等于真实 WorkBuddy/DSH 宿主端到端完成**。
- 真实 Codex 本机任务 + 命令检查 + 确定性独立 reviewer + `accepted` 已作为真实子集证据记录；它覆盖的是 Codex CLI，不是 WorkBuddy/DSH，也不是 LLM reviewer E2E。
- 真实 WorkBuddy/DSH 宿主仍处于客观阻塞（BLOCKED）；真实计费、第二台物理机 V15、干净机真实 Windows 服务安装同样属于外部前提未具备。`BLOCKED` 状态计数为 0 的口径见第 5 节。
- 功能对齐不代表安全放行：最终冻结快照的独立安全复核结论为 **NO-GO**（C-01/C-02/H-01/H-02/M-06 关闭；H-04/H-05 High 与 H-03/M-01..M-05 残余，详见 `docs/audit/FINAL_SECURITY_VERIFICATION.md`）。本报告只统计功能实现/测试证据，不推翻安全结论。
- 最终 Node 全量为 `226 tests / 224 pass / 0 fail / 2 skip`，exit 0，duration `169670.0556 ms`；桌面协议 27/27，桌面构建 0 warnings / 0 errors。

## 2. 相对旧快照的 ID 变化

### 状态升级的 ID（6 个）

| ID | 旧状态 | 新状态 | 本轮证据与原因 |
| --- | --- | --- | --- |
| REC-02 | `NOT_STARTED` | `VERIFIED` | `src/recovery/service.mjs`、`routes.mjs`、CLI `wbx recovery` 已实现 list/get/show/observe/reconcile/close/action/verify；`test/recovery-operations.test.mjs` 7 项与 `test/recovery-http.test.mjs` 覆盖版本、`recoveryId`、幂等、审计与 HTTP 鉴权。 |
| REV-01 | `PARTIAL` | `VERIFIED` | `src/core/report-auth.mjs` 实现 `wbx-report/1` 签名信封、时间窗、nonce 重放校验与密钥轮换；`test/report-auth.test.mjs` 13 项、`test/report-auth-integration.test.mjs` 通过；调度器认证失败转为 unknown 且不释放容量。 |
| HTTP-01 | `PARTIAL` | `VERIFIED` | `--read-only` / `server.readOnly` / `WBX_READ_ONLY`、只读 405/`READ_ONLY_MODE`、只读跳过后台调度已落地；`test/http-readonly.test.mjs` 2 项覆盖代表性写方法、Allow、后台不启动、匿名 401、HEAD SSE 与回环 session 条件。 |
| QTA-02 | `PARTIAL` | `VERIFIED` | `src/resources/usage.mjs` 实现任务级归因、`quotaAdmissionRefs`、去重、多 attempt/币种聚合、重启保留与调用方账单对账；`test/usage-attribution.test.mjs` 12 项通过。真实供应商账单仍未验证。 |
| SKL-01 | `PARTIAL` | `VERIFIED` | `scripts/skills/skill-installer.mjs` 实现 plan/install/uninstall/restore、manifest 哈希、冲突/链接/备份校验与失败回滚；`test/installer-skills.test.mjs` 14 项及 V13 Skill 生命周期子项通过。真实宿主发现/执行仍未验证。 |
| COLLAB-01 | `PARTIAL` | `VERIFIED` | `src/plans/routing.mjs` 实现 manual/recommended/automatic 路由、候选提案、显式 `applyRecommendations`、价格/政策 fail closed 与旧表增量迁移；`test/plans-routing.test.mjs` 6 项、`test/plans.test.mjs` 10 项通过。跨主机共享队列/真实计费未验证。 |

### 状态未变但证据/缺口已刷新的 ID

- **EXE-02（PARTIAL）**：真实 Codex 本机 smoke 已 `accepted`（`docs/reports/real-codex-e2e.txt`），包含任务完成、命令检查、确定性 reviewer 与 `process_exit` 确认；真实 DSH Host 会话、插件 RPC、WorkBuddy Host 仍未验证。真实 Codex 子集不等于 WorkBuddy/DSH E2E。
- **REV-02（VERIFIED）**：真实 Codex 子集中的 `smoke-file-verifier` 独立确定性 review 通过；真实 LLM/外部 reviewer 质量仍未验证。
- **REC-01（PARTIAL）**：真实 Codex 子集提供 `process_exit` 确认停止证据；WorkBuddy/DSH 原生停止生产者与原生回执仍未验证。
- **HTTP-03（PARTIAL）**：Web 只读/演示模式、写入口禁用、任务 `task=`/hash 深链和模式切换关闭对话框已实现，`test/web-readonly.test.mjs` 2 项通过；但 `desktop/Program.cs` 仍直接 `Application.Run(new MainForm())`，单实例 Mutex 与 WinForms UI 自动化未完成。
- **OPS-01（PARTIAL）**：V13 本地 D/S 安装生命周期 8 项已通过（fake service、临时目录、配置/SQLite/MCP/release/Skill）；真实干净 Windows 机器服务安装、启动/重启/卸载回滚仍被外部环境阻塞，V15 第二台物理机测试因缺 `WBX_SECOND_MACHINE_EVIDENCE` 跳过。
- **OBS-01（PARTIAL）**：恢复 observe/close 的审计轨迹已由 `recovery-operations` 覆盖，资源观测含 `observedAt`；统一 `occurredAt`/`observedAt` 双时间、真实原生事件源与跨源保留仍未覆盖。
- **SEC-01（PARTIAL）**：回环 GET 才签发 `wbx_session` 的规则已实现并有测试；命名管道/Unix socket、OS ACL、真实密钥存储/隔离与原生插件信任边界仍未验证。
- **GOV-01、GOV-02、TSK-04、HTTP-02、WS-01、WS-02**：状态保持，缺口仍是旧客户端/Hub/SDK 互通、完整 gap DTO、显式 rename 双路径、扫描覆盖率/性能、反向代理部署等真实或历史边界。
- **TSK-01、TSK-02、TSK-03、QTA-01、PLG-01、UI-01、EXE-01**：状态保持，分别保留真实多入口并发、真实模型/计费上下文、原生会话生命周期、真实资源来源、插件 Host RPC/生命周期、WinForms 自动化与真实 WorkBuddy 生产者等缺口。

## 3. 最终测试与证据基线

| 证据 | 结果 | 证明范围 |
| --- | --- | --- |
| `docs/reports/npm-test-full.txt`（2026-12-22 19:08） | **226 tests / 224 pass / 0 fail / 2 skip**，exit 0，`duration_ms=169670.0556` | 完整 Node 套件（单元、集成、浏览器与验收）；这是当前最终全量计数。 |
| `docs/reports/source-snapshot-sha256.txt`（2026-12-22 19:08） | 源码 SHA-256 清单 | 冻结本次全量对应的源码快照；报告路径和哈希可用于复查。 |
| `docs/reports/desktop-test.txt` | 27/27 pass | `GatewayClient` 协议与客户端行为，不含 WinForms 界面自动化。 |
| `docs/reports/desktop-build.txt` | 0 warnings / 0 errors | 桌面 Release 构建通过。 |
| `docs/reports/real-codex-e2e.txt` | `state=accepted`、`accepted=true` | 真实 Codex CLI 本机任务 + 命令检查 + 确定性独立 reviewer + `process_exit` 停止确认子集。 |
| `docs/reports/acceptance-after-security-fixes.txt` | 23 tests / 22 pass / 0 fail / 1 skip（V15） | 较早的验收局部证据；未包含 V13，不作为最终全量计数。 |
| `test/acceptance/v13-install-lifecycle.test.mjs` | 8 项，D/S 本地层通过 | V13 脚本/本地安装生命周期；真实服务、干净机与 V15 属 R 外部层。 |

2 个跳过项说明：

1. **V15 真实第二台物理 Windows 机器**：缺少 `WBX_SECOND_MACHINE_EVIDENCE`，测试明确跳过；本地/CI 记录不得改标为第二机证据。
2. **Skill 只读 unlink 回滚条件分支**：当前文件系统环境允许 unlink 只读文件，`installer-skills.test.mjs` 的条件探测未触发回滚分支，测试按设计跳过；该分支的覆盖在允许只读 unlink 的环境里才能执行。

最终全量计数以 `docs/reports/npm-test-full.txt` 冻结快照为准；旧文档中的局部测试计数、旧 `VERIFIED` 数量与旧日期不再是当前结论。

## 4. 真实 Codex 子集证据

`docs/reports/real-codex-e2e.txt` 是当前工作树中可直接读取的真实运行记录，内容为 JSON：

- `host=codex`，`model=gpt-6.2-sol`；
- `taskId=task_c7255f59b196269b9cb7`，`attempt=att_020b91f787694a6489f6`；
- `state=accepted`，`accepted=true`，`attemptState=completed`；
- 结果通过写入隔离工作区的 `answer.txt` 验证 `CODEX_E2E_OK`；
- 命令检查 `status=passed`、`exitCode=0`；
- `semanticReview.ok=true`、`verdict=passed`、`independent=true`、`reviewer=smoke-file-verifier`；
- `stop.confirmed=true`、`source=process_exit`、`exitCode=0`。

这条证据支持的边界：

- 支持：真实 Codex CLI 在本机完成任务、命令检查通过、确定性独立 reviewer 通过、任务 `accepted`、命令退出确认。
- 不支持：真实 WorkBuddy 桌面 Host、真实 DSH Host/插件 RPC、真实 LLM 语义评审、真实供应商计费、第二台机器、干净机真实服务安装。
- 因此它被写入 EXE-02、REV-02、REC-01 的子集证据或缺口说明，不把 `E2E_VERIFIED` 从 0 上调，也不把任何 ID 的整体状态直接升为完整 E2E。

## 5. 客观阻塞与产品残余缺口（分开记录）

### 5.1 客观阻塞（外部环境/权限/依赖）

这些是外部前提未具备导致的阻塞，不把它们混同为矩阵中的产品未实现：

1. **真实 WorkBuddy 桌面 Host**：需要可用的真实客户端、已授权工作区、原生队列/会话/工具/停止回执；当前工作树没有真实 WorkBuddy E2E 证据。
2. **真实 DSH Host 与插件环境**：需要真实 DSH 进程加载插件并完成 Host RPC/会话事件；当前插件只在仓库内注册技能提供者，真实宿主环境未验证。
3. **真实供应商计费/余额/配额**：需要供应商账单或实时配额来源；QTA 证据仍是受控来源、合成快照与调用方对账，真实账单一致性未验证。
4. **第二台物理 Windows 机器（V15）**：缺少真实第二机与 `WBX_SECOND_MACHINE_EVIDENCE`，V15 明确跳过。
5. **干净 Windows 机器上的真实服务生命周期**：需要干净机、服务管理权限和真实服务管理器；V13 D/S 使用 fake runner/临时目录，真实安装、启动、重启、卸载回滚未验证。
6. **真实 LLM reviewer 与外部模型访问**：当前真实 Codex 子集使用确定性 `smoke-file-verifier`，真实 LLM 质量评价及原生报告生产未验证。

### 5.2 产品残余缺口（当前实现仍需补齐）

1. **WorkBuddy 原生生产链（EXE-01、REC-01）**：适配器只接受受控命令/结构化终止证据，缺少真实原生日志/会话/队列/工具与原生停止生产者；`hostVerified=false`。
2. **DSH 原生链（EXE-02）**：缺少真实 DSH Host 会话事件、预绑定之外的会话创建路径与插件 RPC 生产链；Codex CLI 子集已验证，DSH 部分仍待补齐。
3. **桌面与 Web 打开链（HTTP-03、UI-01）**：`desktop/Program.cs` 缺少单实例 Mutex；WinForms `NewTaskForm`/`MainForm` 自动化、关闭重开不丢后台等待、真实 WorkBuddy 进程接入未完成。Web 只读/任务深链本身已落地。
4. **插件生命周期（PLG-01）**：当前仅注册技能 provider；健康、会话、模型、配额、取消等 Host RPC，以及安装/启用/停用/升级生命周期未实现。
5. **本机安全边界（SEC-01）**：命名管道/Unix socket、OS ACL、真实密钥存储与隔离、原生插件信任边界未覆盖；当前只验证回环 HTTP session、Host/Origin、路径与脱敏。
6. **报告认证的运行运维（REV-01）**：默认 `MemoryNonceStore` 是进程内状态；跨重启 nonce 去重、密钥持久化/轮换运维、真实原生报告生成未覆盖。
7. **观测双时间与跨源关联（OBS-01）**：统一 `occurredAt`/`observedAt`、真实原生事件源、跨源保留/关联与操作级原生观测未完成；本地恢复审计已接入。
8. **兼容与部署边界（GOV-01、GOV-02、TSK-04、HTTP-02、WS 项）**：旧 SDK 包/Hub 真实互通、完整 legacy gap DTO、显式 rename 双路径、扫描覆盖率/性能、生产反向代理部署未验证。
9. **计费对账产品侧（QTA-02）**：`reconcileUsageWithBill` 仅校验调用方提供的账单行，未宣称供应商验证；真实供应商适配仍需外部数据和对账路径。
10. **技能真实宿主发现/执行（SKL-01）**：本地安装、备份/恢复、manifest 与包一致性已验证；真实 WorkBuddy/DSH 的发现、启用、执行仍归外部宿主与 EXE 项。
11. **跨角色真实协作（COLLAB-01）**：本地路由模式、候选提案、容量与计划推进已验证；WorkBuddy+DSH 跨主机共享队列、真实计费/配额与并发策略未验证。

### 5.3 关于 `BLOCKED` 状态计数

状态表中的 `BLOCKED` 仍为 0。当前没有把包含本地已实现子集和本地残余的 ID 整体归为纯外部阻塞；上节 5.1 的外部硬阻塞已逐项列出并回填到对应 ID 的剩余缺口。这样保留了 `VERIFIED`（本地子集）、`PARTIAL`（仍有本地或外部缺口）和客观阻塞之间的区别，避免把“本地 D/S 通过”误写成完整 E2E。

## 6. 残余风险

- **范围风险**：`VERIFIED` 是本仓库当前实现子集的自动化/本机证据；把它解读为真实 WorkBuddy/DSH 生产等效会高估完成度。
- **测试跳过风险**：最终 2 skip 一项是真实 V15 第二机证据缺失，一项是 Skill 只读 unlink 条件分支未触发；这两处仍保留在风险清单。
- **认证运维风险**：默认内存 nonce store 对跨重启重放与真实密钥运维的保障不足，需在后续产品化中补齐。
- **V13 仿真风险**：V13 fake service/临时目录通过不等同真实 Windows 服务管理器、权限、重启与卸载回滚通过。
- **桌面风险**：27 个桌面协议测试没有驱动 WinForms；单实例、关闭重开、后台原生等待与真实 WorkBuddy 进程接入仍未验证。
- **真实 Codex 风险**：真实 Codex 记录为单机 smoke，reviewer 是确定性 `smoke-file-verifier`；真实 LLM 评审质量、更复杂任务与真实计费未覆盖。
- **环境风险**：当前分支 HEAD `3d92a57` 只作锚点，工作树含未提交实现；源码哈希清单可用于复核，但后续源码变化会让本报告数字与状态过期，需要重新冻结测试。

## 7. 变更范围与复现

本次文档子任务仅改写：

- `docs/parity/FEATURE_PARITY_MATRIX.md`
- `docs/parity/PARITY_REPORT.md`

未修改源码、测试、其它文档，未 commit、未 push。`docs/reports/npm-test-full.txt` 与 `docs/reports/source-snapshot-sha256.txt` 由主线程冻结并用作本报告证据；本报告只读取并引用它们。

复查入口：

- 最终全量：`docs/reports/npm-test-full.txt`（226/224/0/2，exit 0）。
- 源码哈希：`docs/reports/source-snapshot-sha256.txt`。
- 桌面：`docs/reports/desktop-test.txt`（27/27）、`docs/reports/desktop-build.txt`（0 warnings/0 errors）。
- 真实 Codex 子集：`docs/reports/real-codex-e2e.txt`。
- V13 本地 D/S：`test/acceptance/v13-install-lifecycle.test.mjs`（8 项）。
- 较早验收：`docs/reports/acceptance-after-security-fixes.txt`（23 tests，1 skip，未含 V13；仅历史局部证据）。
