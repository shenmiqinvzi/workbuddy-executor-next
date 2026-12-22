# 使用与运维指南

本指南面向 `workbuddy-executor-next` 的本地操作者，覆盖安装、令牌、任务生命周期、人工确认、独立语义审查、协作计划、资源观测和旧接口。适用于分支 `feature/full-functional-parity`，**不是正式稳定版发布文档**。当前仓库版本号为 `0.1.0`。

## 1. 环境与初始化

要求 Node.js `>= 22.13.0`（使用内置 `node:sqlite`、`fetch` 与 `node:test`）。Node 侧零第三方 npm 依赖，不需要 `npm install`。Windows 桌面客户端还需要 .NET 10 SDK，且只支持 Windows。

以下命令均在仓库根目录执行；`wbx` 是 `bin/wbx.mjs` 的 bin 名，未做全局安装时使用 `node bin/wbx.mjs`。

```powershell
node --version
node bin/wbx.mjs --help
node bin/wbx.mjs init --dir <gateway-dir>
node bin/wbx.mjs doctor --config <gateway-dir>/wbx.config.json
```

`init --dir <gateway-dir>` 在该目录生成 `wbx.config.json` 并创建 `data/`。`--config <path>` 可指定其它配置文件路径；已有配置时需显式加 `--force`，不会询问确认。初始化不会删除已有历史数据，但 `--force` 会覆盖配置文件。

默认配置的关键点：

- 网关绑定 `127.0.0.1:18765`，`dataDir` 为相对配置目录的 `./data`。
- `maxConcurrent` 为 `1`；可调，但增大并发会同时增加本机进程与文件访问压力。
- 认证使用 `data/token`，可用 `auth.token` 或 `auth.tokenFile` 修改。
- 默认启用 `demo` 执行器。它只是本地确定性测试替身，**不是模型，也不产生真实工作成果**；任务视图会标记 `demo=true`。接入真实执行器前，请禁用或替换 `demo`。
- 默认执行器 `codex` 为禁用状态，`workbuddy`/`dsh` 示例为 HTTP Bridge 占位，不能仅凭启用就视为真实宿主已连通。

启动服务：

```powershell
node bin/wbx.mjs serve --config <gateway-dir>/wbx.config.json
node bin/wbx.mjs workbench --config <gateway-dir>/wbx.config.json
```

`serve` 在当前终端前台运行；`workbench` 额外尝试打开浏览器。终端会打印工作台地址、API 基址和令牌来源，但不会回显令牌值。健康检查地址为 `/health` 和 `/workbench/v1/health`。

`serve/workbench` 可附带的运行参数：

```text
--host <host> --port <port> --data-dir <dir>
--read-only --no-scheduler
```

`--read-only` 是 HTTP 网关只读模式：不启动调度、恢复、计划自动推进或后台资源采集，并阻止 HTTP 写请求与 Web 写操作；直接在本机终端执行 CLI 命令仍是另一个受信任操作者路径。`--no-scheduler` 只禁用后台调度，仍需按需驱动任务。不要在已有网关运行时再用不同参数启动第二个网关写入同一数据目录。

配置了真实执行器后，用 `node bin/wbx.mjs models --config <gateway-dir>/wbx.config.json` 查看模型目录。任务必须显式选择模型，不存在“默认最新模型”：

```json
{
  "executors": {
    "my-adapter": {
      "type": "codex",
      "enabled": true,
      "command": "<实际宿主可执行文件>",
      "args": ["<宿主实际参数>"],
      "models": [
        {
          "id": "<实际模型 ID>",
          "reasoningEfforts": ["<实际推理档位>"],
          "pricing": {
            "known": true,
            "inputPerMillion": 0,
            "outputPerMillion": 0,
            "currency": "<币种>"
          }
        }
      ]
    }
  }
}
```

上例仅说明字段结构，不能作为已兼容某个真实宿主的配置。`type` 可为 `process`、`codex`、`http-bridge`、`local`、`workbuddy`、`dsh`；各原生适配器需要宿主实际支持的命令参数或 HTTP 协议。真实 Codex/WorkBuddy/DSH 的登录、模型目录、执行和取消尚未在本仓库完成端到端验证。`pricing.known=false` 表示价格未知，**不等于免费**。

