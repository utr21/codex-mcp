# Codex MCP 协同任务

## 配置与升级

v1.11.0 使用 Node.js 20.17.0 或更新版本、本机可用的 Codex CLI，以及启用了插件 MCP 和 Codex Live 的 Antigravity。插件可通过 `CODEX_CLI_PATH` 选择本机 CLI。 [Codex Live 使用说明](codex-live.md)

1. 等正在运行的插件任务结束。将旧插件目录备份到 Antigravity 的插件搜索目录之外。
2. 解压版本包，使 `plugin.json`、`mcp_config.json`、`scripts/`、`sidecars/` 和 `skills/` 位于同一个 `codex-mcp` 插件根目录。
3. 重新加载插件里的 MCP 服务和 Codex Live。运行 `codex_status` 核对 CLI 与上次额度结果，通过 MCP `initialize` 返回的 `serverInfo.version` 确认版本。需要实时额度时，点击侧栏的「查询额度」。

任务默认保存在 `$CODEX_HOME/codex-mcp-tasks/`。也可为 AGY 的 MCP、Runner 和侧栏统一设置 `CODEX_MCP_STATE_DIR`。状态目录需要支持原子硬链接，Windows 使用 NTFS 本地目录。任务内容、回执和证据属于该目录，升级时保留。

## 实际用法

平时的短问答和短审查可以继续直接调用旧工具。需要保留中断恢复记录或等待回复的工作适合建立协同任务。

1. 调用 `codex_task_create`，传入绝对 `cwd`、精简 `prompt`、由系统生成的随机 UUID v4 `request_key`，以及需要的 `sandbox`、`model`、`reasoning_effort`、`timeout_sec`、`acceptance`。例如任务要求核对报表导出的 CSV 容量，明确 `sandbox` 为 `read-only` 并给出只读检查。
2. 用返回的 `task_id`、原 `request_key` 和新的随机 UUID v4 `operation_id` 调用 `codex_task_control`，指定 `operation` 为 `start`。工具返回后可在 Codex Live 查看进展。有通信异常时，用同一个 `operation_id` 重试同一请求。
3. Codex 可调用 `codex_worker_send` 发问，或调用 `codex_worker_gate` 请求决策。阻塞请求先入库，Runner 收束本轮执行后释放资源。AGY 用 `codex_task_inbox` 获取问题，用 `codex_task_send` 提交 `type=answer`，`correlation_id` 填原问题的 `id`。技术决策由 `codex_task_gate` 处理。用户级决策由用户在 Codex Live 选择并批准或拒绝。
4. 等 `codex_task_status` 显示 `checkpoint=stopped` 并处理所有阻塞项后，用 `codex_task_control` 的 `resume`。异常退出后的 `check_effects` 还需要核对工作区、外部进程和产物，并提交 `evidence`。原进程确认退出后，待回复的问题或决策会保留。额度不足时由 Runner 等待手动查询，确认有额度后恢复同一 `thread_id`，Codex 调用 `codex_worker_inbox` 读取答复。
5. `awaiting_review` 表示已看到 Codex 轮次完成和程序退出、回执已保存。AGY 读取 `receipt`、核查改动和验收证据，再传当前回执的 `dispatch_id` 和 `evidence` 执行 `accept` 或 `reject`。已有失败项的回执需先返工。用 `resume` 和 `brief` 派发本次缺陷单。

用 `codex_task_inbox` 的 `ack_ids` 确认已处理的消息或事件。读取后可以重复确认。原 AGY 聊天可使用侧栏的「复制处理指令」继续，`request_key` 从该聊天创建任务时的工具调用取得。

## 完成后唤醒原聊天

在用户授权自动唤醒的任务中，给 `codex_task_create` 传入原 Antigravity 聊天的 UUID，参数为 `wake_conversation_id`。Codex Live 在宿主提供的普通消息上下文中监听任务完成事件。每个任务只尝试投递一次。事件本身保留待确认，AGY 独立查阅回执、检查证据并记录验收结论，再确认完成事件。

`origin_conversation_id` 是独立的可选字段。立项、普通 MCP 执行可接收已确认的 Antigravity 对话 UUID。Runner 对应 `--origin-conversation-id <UUID>`。任务归属在立项时固定，子任务沿用已授权父任务的归属。普通续跑按本次调用传入的来源归属。缺少可信来源时保留为未关联。

