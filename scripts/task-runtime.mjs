import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { stat } from 'node:fs/promises';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { prepareTask } from './codex-exec.mjs';
import { bindLiveControl, claimLiveControl, claimQueuedLiveControl, closeLiveControl, finishLiveControl } from './live-control-store.mjs';
import { bindAcceptanceExecutionV2, evaluateAcceptancePlanV2 } from './acceptance-plan-v2.mjs';
import { processIdentity } from './process-identity.mjs';
import { THREAD_ID } from './session-activity.mjs';
import { bindThread, readTask, taskDirectory, taskHome, TaskError, updateTask } from './task-store.mjs';
import {
  claimDispatch, dispatchOwned, event, reconcileTask, reserveDispatch, safeReceipt, taskBlockers, transition,
} from './task-lifecycle.mjs';

const RUNNER = fileURLToPath(new URL('./codex-runner.mjs', import.meta.url));
const SERVER = fileURLToPath(new URL('./codex-mcp-server.mjs', import.meta.url));
export const WORKER_SERVER = 'codex_mcp_task_bridge';
const WORKER_GUIDANCE = '这个任务使用 codex_mcp_task_bridge。重要问题用 codex_worker_send，阻塞决策用 ' +
  'codex_worker_gate，原会话续跑时用 codex_worker_inbox 获取答复和决策。选择决策前先收束已启动的操作。' +
  '消息与决策都受原任务约束，不能修改本轮沙箱、目录或授权。';
const RESUME_BRIEF = '从原会话继续任务。先用 codex_worker_inbox 读取未处理回复，核查已有改动和外部副作用。' +
  '确认哪些检查已经运行，再完成剩余工作并重新核对验收项。';
const MISSING_PATH = new Set(['ENOENT', 'ENOTDIR']);

async function checkLaunchPaths(cwd) {
  for (const [file, label, directory] of [
    [cwd, '工作目录', true],
    [process.execPath, 'Node.js 可执行文件', false],
    [RUNNER, 'Runner 脚本', false],
  ]) {
    const entry = await stat(file).catch((error) => {
      if (MISSING_PATH.has(error.code)) throw new TaskError(label + '不存在。' + file);
      throw new TaskError('无法检查' + label + '（' + (error.code || 'IO') + '）。' + file);
    });
    if (directory ? !entry.isDirectory() : !entry.isFile()) {
      throw new TaskError(label + '的路径类型无效。' + file);
    }
  }
}

export async function scheduleTask(id, key, operation, options = {}) {
  if (options.resume) await reconcileTask(id, key);
  const { record, key: dispatchKey } = await reserveDispatch(id, key, operation, {
    ...options, checkLaunch: checkLaunchPaths,
  });
  if (!dispatchKey) return record;
  try {
    const child = spawn(process.execPath, [RUNNER, '--managed-task', id, record.dispatch.id], {
      cwd: record.cwd, detached: true, windowsHide: true, stdio: 'ignore',
      env: { ...process.env, CODEX_MCP_STATE_DIR: taskHome(), CODEX_MCP_DISPATCH_KEY: dispatchKey },
    });
    await once(child, 'spawn');
    child.unref();
  } catch (error) {
    let reason = 'Runner 未能启动' + (error.code ? '（' + error.code + '）' : '') + '。';
    if (MISSING_PATH.has(error.code)) {
      await checkLaunchPaths(record.cwd).catch((problem) => { reason = problem.message; });
    }
    return updateTask(id, (task) => {
      if (task.dispatch?.id !== record.dispatch.id || task.dispatch.owner || task.dispatch.settledAt) return null;
      task.dispatch.settledAt = Date.now();
      task.lastError = safeReceipt(reason, []);
      transition(task, 'waiting_retry', task.lastError, 'task_recovery_failed');
      return task;
    });
  }
  return record;
}

function evidenceStatus(plan, result) {
  if (!plan) return 'no_plan';
  if (!result) return 'unverified';
  if (result.commands.some((command) => command.status === 'failed' ||
      (Number.isInteger(command.exitCode) && command.exitCode !== 0)) ||
      result.artifacts.some((artifact) => artifact.status === 'missing')) return 'failed';
  if (result.commands.every((command) => command.status === 'completed' && command.exitCode === 0) &&
      result.artifacts.every((artifact) => ['created', 'updated'].includes(artifact.status))) return 'passed';
  return 'unverified';
}

