# v1.8.0-beta.1 — Agent Orchestration Update

这一预发布版为需要中途回复、关键决策和跨进程恢复的任务引入协作流程。AGY 负责派发与独立验收，Codex 沿用现有 Runner 执行。普通短任务可继续直接调用。

- 任务和回执在本机持久保存，重启后可核查原进程和检查点，再从原 Codex 会话继续。
- Codex 能在执行中发问和请求决策。AGY 回复后恢复原会话，用户级决策在 Codex Live 处理。
- Codex Live 显示待处理消息、决策和待验收任务。完成事件在重启后仍可读取和确认，可复制指令回原 AGY 聊天处理。
- 额度暂停保留执行时限和线程。涉及已执行外部动作的中断会保留核查要求，重复派发和迟到审批均受状态约束。

Windows 上已验证真实 Codex CLI 的提问、答复、决策和回执流程。Antigravity 原会话自动唤醒和自动验收仍待宿主验收，本版提供持久通知与手动恢复。

使用 Node.js 20.17.0 或更新版本。安装包内的 `docs/orchestration.md` 包含配置和升级步骤。解压后按说明更新插件并重载 MCP 和侧栏。生产环境可继续使用 [v1.7.2](https://github.com/utr21/codex-mcp/releases/tag/v1.7.2)。
