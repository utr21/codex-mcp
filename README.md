# Codex MCP 插件

Antigravity 插件提供 `/codex` 技能、短任务 MCP 工具、后台运行器和 Codex Live 侧栏。探索、实现和验证由 Codex 负责，Antigravity 用于派单与终审。

## 运行通道

- 长任务使用 `scripts/codex-runner.mjs`，命令和参数见 `skills/codex/SKILL.md`。任务单保存为 UTF-8，通过 stdin 传给 Codex。后台任务完成时读取精简回执。
- Git 仓库任务的回执自动附上派单前后的净文件改动及可统计的增删行数。二进制、超出读取预算的文件和长清单仍可显示有界摘要。摘要以本次工作目录所在仓库为准。
- 提供验收计划后，回执自动附上 Codex 本轮命令事件的退出码和预期产物状态。产物只检查派单前后文件元数据，适用于大文件。后台任务可在任务单末尾附上 `codex-acceptance` JSON 代码块，短任务可给 `codex_run` 或 `codex_reply` 传 `acceptance` 对象。示例见 `skills/codex/SKILL.md`。
- `codex_run`、`codex_reply`、`codex_review` 只用于短任务。MCP 执行时限为 10–160 秒，默认 160 秒。`codex_status` 只检查版本和登录状态。
- 两条通道省略沙箱参数时使用完全访问 `danger-full-access`。只读任务显式传 `read-only`，仅允许写工作区时传 `workspace-write`。用 `thread_id` 续跑时沿用任务权限，服务会拒绝同一线程的并发续跑。
- Windows 支持 Codex 桌面安装和 npm 包内的原生二进制。可用 `CODEX_CLI_PATH` 指定二进制。没有 override 时选择探测成功的最高版本。
- 更新 MCP 工具字段后，在 Antigravity 中重启 `codex-mcp_codex`，让宿主用新的 `tools/list` 刷新缓存。
- **全局额度熔断与自动恢复（`scripts/quota-guard.mjs`）**：跨对话共享 `quota-gate.json`。任一对话或侧栏检测到 5 小时/周额度剩余 `0%` 或触发用量上限时，全局暂停所有 Codex 对话；后台 `codex-runner.mjs` 会冻结超时计时并静默等待额度恢复后自动断点续跑（保留 `thread_id`），短任务 MCP 遇到长时间耗尽会立即返回 `CODEX_QUOTA_EXHAUSTED` 避免空等超时。

## Codex Live

侧栏只监听回环地址，页面及会话数据要求 Antigravity 注入的 UI token。读取 `CODEX_HOME` 下的 `sessions`，默认是 `~/.codex/sessions`。活动期间约每 1.5 秒检查，自适应放慢空闲和失败状态的刷新。

侧栏每分钟通过本机 Codex 查询当前订阅的剩余额度和重置时间，读取官方返回的额度窗口（不启动模型轮次），并在全局额度耗尽暂停时顶部高亮提示当前等待对话数与预计恢复时间。

通过插件运行的任务带进程存活记录，便于查看长时间静默的工具调用。外部会话根据已写入的生命周期事件显示，暂时无法确认时标为待确认。详情增量读取日志，页面保留最近的步骤，列表只传摘要。
