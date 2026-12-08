# 协同任务验收报告

## v1.8.0 正式版

Windows 候选版通过 16 项协同测试和 27 项兼容回归。复测覆盖手动查额度后恢复挂起任务、切换登录、查询失败、重复投递去重和回执校验。浏览器测试确认打开侧栏只读取已保存的额度结果。原 Antigravity 聊天的验证结果如下。

| 项目 | 验收结果 |
| --- | --- |
| 完成通知 | Codex Live 投递一次，宿主命令退出码为 0，事件与当前派发匹配。 |
| 原聊天自动唤醒 | Antigravity 2.38.0 在原聊天自行开启新一轮。 |
| 独立验收 | AGY 核对回执后重新执行只读验收命令，输出 `BETA4-E2E-OK`、退出码为 0。 |
| 验收落库 | AGY 用同一 `dispatch_id` 记录 `accept` 并确认 `task_completed`，最终状态为 `accepted`。 |

### AGY 实机验收提示词

安装并重载 v1.8.0 的 MCP 和 Codex Live 后，把下列文字粘贴到要被唤醒的测试聊天，填入该聊天的 UUID。

```text
请在当前 AGY 聊天验收 Codex MCP v1.8.0。我授权这一个只读测试任务完成后向本聊天投递一次通知。
用独立临时目录、read-only 和 low 立项，wake_conversation_id 填 <当前聊天 UUID>。
请 Codex 在该目录运行下列命令，同时把它加入验收计划。
node -e "setTimeout(() => console.log('CODEX-MCP-1.8.0-OK'), 12000)"
派发后回报 task_id 并结束本轮。等插件完成通知触发新一轮后，核对 task_completed 和对应回执，
独立运行验收命令。确认通过后按同一 dispatch_id 记录 accept，并确认该完成事件。
```

## 预发布阶段记录

### v1.8.0-beta.3

Windows 本地协同测试 16 项通过，历史回归 27 项通过。模拟的两个侧栏进程对同一完成事件只投递一次，保留验收状态和待确认事件。另测侧栏启动时发现已入库的完成事件，以及宿主命令失败后原任务可手动验收。

在 Antigravity 2.38.0 中，从另一聊天以普通 `agentapi send-message` 投递单次标记。原空闲聊天出现外部 Agent 消息，自行开启新一轮并回复了测试标记。普通模式唤醒原聊天通过。beta.3 的 Windows 发送依赖宿主提供的原生 Agent API 路径及已授权消息环境。插件自动投递、实际启动新一轮和独立验收的整条链路待实机验证。

#### beta.3 实机验收提示词

安装并重载 beta.3 的 MCP 和 Codex Live 后，把下列文字粘贴到要被唤醒的测试聊天，填入该聊天的 UUID。

```text
请在当前 AGY 聊天做一次 Codex MCP v1.8.0-beta.3 自动唤醒和独立验收测试。
我授权这一个测试任务完成后向当前聊天投递一次。当前聊天 UUID 为 <填入当前聊天 UUID>。
核对已加载 codex_task_create 的 wake_conversation_id 参数和 Codex 额度。
用独立临时目录和 read-only、low 立项，wake_conversation_id 填上面的 UUID。
任务要求 Codex 在目录内执行下面的命令并回报实测输出。验收计划包含同一命令。
node -e "setTimeout(() => console.log('AGY-WAKE-BETA3-CHECK'), 12000)"
用 start 派发，简短返回 task_id 后立即结束本轮，保持聊天空闲。
等插件的完成通知触发新一轮。在新一轮查阅原任务的 task_completed 和执行回执，
独立运行验收命令并核对输出及退出码。通过后以同一 dispatch_id 记录 accept，
确认完成事件，并汇报 task_id、事件 ID、dispatch_id、独立核查证据和最终状态。
本轮只派发一次，后续由完成通知触发处理。
```

## v1.8.0-beta.2 本地回归

Windows 上运行 `node --test test/orchestration.test.mjs`，14 项协同测试通过。27 项历史回归也全部通过。新增用例分别验证启动和恢复时目录缺失会直接报告原路径，任务保持原派发和尝试次数，补回目录后可用同一请求继续。恢复用例核对旧错误可从事件追溯，当前状态在成功取得执行权后清除该错误。套件结束后按进程创建标识核查 69 个夹具进程，存活数为 0。

## v1.8.0-beta.1 真实 Antigravity 宿主补验

同一 AGY 对话手动续接了在中文及空格目录中运行的只读测试。三次实际执行沿用原 Codex `thread_id`，成功完成阻塞问题、结构化回复和用户级审批。AGY 的代批被拒绝，侧栏收到用户选项后恢复。完成回执记录退出码 0 和轮次完成，AGY 在人工续接后独立核对并记录 `accepted`，所有待处理事件均已确认。

一次恢复时工作目录缺失，Runner 启动失败并留下 `task_recovery_failed`。恢复目录后，真实宿主继续执行并完成验收。beta.1 的当前状态仍展示该旧错误。beta.2 对缺失路径提前提示，在取得新执行权后清除当前错误，并保留事件。旧版已验收记录在新版状态接口和侧栏中按当前状态显示。

完成通知及人工续接为 PASS。在实测观察窗口内，原 AGY 对话保持空闲。自动唤醒和自动触发验收为 BLOCKED。

## v1.8.0-beta.1 本地验证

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
