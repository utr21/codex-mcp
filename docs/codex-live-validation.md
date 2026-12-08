# Codex Live v1.9.0 验收记录

## 本地结果

| 验收项 | 结果 |
| --- | --- |
| 版式 | 在 Chromium 中核对 280、320、360、420、480、640 px，覆盖四个视图及浅色和深色。各页面无横向溢出。 |
| 交互 | 通过切换、展开、任务分页和筛选、日志搜索、长输出与标识复制、手动额度查询及失败、消息浏览、批准和拒绝、重复提交防护、断线保留和重连。 |
| 长日志 | 使用 100、1,000、10,000 条记录进行冷读取、历史检索、持续追加和滚动跟随测试。DOM 的最近日志节点保持在 200 条以内。 |
| 后端回归 | 在 Windows 通过 16 项协同测试、27 项兼容测试。旧版界面断言已按现有 DOM 和手动查额度入口重新执行。 |
| 权限与安全 | 新查询接口使用原 Sidecar Token，路径和队列参数会校验。浏览消息保留真实确认状态，日志和动态数据按文本渲染。 |

有代表性的本机冷加载用时约为 0.08、0.09、0.22 秒，分别对应 100、1,000、10,000 条夹具日志。计时从已启动 Chromium 内导航开始，至可见日志数据出现为止。

基线与新版的成组对比图采用隔离夹具数据。真实宿主验收在 Windows Antigravity 2.38.0 上执行，覆盖任务列表、消息分类、深浅主题、实时执行、用户批准和最终回执。候选版通过实际闭环测试，正式版沿用该实现。

## 真实宿主结果

一项只读任务先收到 AGY 对阻塞问题的答复，再经用户在 Codex Live 决策页批准。任务沿同一 Codex 会话恢复。完成通知投递一次，唤醒了处于空闲状态的原 AGY 对话。AGY 独立复跑验收命令，得到 `LIVE-190-OK` 和退出码 `0`。任务进入 `accepted`，待确认事件清零。

消息页使用 Windows 原生任务下拉菜单，任务标题很长时，展开的系统菜单可能覆盖部分聊天区。收起菜单后恢复原布局。

## 界面对比

| v1.8.0 执行页 | v1.9.0-beta.1 执行页 | v1.9.0-beta.1 深色窄栏 |
| --- | --- | --- |
| ![旧执行侧栏，360 px](images/codex-live-v180-running.png) | ![新版浅色，360 px](images/codex-live-v190-light.png) | ![新版深色，280 px](images/codex-live-v190-dark.png) |

## 实现和测试入口

- `sidecars/monitor/index.html`、`dashboard.css` 和 `dashboard.js` 提供布局、主题和交互。
- `dashboard-data.mjs` 和 `main.mjs` 提供鉴权下的任务索引、详情和历史查询，使用原决策写入逻辑。
- `session-parser.mjs` 保留原增量解析，并按需读较早步骤。`scripts/mcp-presence.mjs` 记录可验证的本机 MCP 初始化。
- `node --test test/orchestration.test.mjs` 执行协同回归。`python test/capture-live-ui.py --output <输出目录>` 使用本机 Chromium 和 Python 的 websocket-client 运行界面测试。

## AGY 实机验收提示词

在测试聊天中执行一次以下流程。把 `<当前测试聊天 UUID>` 换成实际标识。

```text
请用 Codex MCP v1.9.0 进行一次只读协同测试。我授权向当前测试聊天 <当前测试聊天 UUID> 单次投递完成通知。
使用一个独立临时目录，设置 read-only、low、wake_conversation_id。测试期间以一次派发及同一 Codex 会话完成所有续跑。

第一轮让 Codex 用 codex_worker_send 提出一个阻塞问题，询问验收标记。AGY 读取问题后答复 LIVE-190-OK，核对 checkpoint=stopped，再续跑原任务。
第二轮让 Codex 读答复，并用 codex_worker_gate 请求一个由用户审批的范围决策，选项为「沿用临时目录和只读范围」与「停止测试」。等待用户本人在 Codex Live 决策页批准，再核对任务状态并续跑原任务。
最终让 Codex 执行验收命令 node -e "setTimeout(() => console.log('LIVE-190-OK'), 12000)"，并将该命令列为验收计划。最终派发后结束 AGY 本轮，等完成通知唤醒原聊天。
原 AGY 聊天醒来后核对回执和事件，独立运行同一命令，证实输出 LIVE-190-OK 和退出码 0 后按同一 dispatch_id 记录 accept，确认已处理的事件。
每次需要核查状态时做有限读取。汇报任务 ID、原 thread_id、人工决策结果、通知投递结果、独立核查和 accepted 状态。
```
