# Codex MCP 插件

将本机 OpenAI Codex CLI 封装为 Antigravity 常驻 MCP 工具与流式步骤运行器，提供统一斜杠命令 **`/codex`** 和辅助侧边栏实时监视面板 **Codex Live**。

## 特性

- **Codex Live 实时步骤侧边栏（零 AGY 额度消耗）**：内置 Antigravity 辅助侧边栏 Web UI（`sidecars/monitor/`），每 1.5 秒自动读取本机 `~/.codex/sessions/`，实时展示正在运行的 Codex 会话状态、中文阶段播报、执行的终端命令、文件修改、思考计数与 Token 统计。
- **流式步骤运行器（防 3 分钟 MCP 超时）**：`scripts/codex-runner.mjs` 支持后台长时运行 `codex exec` / `resume` / `review`，实时将每一步中文进度流打印到 Antigravity 后台任务日志，避免触碰 3 分钟同步 MCP 超时和反复唤醒轮询烧缓存。
- **极省 AGY 额度（Thin-AGY / Heavy-Codex）**：`/codex` 技能限制 AGY 在立项阶段仅做 `0~1` 轮轻量确认、终审阶段仅做 `0~2` 轮精简抽检与核心测试；探索、数据分析、编码与自测全部交给 Codex。
- **自动版本发现**：自动扫描 `CODEX_CLI_PATH`、`%LOCALAPPDATA%\OpenAI\Codex\bin` 与 `PATH`，按语义版本号自动选择最新版 `codex.exe`。

## 组件一览

| 类型 | 名称 | 说明 |
| :--- | :--- | :--- |
| 斜杠技能 | `/codex` | 交互式选择标准闭环 / 全自动闭环与 `max` / `xhigh` / `ultra` 思考档位 |
| 辅助面板 Sidecar | `Codex Live` (`codex-mcp/monitor`) | 在右侧辅助栏实时查看所有本地 Codex 会话的步骤时间线与 Token 消耗 |
| 流式运行器 | `scripts/codex-runner.mjs` | 长任务后台执行器，实时输出时间戳步骤流，无 3 分钟超时限制 |
| MCP 工具 | `codex_status` / `codex_run` / `codex_reply` / `codex_review` | 标准 `stdio` MCP 工具，适合短任务与状态检查 |
