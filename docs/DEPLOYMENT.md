# 安装与部署说明

## 1. 目标环境

| 组件 | 已验证环境 | 说明 |
|---|---|---|
| 操作系统 | Windows 11（win32 10.0.26100 x64） | 服务端仅用 Node.js 内置模块；桌面客户端需 Windows |
| Node.js | v24.19.0 | 版本要求 `>=22.13.0`（`package.json` `engines`）；需 `node:sqlite`、`fetch`、`--test` |
| .NET SDK | 10.0.401 | 仅构建/运行桌面端与桌面测试使用 |
| 浏览器 | 现代支持 EventSource 的浏览器 | Web 工作台依赖 SSE |
| 数据存储 | 本地文件系统 | SQLite 数据库与 JSON 日志位于 `dataDir` |

Linux/macOS 理论上可运行 Node Gateway、Web、MCP、CLI 与子进程执行器，但本交付只在 Windows 上执行过测试，未做 Linux/macOS 安装验证。桌面端仅支持 Windows。

## 2. 本地安装与初始化

新项目目录：`E:\javaproject\workbuddy-executor-next`。无需 `npm install`（零 npm 依赖）。

```powershell
cd E:\javaproject\workbuddy-executor-next
node --version        # 应 >= v22.13.0
npm run init -- --config .\wbx.config.json
node .\bin\wbx.mjs doctor --config .\wbx.config.json
node .\bin\wbx.mjs serve --config .\wbx.config.json
```

- `init` 生成工作配置和默认数据目录；目标配置已存在时会以 `CONFIG_EXISTS` 报错，只有显式加 `--force` 才替换。
- `doctor` 检查 Node 版本、数据目录可写、SQLite 完整性、工作区根目录、执行器命令/模型目录等；桥接端点仅提示配置存在，不在 doctor 中探测可达性。
- `serve` 默认监听 `http://127.0.0.1:18765`；实际端口和 token 位置以终端输出/配置文件为准。Ctrl+C 停止服务会释放实例锁。

升级/迁移：首次启动会自动执行 SQLite schema v1→v2 迁移（增加待确认停止状态列），升级前请停止旧进程并备份 `dataDir`。

## 3. 关键配置

最小配置示例（字段名以 `src/config.mjs` 的规范化与默认值为准；`init` 生成的版本带完整默认/示例）：

```json
{
  "server": { "host": "127.0.0.1", "port": 18765 },
  "dataDir": "data",
  "workspaceRoots": ["C:\\work"],
  "auth": { "tokenFile": "token" },
  "executors": {
    "local-demo": {
      "type": "local",
      "enableDemoExecutor": true,
      "models": [
        {
          "id": "demo-model",
          "label": "Demo model",
          "pricing": { "known": true, "inputPerMillion": 0, "outputPerMillion": 0, "currency": "USD" },
          "reasoningEfforts": ["low", "medium"]
        }
      ]
    }
  }
}
```

配置要点：

1. `workspaceRoots` 必须是已存在目录；任务 `workspace` 经 `realpath` 规范化后必须位于某根目录内，跨根目录/符号链接逃逸会被拒绝。请只配置确实需要托管的最小根目录，避免把整个系统盘配置为根目录。`auth.tokenFile` 相对 `dataDir` 解析；`server` 与 `logging.file` 的路径约定以配置文件目录/运行时为准。
2. `auth`：可显式设置 `token`，或配置 `tokenFile`；未配置时运行时自动在本机生成 token 文件。不要把真实 token 提交到版本库（`.gitignore` 已忽略 `.env*`、数据日志等）。
3. `executors` 通过 `executorId` 声明。类型包括 `local`（演示用，需 `enableDemoExecutor: true`）、`http-bridge`（`endpoint` + 可选 `token`）、以及 `codex`/`workbuddy`/`dsh` 等子进程（`command`、`args`、`env`、`cwd`）。使用外部模型前必须确认价格与运行成本。
4. `models[].pricing`：未知价格写 `known: false`；免费模型必须 `known: true` 且输入/输出单价均为 0。不要把“未填价格”当成免费。
5. `automation` 默认关闭自动检查/审查策略的自动执行；任务契约中的 `checks` 显式配置时按状态机执行（本交付未实现自动审查策略自动触发，详见 `FEATURE_MATRIX.md`）。