## 2. 本地 Web 会话与令牌处理

- API 客户端使用 `Authorization: Bearer <token>`；浏览器通过本地 Web 会话 cookie 访问工作台。无管理令牌的浏览器会话是**回环来源专用**的本机体验，不是把网关公开到网络后的认证方案。
- 非回环部署要求客户端使用 Bearer 令牌，或在前面放置完成认证的反向代理；本仓库未提供内置 TLS，也未支持/验收远端浏览器会话。
- 令牌文件默认位于 `dataDir/token`。首次需要令牌时，若文件和 `auth.token` 都为空，运行时会生成随机令牌并写入文件，尝试限制为仅所有者可读写；在 Windows 上实际 ACL 取决于文件系统与运行账户。
- `auth.token` 优先于 `auth.tokenFile`。两者都配置时，不要误以为改文件会换掉令牌。
- 不要把令牌写进任务标题、目标、检查命令、URL 查询参数、提交记录、截图或日志。旧 `/v1` 兼容层为兼容旧客户端接受查询参数令牌，但应优先使用 Authorization 头，避免 URL 进入日志和浏览器历史。
- 导出、备份、数据库、日志和任务事件都可能包含任务正文与结果。按敏感数据处理 `dataDir` 与备份目录；应用未对静态数据加密。
- 停止访问并紧接启动的工作台会话保存在网关内存中；网关重启后需重新建立会话。

令牌轮换建议：停止使用该数据目录的网关/MCP，替换 `auth.tokenFile` 内容（或用受保护的密码管理器生成新随机值并写入），确认没有其它明文 `auth.token` 覆盖它，再重启服务。旧的 Bearer 令牌和浏览器会话随之失效。不要把令牌放入命令参数后留在 shell 历史中。

## 3. 创建任务与模型确认

直接创建任务时，需要标题、目标、工作区及完整的显式模型选择：

```powershell
node bin/wbx.mjs task create --config <gateway-dir>/wbx.config.json `
  --title "Demo" --objective "Write the local demo artifact" --workspace "." `
  --scope "demo-output.txt" `
  --executor demo --connection local --provider demo --model demo-model --reasoning none `
  --check-json '[{"name":"node-ok","executable":"node","args":["-e","process.exit(0)"]}]'
```

这条命令会先输出选中模型与价格信息，然后因未确认而退出。复核确实选中了所需模型（尤其是价格是否为未知）后，重新执行同一命令并加 `--confirm`。没有 `--confirm` 时不会派工。这个“创建确认”是防误选模型的本地步骤，不替代独立审查或停止确认。

也可以把完整任务契约放在 JSON 文件中，用 `task create --file <task.json> --confirm` 创建；任务契约字段以 `src/core/contract.mjs` 的规范化为准。检查项字段是 `name`、`executable`、`args`、`cwd`、`timeoutSeconds`、`inputs`，不是 `command`。检查默认在工作区内以相对 `cwd` 执行，`cwd` 不得逃出工作区。

`--wait` 会在当前 CLI 进程内启动调度并等待，最多等待 `--wait-seconds`（默认 30 秒）。它与网关/MCP 使用同一个实例锁，**网关或 MCP 运行期间不要用 `--wait`**；通常应让常驻服务调度，再用 `task show` 查看。

## 4. 任务生命周期与停止确认

任务状态来自 `src/core/task-service.mjs`：

`queued` → `running` → `waiting_input` / `waiting_stop` / `needs_review` → `accepted` / `failed` / `cancelled` / `expired`；其中 `unknown` 可经确认后进入 `queued`、`failed`、`cancelled` 或 `expired`。

