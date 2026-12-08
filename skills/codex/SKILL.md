---
name: codex
description: >-
  Token-efficient interactive slash command (/codex) that minimizes Antigravity
  usage by keeping Antigravity as a thin planner/auditor (0-1 lightweight calls)
  and offloading heavy exploration, data/code analysis, implementation, and
  self-testing to OpenAI Codex (gpt-6.2-sol, defaulting to max). Streams live
  Codex steps via codex-runner.mjs for long tasks (avoiding the 3-minute MCP
  timeout and polling token burn) and pairs with the Codex Live aux pane.
---

# `/codex` — 极省 AGY 额度 + 实时步骤可视协作流

本技能的核心目标是**最大限度节约 Antigravity（AGY）额度**并**实时可见 Codex 执行步骤**：把所有重上下文、重探索、重编码、重分析的活交给 **Codex（`gpt-6.2-sol`）**，AGY 仅充当**极薄的立项调度官与精简终审官**。

## 铁律：AGY 额度最小化约束

1. **禁止 AGY 做重体力探索**：不要由 AGY 去递归扫整个目录、通读大文件/数据批次/多份源码，或编写运行数据探测脚本来“充分理解”——**把目录路径和目标直接交给 Codex，让 Codex 自己读文件、跑探测脚本并总结**。
2. **禁止多余探测**：除非执行真实报错，否则**不要**先调 `codex_status`，也**不要**去读取 `codex-mcp` 插件源码或 schema。
3. **禁止周期性唤醒轮询烧缓存**：启动后台流式任务后，**不要设置 300s 之类的短周期定时唤醒去频繁偷看日志**（每次唤醒都会重读整个 AGY 上下文缓存）；让任务自然运行，完成后由系统自动唤醒 AGY，用户想看实时步骤直接看后台任务日志或右侧 **Codex Live** 面板。
4. **禁止 AGY 抢活改代码**：发现问题一律按原 `thread_id` 打回给 Codex 修改，不由 AGY 亲自重写实现。
5. **控制回传体积**：在发给 Codex 的 prompt 中明确要求其**只返回精炼的结构化摘要**，避免大段原始日志撑爆 AGY 上下文。

## 第一步：快速选定模式与思考档位

触发 `/codex` 后，检查用户本轮消息是否已写明模式和档位；未指定的项用一次 `ask_question` 合并询问（已指定的直接沿用，不重复问）：

1. **协作模式**（单选）：
   - `（推荐）标准闭环：AGY 轻量立项等你确认 → Codex 全权调研与执行 → AGY 精简终审`
   - `全自动闭环：AGY 直接派单给 Codex 全权调研执行，并自动精简终审与打回，不中途停顿`
2. **`gpt-6.2-sol` 思考档位**（单选）：
   - `（推荐）max（最高深度思考）`
   - `xhigh（极高深度思考，更快）`
   - `ultra（最高深度 + 自动子任务委派）`

若用户只发了裸 `/codex` 未附带任务，确认后请其给出任务目标与目标目录。

## 执行通道选择（防 3 分钟 MCP 超时 + 实时步骤可见）

Antigravity 对单次同步 MCP 调用有 **3 分钟硬超时限制**，因此按任务时长选择通道：

- **通道 A（默认推荐，所有 `max` / `ultra`、代码开发、数据分析或预计超过 2 分钟的任务）— 流式步骤后台运行器**：
  1. 将任务单写入临时文件（如 `<temp>/codex-prompt.md`），用**单个 `run_command`** 后台运行（`WaitMsBeforeAsync: 500`，**不设短 `NotificationTimeoutSeconds`**，让任务完成时自动唤醒）：
     ```powershell
     node "$env:USERPROFILE\.gemini\config\plugins\codex-mcp\scripts\codex-runner.mjs" --mode run --cwd "<项目绝对路径>" --sandbox "danger-full-access" --model "gpt-6.2-sol" --effort "<max|xhigh|ultra>" --timeout 1800 --prompt-file "<临时任务单路径>"
     ```
  2. 该运行器会实时将每一步思考、中文阶段播报、终端命令与文件变更逐行打印到后台任务日志，用户点开运行中的任务或打开右侧 **Codex Live** 面板即可实时观看每一步，且**不触发 3 分钟超时、不消耗任何额外 AGY 额度**。
  3. 派单后简短回复用户等待完成并**停止调用工具**，等待系统在任务结束时自动唤醒进入阶段三。
  4. 打回返工时使用同一个 `thread_id`：
     ```powershell
     node "$env:USERPROFILE\.gemini\config\plugins\codex-mcp\scripts\codex-runner.mjs" --mode reply --thread-id "<thread_id>" --cwd "<项目绝对路径>" --sandbox "danger-full-access" --model "gpt-6.2-sol" --effort "<max|xhigh|ultra>" --timeout 1800 --prompt-file "<缺陷清单路径>"
     ```