## 4. 使用方式

- Web 工作台：浏览器打开终端输出的 URL。页面使用 SSE 接收任务事件，管理任务创建、取消确认、返工、审查与验收。
- HTTP API：前缀 `/workbench/v1`（旧式 `/v1` 为别名）；完整端点见 `docs/INTERFACE.md`。
- MCP stdio：`node .\bin\wbx.mjs mcp --config .\wbx.config.json`。使用换行分隔 JSON-RPC，stdout 仅输出协议消息，日志走 stderr/文件。在 MCP 客户端中的配置示例（不同客户端字段名略有差异）：

```json
{
  "mcpServers": {
    "workbuddy-executor-next": {
      "command": "node",
      "args": [
        "E:\\javaproject\\workbuddy-executor-next\\bin\\wbx.mjs",
        "mcp",
        "--config",
        "E:\\javaproject\\workbuddy-executor-next\\wbx.config.json"
      ]
    }
  }
}
```

- CLI：`node .\bin\wbx.mjs --help` 查看命令。创建任务必须显式选择 executor/connection/provider/model/reasoning，并带 `--confirm`；使用 `--wait` 可等待终态/待输入状态。
- 桌面端见 `docs/DESKTOP.md`。桌面客户端只是 API 客户端，不托管 Gateway。

## 5. Windows 桌面端构建、测试与运行

```powershell
dotnet build .\desktop\WorkBuddyNext.Desktop.csproj -c Release
dotnet run --project .\desktop\WorkBuddyNext.Desktop.csproj -c Release
npm run test:desktop
```

验证环境为 .NET SDK 10.0.401、目标框架 `net10.0-windows`，无 NuGet PackageReference。当前没有 MSI/ClickOnce 安装包，也没有代码签名；以源码构建运行。

## 6. 常驻部署建议

本交付验证的是前台运行，不包含已测试的系统服务安装脚本。如需 Windows 常驻运行，可使用“任务计划程序（开机启动）”或 NSSM/WinSW 等成熟进程托管工具，工作目录设为项目目录，命令为：

```powershell
node --disable-warning=ExperimentalWarning bin\wbx.mjs serve --config wbx.config.json
```

Linux 可参考 systemd（**未在本环境验证**）：

```ini
[Service]
WorkingDirectory=/opt/workbuddy-executor-next
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning bin/wbx.mjs serve --config /etc/wbx/wbx.config.json
Restart=on-failure
User=wbx
```

部署安全基线：

- 保持 `server.host = 127.0.0.1`。默认没有 TLS 终止；对外开放必须放在可信反向代理/VPN 之后并配置 TLS 与访问控制，本交付未验证公网暴露。
- 保护 token 文件与 `dataDir` 的 ACL；任务日志、提示词、路径与事件可能含敏感业务数据。
- 执行器子进程继承显式过滤后的环境变量；仍建议用低权限操作系统账号运行，不要把 Gateway 运行在管理员账号下。
- 工作区保护不是操作系统沙箱：它阻止路径逃逸/越界写，但无法防止被执行的代码进行任意网络访问或提权。

## 7. 备份、恢复与故障处理

1. **停止服务**后复制 `dataDir`（SQLite 文件、WAL/SHM 文件、日志与 token 等）；不要把热复制数据库当作可靠备份。
2. 恢复时保持目录权限一致后启动；启动会获取实例锁、执行迁移并恢复中断任务。无法确认是否完成的在途执行会转为 `unknown`/`waiting_stop`，不能当作成功。
3. 日志在 `dataDir/logs`；`doctor` 可做启动前自检；用 `GET /health` 与 Web/MCP 检查运行状态。
4. 端口被占用：修改配置 `server.port` 后重启。实例锁被同/其他进程持有：确认没有同数据目录的实例再重启，不要暴力删除仍被使用的锁。

## 8. 交付前验收命令

```powershell
npm test
npm run test:desktop
npm run audit:legacy
npm run licenses
npm run benchmark
```

结果应分别保存到 `docs/reports/`；验收时以当前分支的真实输出为准。若失败，先查看失败测试/日志再修复，不回退功能。