- **queued / running**：等待或正在执行。租约过期或进程重启后若无法证明执行器已停止，会转为 `unknown`。
- **waiting_input**：执行器请求输入。用 `task resume <id> --revision N --input "<text>"` 提交，不能凭空改成运行中。
- **waiting_stop**：已请求取消/超时，或在停止证明完成前处于等待。它仍可能占用并发槽位。
- **unknown**：网关不知道执行器是否已经停止。必须先独立核实进程/宿主会话状态，再执行停止确认；不会因为“浏览器关了”或“任务超时”就假定已停止。普通任务状态轮询不会自动让它通过。
- **needs_review**：执行已结束，等待检查与审查。所有检查通过、最新审查为 `passed` 且 `independent=true` 后，才能验收。
- **accepted / cancelled / failed / expired**：终态。失败任务在剩余尝试次数与期限内可 `rework`；`needs_review` 也可重新交付一轮。`resume` 只用于 `waiting_input`。

常用命令（`<task-id>` 和 `<revision>` 从 `task show` / `task list --json` 获取）：

```powershell
node bin/wbx.mjs task list --config <gateway-dir>/wbx.config.json --state needs_review
node bin/wbx.mjs task show <task-id> --config <gateway-dir>/wbx.config.json
node bin/wbx.mjs task cancel <task-id> --revision <revision> --reason "operator cancel" --config <gateway-dir>/wbx.config.json
node bin/wbx.mjs task rework <task-id> --revision <revision> --reason "missing test" --config <gateway-dir>/wbx.config.json
node bin/wbx.mjs task resume <task-id> --revision <revision> --input "answer" --config <gateway-dir>/wbx.config.json
node bin/wbx.mjs task export <task-id> --config <gateway-dir>/wbx.config.json
```

取消是协作流程，不是立即“删除”。排队的任务可直接取消；执行中的任务通常进入 `waiting_stop`，直到适配器/宿主给出与实际任务、尝试、会话绑定的停止证据。停止证据不完整时任务进入 `waiting_stop` 或保持 `unknown`，并发槽位可能继续被占用。

### 手工停止确认

只有在确实核实执行器已经停止（进程结束、宿主会话明确失效或确认未派发）后，操作者才可手工确认：

```powershell
node bin/wbx.mjs task confirm-stop <task-id> --confirm --stop-source not_running `
  --note "已在宿主界面确认该会话已停止" --config <gateway-dir>/wbx.config.json
```

`--stop-source` 常用的手工值是 `not_running`；也可传入适配器支持的、带正确任务/尝试/会话绑定的结果文件（`--result-file <file>`）。`--confirm` 是人对“已经停止”的明确声明，不是程序对真实进程的证明。误确认会提前释放并发槽位，并可能允许新的执行器与尚未退出的旧执行器同时运行。`unknown`/`waiting_stop` 任务在确认前继续计入并发容量。

## 5. 检查、人工审查与独立语义审查

任务结束时调度器自动运行命令检查，并保存输出和输入快照摘要。验收（`task accept`）要求：

1. 最新审查属于当前尝试，结论为 `passed`；
2. 该审查为**已验证的独立审查**（`independent=true`）；
3. 至少一个命令检查存在，且全部通过；
4. 检查输入摘要仍匹配验收时的工作区状态，任务状态与 revision 匹配；
5. 手工停止确认（如涉及）已满足。

本地操作者可以记录一条人工审查：

```powershell
node bin/wbx.mjs task review <task-id> --revision <revision> `
  --verdict passed --summary "已逐项检查产物" `
  --independent --reviewer "<操作者标识>" --config <gateway-dir>/wbx.config.json
```

`--independent` 是受信任本地操作者的声明，CLI 会把它记为“操作者已确认独立”。它不会检查操作者是否真的换了人、是否使用了另一个模型或另一台机器。HTTP/Web/MCP 的人工审查接口不接受自行声明 `independent=true`，以免把普通调用冒充独立审查。需要可配置、可重复的独立审查时，应使用下节的语义审查器。

配置独立审查器并运行：

```powershell
node bin/wbx.mjs task semantic-review <task-id> --revision <revision> --operation-id <stable-op-id> `
  --config <gateway-dir>/wbx.config.json
```

