# v1.11.0 — Conversation-Aware Codex Live

- Codex Live 使用 Antigravity 下发的当前对话 ID。范围可切换为“全部对话”，并按已关联对话筛选。
- 协同任务、普通 MCP 和后台 Runner 可以在派发时记录确切的对话归属。范围切换独立于后台执行、审批和完成通知。
- 同一 Codex 会话跨对话续跑时，按执行实例查看当次日志、回执和用量。全局会话视图保留原有本机日志与累计运行指标。
- 历史数据沿用原文件和任务快照。缺少明确归属的旧记录仍可从“全部对话”查看。
- AGY 直接派发的后台 Runner 可凭当前对话专属的后台日志显示进度，兼容启动时遗漏对话参数的执行。
- 订阅额度沿用全局缓存与手动查询。其他对话的待用户审批事项仅显示数量。

升级时用安装包更新现有插件，再重新加载 MCP 工具和 Codex Live。[安装与升级](orchestration.md) · [Codex Live 使用说明](codex-live.md) · [对话归属与指标口径](conversation-scope.md)
