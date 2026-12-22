# MCP 客户端配置

网关的 MCP server 是 stdio 子进程：

```text
command: <node 可执行文件>
args: ["<WBX_ROOT>/bin/wbx.mjs", "mcp", "--config", "<WBX_CONFIG>"]
```

它使用换行分隔 JSON-RPC，stdout 只传协议。它会启动独立运行时和调度器，并对 `<WBX_CONFIG>` 的 `dataDir` 加单实例运行锁，因此与 `serve` 或用户级服务互斥。先运行 `node scripts/install/service-cli.mjs stop --config <WBX_CONFIG>`，或者在配置中为 MCP 使用单独的数据目录。

## 自动配置

在仓库根目录运行：

```bash
# 先看计划
node scripts/mcp/configure.mjs --client cursor --gateway-config <WBX_CONFIG> --dry-run
# 写入
node scripts/mcp/configure.mjs --client cursor --gateway-config <WBX_CONFIG>
```

| `--client` | 默认目标 | 根键/形式 |
| --- | --- | --- |
| `cursor` | `~/.cursor/mcp.json` | `mcpServers` |
| `vscode` | `<cwd>/.vscode/mcp.json` | `servers`，条目带 `type: "stdio"` |
| `claude` | 平台默认 Claude Desktop 配置 | `mcpServers` |
| `codex` | `$CODEX_HOME/config.toml` 或 `~/.codex/config.toml` | 带标记的 `[mcp_servers.<name>]` 块 |
| `json` | 必须用 `--client-config <path>` 指定 | 默认 `mcpServers`，可用 `--root-key servers` |
| `dsh` | `--plugin-dir`（默认 `./wbx-gateway-dsh-mcp`） | 原生 DSH bundle，不使用 `mcpServers` JSON |

通用选项：

- `--gateway-config <path>`：网关配置，必须是已存在文件；脚本用它生成 `--config <绝对路径>`。
- `--node <path>`、`--entry <path>`：覆盖 Node 与 `bin/wbx.mjs`，默认使用当前 Node 与仓库入口。
- `--server-name <name>`：默认 `workbuddy-executor-next`。JSON/Codex 客户端允许 `[A-Za-z0-9_-]{1,64}`；DSH 要求 `[A-Za-z0-9_-]{1,32}`。
- `--force`：仅当同名条目值不同才需要；更新前先备份。
- `--dry-run`：只返回计划，不建目录、不写文件。
- `--backup-root <dir>`：覆盖备份根目录。默认 `<目标文件目录>/.wbx-backups/mcp`。
- `--json`：输出机器可读结果。

脚本是幂等的：同名条目结构相同就返回 `unchanged`，不改写文件；无 `--force` 且条目不同会报 `MCP_ENTRY_EXISTS`。JSON 原有的其它键、其它 MCP server 与格式（缩进、结尾换行）会保留。遇到含注释或尾逗号的 JSON 会明确报错，避免误删内容。

## Cursor / Claude / 通用 JSON

```json
{
  "mcpServers": {
    "workbuddy-executor-next": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "E:\\work\\wbx\\bin\\wbx.mjs",
        "mcp",
        "--config",
        "E:\\work\\wbx\\wbx.config.json"
      ]
    }
  }
}
```

VS Code 使用：

```json
{
  "servers": {
    "workbuddy-executor-next": {
      "type": "stdio",
      "command": "node",
      "args": [
        "<WBX_ROOT>/bin/wbx.mjs",
        "mcp",
        "--config",
        "<WBX_CONFIG>"
      ]
    }
  }
}
```

Windows 路径中的反斜杠在 JSON 中要写成 `\\`；使用脚本生成可避免转义错误。配置完成后重启对应客户端，或让客户端重载 MCP server。

## Codex CLI

Codex 使用 Toml。脚本只管理一个带标记的块，追加到文件末尾：

```toml
# >>> wbx-gateway MCP managed block >>>
[mcp_servers.workbuddy-executor-next]
command = "C:\\Program Files\\nodejs\\node.exe"
args = ["E:\\work\\wbx\\bin\\wbx.mjs", "mcp", "--config", "E:\\work\\wbx\\wbx.config.json"]
# <<< wbx-gateway MCP managed block <<<
```

脚本只替换这一个受管块，块外内容保持不变；值相同则不改写。若已经存在同名的未受管表（用户手写的 `[mcp_servers.workbuddy-executor-next]`），脚本不会删除或合并，即使 `--force` 也会提示先手动移动该表，或改用 `--server-name` 另起名字。

## DeepSeek Harness（DSH）

DSH 不读取通用 `mcpServers` JSON。它需要带 `dsh.bundle.patch` 的本地插件：

```bash
node scripts/mcp/configure.mjs --client dsh \
  --gateway-config <WBX_CONFIG> --plugin-dir <new-empty-dir>
```

生成的目录包含：

```text
package.json        # dsh.bundle.patch 指向 ./cordis.patch.yml
cordis.patch.yml    # insert: id wbx-gateway-mcp, name '@deepseek-ai/dsh-mcp-client', config {...}
```

`cordis.patch.yml` 使用 DSH 的 MCP 客户端配置字段：`serverName`、`transport: stdio`、`command`、`args`、`failOnStartupError: true`。将生成目录按当前 DSH 版本的本地插件流程安装或加载，然后重启/重新加载 DSH。不要手改包名来绕过冲突；同一 DSH 里多个 server 请使用不同 `serverName`。生成脚本不会修改 DSH 的用户 profile，也不会修改全局 `cordis.yml`。

模型看到的工具名通常带客户端前缀，例如 `mcp__workbuddy-executor-next__wbx_health`；以客户端实际列出的名称为准。

## 备份和回滚

- 覆盖已有 JSON/Toml/bundle 文件前，原字节先写入 `<backup-root>/<唯一ID>/<原文件名>`，并写 `backup.json`（创建时间、目标、SHA-256、文件列表）。
- 备份目录权限尽量设为 `0700`，备份文件 `0600`；Windows 上以目录 ACL 为准。
- 回滚 MCP 配置是文件操作：先关闭客户端，停止相应 MCP 子进程，再把备份文件复制回目标路径。不要一边运行一边替换配置。
- 不要把 JSON 配置或备份提交到仓库；它们可能包含 token、内部路径和其它 MCP server 的敏感环境变量。
