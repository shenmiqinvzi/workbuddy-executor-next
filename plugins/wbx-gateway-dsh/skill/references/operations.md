# 安装、升级、备份与恢复

这些脚本只写用户级目录和明确给出的目标文件。先运行 `--dry-run` 检查计划。Windows 上由 ACL 控制权限；`chmod` 类数值模式在 Windows 不产生 POSIX 权限效果。

## 用户级服务

支持三种用户级管理器：

| 平台 | 注册物 | 位置/命令 |
| --- | --- | --- |
| Windows | 任务计划程序登录任务 `wbx-gateway`；启动脚本 | `%APPDATA%\wbx-gateway\wbx-gateway.cmd`；`schtasks.exe /Create /SC ONLOGON`、`/Run`、`/End`、`/Delete` |
| macOS | LaunchAgent `com.wbx.gateway` | `~/Library/LaunchAgents/com.wbx.gateway.plist`；`launchctl bootstrap gui/<uid>` / `bootout` |
| Linux | systemd 用户单元 `wbx-gateway.service` | `$XDG_CONFIG_HOME/systemd/user/`（默认 `~/.config/systemd/user/`）；`systemctl --user` |

共同行为：

- 服务执行 `serve --config <绝对配置路径>`，日志：macOS/Linux 用 systemd/launchd 的日志或平台重定向；Windows 写入状态目录下的 `logs`。各平台状态目录都含 `service.json` 标记。
- 安装先校验配置、创建状态目录、写入 unit/launcher/plist 和权限，再调用本机服务管理器。目标文件已存在但标记不是自己的、或任务已存在时，安装会拒绝覆盖；只有 `--force` 才重装并替换自己管理的注册物。
- 安装不覆盖现有网关配置。配置不存在、或不是有效 JSON/配置，会在写任何服务文件前报错。
- 尽量设置：状态/日志目录 `0700`，配置、token 文件、服务文件 `0600`（POSIX）；Windows 用 `icacls.exe /inheritance:r /grant:r <当前用户>:...` 收紧状态目录、配置、token 和启动脚本。Windows 下实际 token 文件若尚未生成，不会凭空写入 token；首次运行 `serve` 时由运行时创建并应用权限。
- 卸载只移除自己管理的服务注册文件和 `service.json`；**不会删除**配置、数据、token、日志、数据库或备份。真正的卸载需要 `--force`；没有 `--force` 只报告计划，不执行。服务管理器停止/禁用步骤按 best effort 执行，文件仍仅限自有项。
- start/stop/restart 使用固定的用户级服务名，不按 `--config` 选择服务；`--config` 只用于 install 与 status 查找配置。`--dry-run` 只打印命令，不调用服务管理器，也不写文件。
- 安装用户级服务后，该服务会持有运行锁。要使用 `mcp --config <同一配置>`，先 `stop` 服务；MCP 客户端退出后再 `start`。或者给 MCP 单独配置不同的 `dataDir`。

命令：

```bash
node scripts/install/service-cli.mjs install --config <WBX_CONFIG> --dry-run
node scripts/install/service-cli.mjs install --config <WBX_CONFIG>
node scripts/install/service-cli.mjs status --config <WBX_CONFIG> --health-wait-ms 5000
node scripts/install/service-cli.mjs stop
node scripts/install/service-cli.mjs start
node scripts/install/service-cli.mjs restart --dry-run
node scripts/install/service-cli.mjs uninstall --dry-run
node scripts/install/service-cli.mjs uninstall --force
```

`status` 同时报告标记是否存在、服务管理器状态和 HTTP 健康检查。健康检查请求配置端口的 `/health`（监听 `0.0.0.0` 或 `::` 时改用回环地址）。`--health-wait-ms` 大于 0 时会轮询，超时仍未健康则以非零状态结束；`--json` 输出机器可读结果。

本仓库的自动化测试只使用假 runner 与假 HOME/APPDATA 验证计划和文件结果，不注册真实服务。真实系统服务管理器是否可用、登录会话是否加载用户服务，需要在目标机器上通过 `status` 验证。

## 配置：初始化、升级、备份、恢复、回滚

脚本：`scripts/upgrade/config-cli.mjs`。数据根默认是配置同目录下的 `.wbx-backups/config`，可用 `--backup-root` 改变。

```bash
# 新建 v1 配置（带启用的本地演示执行器 demo；不覆盖既有文件）
node scripts/upgrade/config-cli.mjs init --config <WBX_CONFIG>

# 仅补齐缺失键；v1 配置不重复改写
node scripts/upgrade/config-cli.mjs upgrade --config <WBX_CONFIG> --dry-run
node scripts/upgrade/config-cli.mjs upgrade --config <WBX_CONFIG>

# 手工快照
node scripts/upgrade/config-cli.mjs backup --config <WBX_CONFIG> --label before-change

# 列表、恢复、回滚
node scripts/upgrade/config-cli.mjs list --config <WBX_CONFIG> --json
node scripts/upgrade/config-cli.mjs restore --config <WBX_CONFIG> --backup <ID或目录> --force
node scripts/upgrade/config-cli.mjs rollback --config <WBX_CONFIG> --force
node scripts/upgrade/config-cli.mjs rollback --config <WBX_CONFIG> --backup <ID> --force
```

