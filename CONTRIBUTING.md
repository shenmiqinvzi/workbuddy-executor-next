# 贡献指南

## 1. 适用范围

欢迎修复缺陷、改进文档、增加兼容测试或实现新的执行器适配器。提交前请先阅读 `README.md`、`docs/PROJECT.md`、`docs/PROVENANCE.md` 与 `docs/TEST_REPORT.md`。

## 2. 开发环境

- Node.js ≥ 22.13（本仓库在 Node.js 24.19.0 上验证），ES Modules；不引入运行时 npm 依赖；
- Windows 桌面端需要 .NET SDK 10（`net10.0-windows`、WinForms）；
- Git。

快速验证：

```powershell
npm test
npm run test:unit
npm run test:acceptance
npm run test:all
npm run audit:legacy
npm run licenses
npm run benchmark
```

`npm test` 运行全部 Node 测试（单元 `test/*.test.mjs` + 验收 `test/acceptance/*.test.mjs`）；`npm run test:desktop` 单独运行 Windows 桌面协议测试；`npm run test:all` 为 Node 测试加桌面测试。测试数量以完整的 `docs/reports/npm-test-full.txt` 为准，不能从旧文档复制或自行编造。

## 3. 代码规范

1. **先读后改**：修改核心状态机、调度器或安全边界前，先阅读 `docs/ARCHITECTURE.md` 与对应测试。
2. **零运行时依赖**：不要随意向 `dependencies`/`devDependencies` 添加第三方包；确需引入须单独说明许可证并更新 `THIRD_PARTY_NOTICES.md`、许可证清单与来源审计。
3. **状态机与并发**：不得绕过 `TaskService` 的期望 revision/attempt 校验；运行中任务取消必须有停止证据，不可确认时按 `unknown`/`waiting_stop` 规则处理，禁止伪造成功。
4. **工作空间安全**：路径与 cwd 校验必须走 `WorkspaceGuard`；不得用简化字符串包含替代路径分段边界判断。
5. **显式模型选择**：不得隐式选择默认/未知价格模型；未知价格不能折算为零，免费模型需显式零价配置。
6. **接口兼容性**：新增/修改 HTTP、SSE、MCP、CLI 或执行器契约时，同步更新 `docs/INTERFACE.md` 与测试。
7. **文档一致**：涉及行为、表结构、目录、命令或测试数字的变更，应同步修正 README 与 `docs/`；不要写无法验证的“已完成”。
8. **语言**：中文文档为主，代码标识符、路径、命令与协议字段保留原文。

## 4. 测试要求

- `npm test` 中的自动化断言必须全部通过；新增功能/修复应有对应回归测试。`test/acceptance` 中依赖真实环境自动通过的项应如实标注 `skip`，例如 V15 需要第二台真实 Windows 物理机证据。
- 涉及 Windows 桌面协议层时运行 `npm run test:desktop`；需要一次跑完 Node 与桌面测试时运行 `npm run test:all`。
- 涉及状态机/恢复/取消逻辑时至少覆盖：正常路径、非法转换、冲突 revision、重启/租约恢复、停止证据。
- 涉及兼容层时同时验证 `/v1` HTTP、旧 MCP 工具、JS 客户端和共享 `TaskService`/SQLite 状态；宿主专属且无法安全映射的工具必须显式返回 `UNSUPPORTED_LEGACY_TOOL`，不要伪造成功。
- 不要使用 mock 成功结果替代真实 HTTP、SQLite、子进程或 SSE 路径；如确需伪造外部服务，仅限测试替身，并在测试名/文档中说明边界。自动化测试通过不等于真实 Codex/WorkBuddy/DSH 宿主、第二台物理机或外部审查模型 E2E 通过。
- 性能基准只代表本地微基准，不得冒充端到端模型性能。

## 5. 提交与评审

推荐提交信息格式：`类型(范围): 摘要`，例如：

```text
fix(task-service): 阻止非独立审查授权验收
feat(executor): 增加进程执行器停止证据校验
docs(provenance): 更新来源审计结果
```

提交应说明：做了什么、为什么、如何验证。禁止编造测试通过记录或手工修改 Git 历史。评审时按 `docs/PROVENANCE.md` 的审计口径核对新增文件；外部来源不明素材不得合并。

## 6. 来源与合规

- 不得从历史 `workbuddy-executor-community` / `codex-workbuddy-gateway` 或任何许可证不清的来源复制源码、测试、截图、字体或文档正文。
- 如要实现兼容行为，请以公开协议和独立编写的需求/测试为依据；在说明中标注来源边界。
- 不得引入真实密钥、个人隐私路径、账号凭据或客户数据。
- 仓库已配置 GitHub `origin`，当前在 `feature/full-functional-parity` 分支开发；新增/更改远端、推送、合并、打标签或分发构建产物前须经项目负责人确认，并重跑来源审计与许可证清单。本地测试通过不代表合并/发布验收完成。

## 7. 已知限制的维护方式

未实现、仅兼容映射或仍缺真实验证的功能（原生 WorkBuddy 桌面队列、macOS LaunchAgent、TLS/RBAC、完整旧 Agent Hub 行为、真实宿主端到端等）见 `docs/FEATURE_MATRIX.md` 与 `docs/THESIS.md`。新增实现后请更新能力表并附自动化测试与真实验证证据，区分“已实现并自动化”与“真实环境仍 BLOCKED”；不要把限制描述悄悄改为已完成，也不要宣称全量兼容。

## 8. 安全披露

发现路径穿越、鉴权绕过、命令注入、子进程逃逸或敏感信息泄漏时，请优先私下联系项目负责人，避免在公开 Issue 中附带可直接利用的完整载荷或真实数据；修复后补充回归测试与审计说明。
