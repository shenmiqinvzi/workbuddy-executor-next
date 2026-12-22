# Windows 桌面客户端

## 1. 定位

`desktop/` 是独立的 .NET 10 WinForms 工作台客户端，替代浏览器进行日常任务查看与操作。它只通过 HTTP API 访问 Gateway，不直接读写 SQLite，也不在进程内启动 Gateway；网关需单独运行（`wbx serve`）。

## 2. 构建与运行

前置：Windows 10/11、[.NET 10 SDK](https://dotnet.microsoft.com/)。项目不引用第三方 NuGet 包。

从仓库根目录：

```powershell
dotnet build .\desktop\WorkBuddyNext.Desktop.csproj -c Release
dotnet run --project .\desktop\WorkBuddyNext.Desktop.csproj -c Release
```

测试：

```powershell
dotnet run --project .\desktop\WorkBuddyNext.Desktop.Tests\WorkBuddyNext.Desktop.Tests.csproj -c Release
```

生成的可执行文件位于 `desktop\bin\Release\net10.0-windows\WorkBuddyNext.Desktop.exe`（`bin/`、`obj/` 属构建产物，不纳入 Git）。

## 3. 文件与职责

| 文件 | 职责 |
| --- | --- |
| `Program.cs` | WinForms 启动入口 |
| `GatewayClient.cs` | 无第三方依赖的 HTTP 客户端；Bearer 鉴权、JSON 序列化、错误映射、超时 |
| `MainForm.cs` | 连接栏、状态/搜索过滤、任务列表、详情页（Summary/Contract/Attempts/Reviews/Checks/Events）、操作按钮、2 秒自动刷新、模型/工作区/额度/统计对话框、新建任务入口 |
| `Dialogs.cs` | 新建任务（显式模型与价格确认）、确认停止、恢复输入、提交审查、原因输入和文本展示等对话框 |
| `WorkBuddyNext.Desktop.Tests/Program.cs` | 使用自定义 `HttpMessageHandler` 的 27 项客户端单元测试 |

## 4. 功能

- **连接**：填写 Gateway URL（默认 `http://127.0.0.1:18765`）与可选 token；支持从文件加载 token。URL 仅允许绝对 `http`/`https`，连接前会验证一次鉴权请求；token 仅保存在内存中，不写入 URL。
- **任务列表与详情**：任务列表带状态过滤、按 ID/标题/目标/工作区搜索，并加载 Summary、Contract、Attempts、Reviews、Checks、Events 详情 JSON。
- **自动刷新**：连接后启动 WinForms `Timer`，默认每 2 秒自动刷新任务列表和当前详情，并在 `FormClosing`/`Dispose` 停止和释放；传输错误后暂停自动刷新并指数退避重试（2 秒起，最多 30 秒），达到上限或网关错误时暂停并提示手动 Refresh/重新连接。它**不使用 SSE**，也不是推送。
- **新建任务**：`New task…` 对话框填写标题、目标、工作空间、范围、执行器/连接/提供方/模型/推理强度等；显式选择模型并确认展示的价格（未知价格不能当作免费），生成新 `operationId` 并 POST `/workbench/v1/tasks`。
- **操作**：取消、确认停止、返工、恢复等待输入、提交人工审查、验收、导出；每次操作前弹出确认框，携带当前 `revision` 和 attempt 作为乐观并发条件。确认停止对话框收集停止证据备注；人工审查表单可声明 `independent` 并提交审查，不替代语义审查器。
- **观察**：`Models`、`Workspaces`、`Quota`、`Stats` 以 JSON 对话框展示；`Open web workbench` 用默认浏览器打开 Gateway 根地址（URL 经校验，不含 token）。
- **错误处理**：Gateway 错误体映射为 `GatewayException`，包含 `code` 与消息；界面状态栏/消息框报告错误并恢复按钮状态。
- **资源管理**：关闭窗体时释放 `HttpClient`。

## 5. 明确限制

- 桌面端采用约 2 秒的定时 HTTP 轮询，不实现 SSE 自动刷新/推送；没有托盘常驻或随 Gateway 启动。
- 没有计划/协作计划界面、语义审查触发按钮或资源观测面板；这些能力通过 Web 工作台、REST API、MCP 或 CLI 使用。当前代码没有独立的“创建协作计划”或“资源采集”操作。
- 没有安装包/MSI或自动更新；当前自动化覆盖为 `GatewayClient` 的协议/请求构造测试（27 项通过）；WinForms 事件处理代码已编译但未做无头 UI 自动化或人工视觉验收，需在交互式 Windows 桌面中按上节手动验证。
- 真实 WorkBuddy/Codex/DSH 环境下的桌面端到端未验证。