- **通道 B（仅限预计 2 分钟内结束的极简问答）— 同步 MCP 工具**：
  - 直接调用 `codex_run` / `codex_reply`（传入 `model: "gpt-6.2-sol"`、`reasoning_effort`、`sandbox: "danger-full-access"`、`timeout_sec: 160`）。

## 参数映射约定

- `model`: `"gpt-6.2-sol"`（除非用户当次显式换模型）
- `effort` / `reasoning_effort`: `"max"`（默认）、`"xhigh"` 或 `"ultra"`
- `sandbox`：
  - **默认统一使用 `"danger-full-access"`**（与用户 Codex 桌面端「完全访问权限」一致，确保 Codex 可直接运行 MATLAB 等本机软件、访问跨盘实测数据并独立完成全套验证，无需 AGY 代跑）；
  - 仅当用户明确要求限制写入时传入 `"read-only"` 或 `"workspace-write"`。

## 阶段一：AGY 极速立项（严格限制 0～1 轮工具调用）

1. **零重读原则**：
   - 若用户已提供目标目录且无需确认 Git 基线，**0 次工具调用**直接拟定简明任务单。
   - 若涉及代码修改，最多运行 **1 次**轻量命令（如 `git status --short`）确认工作区路径与已有脏改动，**绝不提前通读业务代码或数据文件**。
2. **输出精简任务单**（控制在 10 行以内）：明确目标、目标目录/数据路径、允许/禁止修改范围、沙箱模式与验收标准。
3. **分支控制**：
   - **标准闭环**：展示简明任务单，等用户一句确认后立即进入阶段二；
   - **全自动闭环**：**不暂停**，直接进入阶段二派发。

## 阶段二：Codex 全权执行

在发给 Codex 的 `prompt` 中明确要求：
1. 自行完成目标目录探索、文档/代码/实测数据读取与必要脚本分析；
2. 每完成一个关键阶段，用 1–2 句简洁中文播报进展（便于实时监控面板与流式日志展示）；
3. 若为开发任务，严格在允许范围内完成实现并亲自运行构建/测试验证；
4. 最终只输出**精简结构化回执**（核心发现或变更文件清单、关键数据/结论、验证命令与结果、待确认风险），严禁倾倒大段原始输出。

执行完毕后记录 **`thread_id`** 与 Token 统计。

## 阶段三：AGY 精简终审（严格限制 0～2 轮）

1. **纯理解 / 只读分析任务**（任务本身未要求改写文件）：
   - 无需复查全盘文件；结论清晰完整时 AGY **0 轮额外工具调用**直接整理核心结论交付（仅对单个存疑数值/路径做 1 次点状抽检）。
2. **代码修改 / 实验执行任务**：
   - AGY 用**单次命令**核查 `git status --short`、`git diff --stat` 并复核核心产物/测试结果；仅对存疑局部 diff 按行抽查，**不重读无关文件**。
   - **若审核不通过**：汇总精简缺陷清单（文件路径、行号、核心报错），按原 `thread_id` 打回给 Codex 定点修复；上限 3 轮，未收敛则暂停交由用户决策。
   - **若审核通过**：简洁交付。

## 精简交付格式

1. **执行配置**：模式 + 模型/档位 + `thread_id`；
2. **核心成果 / 变更清单**：关键结论或修改文件路径摘要；
3. **AGY 终审与验证**：抽检结论与核心测试退出状态（如有打回则注明轮次）。
