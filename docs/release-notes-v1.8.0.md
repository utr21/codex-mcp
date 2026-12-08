# Codex MCP v1.8.0

这版可以把需要跨轮协作的任务交给本机 Codex。Antigravity 负责派发和终审，Codex 在后台执行，Codex Live 显示任务进度和待处理事项。

- **原 AGY 聊天自动唤醒。** 立项时指定已授权的原聊天。Codex 完成后，插件向该聊天投递一次通知，由 AGY 独立核对回执和证据并记录验收结论。侧栏也提供手动继续入口。
- **跨轮提问与决策。** Codex 可停在安全边界等答复或决策，之后沿原 Codex 会话继续。涉及用户授权的决策可在 Codex Live 确认。
- **手动查询额度。** Codex Live 平时显示上次结果。额度重置、切换登录或兑换重置卡后，点击「查询额度」。确认有余额后，挂起的后台任务继续。
- **任务恢复与回执。** 任务、事件和验收证据持久保存。Windows 派发前会检查工作目录，断点恢复时会核查进程状态和执行副作用。

Windows 本地通过 16 项协同测试及 27 项兼容回归。Antigravity 2.38.0 实机验证了完成通知、原聊天自动唤醒及独立验收。同一次派发经过独立复测后进入 `accepted`。

使用 Node.js 20.17.0 或更新版本及本机 Codex CLI。升级前备份旧插件，解压 ZIP 后重载 Antigravity 的 MCP 和 Codex Live。任务状态目录在升级时可继续使用。 [安装与升级说明](https://github.com/utr21/codex-mcp/blob/v1.8.0/docs/orchestration.md)
