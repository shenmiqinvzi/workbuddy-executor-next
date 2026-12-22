# 需求分析

## 1. 目标与范围

`workbuddy-executor-next` 是一个独立重建的本地优先任务网关，面向个人开发、科研辅助、多智能体协作与教学演示。它把不同执行器（本地演示、真实 CLI 子进程、HTTP Bridge）接入同一套异步任务模型，提供 HTTP/SSE、MCP stdio、命令行与 Windows 桌面工作台。

本需求依据：

1. 项目负责人 2026-12-22 的全自主重建任务书（`m00001`）。
2. 公开接口与行为层需求：旧项目 README、验收场景与接口标题仅用于梳理**外部协议与功能需求**，不作为源码复制来源。
3. 实际运行环境：Windows 11、Node.js v24.19.0、.NET SDK 10.0.401、SQLite 内置模块。

## 2. 角色与用例

| 角色 | 目标 | 主要入口 |
| --- | --- | --- |
| 任务提交者 | 显式选择执行器/模型/推理强度，提交异步任务并等待结果 | Web 工作台、CLI、桌面端、MCP |
| 运维/使用者 | 检查环境、恢复中断任务、查看统计与日志 | `wbx doctor`、`/health`、`/stats` |
| 审查者 | 查看检查与审查，执行独立验收或返工 | 工作台/API `reviews`、`accept`、`rework` |
| 外部 Agent | 通过 MCP 调用任务能力 | `wbx mcp` 换行分隔 JSON-RPC |
| 执行器适配者 | 提供 CLI 或 HTTP Bridge，承接模型调用 | 配置 `executors.*` |

关键用例：

- UC-01 初始化配置并运行健康检查；
- UC-02 显式选择模型后创建任务，观察排队/运行/完成；
- UC-03 取消、等待输入、恢复、截止与并发控制；
- UC-04 任务成功后运行命令检查，独立审查通过后验收；
- UC-05 检查失败触发返工，历史 attempt 与审查留痕；
- UC-06 重启恢复：等待输入任务保留，不可确认的在途任务标记 `unknown`；
- UC-07 通过 MCP、SSE 与桌面客户端查看/控制任务；
- UC-08 越界写文件、符号链接或路径穿越被拒绝并记录证据。

## 3. 功能需求

| ID | 需求 | 验收要点 | 实现位置 |
| --- | --- | --- | --- |
| FR-01 | MCP Gateway | `initialize`/`tools/list`/`tools/call`，stdout 仅协议 JSON | `src/gateway/mcp.mjs` |
| FR-02 | 任务生命周期 | queued/running/waiting_input/needs_review/accepted/cancelled/failed/expired/unknown；非法转换被拒绝 | `src/core/task-service.mjs` |
| FR-03 | 幂等与并发 | `operationId` 幂等，冲突载荷报错；并发上限与队列 | `src/core/task-service.mjs`, `scheduler.mjs` |
| FR-04 | 取消、停止确认与恢复 | 区分排队取消、运行中确认停止、输入等待恢复、人工确认停止 | 同上 |
| FR-05 | 执行器适配 | local/http-bridge/CLI 子进程；取消时回收子进程 | `src/executors/*` |
| FR-06 | 工作空间保护 | 根目录限制、拒绝穿越/绝对路径/符号链接逃逸；快照与作用域校验 | `src/core/workspace.mjs`, `workspace-guard.mjs` |
| FR-07 | 自动检查 | 命令检查、cwd 限制、超时、输出截断、环境变量过滤、证据 | `src/core/checks.mjs` |
| FR-08 | 独立审查与验收 | 检查生成 `system:command-checks` 审查；仅最新 revision 可验收 | `src/core/task-service.mjs` |
| FR-09 | 模型与价格透明 | 显式选择；未知价格显示为未知；免费必须显式零价 | `src/config.mjs`, CLI, Web, MCP |
| FR-10 | 额度查询 | 多执行器聚合，未知值不转成 0 | `src/core/quota.mjs` |
| FR-11 | 持久化与恢复 | SQLite 记录任务/事件/操作/审查/检查；重启恢复规则确定 | `src/db/database.mjs` |
| FR-12 | 日志与观测 | 结构化日志、健康、统计、事件流 | `src/logger.mjs`, `http-server.mjs` |
| FR-13 | Web 工作台 | 任务/详情/操作/表单/SSE 刷新/本地 token 输入 | `src/web/*` |
| FR-14 | Windows 桌面端 | WinForms 客户端：连接、列表、创建、详情、取消/恢复/验收、事件流 | `desktop/*` |
| FR-15 | 安装与启动 | `wbx init/doctor/serve/workbench/mcp`，健康检查 | `src/cli.mjs`, `doctor.mjs` |
| FR-16 | 独立审计 | 来源/相似度/许可证清单脚本；不伪造结论 | `scripts/*`, `docs/reports/*` |

## 4. 非功能需求

| ID | 需求 | 验证方式 |
| --- | --- | --- |
| NFR-01 | 可维护：无运行时 npm 依赖，模块边界清晰 | `package.json`、`docs/ARCHITECTURE.md`、代码审查 |
| NFR-02 | 安全：默认回环监听；token 校验；路径与符号链接防护；子进程环境过滤 | 安全测试、配置检查 |
| NFR-03 | 可靠性：状态持久化；重启恢复；停止超时进入 `unknown` | `runtime.test.mjs`、进程取消测试 |
| NFR-04 | 可观测：健康/统计/事件/日志可追踪 | 手动 API + 自动化测试 |
| NFR-05 | 兼容：Windows 路径、`cmd.exe` 批处理、CRLF、PowerShell | 跨平台路径逻辑与 Windows 实测 |
| NFR-06 | 性能：本地持久化任务创建 P95 < 20 ms（200 次微基准） | `docs/PERFORMANCE.md`（实测） |
| NFR-07 | 可复现：测试与审计有命令、环境与产物 | `docs/TEST_REPORT.md`、`docs/reports/*` |

## 5. 约束与明确未完成项

- 旧仓库及上游基线没有明确开源许可证；新项目只依据接口/行为需求独立编码，不复制受限源码，也不继承旧 Git 历史。
- 当前不能声明严格“隔离洁净室”：同一负责人会话阅读过旧文档与目录清单以确定兼容性边界。详见 `docs/PROVENANCE.md`。
- 原生 macOS WorkBuddy 桌面队列、LaunchAgent 持久服务、原生会话即时唤醒、DeepSeek 插件安装、旧 Agent Hub 全部 `/v1` 接口与 JS SDK 未实现。它们依赖不可用平台或授权不清的旧资产，需后续在明确许可与环境下另行设计。
- 尚未发布到任何远程 Git 托管；发布前需负责人复核许可证与来源审计。

## 6. 验收基线

本轮验收以本仓库实际运行结果为准：

- `npm test`：32/32 通过；
- `npm run test:desktop`：7/7 通过；
- `npm run audit:legacy`：精确匹配 0、高相似匹配 0、旧标识 0（辅助证据）；
- `npm run licenses`：npm 依赖 0、NuGet 包 0；
- `npm run benchmark`：见 `docs/PERFORMANCE.md`。
