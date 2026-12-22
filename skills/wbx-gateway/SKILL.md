---
name: wbx-gateway
description: "通过 MCP stdio 或 Node CLI 操作本地 WorkBuddy Executor（WBX）网关：读取健康、模型与工作空间，创建任务，跟踪执行，处理取消、确认停止、返工、验收与审查，并导出任务事件。"
whenToUse: "当用户要使用、接入或排查 WorkBuddy Executor / wbx 网关，或需要以本地持久化队列执行任务、通过 MCP 暴露任务工具时使用。"
version: 0.1.0
---

# WorkBuddy Executor 网关（WBX）

WorkBuddy Executor 是一个本地 Node.js 网关：SQLite 持久化任务、显式模型选择、串行队列、任务契约与人工审查。它不是一个模型服务；任务实际由配置的执行器（本地演示、HTTP bridge 或子进程 CLI）执行。

本 skill 有两类入口：**MCP stdio server**（供编码代理调用）和 **`bin/wbx.mjs` CLI**（供人/脚本调用）。默认监听 `127.0.0.1:18765`，API 基址 `/workbench/v1`，健康检查为 `GET /health`。

## 先选运行模式

同一个 `dataDir` 只允许一个网关实例持有运行锁。因此两种接入方式互斥，选择一种：

- **HTTP 服务模式**：`node bin/wbx.mjs serve --config <WBX_CONFIG>`。用于浏览器工作台、HTTP API，以及客户端已经运行时的普通 CLI 调用。健康检查为 `GET /health`。
- **MCP stdio 模式**：由 MCP 客户端启动 `node bin/wbx.mjs mcp --config <WBX_CONFIG>`。它也创建完整运行时、启动调度器并持有同一个运行锁；不要在服务模式下再同时启动它。若已安装用户级服务，先停止服务，退出 MCP 客户端后再启动服务；或者给 MCP 单独配置一份 `dataDir`。

开始前：

1. 确认 `<WBX_CONFIG>` 指向目标配置；运行 `node bin/wbx.mjs doctor --config <WBX_CONFIG>` 检查配置与数据目录。HTTP 模式下再确认 `http://127.0.0.1:18765/health`；MCP 模式下使用 `wbx_health`。
2. 读取可用选择：`node bin/wbx.mjs models --config <WBX_CONFIG>`，或 MCP `wbx_list_models`；通过 `wbx_list_workspaces` 查看工作空间。
3. 配置文件与 token 属于本机敏感材料。不要把 token 值、环境变量或完整配置写进回答、提交和日志；只引用路径。MCP stdio 不走 HTTP Bearer token，但同样拥有配置与数据库访问能力，只配置给可信客户端。

## 核心规则

- **模型必须显式选择**：每次派工给出 executor / connection / provider / model / reasoning。不要自行填入默认模型；必须来自 `models` 或 `list_models` 的输出。
- **价格未知不等于免费**：只认可 `pricing.known: true` 的单价。`known: false` 必须向用户说明未知；免费必须有明确的全零单价。
- **工作空间必须在允许根目录内**：派工前确认 `workspace` 在 `workspaceRoots` 下；不确定就先列工作空间。不要编辑任务作用域 `scope` 之外的路径。
- **使用幂等标识**：创建与状态变更提供稳定且唯一的 `operationId`；同一意图重试时复用同一个 `operationId`，不要用新 ID 重复创建。
- **尊重状态机**：取消是请求，运行中的任务需要 `wbx_confirm_stop` 提供停止证据；人工审查与验收属于用户决策，不要替用户自动通过或自动返工。
- **MCP stdout 只传输协议**：stdio 模式不输出日志或调试文本；日志只去 stderr 或网关日志文件。改代码调试时也不要向 stdout 写额外内容。
- **返回真实状态**：健康检查失败、MCP 返回错误或状态为 `unknown` 时如实报告；不要把“已提交”说成“已完成”。

## MCP 接入

网关自带 MCP server，使用换行分隔 JSON-RPC（stdio）：

```bash
# 先停止同一 dataDir 上的 serve 或用户级服务
node scripts/install/service-cli.mjs stop --config <WBX_CONFIG>
node <WBX_ROOT>/bin/wbx.mjs mcp --config <WBX_CONFIG>
```

`mcp` 模式自己持有运行锁并运行调度器；客户端退出时它随之退出。不要同时保留一个 `serve` 或已启动的用户级服务占用同一 `dataDir`，否则后启动的一方会报运行锁冲突。

先通过客户端的 MCP 配置指向上述 command/args，再重启客户端。合并式配置脚本会保留其它 MCP server，并在覆盖时备份：

```bash
node <WBX_ROOT>/scripts/mcp/configure.mjs \
  --client cursor --gateway-config <WBX_CONFIG>
```

`--client` 支持 `cursor`、`vscode`、`claude`、`codex`、`dsh`，以及已有 JSON 文件的 `json`（配合 `--client-config`）。先加 `--dry-run` 查看计划。配置字段和手工 JSON/Toml 结构见 [references/mcp.md](references/mcp.md)。

MCP 工具（参数以 `tools/list` 的 `inputSchema` 为准）：

- 只读：`wbx_health`、`wbx_list_tasks`、`wbx_get_task`、`wbx_list_models`、`wbx_quota`、`wbx_stats`、`wbx_list_workspaces`、`wbx_export_task`。
- 任务生命周期：`wbx_create_task`、`wbx_cancel_task`、`wbx_confirm_stop`、`wbx_resume_task`、`wbx_rework_task`、`wbx_accept_task`、`wbx_create_review`。

