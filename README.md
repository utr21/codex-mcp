# Codex MCP 插件

当前开发版本为 **v1.8.0-beta.1**。

Codex MCP 是一个 Antigravity 插件，用来把开发任务交给本机的 Codex CLI。你在 Antigravity 中通过 `/codex` 提出需求，Antigravity 整理任务和验收条件，Codex 在项目里排查问题、修改代码并运行测试。任务完成后，Antigravity 根据回执审阅结果。

## 项目能做什么

- **短任务直接返回，长任务后台执行。** 简短的任务通过 MCP 执行，耗时较长的改动或测试交给后台运行器，避开单次 MCP 调用的时限。
- **在 Codex Live 查看进度。** Antigravity 侧栏显示会话状态、最近的执行步骤、Codex 剩余额度和重置时间。
- **用回执核对改动和验收结果。** Git 仓库任务结束后附上文件改动摘要。派单时提供验收计划，回执还会记录相关命令的退出状态和预期产物的检查结果。
- **额度恢复后继续后台任务。** Codex 额度耗尽时，后台运行器可以暂停任务，并在额度恢复后沿用原会话继续执行。

## 任务示例

> `/codex` 修复报表导出失败的问题。运行 `npm test` 验证修改，并确认能正常生成 CSV 文件。

[查看 Codex 技能说明](skills/codex/SKILL.md)。

## 协同任务

需要跨轮等待回复、决策或独立验收的任务，可以用 `codex_task_create` 建立任务，再调用 `codex_task_control` 的 `start`。MCP 返回派发状态，现有 Runner 在后台执行。Codex 通过本轮 MCP 工具提交问题。AGY 在原聊天中读取并回复，随后用 `resume` 沿原 `thread_id` 继续。

> `/codex` 创建一个只读协同任务，核查旧数据导出的字段和保留期限。期限不明确时暂停提问，完成后把检查结果交给 AGY 验收。

运行需要 Node.js 20.17.0 或更新版本、可用的本机 Codex CLI，以及已加载的插件 MCP 和 Codex Live。需要本人授权的决策可以在 Codex Live 处理。任务执行完成后，AGY 可依据退出状态、Git 改动和验收回执独立记录验收结果。

Codex Live 显示待处理事件。当前预发布版采用手动恢复入口，可从侧栏复制处理指令并在原 AGY 聊天提交。真实 Antigravity 原会话自动唤醒仍待宿主验收。短任务继续使用 `codex_run`、`codex_reply` 和 `codex_review`。[配置、升级与工具示例](docs/orchestration.md)

## 运行通道

- 长任务使用 `scripts/codex-runner.mjs`，命令和参数见 `skills/codex/SKILL.md`。任务单保存为 UTF-8，通过 stdin 传给 Codex。后台任务完成时读取精简回执。
- Git 仓库任务的回执自动附上派单前后的净文件改动及可统计的增删行数。二进制、超出读取预算的文件和长清单仍可显示有界摘要。摘要以本次工作目录所在仓库为准。
- 提供验收计划后，回执自动附上 Codex 本轮命令事件的退出码和预期产物状态。产物只检查派单前后文件元数据，适用于大文件。后台任务可在任务单末尾附上 `codex-acceptance` JSON 代码块，短任务可给 `codex_run` 或 `codex_reply` 传 `acceptance` 对象。示例见 `skills/codex/SKILL.md`。
- `codex_run`、`codex_reply`、`codex_review` 只用于短任务。MCP 执行时限为 10–160 秒，默认 160 秒。`codex_status` 检查版本、登录与当前额度守卫状态。
- 两条通道省略沙箱参数时使用完全访问 `danger-full-access`。只读任务显式传 `read-only`，仅允许写工作区时传 `workspace-write`。用 `thread_id` 续跑时沿用任务权限，服务会拒绝同一线程的并发续跑。
- Windows 支持 Codex 桌面安装和 npm 包内的原生二进制。可用 `CODEX_CLI_PATH` 指定二进制。没有 override 时选择探测成功的最高版本。
- 更新 MCP 工具字段后，在 Antigravity 中重启 `codex-mcp_codex`，让宿主用新的 `tools/list` 刷新缓存。
- **额度暂停与自动恢复。** 检测到当前登录的 5 小时或每周额度耗尽后，共用该登录的插件任务会暂停启动或续跑。后台运行器冻结执行超时，查到可用额度后沿用 `thread_id` 继续。短任务遇到长时间耗尽会返回 `CODEX_QUOTA_EXHAUSTED`。

## Codex Live

侧栏只监听回环地址，页面及会话数据要求 Antigravity 注入的 UI token。读取 `CODEX_HOME` 下的 `sessions`，默认是 `~/.codex/sessions`。活动期间约每 1.5 秒检查，自适应放慢空闲和失败状态的刷新。

侧栏每分钟通过本机 Codex 查询剩余额度和重置时间。额度查询不消耗模型额度。切换本机 Codex 登录或兑换用量重置卡后，点击 **查询额度** 可立即获取最新结果。确认有可用额度后，等待中的后台任务自动继续。

通过插件运行的任务带进程存活记录，便于查看长时间静默的工具调用。外部会话根据已写入的生命周期事件显示，暂时无法确认时标为待确认。详情增量读取日志，页面保留最近的步骤，列表只传摘要。协同任务卡片显示状态、尝试次数、待回复消息和决策。侧栏接口沿用宿主注入的 UI token。
