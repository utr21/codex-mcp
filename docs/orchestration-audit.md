# v1.8.0 协同机制审计

## 基线与参考

本机安装和开发基线均为 v1.7.2，基线提交 `fc385ed26083e5ae86e63a79c4ed85781c9b05de`。远程默认分支承载 v1.7.1，独立发布分支和最新 Release 承载 v1.7.2。开发从 v1.7.2 派生 `feature/agent-orchestration-v1.8.0`，下一 Minor 为 1.8.0。宿主真实唤醒未验收时使用 `1.8.0-beta.1`。

Orca 参考提交为 [`bcd77e3747776ee56d3ae929b6b811b19fde8b8b`](https://github.com/stablyai/orca/commit/bcd77e3747776ee56d3ae929b6b811b19fde8b8b)。参考目录独立存放。Orca 由 Lovecast Inc. 按 MIT 许可证发布。本项目独立实现，仅参考机制并在下表标明来源。[Orca 许可证](https://github.com/stablyai/orca/blob/bcd77e3747776ee56d3ae929b6b811b19fde8b8b/LICENSE) · [Orca 编排文档](https://orca.dev/docs/cli/orchestration)

## 机制对照

| 机制 | v1.7.2 实际能力 | Orca 参考机制 | v1.8.0 实现与边界 |
| --- | --- | --- | --- |
| 任务、尝试、会话 | Runner、MCP 和 Live 按 `thread_id` 关联，MCP 的短请求内存中去重 | `db/schema/create-core-tables-sql.ts` 存储 Run、消息、投递和变更回执，任务与 Dispatch 独立入库 | 每任务本地事务快照，分离 run、task、dispatch 和 thread。Run 只做归属描述，任务由现有 Runner 执行。 |
| 事务、重启、去重 | `session-activity` 在临时目录记录 PID 和心跳，额度记录独立保存 | `db/lifecycle-write-transaction-runner.ts` 用事务保护状态；`db/mutation-receipts/mutation-receipt-store.ts` 绑定请求人和请求标识并验证重复提交内容 | 新增长期状态目录、文件原子发布及唯一修订号、按请求去重。用进程创建标识区分 PID 复用，根据真实进程证据核查失联。 |
| 消息和执行权 | stdout 播报、会话日志和任务回执 | `db/schema/create-core-tables-sql.ts` 分离消息与投递确认；`workers/lifecycle/lifecycle-reconciliation.ts` 核对活跃 Dispatch 的报告身份 | 新增依任务和尝试授权的双向消息。Codex 通过本轮限定的本地 stdio MCP 调用，AGY 工具显式读取和确认。 |
| 决策与安全边界 | Skill 提示找人确认，尚无持久化阻塞 | `db/decision-gates/decision-gate-store.ts` 事务挡住启动，以先到的决定为准；活跃工作进程须先停止或结算 | 以数据库式事务约束后续派发，阻塞请求保持工具调用未完成，Runner 等可观察步骤收束后结束 Codex 轮次。权限和目录按原任务固定。 |
| 回执、验收和通知 | `codex-exec` 启动、续跑、解析事件，`git-receipt` 和 `acceptance-receipt` 计算证据，宿主命令支持后台 | `worker-exit-observation.ts` 区分预期停止与异常；`mail-wake-attempts.ts` 绑定唤醒尝试与进程世代；`restored-mail-admission.ts` 对重启后投递设置边界 | 执行完成和 AGY 验收分开，通知与状态同一事务持久化。Orca 的 PTY、桌面模型运行时、SQLite 迁移和远程派发属于其宿主，均不作为依赖。 |

本次逐项读取插件清单、MCP 配置、Runner、执行层、额度守卫、进程活动标记、回执模块、Skill 以及侧栏启动、会话索引和页面源码。源码沿用 Node 20 的标准库，现有回归工装由临时 Codex 二进制和独立会话目录驱动。Windows 的 CLI 探测绕开命令 shim，终止子进程树使用现有执行层。旧短调用继续使用原参数和回执。

## Antigravity 原会话唤醒原型

| 能力 | 来源与观察 | 裁定 |
| --- | --- | --- |
| 侧栏通知与提醒用户 | 已安装 SDK `sidecar_sdk/index.mjs` 和 `preload.js` 支持在宿主嵌入页面及同源交互，现有侧栏只监听回环地址 | 以带 UI Token 的 Codex Live 为入口，实际显示待处理事件 |
| 把数据交给 AGY | MCP `tools/call` 返回数据，MCP 通知用于协议内更新。宿主 Hooks 的 `Stop` 继续当前执行环，并接收 `fullyIdle` 和 `continuationActive` | AGY 可主动读取。MCP 通知和 Hooks 未验证能启动已经空闲的原会话 |
| 发送会话消息 | Sidecar 官方文档介绍 `agentapi send-message`，本机 `language_server.exe agentapi send-message --help` 退出 0，显示 agent 和侧栏 `--as-user` 两种模式 | 命令存在，消息送达须有受信任宿主上下文 |
| 触发原会话模型轮次 | 用空 UUID 和固定文字运行 `language_server.exe agentapi send-message --as-user <空 UUID> <探测文本>`；移除宿主环境变量后退出 1，返回 `ANTIGRAVITY_LS_ADDRESS is not set`；元数据调用同样退出 1。插件原权限配置 `allows_user_interactions=false` | 当前开发环境的真实会话唤醒与恢复为 BLOCKED。发行构建采用持久通知和手动续跑 |
| CLI 恢复或新开会话 | 官方 CLI 文档提供 `/resume` 和 `agy --continue`；本机 PATH 无 `agy`。`new-conversation` 按定义产生新会话 | 独立会话操作与原会话唤醒分别看待 |

原型仅使用公开 CLI，未发送真实消息。Codex `0.174.0-alpha.17` 能解析 `codex -c mcp_servers.<id>={...} mcp get <id> --json`（退出 0），支持本轮 stdio 桥接配置。实际模型工具调用见验收报告。[Sidecar 文档](https://antigravity.google/docs/sidecars/) · [Hooks 文档](https://antigravity.google/docs/hooks/) · [CLI 会话文档](https://antigravity.google/docs/cli/conversations/)

## 技术选型

```mermaid
flowchart LR
    AGY[Antigravity 协调端] --> MCP[任务 MCP]
    MCP --> Store[本地任务与事件]
    MCP --> Runner[现有后台 Runner]
    Runner --> CLI[Codex CLI]
    CLI --> Worker[当前尝试的消息 MCP]
    Worker --> Store
    Runner --> Store
    Store --> Live[Codex Live 与手动处理入口]
```

任务与事件同一批提交，待处理记录保留到确认。每次派发绑定自己的短期能力和本机进程创建标识。经过审计的执行事实、自动命令证据和人工验收结论分别存储。对未确认的副作用，协调者需先检查工作目录、产物和外部进程，再提交核查记录。

存储使用同文件系统上的原子硬链接安装新修订，适用 NTFS 和常用 POSIX 文件系统。权限边界是本机用户进程和已配置的 Codex 沙箱。以同一 Windows 用户运行的完全访问进程具有该用户的文件权限，插件能力校验用于隔离协议客户端，不能代替 OS 隔离。