`codex_task_status` 的 `completion_wake.status` 显示投递阶段。`sent` 表示宿主命令退出码为 0。原聊天开启新一轮并完成独立验收是闭环通过的依据。宿主上下文缺失、额度暂停或投递失败时，原聊天可从 Codex Live 手动续接。侧栏重启时会扫描尚未尝试投递的完成事件。

完成闭环的实机验收可用已知 UUID 的原 AGY 聊天执行一次只读任务。派发后结束该轮对话，等插件完成通知自行唤醒。随后核对相同的 `task_id`、`task_completed` 事件、回执的 `dispatch_id`、一次独立检查及最终 `accepted` 状态。

[实机验收记录和复测提示词](orchestration-validation.md#agy-实机验收提示词)

## AGY MCP 工具

除立项和项目列表外，任务工具均需要 `task_id` 和原 `request_key`。将 `request_key` 仅用于任务 API。任务单、发送给 Codex 的消息和回执中使用 `task_id`。

| 工具 | 主要参数与用途 |
| --- | --- |
| `codex_task_create` | `cwd`、`prompt`、`request_key`，可选 `sandbox`、`model`、`reasoning_effort`、`timeout_sec`、`acceptance`、`origin_conversation_id`、`wake_conversation_id`。关联父任务需 `run_id`、`parent_task_id`、`parent_request_key` |
| `codex_task_list` | `cwd`，可选 `limit`。只返回该目录的摘要 |
| `codex_task_status` | 核对进程和任务状态，返回当前回执、验收条件、独立验收结果和决策 |
| `codex_task_control` | `operation` 可选 `start`、`resume`、`cancel`、`accept`、`reject`。启动和恢复使用 `operation_id`。恢复可用 `brief`、`evidence`。验收用 `evidence`、`dispatch_id` |
| `codex_task_send` | `message_id`、`type`、`body`，答复指定 `correlation_id`，可选 `expires_in_sec` |
| `codex_task_inbox` | 可选 `channel=messages` 或 `events`、`include_handled`、`limit`、`ack_ids` |
| `codex_task_gate` | 获取决策列表，或传 `gate_id`、`decision=approve/reject`、可选 `option` 和 `note`。AGY 的批准限技术或验证类决策 |

## Codex 执行端

Runner 为每次派发注入专用 stdio MCP 服务 `codex_mcp_task_bridge`。运行中的 Codex 使用 `codex_worker_send` 提交问题、重要进展或告警，使用 `codex_worker_gate` 提交结构化决策，使用 `codex_worker_inbox` 读取和确认回复。可通过模型工具目录发现这些工具。阻塞问题和决策会结束本轮，答复在下一次原会话续跑时读取。

技术与验证方案归 AGY 处理。范围、破坏性操作、权限、资源、敏感数据和发布类决策需要用户确认。决策不会改变已冻结的目录、沙箱、模型或验收条件。若工作已超出原任务权限，需按新授权建立任务。

## 状态与恢复边界

`run_id` 表示工作流归属，`task_id` 标识逻辑任务，`dispatch_id` 标识一次派发，`thread_id` 标识 Codex 会话。任务、回执和待处理事件通过同一修订提交。回执嵌入任务状态，可从 `codex_task_status` 读取。

派发从 `queued` 进入 `starting` 和 `running`。额度暂停时进入 `quota_paused`，阻塞问题或决策进入 `waiting_input` 或 `waiting_decision`。异常失联时先确认进程身份和停止点，证据不足显示 `unknown`。确认进程停止后可以在 `waiting_retry` 提供核查证据，进入 `recovering`。`awaiting_review` 后由 AGY 记录 `accepted` 或 `rejected`。任务还可能以 `failed` 或 `cancelled` 结束。

Runner 通过可观测的命令、文件变更和 MCP 事件核查停止边界。独立外部进程的结果仍需核查。额度中断前已有外部命令时，恢复需要额外的核查证据。取消的任务不会因为额度恢复重新启动，决策过期也不会获得自动批准。

工作目录应保留到任务验收结束。启动或恢复时如果报告目录缺失，恢复原路径及需要的工作文件后，复用原 `operation_id`。当前错误在 Runner 重新取得执行权后清除，之前的失败原因保留在事件中。

每项任务最多八次派发、三次返工、128 条消息。消息正文最多 4096 字节，默认七天过期。每次派发仅开放当前任务的 Worker 操作，Worker 能力和任务密钥在状态目录中以摘要验证。以同一操作系统用户运行的完全访问进程具有该用户的文件权限，协议能力用于防止一般的错误派发和跨任务访问。
