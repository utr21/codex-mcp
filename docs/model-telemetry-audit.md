# Codex Live v1.9.0 指标审计

开发基线为正式版 `v1.9.0`，提交 `c81d1a204a5d105b96df314a5d996fb41987537e`。原侧栏在执行摘要显示最新的 `total_token_usage`、当前轮次经过时间和步骤数量。`session-parser.mjs` 在首次打开时顺序读完整记录，后续按文件身份和字节位置增量解析。`/api/session` 复用条件响应，`/api/task` 从本地任务快照取得回执与现有协同状态。配置、额度查询、任务派发和审批保持原有入口。

## 数据来源与计算口径

| 指标 | 类别与来源 | 口径、更新和恢复 |
| --- | --- | --- |
| 会话 Token | A，`event_msg.token_count.info.total_token_usage` | 取最近的累计快照，追加不重复累加。输入含缓存，输出含已计入的推理。原生累计回退视为部分数据。重启后重读同一 JSONL 可复算。 |
| 最近请求、当前轮次 | A/B，`last_token_usage` 和相邻累计快照 | 最近用量取原生快照，轮次用量取开始边界至最新的累计差值。零分母、缺字段或回退时，相关比例或跨边界统计不可用。 |
| 加权缓存 | B，累计或当前范围的 `cached_input_tokens` 与 `input_tokens` | 缓存读取除以输入，未缓存输入为两者之差。非法区间按缺失处理。缓存写入单列。 |
| 当前上下文 | B，`last_token_usage.total_tokens`、`model_context_window` | 活跃上下文来自最近快照。原生占用率按 12,000 Token 基线扣减后的可用窗口计算，详情同时显示原始已用量、容量和剩余量。压缩后等待新快照。模型宣传容量和累计用量均无关。 |
| 压缩 | A，`compacted`、`item_completed/ContextCompaction`，兼容 `context_compacted` | 按轮次合并同一动作的多种表示，稀疏或损坏记录标记部分。详情显示最后一次压缩时间。没有独立的前后新鲜用量时隐藏差值。 |
| 轮次、原生首 Token 延迟 | A，`task_started`、`task_complete.time_to_first_token_ms` | 按轮次标识合并。首 Token 的范围为原生轮次，展示最近一次已记录数据。缺失时隐藏摘要项目。 |
| 工具耗时 | B，原生 `item_completed` 的 `started_at_ms` 和 `completed_at_ms` | 同一工具 ID 去重，区间差相加。并行重叠包含于累计项。与任务墙钟耗时独立。 |
| 派发、恢复、尝试及验收 | A/B，任务事件、归属索引、回执、会话轮次 | 每个派发 ID 计一次。任务用量和成功恢复仅用已绑定的同一线程与派发窗口中的轮次，边界缺失时不推算。验收依据反馈，已发起的返工与已执行返工分列。 |
| 回复、审批和额度等待 | B，关联消息、决策的解决记录、`quota_paused` 与 `quota_recovered` | 匹配起止后汇总已记录区间。未关闭、缺边界的区间不作为完整耗时。 |
| 模型生成速度、请求级 TTFT、重试、响应耗时 | C | 本机 rollout 缺少逐请求的完整开始、输出区间和结果。工具耗时无法从轮次总耗时扣除后推算生成速度。 |
| AGY 成功唤醒及延迟 | C，原任务快照只持久化 `completionWake` 投递信息 | 可显示通知状态。缺乏绑定到同一完成事件的宿主新轮次回执，不能据此确认为唤醒次数或时延。 |

真实本机日志抽样包含一次已通过的三轮协同任务和本项目历史开发会话。前者核对了 Token 累计、最终原生延迟与带时钟的命令执行，后者核对了五次压缩、重复累计快照和非零推理 Token。测试使用这些既有日志的字段和数字，不复制原始会话内容到仓库。

## 参考实现

- OpenAI Codex `342ed2d7056a53e9788f3badb9be21beb825b0d9` 的 TUI 使用最新 `last_token_usage.total_tokens` 作活跃上下文，按有效窗口及 12,000 Token 的基线计算占用。 [token_usage.rs](https://github.com/openai/codex/blob/342ed2d7056a53e9788f3badb9be21beb825b0d9/codex-rs/tui/src/token_usage.rs)
- OpenAI Symphony `be10a1b79df723d6d7612b5651c8522704dafb2e` 的规范区分累计用量快照与增量输入，重试属于调度状态。此处复用统计原则及生命周期归属，不引入其调度。 [SPEC.md](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md)
- Codex Observability `bbd16dcb97294ae7c244e86975c9b1f61aa836c7` 从 rollout 解析用量、轮次延迟和工具耗时。可复核字段与本机日志一致时才用于设计。 [core.py](https://github.com/kkky1/codex-observability/blob/bbd16dcb97294ae7c244e86975c9b1f61aa836c7/marketplace/codex-observability/src/codex_obs/core.py)
- Codex Usage Monitor `329fde1526422d886e5ad3435cc6c0da68fae1b6` 的 Windows 扫描器提供本地历史用量统计。其桌面聚合和配额快照属于不同范围。 [CodexLogScanner.cs](https://github.com/dongdong0703/codex-usage-monitor/blob/329fde1526422d886e5ad3435cc6c0da68fae1b6/src/CodexUsageMonitor/CodexLogScanner.cs)
- 本机 Agy Powertools `2.19.20` 的 `scripts/telemetry-hook.mjs` 读取 AGY 宿主轨迹。AGY 有宿主本身的请求级来源，侧栏不借用 AGY 数值填补 Codex 缺失指标。
