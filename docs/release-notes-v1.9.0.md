# Codex MCP v1.9.0 — Codex Live 界面与协同面板

这一版把 Antigravity 的 Codex Live 侧栏拆成四个视图。从派发到验收，可以在侧栏查看同一个任务的实时进度、历史尝试、消息、决策和回执。

- **执行**支持关键词搜索、日志筛选和按需加载历史，可复制命令、输出和会话 ID。
- **任务**按真实状态筛选和分页，保留历史记录、执行回执及验收证据。
- **消息**区分待处理事项、过程通知和已确认记录。**决策**集中显示须由用户处理的审批。
- 界面支持浅色、深色和自动主题。额度仍由「查询额度」按需更新，常规侧栏刷新读取本地缓存。

Windows 上通过 16 项协同测试和 27 项兼容回归。真实 Antigravity 验收覆盖阻塞问答、用户审批、原会话恢复、完成通知唤醒及 AGY 独立复核。本次只读任务最终进入 `accepted`。

升级前备份旧插件，解压 ZIP 后在 Antigravity 重载 MCP 和 Codex Live。现有任务状态目录可继续使用。消息页的 Windows 原生下拉菜单展开时，特别长的任务标题可能让弹出菜单覆盖部分聊天区。 [安装及升级说明](https://github.com/utr21/codex-mcp/blob/v1.9.0/docs/orchestration.md) · [新版界面与测试](https://github.com/utr21/codex-mcp/blob/v1.9.0/docs/codex-live-validation.md)
