# 配置、数据迁移与回滚指南

本指南适用于分支 `feature/full-functional-parity` 的本地升级、备份和回滚操作。目标只有两个：

1. 把旧版/未带 `version` 的网关配置补齐为当前配置结构；
2. 在停止网关后备份或恢复 `tasks.sqlite`。

它不是历史 Agent Hub 状态的一键导入工具，也不提供代码版本管理或自动发布。当前仓库版本为 `0.1.0`，尚未形成正式稳定版发布。

## 1. 先判断要迁移什么

| 对象 | 工具 | 行为 |
|---|---|---|
| 网关配置 | `scripts/upgrade/config-cli.mjs` | 从无版本/`version: 0` 配置补齐缺失默认字段并标记当前版本；当前版本再次执行只校验，不改写。 |
| SQLite 任务库 | `scripts/migrate/sqlite-backup.mjs` | `tasks.sqlite` 的快照、校验、恢复、回滚；不转换业务数据。 |
| SQLite 内部 schema | 运行时 `openDatabase` | 打开数据库时按内置迁移列表应用未执行的迁移；没有单独的降级/逆向迁移命令。 |
| 旧 Agent Hub 数据/配置 | 未提供导入器 | 旧 `/v1`、旧 MCP 工具和 `AgentHubClient` 是协议兼容层，不自动复制旧系统数据库、历史或配置。 |
| 代码版本 | 检出/部署层 | 仓库没有下载、切换或降级应用版本的升级命令。 |

配置升级只补充缺失字段，保留已有数组、已有值和未知扩展键。它不会把旧 Agent Hub 的任意配置字段“猜”成新执行器配置。复杂旧配置应先对照新配置 schema 手工迁移，并用 `wbx doctor` 验证。

## 2. 升级前停止写入面

在同一个数据目录上，先停止网关、MCP 和带 `--wait` 的 CLI 调度，确认服务状态：

```powershell
node scripts/install/service-cli.mjs status --config <gateway-config>
node scripts/install/service-cli.mjs stop --config <gateway-config>
node scripts/install/service-cli.mjs status --config <gateway-config>
```

如果没有安装为服务，就关闭正在运行为该配置启动的 `serve`/`workbench`/`mcp` 终端。SQLite 恢复脚本会检查本机 `runtime.lock` 指向的进程并拒绝在网关仍运行时恢复；不要手工删除锁文件来绕过检查。任务可能仍有外部执行器在运行，停止网关不等于停止真实宿主会话；备份恢复前应按执行器实际情况处理这些任务。

## 3. 备份（升级前必须执行）

配置备份（备份根默认是配置目录下的 `.wbx-backups/config`）：

```powershell
node scripts/upgrade/config-cli.mjs backup --config <gateway-config> --label "pre-upgrade"
node scripts/upgrade/config-cli.mjs list --config <gateway-config>
```

SQLite 备份（默认根目录是 `<dataDir>/backups/sqlite`；使用 `--config` 时可从配置解析数据目录，不要再同时给 `--data-dir`）：

```powershell
node scripts/migrate/sqlite-backup.mjs backup --config <gateway-config> --label "pre-upgrade"
node scripts/migrate/sqlite-backup.mjs list --config <gateway-config>
```

SQLite 备份使用 SQLite 的 `VACUUM INTO` 生成一致的数据库副本，并写入校验信息和完整性检查结果。脚本会校验源库和快照；备份失败时不要继续升级。除了脚本生成的快照，建议在异地或离线保存一份受保护的副本，因为脚本备份默认仍在数据目录附近。

配置备份和 SQLite 备份都可能包含：令牌、执行器环境、任务目标、文件内容、审查证据和日志摘要。它们没有应用层加密，按生产密钥与隐私数据管理目录权限和留存时间。

## 4. 执行配置升级与启动新代码

先预演，确认 `addedKeys` 与版本范围：

```powershell
node scripts/upgrade/config-cli.mjs upgrade --config <gateway-config> --dry-run --json
node scripts/upgrade/config-cli.mjs upgrade --config <gateway-config> --json
node bin/wbx.mjs doctor --config <gateway-config>
```

`upgrade` 默认在改写前创建 `pre-upgrade` 备份；`--no-backup` 仅供已经另行备份的操作者使用，不建议在常规升级中加它。若配置版本比当前代码支持的新，脚本会以 `CONFIG_VERSION_NEWER` 拒绝；从非 0 的不支持版本迁移也会报错，不应手改 `version` 绕过。

部署新代码后首次打开数据库，运行时会应用内置 schema 迁移。这个过程发生在任何把新数据库交给旧代码之前，**旧代码不保证能读取已经向前迁移的数据库**；因此升级前快照与回滚流程是必要的。

启动并核对：

```powershell
node bin/wbx.mjs doctor --config <gateway-config>
node bin/wbx.mjs task list --config <gateway-config> --limit 20
node scripts/install/service-cli.mjs start --config <gateway-config>
```

