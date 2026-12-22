# CLI 配方

所有命令都通过仓库入口执行：

```bash
node <WBX_ROOT>/bin/wbx.mjs <command> [options]
```

`--config <path>` 指定配置；不传时优先使用当前目录的 `wbx.config.json`（若存在）。`--json` 让支持的查询输出 JSON。不要将 token 写进命令行参数或 shell 历史；HTTP 服务和 CLI 运行时都从配置/token 文件解析它。

## 诊断

```bash
node bin/wbx.mjs version
node bin/wbx.mjs doctor --config <WBX_CONFIG>
node bin/wbx.mjs models --config <WBX_CONFIG>
node bin/wbx.mjs quota --config <WBX_CONFIG>
node bin/wbx.mjs stats --config <WBX_CONFIG> --json
```

- `doctor`：检查运行时、数据库、工作空间与执行器配置。
- `models`：列出 `executorId`、`connectionId`、`providerId`、`modelId`、`reasoningEfforts` 与价格状态；这些值用于 `task create`。
- `quota`：没有适配器或适配器没返回数值时是未知，不是零。

## 创建任务

从 `models` 输出中逐项复制选择，不要猜测 executor 名称：

```bash
node bin/wbx.mjs task create --config <WBX_CONFIG> \
  --title "实现 X" \
  --objective "完成 X，运行测试并给出证据" \
  --workspace <允许根目录内的路径> \
  --scope "src/**" --scope "test/**" \
  --executor <executorId> --connection <connectionId> \
  --provider <providerId> --model <modelId> --reasoning <effort> \
  --operation-id <稳定的唯一操作ID> \
  --confirm
```

先用不带 `--confirm` 的方式核对所选模型与价格；`--confirm` 表示调用者已经看过并确认。不要无条件自动添加。

可选参数：

- `--file <contract.json>`：直接提交完整契约；与逐项 CLI 参数二选一。
- `--max-attempts <N>`、`--timeout <seconds>`：覆盖任务级限制。
- `--check-json '<json>'`：添加检查定义。
- `--plan-id <id>`、`--plan-revision <N>`、`--session-id <id>`：与计划/会话协作（DSH 场景）。
- `--wait`、`--wait-seconds <N>`：等待任务结束/进入审查；会获取运行锁，不能与 `serve`、MCP 或已启动的用户级服务同时使用。

普通创建（不带 `--wait`）会把任务持久化到 SQLite 并返回；由当前正在运行的调度器执行。如果没有任何网关实例在运行，任务保持排队，启动 `serve` 或进入 MCP 会话后才会继续推进。

## 查询任务

```bash
node bin/wbx.mjs task list --config <WBX_CONFIG>
node bin/wbx.mjs task list --config <WBX_CONFIG> --state running --executor <executorId> --limit 20 --offset 0
node bin/wbx.mjs task show <taskId> --config <WBX_CONFIG> --json
node bin/wbx.mjs task export <taskId> --config <WBX_CONFIG> --json
```

`task show` 的 JSON 包含当前状态、修订号、最新尝试、审查与允许动作。状态变更前重新读取，不要使用旧修订号。

## 状态变更

命令形式：

```bash
# 请求取消
node bin/wbx.mjs task cancel <taskId> --config <WBX_CONFIG> \
  --revision <当前revision> --operation-id <唯一操作ID> \
  [--attempt <当前attemptId>] [--reason "<原因>"]

# 返工（再执行一次）
node bin/wbx.mjs task rework <taskId> --config <WBX_CONFIG> \
  --revision <当前revision> --operation-id <唯一操作ID> \
  --reason "<返工原因>"

# 恢复等待输入的任务
node bin/wbx.mjs task resume <taskId> --config <WBX_CONFIG> \
  --revision <当前revision> --operation-id <唯一操作ID> \
  --input "<补充输入>"

# 验收（不代替人工审查；先确认审查已完成）
node bin/wbx.mjs task accept <taskId> --config <WBX_CONFIG> \
  --revision <当前revision> --operation-id <唯一操作ID> \
  [--review <reviewId>]
```

其中 `--revision` 为必填，`--operation-id` 建议始终显式传入；同一意图重试复用相同 ID。取消是请求：运行中的任务还需要真实停止证据，目前通过 MCP `wbx_confirm_stop` 或 HTTP API 补充证据，CLI 没有对应的 `confirm-stop` 子命令。

遇到版本冲突或不允许的动作时：

1. 重新 `task show`；
2. 读取当前状态、`revision` 和允许动作；
3. 按用户意图决定下一步，不要盲目重试或覆盖修订。

## 服务与实例

- `serve`：启动 HTTP 网关、调度器和 Web 工作台；默认 `http://127.0.0.1:18765`。
- `workbench`：与 `serve` 类似，并尝试打开浏览器。
- `mcp`：stdio MCP 服务器，自己持有运行锁；退出时结束。
- 同一 `dataDir` 同时只能有一个持有运行锁的实例。普通查询/不带 `--wait` 的创建不抢锁，因此可在服务运行时使用。

停止/启动用户级服务的命令见 [operations.md](operations.md)。

## 初始化

现有 CLI 自带配置初始化（会生成启用的本地演示执行器 `local-demo` 与另一组禁用示例）：

```bash
node bin/wbx.mjs init --config <WBX_CONFIG>
node bin/wbx.mjs doctor --config <WBX_CONFIG>
```

如果偏好只读/可回滚的配置管理（备份、升级、恢复、回滚），使用 `scripts/upgrade/config-cli.mjs`，见 [operations.md](operations.md)。两套初始化不要对同一个已存在配置连续执行；已有的会被拒绝覆盖，除非明确 `--force`。
