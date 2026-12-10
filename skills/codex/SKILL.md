---
name: codex
description: >-
  Dispatch exploration, analysis, coding and self-testing to OpenAI Codex.
  Use Antigravity for a short task brief and final audit. Long tasks use the
  streaming background runner and Codex Live. Short calls may use MCP.
---

# `/codex` 协作流程

把目录、目标、修改范围和验收条件交给 Codex。Antigravity（AGY）负责简明派单和终审。由 Codex 自行探索、实现、分析和验证。

## 立项与权限

- 用户已给出模式或思考档位时直接沿用，缺少的选项合并在一次 `ask_question` 中。裸 `/codex` 先索要任务目标与目录。
- **标准闭环**先给十行以内的任务单，等用户确认再派发。**全自动闭环**直接派发并终审。
- 模型默认 `gpt-6.2-sol`，思考档位默认 `max`。可选 `xhigh` 和 `ultra`。`ultra` 可使用模型的自动任务委派。
- 默认使用完全访问 `danger-full-access`。用户要求只读审查、禁止修改或限制为只读时，显式传 `read-only`。用户限定仅写当前工作区时，显式传 `workspace-write`。
- 用户已给定目录且无需核对 Git 基线时直接立项。代码修改按需用一次 `git status --short` 检查工作区。目录扫描、源码和大文件读取交给 Codex。
- 省略事前 `codex_status` 和插件源码探测。MCP 通道按需读取所调用工具的一份宿主缓存 schema。
- 宿主已提供或用户已确认本次发起聊天 UUID 时，协同立项和普通 MCP 执行传 `origin_conversation_id`，后台 Runner 加 `--origin-conversation-id <UUID>`。该 ID 只用于 Codex Live 归属。没有确切 ID 时省略，让记录留在“全部对话”。既无明确授权又仅需侧栏归属时，省略 `wake_conversation_id`。

## 通道 A · 后台流式运行器

代码开发、数据分析、`max` / `ultra` 或预计超过两分钟的任务走此通道。

1. 以 UTF-8 保存十行以内的任务正文，按需附上自动验收计划，使用独立的临时文件名。Windows PowerShell 5.1 可以用 `Set-Content -LiteralPath $codexPromptFile -Encoding UTF8`。完成后清理本次创建的任务单。
2. 一次 `run_command` 启动运行器，设置 `WaitMsBeforeAsync: 500`，使用普通可结束的任务（`IsDaemon: false`）。以下示例使用默认的完全访问，按用户的权限要求替换 `$codexSandbox`。用单引号填写字面路径，路径中的 `'` 写成 `''`。

   ```powershell
   $codexRunner = Join-Path $env:USERPROFILE '.gemini\config\plugins\codex-mcp\scripts\codex-runner.mjs'
   $codexCwd = 'D:\资料\$项目目录'
   $codexPromptFile = 'C:\临时任务单\codex-唯一文件名.md'
   $codexSandbox = 'danger-full-access'
   & node $codexRunner --mode run --cwd $codexCwd --sandbox $codexSandbox --model 'gpt-6.2-sol' --effort 'max' --timeout 1800 --prompt-file $codexPromptFile
   ```

3. 返回简短派单状态，等待宿主的后台任务完成通知。省略短 `NotificationTimeoutSeconds`，禁止用周期性唤醒或 `manage_task status` 循环盯日志。实时进度由用户在后台任务日志或 Codex Live 查看。
4. 返工用原 `thread_id`、原权限与新的精简缺陷单。等前一轮退出后再派发。

   ```powershell
   $codexThreadId = '<上一轮回执的 thread_id>'
   $codexPromptFile = 'C:\临时任务单\codex-唯一缺陷单.md'
   & node $codexRunner --mode reply --thread-id $codexThreadId --cwd $codexCwd --sandbox $codexSandbox --model 'gpt-6.2-sol' --effort 'max' --timeout 1800 --prompt-file $codexPromptFile
   ```

只审查未提交改动时，也可以用 `--mode review --uncommitted --sandbox read-only`，同时传 `--cwd`、模型和档位。此用法无需任务单。

### 持久协同任务

预计需要等待问题、关键决策或异常恢复时，读取[协同工具说明](../../docs/orchestration.md)。用 `codex_task_create` 保存任务，再用 `codex_task_control` 的 `start` 派发。每次传输重试复用原 `operation_id`。在原 AGY 聊天保留 `task_id` 和创建时的 `request_key`，任务正文只写任务约束。

收到侧栏提示或用户要求处理时，调用 `codex_task_inbox` 读取消息、`codex_task_status` 读取状态和回执。技术决策由 AGY 在授权范围内处理，用户级决策由用户在侧栏确认。收到有效答复并确认已到停止边界后，用 `resume` 续跑。恢复时按检查点先核对副作用。处理后确认消息和事件 ID。
收到已有 `task_id` 时先查该任务。用原聊天中的 `request_key` 获取完整回执和待处理消息。

仅在用户授权完成后自动唤醒且给出原 AGY 聊天 UUID 时，立项传 `wake_conversation_id`。派发后结束本轮，等 Codex Live 投递一次完成通知。收到通知后按原授权查询同一任务。需要手动续接时可用侧栏处理指令。

当状态为 `awaiting_review` 时，按回执和实际证据独立验收。以回执的 `dispatch_id` 提交 `accept` 或 `reject`。验收失败时用原任务提交缺陷单，最多三次返工。

## 通道 B · 短任务 MCP