`wbx_create_task` 接受 `{ operationId, contract }`。`contract` 至少包含 `title`、`objective`、`workspace`、`execution`；可选 `scope`、`checks`、`maxAttempts`、`timeoutSeconds`、`collaboration`、`policy`、`metadata`。其中：

```json
{
  "title": "任务标题",
  "objective": "可验收的目标与约束",
  "workspace": "<允许根目录内的绝对路径>",
  "scope": ["relative/path/**"],
  "execution": {
    "executorId": "<来自 models 输出>",
    "connectionId": "<来自 models 输出>",
    "providerId": "<来自 models 输出>",
    "modelId": "<来自 models 输出>",
    "reasoningEffort": "<已支持的推理强度>"
  }
}
```

不要凭空补造 `checks`、`policy` 或审查字段；以当前运行版本的 `tools/list` 和契约校验反馈为准。若 MCP 客户端不便于提交完整契约，可先用下文的 CLI 创建，再用 MCP 读取和控制。

## CLI 路径

```bash
# 诊断与模型
node bin/wbx.mjs doctor --config <WBX_CONFIG>
node bin/wbx.mjs models --config <WBX_CONFIG>

# 创建并等待（--confirm 表示已核对精确模型与价格）
node bin/wbx.mjs task create --config <WBX_CONFIG> \
  --title "任务标题" --objective "目标与验收条件" \
  --workspace <工作空间路径> --scope "src/**" \
  --executor <executorId> --connection <connectionId> \
  --provider <providerId> --model <modelId> --reasoning <effort> \
  --operation-id <稳定操作ID> --confirm

# 以 JSON 契约创建
node bin/wbx.mjs task create --config <WBX_CONFIG> --file <contract.json> --confirm
```

`mcp` 模式和带 `--wait` 的 CLI 创建会获取运行锁，不能与 `serve` 或已启动服务同时使用。普通创建（不带 `--wait`）写入数据库，由正在运行的调度器接手；随后用查询命令读取状态。

创建前不带 `--confirm` 的调用会展示选中的模型并要求确认，这是刻意设计。不要让脚本无条件添加 `--confirm`；先核对 `models` 输出和价格。更多命令、查询与失败恢复示例见 [references/cli.md](references/cli.md)。

## 任务工作流

1. 调用 `wbx_health`，失败则停止并报告服务状态。
2. 调用 `wbx_list_models` 与 `wbx_list_workspaces`，选择明确的模型组合与工作空间；向用户展示模型与价格状态。
3. 创建任务（CLI 或 `wbx_create_task`），保存返回的 `taskId` 和合同版本/修订号。
4. 用 `wbx_get_task` 或 `wbx_list_tasks` 跟踪；不要高频轮询，按工具返回的状态与允许动作推进。
5. 需要取消时用 `wbx_cancel_task`；出现待确认停止时，只依据真实停止证据调用 `wbx_confirm_stop`。
6. 审查/验收/返工按用户指令执行，并携带当前 `expectedRevision` 等并发保护字段；不要覆盖他人的新修订。
7. 需要交付记录时调用 `wbx_export_task`；事件导出包含运行证据，检查后再分享。

## 运维与接入脚本

这些脚本由仓库提供，均支持先 dry-run：

```bash
# 用户级服务（Windows 任务计划 / macOS LaunchAgent / Linux systemd --user）
node scripts/install/service-cli.mjs status --config <WBX_CONFIG>
node scripts/install/service-cli.mjs install --config <WBX_CONFIG> --dry-run

# 配置备份/恢复/回滚
node scripts/upgrade/config-cli.mjs backup --config <WBX_CONFIG>
node scripts/upgrade/config-cli.mjs rollback --config <WBX_CONFIG> --backup <备份ID> --force

# SQLite 备份/恢复/回滚（先停网关）
node scripts/migrate/sqlite-backup.mjs backup --config <WBX_CONFIG>
node scripts/migrate/sqlite-backup.mjs rollback --config <WBX_CONFIG> --force
```

细节、安全边界和恢复前置条件见 [references/operations.md](references/operations.md)。服务安装不会自动完成 CDN、反向代理或外部网络配置。

## 故障处理

- 连不上：检查网关进程、`server.host`/`server.port`、token；不要先改配置或删除数据库。
- `MODEL_SELECTION_REQUIRED`：缺少五个显式选择字段，回到 `models` 输出重选。
- `CONFIRMATION_REQUIRED`：核对选中的模型和价格后，由用户确认再重试。
- MCP 没有工具：检查客户端配置中的 command/args 是否指向本仓库的 `bin/wbx.mjs`，配置是否传入 `--config`，然后重启客户端。
- 工具返回校验错误或版本冲突：读取 `wbx_get_task` 最新状态和 `allowedActions`，不要重复提交旧修订。
- 数据库恢复：先停网关并确认没有活动实例；备份和回滚脚本会拒绝在活动锁上覆盖。

## 参考

- [MCP 客户端配置](references/mcp.md)
- [CLI 配方](references/cli.md)
- [安装、升级与备份恢复](references/operations.md)
- 配置模板：[templates/wbx.config.template.json](templates/wbx.config.template.json)
- 通用 MCP server 片段：[templates/mcp-server.json](templates/mcp-server.json)
