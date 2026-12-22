# 多 Agent 协作指南

> 适用分支：`feature/full-functional-parity`。这是可运行的实验性能力指南，不是正式稳定版承诺，也不表示已在真实 WorkBuddy、DSH 或 Codex 宿主上完成端到端验收。

本文说明如何用协作计划把多个任务编排成有依赖的步骤、如何经过预览、确认和启动，以及每个边界到底由谁负责。所有命令都以仓库内的 `node bin/wbx.mjs` 为准；`npm link` 后也可用 `wbx`。示例中的模型、连接和会话标识需要替换成当前配置的实际值。

## 1. 职责与边界

多 Agent 协作不是让一个模型“自动控制所有其他模型”，而是由本地任务服务保存并检查状态：

- **操作者**：编写计划、审查预览、确认计划、查看任务结果，并最终决定是否接受任务或发布产物。
- **计划服务**：校验计划依赖、保存不可变修订和摘要，签发一次性确认，按已接受的前置步骤推进，不自动接受任务。
- **任务服务与调度器**：创建子任务、占用并发槽位、运行尝试、保存检查结果和审查；同一个任务只有一个当前尝试占主导。
- **执行器**：把任务发送到配置的 WorkBuddy、DSH、Codex 或兼容命令/端点。执行器实际写入工作区和访问网络的能力由宿主账户决定。
- **审查器**：在受控快照上给出审查结论。`independent` 是配置或操作者声明，网关不证明一个进程在语义上独立于执行器。

默认并发上限由配置中的 `maxConcurrent` 决定（`1`–`64`）。同一步骤不会因重复调用 `advance` 而在正常的确认链路下被创建两次；但不同计划、不同步骤和不同任务仍可能同时写同一个工作区，系统没有工作区锁、Git 分支隔离或自动合并。

## 2. 前置条件

1. 有一份有效配置，并完成 `doctor` 检查。
2. 当前配置允许计划任务使用的工作区。`workspaceRoots` 默认是配置目录的相对路径 `.`，`workspace` 必须是其允许范围内的路径。
3. 若要任务自动推进，保持一个带调度器的网关实例运行：

   ```powershell
   node .\bin\wbx.mjs serve --config .\wbx.config.json
   ```

   CLI 的 `collab create/start` 本身不启动任务调度器；它只登记/确认/启动计划并创建子任务。没有运行中的调度器时，子任务会保留在 `queued`，之后由网关调度。不要另起第二个网关/MCP 进程去写同一数据目录。

4. DSH 步骤需要一个已经存在的、由宿主绑定的会话；WorkBuddy/DSH 的真实宿主交互仍需单独验证。项目提供适配器和协议测试，不等于已经对某个桌面宿主完成真实端到端证明。

## 3. 计划文件

最小合法结构如下。`revision` 从 `0` 开始；同一 `planId` 的新修订必须递增且前一个修订存在。步骤按依赖排序；有环、重复步骤 ID、未知依赖都会被拒绝。

```json
{
  "planId": "readme-check-2026-12",
  "revision": 0,
  "title": "README 检查示例",
  "description": "只读检查示例；提交前替换尖括号中的模型和连接字段。",
  "policy": {
    "selectionMode": "user_choice",
    "requireFree": false,
    "allowedModels": []
  },
  "routingMode": "manual",
  "steps": [
    {
      "stepId": "inspect-readme",
      "task": {
        "title": "检查 README",
        "objective": "阅读 README.md，说明当前用法；不要修改工作区。",
        "workspace": ".",
        "scope": ["README.md"],
        "checks": [
          {
            "name": "node-present",
            "executable": "node",
            "args": ["--version"],
            "cwd": ".",
            "timeoutSeconds": 120,
            "inputs": ["README.md"]
          }
        ],
        "timeoutSeconds": 1800,
        "maxAttempts": 2,
        "execution": {
          "executorId": "<executor-id>",
          "connectionId": "<connection-id>",
          "providerId": "<provider-id>",
          "modelId": "<model-id>",
          "reasoningEffort": "<effort>"
        }
      }
    }
  ]
}
```

要点：

