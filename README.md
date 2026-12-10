# Codex MCP 插件

当前源码版本为 **v1.12.0**；是否可正式发布取决于本机验收，不代表已有公开版本。[GitHub 发布列表](https://github.com/utr21/codex-mcp/releases) · [本地升级与验收](docs/v1.12.0-local-validation.md)

Codex MCP 是一个 Antigravity 插件，用来把开发任务交给本机的 Codex CLI。你在 Antigravity 中通过 `/codex` 提出需求，Antigravity 整理任务和验收条件，Codex 在项目里排查问题、修改代码并运行测试。任务完成后，Antigravity 根据回执审阅结果。

## 项目能做什么

- **短任务直接返回，长任务后台执行。** 简短的任务通过 MCP 执行，耗时较长的改动或测试交给后台运行器，避开单次 MCP 调用的时限。
- **在 Codex Live 查看进度。** 执行、任务、消息和决策默认跟随当前 Antigravity 对话。可切到全部对话，也可按对话筛选。Codex 订阅额度继续显示在全局区域。
- **用回执核对改动和验收结果。** Git 仓库任务结束后附上文件改动摘要。派单时提供验收计划，回执还会记录相关命令的退出状态和预期产物的检查结果。
- **手动查询后继续后台任务。** Codex 额度耗尽时，后台运行器暂停。点击 Codex Live 的「查询额度」确认有额度后，等待中的任务沿用原会话继续。

## 任务示例

> `/codex` 修复报表导出失败的问题。运行 `npm test` 验证修改，并确认能正常生成 CSV 文件。

[查看 Codex 技能说明](skills/codex/SKILL.md)。

## 协同任务

需要跨轮等待回复、决策或独立验收的任务，可以用 `codex_task_create` 建立任务，再调用 `codex_task_control` 的 `start`。MCP 返回派发状态，现有 Runner 在后台执行。Codex 通过本轮 MCP 工具提交问题。AGY 在原聊天中读取并回复，随后用 `resume` 沿原 `thread_id` 继续。

> `/codex` 创建一个只读协同任务，核查旧数据导出的字段和保留期限。期限不明确时暂停提问，完成后把检查结果交给 AGY 验收。

运行需要 Node.js 20.17.0 或更新版本、可用的本机 Codex CLI，以及已加载的插件 MCP 和 Codex Live。需要本人授权的决策可以在 Codex Live 处理。任务执行完成后，AGY 可依据退出状态、Git 改动和验收回执独立记录验收结果。

Codex Live 显示待处理事件。立项时可以为单个任务指定已授权的原 AGY 聊天，在 Codex 完成后唤醒一次。Windows 上的 Antigravity 实机已验证完成通知、原聊天自动唤醒、AGY 独立核对和记录验收的完整流程。也可从侧栏复制处理指令以继续。[配置、升级与工具示例](docs/orchestration.md)

## v1.12.0 的执行控制

- 全局、项目和单任务配置按优先级解析，持久任务保留最初生效配置；默认仍使用 exec。可手工指定通道，也可用 `codex_dispatch` 为新任务选择通道。
- [恢复权限规则](docs/v1.12.0-resume-permissions.md)：已有会话按已核实的原权限恢复，无可信记录默认只读，无可验证授权时明确拒绝升权。
- 结构化 Handoff 将实际凭据、模型报告和待核查项分开。独立验收缺少真实可信宿主时，不将自测或模型报告写成独立 PASS。
- Codex Live 显示当前任务配置、队列、动态干预与验收状态。实时干预只作用于可核对归属的 App Server 活动轮次；收到确认不等于实际执行。

## 运行通道

- 长任务使用 `scripts/codex-runner.mjs`，命令和参数见 `skills/codex/SKILL.md`。任务单保存为 UTF-8，通过 stdin 传给 Codex。后台任务完成时读取精简回执。
- Git 仓库任务的回执自动附上派单前后的净文件改动及可统计的增删行数。二进制、超出读取预算的文件和长清单仍可显示有界摘要。摘要以本次工作目录所在仓库为准。
- 提供验收计划后，回执自动附上 Codex 本轮命令事件的退出码和预期产物状态。产物只检查派单前后文件元数据，适用于大文件。后台任务可在任务单末尾附上 `codex-acceptance` JSON 代码块，短任务可给 `codex_run` 或 `codex_reply` 传 `acceptance` 对象。示例见 `skills/codex/SKILL.md`。
- `codex_run`、`codex_reply`、`codex_review` 只用于短任务。MCP 执行时限为 10–160 秒，默认 160 秒。`codex_status` 检查版本、登录与当前额度守卫状态。
- 两条通道省略沙箱参数时使用完全访问 `danger-full-access`。只读任务显式传 `read-only`，仅允许写工作区时传 `workspace-write`。用 `thread_id` 续跑时沿用任务权限，服务会拒绝同一线程的并发续跑。
- Windows 支持 Codex 桌面安装和 npm 包内的原生二进制。可用 `CODEX_CLI_PATH` 指定二进制。没有 override 时选择探测成功的最高版本。
- 更新 MCP 工具字段后，在 Antigravity 中重启 `codex-mcp_codex`，让宿主用新的 `tools/list` 刷新缓存。
- **额度暂停与手动查询。** 发现额度耗尽后，后台运行器冻结执行超时，等待一次手动查询确认有额度再沿用 `thread_id`。短 MCP 任务返回 `CODEX_QUOTA_EXHAUSTED`，查询确认后可重新发起。

## Codex Live

Codex Live 将实时执行、协同任务、消息和用户决策放在四个视图中。执行页可切换会话、筛选和搜索日志。任务页可查看历史尝试、回执和验收证据。消息页按处理责任显示通知，决策页可展开方案并提交审批。 [Codex Live 使用说明](docs/codex-live.md)

执行页在「当前对话」中显示本次执行可核实的 Token、缓存命中率、上下文占用、压缩次数和模型性能。在「全部对话」中可查看会话累计统计。任务详情按已核实的派发窗口显示任务和各次派发的用量。 [数据口径和兼容性](docs/model-telemetry-audit.md)

侧栏只监听回环地址，页面及会话数据要求 Antigravity 注入的 UI token。读取 `CODEX_HOME` 下的 `sessions`，默认是 `~/.codex/sessions`。活动期间约每 1.6 秒检查，自适应放慢空闲和失败状态的刷新。

侧栏默认显示当前登录上次查询的结果。额度刷新、切换登录或兑换用量重置卡后，点击 **查询额度** 获取最新结果。确认有额度后，等待中的后台任务继续。查不到额度或额度仍不足时，任务继续等待。

通过插件运行的任务带进程存活记录，便于查看长时间静默的工具调用。外部会话根据已写入的生命周期事件显示，暂时无法确认时标为待确认。详情增量读取日志，页面保留最近步骤，并可从原始记录分批加载较早日志。侧栏接口沿用宿主注入的 UI token。