function workerSettings(taskId, dispatchId, token) {
  const env = {
    CODEX_MCP_WORKER_TASK: taskId, CODEX_MCP_WORKER_DISPATCH: dispatchId, CODEX_MCP_WORKER_TOKEN: token,
    CODEX_MCP_STATE_DIR: taskHome(),
  };
  return {
    env,
    config: 'mcp_servers.' + WORKER_SERVER + '={command=' + JSON.stringify(process.execPath) +
      ',args=' + JSON.stringify([SERVER, '--task-worker']) + ',env_vars=' + JSON.stringify(Object.keys(env)) +
      ',required=true,startup_timeout_sec=12,tool_timeout_sec=3600}',
  };
}

export async function attachTaskRunner(taskId, dispatchId) {
  const dispatchKey = process.env.CODEX_MCP_DISPATCH_KEY;
  delete process.env.CODEX_MCP_DISPATCH_KEY;
  const owner = await processIdentity(process.pid);
  if (!owner) throw new TaskError('无法验证 Runner 的进程创建标识。');
  const workerKey = randomUUID();
  const record = await claimDispatch(taskId, dispatchId, dispatchKey, owner, workerKey);
  const settings = workerSettings(taskId, dispatchId, workerKey);
  const known = record.threadId;
  const brief = record.dispatch.brief;
  const mode = known ? 'reply' : 'run';
  const resumePrompt = [known ? RESUME_BRIEF : '', brief].filter(Boolean).join('\n\n');
  const prompt = resumePrompt
    ? prepareTask(resumePrompt, mode, record.options.acceptance).prompt
    : record.options.prompt;
  const options = {
    ...record.options, mode, threadId: known, waitQuota: true, managedTaskId: taskId, workerSettings: settings,
    originConversationId: record.originConversationId, dispatchId, runId: record.runId, source: 'task',
    prompt: WORKER_GUIDANCE + '\n\n' + prompt,
  };
  const inflight = new Set();
  let threadId = known;
  let writing = Promise.resolve();
  let watcher;
  let poll;
  let inspectWork;
  let controller;
  let liveControl;
  let queuedFollowup;
  let watchError;
  let launchStarted = false;
  let childRecorded = false;
  let resultObserved = false;
  let externalActions = false;

  const update = (change) => updateTask(taskId, (task) => change(task, dispatchOwned(task, dispatchId)));

  function inspect() {
    if (inspectWork || controller.signal.aborted) return;
    inspectWork = (async () => {
      const task = await readTask(taskId);
      dispatchOwned(task, dispatchId);
      if (task.cancelAt) {
        controller.abort(new Error('用户已取消任务。'));
        return;
      }
      const { decisions, questions, denied, expiredQuestion } = taskBlockers(task);
      if (!inflight.size && (task.dispatch.pause || decisions.length || questions.length || denied || expiredQuestion)) {
        controller.abort(new Error('任务到达等待决策或回复的安全停止点。'));
        return;
      }
      const live = liveControl;
      const binding = live?.binding();
      if (!binding || binding.phase !== 'active') return;
      const request = await claimLiveControl(taskId, dispatchId, binding);
      if (!request) return;
      try {
        const receipt = await live.submit({
          id: request.id, kind: request.kind, threadId: request.threadId, turnId: request.turnId,
          owner: binding.owner, ...(request.text !== undefined && { text: request.text }),
        });
        await finishLiveControl(taskId, dispatchId, request.id, receipt);
      } catch {
        await finishLiveControl(taskId, dispatchId, request.id, {state:'unknown',note:'续发结果无法确认，没有重试。'});
      }
    })().catch((error) => {
      watchError = error;
      controller.abort(new Error('任务状态无法核实。'));
    }).finally(() => { inspectWork = undefined; });
  }

  return {
    options,
    async onControlReady(live) {
      await writing;
      const binding = live.binding();
      if (binding.threadId !== threadId || !binding.turnId) return;
      liveControl = live;
      const actions = ['queue','steer','interrupt'].filter((kind) => binding.capabilities[kind]);
      await bindLiveControl(taskId, dispatchId, {...binding,actions});
      inspect();
    },
    async onControlReceipt(receipt) {
      if (receipt?.id) await finishLiveControl(taskId,dispatchId,receipt.id,receipt);
    },
    async onControlClosed(live) {
      if (liveControl !== live) return;
      liveControl = undefined;
      if (inspectWork) await inspectWork;
      await closeLiveControl(taskId,dispatchId);
    },
    startWatching(signalController) {
      controller = signalController;
      try {
        watcher = watch(taskDirectory(taskId), { persistent: false }, (_type, name) => {
          if (!name || /^revision-\d+\.json$/.test(name)) inspect();
        });
        watcher.on('error', () => watcher?.close());
      } catch {
        // The local fallback is also sufficient when a watcher is unavailable.
      }
      poll = setInterval(inspect, 1000);
      poll.unref();
      inspect();
    },
    stopWatching() {
      watcher?.close();
      clearInterval(poll);
    },
    onEvent(message) {
      if (message.type === 'thread.started' && THREAD_ID.test(message.thread_id || '')) {
        const id = message.thread_id.toLowerCase();
        writing = writing.then(async () => {
          if (threadId && id !== threadId) throw new TaskError('CLI 返回了不同的会话 ID。');
          if (id === threadId) return;
          await bindThread(id, taskId);
          await update((task) => { task.threadId = id; return task; });
          threadId = id;
        }).catch((error) => {
          watchError = error;
          controller.abort(new Error('Codex 会话归属无法确认。'));
        });
      }
      const { item } = message;
      if (!item?.id || !['command_execution', 'mcp_tool_call', 'file_change'].includes(item.type) ||
          item.type === 'mcp_tool_call' && item.server === WORKER_SERVER) return;
      if (item.type !== 'file_change') externalActions = true;
      if (message.type === 'item.started' || message.type === 'item.updated' && item.status === 'in_progress') {
        inflight.add(item.id);
      } else if (message.type === 'item.completed') {
        inflight.delete(item.id);
        inspect();
      }
    },
    async takeQueued(result) {
      if (!result.turnCompleted || result.stopConfirmed === false || result.threadId !== threadId || result.failed) return null;
      queuedFollowup = await claimQueuedLiveControl(taskId,dispatchId,threadId,(task) => {
        const b = taskBlockers(task);
        return !task.dispatch.pause && !b.decisions.length && !b.questions.length && !b.denied && !b.expiredQuestion;
      });
      return queuedFollowup;
    },
    async beforeTurn() {
      controller.signal.throwIfAborted();
      await update((task, dispatch) => {
        const blockers = taskBlockers(task);
        if (task.cancelAt || blockers.decisions.length || blockers.questions.length || blockers.denied || blockers.expiredQuestion) {
          throw new TaskError('任务已有取消、决策或回复限制。');
        }
        task.quotaPaused = false;
        transition(task, 'running', '通过额度与任务检查，准备启动 CLI',
          task.status === 'quota_paused' ? 'quota_recovered' : 'task_state');
        dispatch.boundary = 'launching';
        dispatch.child = null;
        return task;
      });
      launchStarted = true;
      childRecorded = false;
      resultObserved = false;
      externalActions = false;
      inflight.clear();
    },
    async onChild(pid) {
      const child = await processIdentity(pid);
      if (!child) throw new TaskError('无法验证 Codex 进程创建标识。');
      await update((task, dispatch) => {
        dispatch.child = child;
        dispatch.startedModel = true;
        dispatch.boundary = 'executing';
        return task;
      });
      childRecorded = true;
      if (queuedFollowup) {
        await finishLiveControl(taskId,dispatchId,queuedFollowup.id,{
          state:'submitted',note:'同一任务的原会话已启动续轮；补充指令的实际执行未核验。',
        });
        queuedFollowup = null;
      }
      const current = await readTask(taskId);
      if (current.cancelAt) controller.abort(new Error('用户已取消任务。'));
      controller.signal.throwIfAborted();
    },
    async afterTurn(result) {
      await writing;
      resultObserved = true;
      const uncertain = result.stopConfirmed === false || !!watchError || inflight.size > 0;
      await update((task, dispatch) => {
        dispatch.boundary = uncertain ? 'unconfirmed' : 'stopped';
        if (!uncertain) dispatch.child = null;
        return task;
      });
      return !uncertain;
    },
    hasExternalActions() { return externalActions; },
    async quotaPause(gate) {
      await update((task) => {
        if (task.cancelAt) throw new TaskError('用户已取消任务。');
        task.quotaPaused = true;
        transition(task, 'quota_paused', safeReceipt(gate?.reason || '额度耗尽', [workerKey]), 'quota_paused',
          { resetsAt: gate?.resetsAt || null });
        return task;
      });
    },
    async finish(result, receipt, { effectsNeedCheck = false } = {}) {
      await writing;
      if (inspectWork) await inspectWork;
      const frozen = record.options.acceptanceV2;
      let executionBinding = null;
      const independent = frozen ? await (async () => {
        if (threadId) executionBinding = bindAcceptanceExecutionV2(frozen,{
          taskId,threadId,dispatchId,expectedPlanHash:record.acceptancePlanV2Hash,
        });
        return evaluateAcceptancePlanV2(frozen,{
          cwd:record.cwd,taskId,threadId:threadId || frozen.threadId,
          ...(executionBinding && {dispatchId,executionBinding}),
          expectedPlanHash:record.acceptancePlanV2Hash,
        });
      })().catch(() => ({version:2,taskId,planHash:frozen.planHash,hostId:null,status:'UNKNOWN',accepted:false,checks:[]})) : null;
      await update((task, dispatch) => {
        const blockers = taskBlockers(task);
        if (independent && task.acceptancePlanV2Hash === independent.planHash) {
          task.independentAcceptance = {...independent,dispatchId, observedThreadId:task.threadId || null};
          task.independentAcceptanceHistory = [...(task.independentAcceptanceHistory || []),task.independentAcceptance].slice(-8);
          if (executionBinding) task.acceptanceExecutionBinding = executionBinding;
        }
        const now = Date.now();
        task.quotaPaused = false;
        task.receipt = {
          dispatchId, at: now, text: safeReceipt(receipt, [dispatchKey, workerKey]),
          cliExitCode: result.code ?? null, turnCompleted: !!result.turnCompleted,
          ...(task.originConversationId && { originConversationId: task.originConversationId }),
          ...(result.executionId && { executionId: result.executionId }),
        };
        task.receipts = [...(task.receipts || []), task.receipt].slice(-8);
        task.acceptanceEvidence = evidenceStatus(task.options.acceptance, result.acceptance);
        const uncertain = dispatch.boundary === 'unconfirmed' ||
          launchStarted && childRecorded && !resultObserved;
        if (uncertain) {
          // Leave the original process record for recovery checks.
          dispatch.boundary = 'unconfirmed';
          task.lastError = '无法确认执行已到达安全停止点。';
          transition(task, 'unknown', task.lastError, 'task_recovery_failed');
          return task;
        }
        dispatch.settledAt = now;
        dispatch.child = null;
        dispatch.workerHash = null;
        dispatch.boundary = effectsNeedCheck ? 'check_effects' : 'stopped';
        event(task, 'receipt_created', { turnCompleted: task.receipt.turnCompleted, exitCode: task.receipt.cliExitCode });
        if (task.cancelAt) {
          transition(task, 'cancelled', '已处理取消并记录收尾证据', 'task_cancelled');
        } else if (blockers.denied || blockers.expiredQuestion) {
          task.lastError = '阻塞决策未获批准或回复已过期。';
          transition(task, 'failed', task.lastError, 'task_failed');
        } else if (blockers.decisions.length || blockers.questions.length) {
          transition(task, blockers.decisions.length ? 'waiting_decision' : 'waiting_input', '本轮已在安全边界结束');
        } else if (dispatch.pause) {
          transition(task, 'waiting_retry', '已收到回复，本轮已结束，可主动恢复');
        } else if (effectsNeedCheck) {
          task.lastError = '请先核查原执行的外部副作用。恢复前会重新检查额度。';
          transition(task, 'waiting_retry', task.lastError, 'task_recovery_failed');
        } else if (!result.failed && result.code === 0 && result.turnCompleted && threadId) {
          transition(task, 'awaiting_review', '已观察到模型轮次完成和 CLI 退出，回执已入库', 'task_completed',
            { receiptDispatchId: dispatchId, acceptanceEvidence: task.acceptanceEvidence });
        } else {
          task.lastError = safeReceipt(result.errors?.[0] || '执行完成证据不齐全。', [dispatchKey, workerKey]);
          transition(task, dispatch.startedModel ? 'waiting_retry' : 'failed', task.lastError, 'task_failed');
          if (dispatch.startedModel) dispatch.boundary = 'check_effects';
        }
        return task;
      });
    },
  };
}