- `task` 不能包含 `taskId`、`createdAt` 或 `policy`；这些由计划控制。
- `execution` 的五个字段都必须是非空字符串，没有默认模型兜底。
- `scope` 必填且非空；`checks[].cwd` 只能是工作区内相对路径。检查的 `inputs` 用来计算工作区快照摘要，不是任意文件上传清单。
- `checks` 只执行配置中的可执行文件和参数；它们以当前服务进程的用户权限运行，没有 OS 沙箱。
- 步骤可以用 `dependsOn` 声明前置步骤。只有前置步骤被**接受**后，后续步骤才会被调度。一个步骤失败、取消、过期或进入 `unknown`，通常会使计划进入 `blocked`，不会自动跳过或强行继续。
- 同一 `planId` 的旧草稿会被新修订取代；旧确认被撤销。已有 `active` 或 `cancelling` 的旧修订存在时，注册新修订会被拒绝，应先处理旧运行。
- 计划确认是“允许启动这份精确修订”，不是自动接受任何任务结果。每个子任务仍走审查、检查、停止确认和接受门槛。

### 可选路由：`manual`、`recommended`、`automatic`

计划可声明 `routingMode`（默认 `manual`），步骤可声明 `routes[]` 候选。候选路由包含 `routeId` 和完整的 `execution` 五字段，还可有 `priority`（数字越小越优先，默认 100）、`eligible`、`executionPolicy`（`requireFree`、`allowedModels`）和 `requirements`（当前支持 `knownPricing`）。

- `manual`：使用步骤的 `task.execution`，或在计划/启动时显式指定 `selectedRouteId`/`routeSelections`。
- `recommended`：预览给出最高优先级的合格推荐；只有启动请求带 `applyRecommendations: true` 时才采用推荐。CLI 没有逐次启动的该选项；HTTP 启动接口在请求体接受 `routeSelections` 和 `applyRecommendations`。
- `automatic`：启动时选第一个合格且 `eligible: true`、定价已知的候选；没有合格候选会阻塞，不会退回猜测模型。

`preview`/`status` 的内容包含路由模式、推荐/自动候选及阻塞原因。`routeSelections` 是 `{ "<stepId>": "<routeId>" }` 映射。CLI 的 `collab start` 不接受逐次路由覆盖参数，因此 CLI 若要用推荐/手工覆盖，需在保留的计划中配置 `routingMode`/`selectedRouteId`，或由受信任的 HTTP 客户端发起启动。

## 4. 预览、确认、启动

以下命令需要在仓库根目录运行，并把配置路径和计划文件替换为实际路径。

```powershell
# 登记修订
node .\bin\wbx.mjs collab create --config .\wbx.config.json --file .\plan.json --json

# 查看规范化后的内容、步骤状态与阻塞项
node .\bin\wbx.mjs collab preview readme-check-2026-12 0 --config .\wbx.config.json --json

# 签发一次性确认，默认 TTL 300 秒，可用 30..3600 秒
# 响应包含只显示一次的 secret；读取后立即只保存到本地临时文件，不要写入仓库或日志
$confirmation = node .\bin\wbx.mjs collab request-confirmation readme-check-2026-12 0 --config .\wbx.config.json --ttl 300 --json | ConvertFrom-Json
Set-Content -Path .\confirmation.secret -Value $confirmation.secret -NoNewline

# 已确认后启动；确认只能消费一次
node .\bin\wbx.mjs collab confirm readme-check-2026-12 0 `
  --config .\wbx.config.json --confirmation-id $confirmation.confirmationId --secret-file .\confirmation.secret --json
node .\bin\wbx.mjs collab start readme-check-2026-12 0 `
  --config .\wbx.config.json --confirmation-id $confirmation.confirmationId --secret-file .\confirmation.secret --json

# 查看运行状态 / 手动推进一次
node .\bin\wbx.mjs collab status readme-check-2026-12 0 --config .\wbx.config.json --json
node .\bin\wbx.mjs collab advance readme-check-2026-12 0 --config .\wbx.config.json --json

# 取消尚未启动的计划或运行
node .\bin\wbx.mjs collab cancel readme-check-2026-12 0 `
  --operation-id cancel-readme-check-0 --reason "operator cancelled" --config .\wbx.config.json