仅用于预计两分钟内完成的短任务。Antigravity 的 MCP 单次调用默认等待 180 秒。本插件的前台执行时限为 10–160 秒，默认 160 秒，包含 CLI 发现与启动。

按宿主懒加载流程使用 `call_mcp_tool`。本插件服务的宿主名称为 `codex-mcp_codex`。从该服务的工具列表选择 `codex_run`、`codex_reply` 或 `codex_review`，按工具的缓存 schema 填写 `Arguments`。

- `codex_run` 传 `prompt`，`codex_reply` 另需 `thread_id`。`codex_review` 需要 Git 仓库 `cwd`，目标可选 `uncommitted`、`base` 或 `commit`。
- 权限用 `sandbox`，思考档位用 `reasoning_effort`，并可明确传 `model: "gpt-6.2-sol"` 和 `timeout_sec: 160`。未传 `sandbox` 时服务采用 `danger-full-access`。只读、工作区权限以及沿用限制权限的续跑都应显式传 `sandbox`。
- 维护者更新工具字段后，在 Antigravity 的 MCP 管理入口重启该服务。升级后检查宿主缓存中的 `acceptance` 字段和 `sandbox` 默认值。

## 自动验收回执

有明确的验收命令或预期产物时，将它们随本轮任务一起派发。后台运行器在同一个 `--prompt-file` 的末尾读取以下代码块。短任务在 `codex_run` 或 `codex_reply` 的 `acceptance` 参数中传入块内的 JSON 对象。

```codex-acceptance
{"commands":["npm test"],"artifacts":["results/report.csv"]}
```

`commands` 和 `artifacts` 各最多八项，可只填其中一组。每条命令由 Codex 在任务目录内独立执行，产物填预期生成或更新的文件路径，相对路径以 `cwd` 为准。预计验收超过前台时限时，任务和验收一起走后台通道。

完成回执自动给出实测退出码和产物状态。缺少执行记录或旧文件未检测到更新时列为待核实。终审直接使用回执，返工时随原 `thread_id` 附上本轮要重跑的验收项。

## 执行、终审与返工

任务单明确目录、目标、允许和禁止的修改范围、权限与验收条件。要求 Codex 自行调研并完成验证，关键阶段用一两句中文播报，结束后交付精简结果、验证命令和待确认风险。

派给 Codex 的任务单和 AGY 的终审答复都以实际结果、验证状态和必须由用户处理的阻塞收尾。AGY 主对话和 Codex 执行会话各自使用内置的自动上下文压缩。手动 `/compact` 只在用户明确询问或要求整理上下文时说明。若上下文限制中断任务，报告具体错误和已完成的进度。

记录回执中的 `thread_id`、退出状态和已有的 Token 统计。Git 仓库的回执会附上本轮净文件改动和可统计的增删行数。失败时保留 `thread_id`，按错误摘要续跑原会话。已有进行中的同线程请求时等待其退出。

- **纯分析**通常直接用 Codex 的摘要交付，仅对可疑数值或路径做一次点状核查。
- **开发或实验**先用 Git 摘要和验收回执核对范围和结果。摘要不完整或个别产物待核实时，按需做一次点状抽查。由 Codex 修复不通过项，最多三轮后交用户决策。

## 额度耗尽与手动查询

使用同一 Codex 登录的插件任务共享额度状态。检测到额度耗尽后，后台任务挂起，等待用户在 Codex Live 点击「查询额度」。额度刷新、切换本机 Codex 登录或兑换用量重置卡后均由这个按钮查询。确认有额度时沿用原会话继续。查询失败或额度仍不足时继续等待。短 MCP 调用收到 `CODEX_QUOTA_EXHAUSTED` 后，请在查询确认有额度时重新发起。

- **通道 A（`codex-runner.mjs`）**在额度暂停时冻结执行时限，保留原 `thread_id` 和验收计划。持久协同任务若已经运行外部命令或其他 MCP 操作，先核查其副作用并填写恢复证据。由 Runner 检测额度变化，用户仍可取消任务。
- **通道 B（MCP）**：若 `codex_run` / `codex_reply` / `codex_review` 返回 `CODEX_QUOTA_EXHAUSTED`，**禁止反复重试或由 AGY 自行代做**；应立即改为通过通道 A（`codex-runner.mjs`）后台挂起等待额度恢复，或向用户汇报预计重置时间并暂停当前对话。

交付写明执行配置、`thread_id`、核心结果和验证状态。

## v1.12.0 新任务与本机验收

新任务可通过 `codex_resolve_execution` 预览配置来源和通道理由，再通过 `codex_dispatch` 使用有界的单次派发。
当路由发生冲突时停在预览，不擅自改通道；当派发回执未知时，使用原请求 ID 查证而不是再派单。
历史任务从原执行入口按原 `thread_id`、配置和任务归属续跑。未知权限的历史会话仅以只读恢复；普通参数、文字同意和自行构造的授权字段不能提升权限。宿主无可信授权时，主动请求更宽权限应明确失败。

默认仍使用 `exec`。Queue 是已授权指令在可核实安全边界后的排队续发。
Steer/Interrupt 只有在本进程拥有已确认的 App Server 活动轮次时才可用，不把消息登记、协议确认或中断冒充实际执行或无损暂停。
验收使用已冻结计划，仅在独立可信证据同任务、同派发、同会话并逐项核对通过时记录 PASS。
原任务的自测回执不是独立证据；没有可信宿主时标记 NOT_RUN。