- `--revision` 必填；`--operation-id` 必填，用于重试幂等。`--attempt <attempt-id>` 可锁定当前尝试。
- 语义审查只接受处于 `needs_review` 的任务，并创建独立于执行尝试的审查记录，不会修改任务契约或把执行尝试伪装成成功。
- 审查器把工作区范围内文件复制到临时快照目录，校验复制前后摘要，再调用**操作者本地配置的** reviewer 命令或适配器。它核对 reviewer 身份不能与执行器是同一适配器实例。
- reviewer 按 `wbx-reviewer/1` 协议输出 JSON，至少包含 `verdict`、非空 `summary`、引用快照制品的 `evidence`，可包含 `checks` 与 `independent`。`passed` 不允许包含未通过的检查；`independent:false` 不被接受。摘要、引用路径和可选 SHA-256 都会校验。
- reviewer 失败、超时或输出不符合协议时，不会自动使任务可验收；失败审查可供排查，但验收仍需正确且已验证独立的通过审查。
- 首次运行前请先在测试工作区用 reviewer 可执行文件和实际参数做小范围验证。当前仓库没有真实外部 reviewer 宿主的端到端验收记录。

审查器的独立性是**配置与身份声明层面**的隔离，不是经过远程证明的独立性。reviewer 命令在本机同账户运行，拥有该账户的文件与网络权限；它可以读取配置允许之外的文件、启动子进程或访问网络。只配置受信任、可审计的 reviewer 命令。工作区快照与摘要校验用于固定“审查了哪份输入”，不能消除快照创建和随后执行之间其它进程改写文件的时间窗口，也不能证明审查结论在语义上正确。

## 6. 协作计划与资源观测

多步协作、确认秘钥和自动推进的详细操作见 [多 Agent 与协作计划](MULTI_AGENT.md)。最短流程是：

```powershell
node bin/wbx.mjs collab create --file <plan.json> --config <gateway-dir>/wbx.config.json
node bin/wbx.mjs collab preview <plan-id> <revision> --config <gateway-dir>/wbx.config.json
node bin/wbx.mjs collab request-confirmation <plan-id> <revision> --ttl 300 --config <gateway-dir>/wbx.config.json
node bin/wbx.mjs collab confirm <plan-id> <revision> --confirmation-id <id> --secret-file <secret.txt> --config <gateway-dir>/wbx.config.json
node bin/wbx.mjs collab start <plan-id> <revision> --confirmation-id <id> --secret-file <secret.txt> --config <gateway-dir>/wbx.config.json
node bin/wbx.mjs collab status <plan-id> <revision> --config <gateway-dir>/wbx.config.json
```

计划确认是预览之后的一次性显式启动确认，不由任务节点自动完成。`--secret` 会暴露在进程参数中，优先用 `--secret-file`；确认密钥只显示一次，服务端只存它的散列。

资源观测读取只查本地 SQLite，不主动访问配额服务；采集才访问已配置端点：

```powershell
node bin/wbx.mjs resources quotas --config <gateway-dir>/wbx.config.json
node bin/wbx.mjs resources credits --config <gateway-dir>/wbx.config.json
node bin/wbx.mjs resources capacity --config <gateway-dir>/wbx.config.json
node bin/wbx.mjs resources quotas --all --config <gateway-dir>/wbx.config.json
node bin/wbx.mjs resources collect --force --config <gateway-dir>/wbx.config.json
```

`unknown`（未知）以 `null` 表达，不等于 `0`。没有配置资源端点时不会伪造余额或配额。后台周期采集仅在配置中显式启用 `resources.enabled=true` 后运行。资源容量、配额和余额是观测信息，仓库当前没有在调度器中强制执行费用硬上限的机制；请勿把它当作预算断路器。资源接口不执行会改变远端资源状态的“申请”操作。

## 7. HTTP、MCP、旧接口与桌面端