```

`request-confirmation` 返回的 `confirmationId` 和 `secret` 一起构成一次性启动凭证。`secret` 只在签发响应中出现一次，数据库只保存摘要；再次请求会撤销之前的未使用确认。CLI 支持 `--secret`，但该值会出现在进程参数和 shell 历史中，优先使用 `--secret-file`，并在确认/启动完成后删除临时文件。不要删改 `runtime.lock` 或并发写同一个 SQLite 数据库；出现锁错误时先停止重复进程。

`start` 的确认绑定计划 ID、修订、计划摘要、策略摘要和过期时间；启动后不能换另一份确认重新启动同一修订。成功的重复调用可以返回“已启动”的幂等结果，这是对同一确认的状态查询，不是创建第二个运行。

## 5. 运行中的推进与恢复

- 网关调度器周期推进已启动的计划；`collab advance` 适合在确认执行环境后手动触发一次。推进只在前置步骤全部为 `accepted` 时启动下一步。
- 步骤状态包括 `pending`、`dispatched`、`accepted`、`blocked`、`skipped`。计划状态包括 `active`、`cancelling`、`completed`、`blocked`、`cancelled`。
- 子任务进入 `failed`、`cancelled`、`expired` 或 `unknown` 时，计划会记录阻塞原因。`unknown` 表示进程/停止结果不确定，需要先查证实际进程或宿主会话，再按任务指南提交有依据的 `confirm-stop`；不能仅为了让计划继续而凭空写证据。
- 计划不会强制解除阻塞。处理方式包括：完成或确认该任务的结果后重新推进；或取消计划并创建包含修正后的下一修订。新的修订不会复用旧修订已经启动的运行。
- 取消运行时会请求取消其子任务；已确认停止的任务保持终态。计划的 `cancelled` 不等于子任务已经停止，仍要查看每个任务的状态。
- 一个计划的所有步骤都被接受后计划为 `completed`。这一步只表示计划中的任务被接受，不表示代码已经合并、发布或通过宿主侧验收。

## 6. DSH 会话绑定

DSH 步骤的 `task.collaboration` 只能包含 `sessionId` 和可选的 `hostId`：

```json
{
  "sessionId": "<bound-session-id>",
  "hostId": "<host-id>"
}
```

- `sessionId` 必须指向已经存在的会话。网关不会选择“最新会话”或默认会话。
- DSH 不使用 session 新建后自动接管的模式；计划服务在创建子任务时生成子计划绑定（`planId` 和 `expectedPlanRevision` 由系统控制，不能写进计划文件），任务服务保证一个注册计划只被一个任务消费。
- `hostId` 会随协作信息传递，但当前证据不足以把它当作宿主身份的密码学证明。适配器能力响应中的 `hostVerified` 和旧接口的 `nativeHost` 都是 `false` 的声明；真实宿主必须由操作者在工作流中单独确认。
- 同一个绑定会话可以继续上下文；这同时意味着另一个任务可能改变该会话的历史和文件。不要让并发步骤共享一个会话而指望相互隔离。

## 7. 信任边界和已知限制

- **没有 OS 沙箱**：范围检查、快照摘要和路径验证用于防止意外越界，不是内核级隔离。被允许的检查命令、执行器和审查器以服务账户权限运行。
- **没有 TOCTOU 级隔离**：执行器运行期间工作区仍可被其他进程修改；检查前会计算快照，停止后检查输入是否仍匹配，但这不阻止并发写入或释放后复用。
- **审查器身份是配置事实**：`reviewer` 命令适配器不能与工作执行器使用同一适配器；同供应商、同模型或本地进程本身的语义独立性不由网关证明。请使用单独审查配置，并把秘密和文件访问权限分开。
- **确认不是身份认证**：任何能调用 CLI/HTTP 并能读取秘密的操作者或代理都能确认和启动计划。把确认秘密交给自动化代理，就相当于把启动权限交给它。
- **执行器是外部权威**：DSH/WorkBuddy/Codex 在其宿主上执行任务时，宿主可能拥有网关看不到的会话、工具和文件访问。只有宿主返回与绑定一致的身份和停止证据时，网关才按协议处理；这仍不证明真实机器状态。
- **没有自动合并**：计划只编排任务，不创建 Git 分支或提交合并。并行步骤可能修改同一文件，操作者在接受和合并前应查看差异。
- **没有真实宿主/第二台机器证据**：当前自动化测试验证本地协议和状态机，不构成真实 WorkBuddy/DSH/Codex 宿主、跨机器部署或 V13 验收结论。

相关命令和工具清单见 [用户指南](USER_GUIDE.md)、[MCP 工具](MCP_TOOLS.md)、[安全说明](SECURITY.md) 和 [已知问题](KNOWN_ISSUES.md)。