规则：

- `init`：已有文件且无 `--force` 报 `CONFIG_EXISTS`；`--force` 会先保存原配置备份，再原子写入新配置。写入后的配置由运行时加载器实际校验，数据目录会创建（POSIX `0700`），配置文件模式 `0600`。`init` 写入的是 `demo` 本地演示执行器；不要与 `bin/wbx.mjs init` 生成的 `local-demo` 混用同一份配置的假设。
- `upgrade`：仅处理 `version` 缺失或小于当前版本（当前为 1）的配置，合并缺失的默认键；**用户已写的值始终优先**。版本比当前更新时报错，不降级。升级结果先经真实配置加载器验证，再备份、原子写入。`--dry-run` 不备份不写入；`--no-backup` 跳过自动备份（不建议）。
- `backup`：复制原始配置字节并写 `backup.json`（创建时间、原始路径、SHA-256、标签）。恢复前会校验备份元数据和 SHA-256。
- `restore`：目标已存在且内容不同必须 `--force`；相同内容是无操作。恢复前先自动备份当前配置（标签 `pre-restore`），再原子替换，最后用真实加载器校验。备份引用可为 ID 或备份目录。
- `rollback`：与 `restore` 相同，但默认取最新快照；也需要 `--force` 才能覆盖内容不同的当前配置。
- 配置文件可能包含 token 或环境展开结果，备份目录应视为敏感位置。写文件前会执行 schema 校验；不要发送 `SIGKILL` 打断保存，极端中断后可用备份目录中的原始字节手工恢复。
- 验证使用运行时配置加载器，但传入占位 token 以避免在仅检查/升级时生成真实 token；原配置中的 `auth.token` / `auth.tokenFile` 仍保留。

## SQLite：备份、恢复、回滚

脚本：`scripts/migrate/sqlite-backup.mjs`。数据库是 `<dataDir>/tasks.sqlite`。默认快照根是 `<dataDir>/backups/sqlite`。

```bash
# 先停止占用同一 dataDir 的 serve / 用户级服务 / MCP 进程

node scripts/migrate/sqlite-backup.mjs backup --config <WBX_CONFIG> --label before-upgrade
node scripts/migrate/sqlite-backup.mjs list --config <WBX_CONFIG> --json
node scripts/migrate/sqlite-backup.mjs verify --backup <ID或目录> --json

# 回滚/恢复都需要 --force；先 --dry-run 看计划
node scripts/migrate/sqlite-backup.mjs rollback --config <WBX_CONFIG> --dry-run
node scripts/migrate/sqlite-backup.mjs rollback --config <WBX_CONFIG> --force
node scripts/migrate/sqlite-backup.mjs restore --config <WBX_CONFIG> --backup <ID> --force
```

也可用 `--data-dir <DIR>` 代替 `--config`。行为：

- **备份**：通过运行时 `openDatabase(...).backup(destination)`（SQLite `VACUUM INTO`）生成一致性快照；对快照只读打开并执行 `PRAGMA integrity_check`，再写 SHA-256 和元数据 `backup.json`。目标快照目录必须尚不存在，不覆盖旧备份。
- **恢复/回滚**：检查备份 SHA-256 与完整性；若 `runtime.lock` 显示同一主机有活动的本地进程，拒绝执行并报 `RUNTIME_LOCKED`；替换前自动为当前数据库创建 `pre-restore` 备份。替换时先移走当前 `-wal`、`-shm`、`-journal` 侧文件，再原子 rename 快照副本，并再次只读检查完整性。
- `restore`、`rollback` 要求显式 `--force`；`--dry-run` 不写文件。备份不是网关全量备份：不包含配置、token、日志、工作区文件；完整迁移应同时快照这些自有信息。
- 运行锁只能检测它覆盖到的同机实例；跨主机共享文件系统等场景需先人工确认所有写入者已停止。
- 不要用文件复制替换正在运行的 SQLite 数据库；此脚本不为在线恢复提供保证。

## 安全边界与恢复顺序

1. 先备份配置、数据库和工作区中不可重建内容；确认备份校验通过。
2. 停止网关/MCP 子进程；不要让多个实例同时写同一数据目录。
3. 升级配置、替换数据库或修改安装文件。
4. 运行 `doctor`，启动服务/MCP，执行 `status --health-wait-ms` 或 `wbx_health`。
5. 验证失败时停止实例，恢复上一份配置和/或数据库，再启动并复查。

所有部署与恢复脚本不会向网络发布内容，也不会修改仓库外与你明确指定的服务/配置/数据目标无关的文件。
