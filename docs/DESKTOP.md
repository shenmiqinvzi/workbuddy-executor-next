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
| `MainForm.cs` | 连接栏、任务列表、详情文本、操作按钮、模型/额度/统计对话框、新建任务入口 |
| `Dialogs.cs` | 新建任务、确认停止、文本查看等对话框 |
| `WorkBuddyNext.Desktop.Tests/Program.cs` | 使用自定义 `HttpMessageHandler` 的 7 项客户端单元测试 |

## 4. 功能

- **连接**：填写 Gateway URL（默认 `http://127.0.0.1:18765`）与可选 token；支持从文件加载 token。URL 仅允许绝对 `http`/`https`。
- **任务列表与详情**：手动刷新列表，选择任务后加载详情 JSON（契约、状态、当前 attempt、审查等）。
- **新建任务**：`New task…` 对话框填写标题、目标、工作空间、范围、执行器/连接/提供方/模型/推理强度等；生成新 `operationId` 并 POST `/workbench/v1/tasks`。
- **操作**：取消、确认停止、返工、验收；每次操作前弹出确认框，携带当前 `revision` 与 attempt 作为乐观并发条件。
- **确认停止**：对话框填写备注，提交 `stopEvidence: { confirmed: true, source: "not_running", at, note, actor: "user" }`。
- **观察**：`Models`、`Quota`、`Stats` 以 JSON 对话框展示；`Open web workbench` 用默认浏览器打开 Gateway 根地址。
- **错误处理**：Gateway 错误体映射为 `GatewayException`，包含 `code` 与消息；界面状态栏/消息框报告错误并恢复按钮状态。
- **资源管理**：关闭窗体时释放 `HttpClient`。

## 5. 明确限制

- 桌面端**不实现 SSE 自动刷新**；数据通过 `Refresh` 与操作后的重新加载更新。
- 没有独立的“提交人工审查”或“恢复输入等待任务”界面；这些操作通过 Web 工作台、REST API、MCP 或 CLI 完成。
- 没有安装包/MSI、自动更新、系统托盘或随 Gateway 启动的守护进程。
- 当前自动化覆盖为 `GatewayClient` 的协议/请求构造测试（7 项通过）；WinForms 事件处理代码已编译但未做无头 UI 自动化或人工视觉验收，需在交互式 Windows 桌面中按上节手动验证。
