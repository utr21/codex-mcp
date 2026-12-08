# v1.8.0-beta.1 验收报告

验证环境为 Windows、Node.js `20.17.0` 和已登录的 Codex CLI `0.174.0-alpha.17`。测试使用独立工作目录和任务状态目录。额度故障由测试替身提供，真实 CLI 探测在额度可用时运行。

## 端到端与故障组合

| 测试 | 裁定 | 观察结果 |
| --- | --- | --- |
| A 普通任务与独立验收 | PARTIAL | 真实 Codex 以 0 退出，MCP 保存执行回执和完成事件。测试协调端读取并核查回执后把任务转为 `accepted`。真实 AGY 派单及终审受宿主测试条件限制。 |
| B 双向通信 | PARTIAL | 真实 Codex 经 Worker MCP 提问。测试协调端按问题 ID 回复，Codex 在原 `thread_id` 读取回复并继续。集成套件覆盖乱序答复、重复投递、确认、跨任务访问和 MCP 重启。真实 AGY 聊天的收发待验收。 |
| C 决策门 | PARTIAL | 真实 Codex 请求技术决策，测试协调端批准后沿原会话续跑。Windows 集成覆盖外部命令收束、侧栏审批鉴权、用户批准与拒绝、过期、重复、取消及等待决策时 MCP 重启。真实 AGY 模型处理决策待验收。 |
| D 进程中断与任务恢复 | PASS | Windows 集成终止 Runner，模拟存活的遗留 CLI，识别失联、核查副作用并恢复。决策等待中断后保留原决策，清理遗留进程后可回到等待状态。两条并发恢复请求只启动一次 CLI。MCP 重启后仍可获取信息。未提交的中断写入文件不影响已提交修订。 |
| E 额度暂停、计时和恢复 | PASS | 模拟配额服务验证启动和运行中熔断。30 秒执行预算在暂停超 30 秒后仍可续用，恢复沿用原 `thread_id`。已执行外部动作的任务进入 `check_effects`。 |
| F 完成通知与 AGY 自动唤醒 | BLOCKED | 完成事件与执行状态同一修订保存。续跑探测证实事件可读和确认。原 AGY 会话送达及自动唤醒须在授权宿主中另行验证。 |
| G 故障组合 | PASS | 集成测试覆盖决策等待、MCP 重启、额度暂停和两项任务并发，其中一项取消。额度恢复后仅批准任务续跑一次，决策回复随原会话交付，取消项拒绝迟到审批。 |

## 通知、会话和验收

| 能力 | 裁定 | 证据 |
| --- | --- | --- |
| 自动保存完成通知及侧栏待处理信息 | PASS | 真实 CLI 产生 `task_completed`，回执与事件带同一个 `dispatch_id`。测试协调端读取并确认。侧栏 HTTP 集成测试验证鉴权及待办数据。 |
| AGY 收到宿主主动通知 | BLOCKED | 原型缺少宿主提供的 `ANTIGRAVITY_LS_ADDRESS`。 |
| 自动触发 AGY 新模型轮次 | BLOCKED | 同一公开接口探测只得到缺少宿主环境的失败。 |
| 自动恢复原 AGY 聊天 | BLOCKED | 侧栏采用「复制处理指令」。可在保留原 `request_key` 的聊天手动继续。实际宿主恢复待验证。 |
| 原 Codex 会话续跑 | PASS | 真实 CLI 三次派发返回同一个 `thread_id`。 |
| AGY 自动独立验收与返工 | BLOCKED | 独立协调端记录验收已通过。故障夹具验证验收失败后可拒绝、返工，保留原线程和验收约束。AGY 模型的自动终审待宿主验收。 |
| 新建独立 AGY CLI 会话 | NOT TESTED | 本机 PATH 中缺少 `agy`。 |

宿主命令帮助退出 0。隔离环境中的元数据探测和发送探测均退出 1，返回 `ANTIGRAVITY_LS_ADDRESS is not set`。原侧栏配置的 `allows_user_interactions` 为 `false`。调用过程见[源码与宿主审计](orchestration-audit.md)。

## 回归与复现

| 测试类别 | 命令与退出码 | 覆盖 |
| --- | --- | --- |
| Windows 集成与模拟故障 | `node --test test/orchestration.test.mjs`，退出 0，13/13 | 实际 Windows 子进程、真实 Node MCP stdio、任务文件和环回侧栏 HTTP。Codex 模型及额度响应由测试夹具提供。 |
| 真实 CLI | `node test/real-cli-smoke.mjs`，退出 0 | 真实模型调用 Worker MCP。验证提问、结构化答复、决策、原线程续跑、完成事件和独立协调端终审。脚本会发起真实模型轮次。 |
| 历史 Windows 回归 | `node --test <四个历史回归脚本>`，退出 0，27/27 | `codex_run`、`codex_reply`、`codex_review`、`codex_status`、原 Runner、续跑、额度缓存和手动刷新、登录切换、超时与进程树清理、Windows CLI 识别、原沙箱参数、Git 摘要、真实退出码、预期产物、执行回执、Codex Live 与 120 MiB 会话文件。 |
| 单元断言 | 并入以上套件 | 进程身份、验收解析、Git 摘要和旧会话解析。 |
| 旧版数据 | PASS | v1.7.2 的会话 JSONL 由现有解析器读取，旧额度记录继续使用现有兼容路径。协同任务库从本版创建。 |
| macOS 与 Linux 运行验证 | NOT TESTED | 新增模块使用 Node.js 标准库并保留平台分支，本轮运行证据来自 Windows。 |

真实 CLI 的状态顺序为 `waiting_input → waiting_decision → awaiting_review → accepted`。每次派发先启动新的 Runner，任务 ID 和 Codex 会话 ID 保持一致。真实探测的 `evidence.jsonl` 记录任务、派发、会话、问题、回复、决策与事件 ID。Windows 集成 TAP 记录每个故障的任务与状态，夹具的 `trace.jsonl` 可复核 CLI 实际启动次数。交付附带这些日志的本地索引。

任务历史有界，本机不同进程共享权限时以现有操作系统权限和 Codex 沙箱为边界。后续正式版验收优先在受授权的 Antigravity 实际聊天中验证空闲会话收信、原会话唤醒和独立审查，再验证宿主离线重启后的实际送达。