- 现代 HTTP API 基址：`http://127.0.0.1:18765/workbench/v1`。完整路由与鉴权见 [安全与信任边界](SECURITY.md)。最终冻结快照的安全复核结论为 NO-GO，发布或对外部署前须先阅读 [最终安全验证](audit/FINAL_SECURITY_VERIFICATION.md)；真实 WorkBuddy/DSH、LLM 语义审查、第二台物理机与干净机服务安装仍未完成端到端验证（见 [已知问题](KNOWN_ISSUES.md)）。
- MCP：`node bin/wbx.mjs mcp --config <gateway-dir>/wbx.config.json` 提供 stdio JSON-RPC 服务。它与网关不是简单代理关系，而是独立运行时并持有实例锁；同一 `dataDir` 不要同时运行网关和 MCP。工具清单见 [MCP 工具参考](MCP_TOOLS.md)。
- 旧 HTTP：网关在 `/v1/*` 保留受限的 Agent Hub 兼容路由。健康检查 `/v1/health` 公开；其它路由要求 Bearer 令牌或兼容认证。旧路由把“运行”映射到网关任务，只返回兼容状态，不能由此推断真实宿主的原生权限、计费或取消能力。未知或无法可靠映射的旧能力会显式报错，而不是假装成功。
- 旧 JS 客户端：`src/compat/client.mjs` 导出 `AgentHubClient`，可用 `AgentHubClient.local({ configPath })` 读取配置、令牌与 `connection.json`，并提供 `health()`、`providers()`、`submit()`、`get()`、`list()`、`wait()`、`events()`、`cancel()`、`rework()`、`accept()`、`models()`、`workspaces()`、`bindWorkspace()` 和 `stream()` 等兼容方法。它调用旧 `/v1` 路由，不是现代 `/workbench/v1` 的类型化 SDK。
- 桌面客户端：`npm run build:desktop` 构建 `desktop/WorkBuddyNext.Desktop.csproj`，Windows 上运行需要 .NET 10。客户端接收网关地址（默认 `http://127.0.0.1:18765`）和本地令牌文件；它是独立客户端，不内嵌网关，也不暴露真实宿主控制能力。当前没有真实 WorkBuddy/DSH/Codex 宿主与桌面端联合端到端验收记录。

跨机、另一 OS 用户和非回环访问需要额外部署设计：管理令牌必须只交给受信任调用方，不能把本机回环会话当作远端认证；执行器与审查器仍在运行网关的账户下工作。

## 8. 常见问题

| 现象 | 处理 |
|---|---|
| `INSTANCE_LOCKED` | 同一 `dataDir` 已有网关/MCP 运行。停止它，或把 CLI 指向正确配置；不要删除锁文件后强行并发运行。 |
| `MODEL_SELECTION_REQUIRED` | 补齐 `--executor/--connection/--provider/--model/--reasoning`，或使用完整 `--file` 契约。 |
| `CONFIRMATION_REQUIRED` | 复核模型与价格后加 `--confirm` 重新创建。 |
| `STOP_UNCONFIRMED` | 独立核实执行器已停止后，按第 4 节加 `--confirm`。 |
| 任务长期 `waiting_stop` / `unknown` | 查看任务事件与适配器日志，核实外部执行器状态；不要为释放槽位而猜测性确认。 |
| 任务无法 `accept` | 检查 `task show` 中的最新审查是否属于当前尝试、是否独立通过、检查是否全部通过且输入摘要一致。 |
| 资源显示 `unknown`/`null` | 这是“未知”，不是零。检查来源是否配置、采集是否成功及是否过期。 |
| MCP 工具返回旧工具不支持 | 这些旧能力无可靠本地映射，见 [MCP 工具参考](MCP_TOOLS.md) 的兼容工具表。 |

## 9. 源码锚点

- [CLI 与命令参数](../src/cli.mjs)
- [配置加载、模型目录与令牌](../src/config.mjs)
- [运行时与实例锁](../src/runtime.mjs)
- [任务状态机与验收](../src/core/task-service.mjs)
- [独立审查协议](../src/core/reviewer.mjs)
- [语义审查服务](../src/core/semantic-review-service.mjs)
- [旧 HTTP 路由](../src/compat/router.mjs)
- [旧 JS 客户端](../src/compat/client.mjs)
- [网关 HTTP 服务](../src/gateway/http-server.mjs)