服务定义若指向固定入口或使用了不同的配置/Node 路径，按第 6 节用 `install --dry-run` 核对，优先不要覆盖服务管理器里其他人维护的配置。最后检查健康接口 `/health`、网关和 MCP 的活动面，以及任务是否仍处于预期的停止/审查状态。不要因为任务被恢复成可运行就自动重放活动任务；启动时的恢复逻辑会把无法证明停止的执行标记为不确定，需按 [使用指南](USER_GUIDE.md) 确认停止。

## 5. 验证备份

恢复前先验证，避免把损坏或标签挂错的快照写回：

```powershell
node scripts/migrate/sqlite-backup.mjs verify --config <gateway-config> --backup <backup-id-or-path>
node scripts/upgrade/config-cli.mjs list --config <gateway-config> --json
```

SQLite `verify` 检查快照校验和与 `PRAGMA integrity_check`。配置 `restore` 不支持 `--dry-run`；先用 `list` 核对 id、创建时间、标签和摘要，再明确指定 `--backup <id>`。快照 id 或路径必须明确，不要凭标签猜测恢复对象。

## 6. 配置回滚/恢复

恢复配置前再次停止该数据目录上的网关/MCP。两种命令都要求 `--force`，因为它们会替换当前配置：

```powershell
node scripts/upgrade/config-cli.mjs restore --config <gateway-config> --backup <backup-id-or-path> --force
node scripts/upgrade/config-cli.mjs rollback --config <gateway-config> --force
```

- `restore` 恢复指定快照；`rollback` 恢复最近一个（或 `--backup` 指定的）快照。
- 恢复前脚本会先创建 `pre-restore` 配置备份；不要删除当前配置，否则会丢失恢复点。
- 恢复后运行 `node bin/wbx.mjs doctor --config <gateway-config>`。如果快照里含有旧代码不接受的值，先修复配置再启动。

## 7. SQLite 回滚/恢复

必须停止网关、MCP 和任何使用同一数据库的进程。建议操作顺序：

1. 对当前数据库再执行一次 `sqlite-backup.mjs backup`，保留“回滚前现场”；
2. 校验要恢复的快照；
3. 执行恢复/回滚；
4. 再校验恢复后的数据库并启动服务。

```powershell
node scripts/migrate/sqlite-backup.mjs verify --config <gateway-config> --backup <backup-id>
node scripts/migrate/sqlite-backup.mjs restore --config <gateway-config> --backup <backup-id> --force
# 或恢复最近/指定快照：
node scripts/migrate/sqlite-backup.mjs rollback --config <gateway-config> --force
node scripts/migrate/sqlite-backup.mjs verify --config <gateway-config> --backup <backup-id>
```

`restore`/`rollback` 在替换前会为当前数据库创建 `pre-restore` 快照。脚本只处理受支持的 `tasks.sqlite` 快照格式，不恢复任意数据库文件或 WAL 文件；不要用文件复制覆盖正在运行的数据库，也不要把旧 WAL/SHM 文件单独放回数据目录。恢复后由运行时自行打开数据库并检查迁移版本。

回滚代码时，要同时恢复与新代码匹配的配置和数据库。仅替换可执行文件而保留较新 schema 的数据库，不是受支持的降级路径。回滚后重新安装旧服务定义（如有）前，先确认服务入口、Node 路径和配置路径，再启动并检查任务状态；不要把升级前的活动任务重新派工。

## 8. 旧接口迁移说明

- **旧 HTTP 客户端**：将请求基址指向新网关并使用 Bearer 令牌；兼容路由位于 `/v1/*`，现代路由位于 `/workbench/v1/*`。旧路由上的“运行”会映射为网关任务并保留兼容状态/错误语义，无法可靠映射的字段会显式失败，不存在“全部旧字段都被接受”的保证。
- **旧 JS 客户端**：可继续使用 `src/compat/client.mjs` 的 `AgentHubClient`；例如从配置和本地令牌文件构造客户端后调用 `health()` 或 `submit()`。它不迁移旧数据库，也不把旧客户端的本地执行变成真实宿主原生执行。
- **旧 MCP 工具**：旧名称仍会列出，但仅覆盖可安全映射的子集；其中 5 个工具固定返回 `UNSUPPORTED_LEGACY_TOOL`。工具映射与限制见 [MCP 工具参考](MCP_TOOLS.md)。
- **旧配置/任务历史**：没有自动导入。任务历史应留在旧系统只读保存；不要把旧 SQLite 文件重命名为 `tasks.sqlite` 冒充新库。

## 9. 回滚检查清单

- [ ] 网关、MCP 和服务都已停止，数据库锁不再被活动进程持有。
- [ ] 已有当前配置与当前数据库的 `pre-restore`/人工备份。
- [ ] 备份的校验与完整性检查通过，任务数、关键任务 ID 和状态范围符合预期。
- [ ] 配置已恢复到与代码匹配的版本，`doctor` 不再报错。
- [ ] 恢复后没有自动重放旧的活动任务；`unknown`/`waiting_stop` 均经人工核实。
- [ ] 对令牌、审查证据和日志的访问范围与升级前一致，不把备份留在公共目录。
- [ ] 记录实际执行的命令、备份 id 和结果；未实际验证的步骤不要标成已完成。
