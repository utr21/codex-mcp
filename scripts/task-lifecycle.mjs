import { effectivePolicy } from './execution-policy.mjs';
import { recordTaskHandoff } from './task-handoff.mjs';
import { freezeAcceptancePlanV2 } from './acceptance-plan-v2.mjs';
import { randomUUID } from 'node:crypto';
import { conversationId, executionOrigin } from './conversation-origin.mjs';
import { prepareTask, normalizeSandbox, clipText } from './codex-exec.mjs';
import { processAlive, THREAD_ID } from './session-activity.mjs';
import { observeProcess } from './process-identity.mjs';
import {
  REQUEST_ID, TaskError, canonicalDirectory, digest, matchesSecret, readTask, redact, safeText, updateTask,
} from './task-store.mjs';

const MAX_ATTEMPTS = 8;
const MAX_REWORK = 3;
const MAX_EVENTS = 480;
const LAUNCH_WINDOW_MS = 15_000;
const CLOSED = new Set(['accepted', 'failed', 'cancelled']);
const ERROR_STATES = new Set(['unknown', 'waiting_retry', 'failed']);
const TRANSITIONS = {
  queued: ['starting', 'cancelled', 'waiting_retry'],
  starting: ['running', 'quota_paused', 'waiting_retry', 'unknown', 'failed', 'cancelled'],
  running: ['quota_paused', 'waiting_decision', 'waiting_input', 'awaiting_review',
    'waiting_retry', 'unknown', 'failed', 'cancelled'],
  quota_paused: ['running', 'waiting_retry', 'waiting_decision', 'waiting_input', 'unknown', 'failed', 'cancelled'],
  waiting_decision: ['waiting_input', 'waiting_retry', 'recovering', 'unknown', 'failed', 'cancelled'],
  waiting_input: ['waiting_decision', 'waiting_retry', 'recovering', 'unknown', 'failed', 'cancelled'],
  unknown: ['recovering', 'waiting_retry', 'waiting_decision', 'waiting_input', 'failed', 'cancelled'],
  recovering: ['starting', 'waiting_retry', 'unknown', 'cancelled'],
  waiting_retry: ['recovering', 'starting', 'cancelled', 'failed'],
  awaiting_review: ['accepted', 'rejected', 'cancelled'],
  rejected: ['waiting_retry', 'recovering', 'failed', 'cancelled'],
  accepted: [], failed: [], cancelled: [],
};

export function uuid(value, name) {
  if (typeof value !== 'string' || !REQUEST_ID.test(value)) throw new TaskError(name + ' 必须是小写随机 UUID v4。');
  return value;
}

export function coordinator(task, key) {
  if (!task || !matchesSecret(key, task.keyHash)) throw new TaskError('任务不存在或无权访问。');
}

export function dispatchOwned(task, dispatchId) {
  if (!task || task.dispatch?.id !== dispatchId || task.dispatch.settledAt) {
    throw new TaskError('执行尝试已失效。');
  }
  return task.dispatch;
}

export function event(task, type, payload = {}, { acknowledged = false } = {}) {
  task.events = task.events.filter((entry, index, list) =>
    entry.deliveryStatus === 'pending' || index >= list.length - 96);
  if (task.events.length >= MAX_EVENTS) throw new TaskError('请先确认待处理事件。');
  const entry = {
    id: randomUUID(), taskId: task.id, dispatchId: task.dispatch?.id || null,
    ...(task.originConversationId && { originConversationId: task.originConversationId }),
    sender: 'runner', recipient: 'agy', type, at: Date.now(),
    correlationId: payload.correlationId || null, deliveryStatus: acknowledged ? 'acked' : 'pending',
    payload,
  };
  task.events.push(entry);
  return entry;
}

export function transition(task, status, reason, type = 'task_state', extra = {}) {
  const from = task.status;
  if (from === status) return false;
  if (!TRANSITIONS[from]?.includes(status)) throw new TaskError('不允许从 ' + from + ' 转到 ' + status + '。');
  task.status = status;
  event(task, type, { from, to: status, reason, ...extra }, { acknowledged: type === 'task_state' });
  const handoffReason=({quota_paused:'quota', waiting_decision:'decision', waiting_input:'decision', unknown:'failure', failed:'failure', waiting_retry:'recovery', recovering:'recovery', awaiting_review:'review', accepted:'completed', rejected:'rework', cancelled:'cancelled'})[status];
  if(handoffReason && task.options?.executionPolicy?.values?.handoff!==false) recordTaskHandoff(task,{reason:handoffReason});
  return true;
}

export function taskBlockers(task, now = Date.now()) {
  const gates = task.gates.filter((gate) => gate.blocking && gate.status === 'pending');
  const decisions = gates.filter((gate) => gate.expiresAt > now);
  const denied = task.gates.some((gate) => gate.blocking && ['rejected', 'expired'].includes(gate.status)) ||
    gates.some((gate) => gate.expiresAt <= now);
  const unresolved = task.messages.filter((message) => message.type === 'question' && message.blocking &&
    !message.answeredBy);
  const questions = unresolved.filter((message) => message.expiresAt > now);
  return { decisions, questions, denied, expiredQuestion: unresolved.length > questions.length };
}

export function taskSummary(task, now = Date.now()) {
  const blockers = taskBlockers(task, now);
  const unowned = task.dispatch?.owner && !task.dispatch.settledAt && !processAlive(task.dispatch.owner.pid);
  const checkpoint = task.dispatch?.boundary || null;
  const needsEffectCheck = checkpoint === 'check_effects' &&
    (task.status === 'waiting_input' || task.status === 'waiting_decision');
  const activeError = ERROR_STATES.has(task.status) || needsEffectCheck ? task.lastError : null;
  return {
    task_id: task.id, run_id: task.runId, dispatch_id: task.dispatch?.id || null, thread_id: task.threadId || null,
    origin_conversation_id: conversationId(task.originConversationId),
    parent_task_id: task.parentTaskId, cwd: task.cwd, model: task.options.model, sandbox: task.options.sandbox,
    status: unowned ? 'unknown' : task.status, attempt: task.attempt, reworks: task.reworks,
    revision: task.revision, created_at: task.createdAt, updated_at: task.updatedAt,
    pending_decisions: blockers.decisions.length, quota_paused: task.quotaPaused,
    pending_messages: task.messages.filter((m) => m.recipient === 'agy' && m.deliveryStatus === 'pending' && m.expiresAt > now).length,
    pending_events: task.events.filter((entry) => entry.deliveryStatus === 'pending').length,
    cancellation_requested: !!task.cancelAt,
    receipt_available: !!task.receipt, acceptance_evidence: task.acceptanceEvidence || null,
    ...(task.wakeConversationId && { completion_wake: {
      status: task.completionWake?.status || 'pending', event_id: task.completionWake?.eventId || null,
      dispatch_id: task.completionWake?.dispatchId || null, exit_code: task.completionWake?.exitCode ?? null,
      reason: task.completionWake?.reason || null,
    } }),
    last_error: activeError || null, checkpoint,
  };
}

function requireFrozenIndependentPlan(task, explicitlyRequired = false) {
  const plan=task.options?.acceptanceV2, pinned=task.acceptancePlanV2Hash;
  if (!explicitlyRequired && !plan && !pinned && task.options?.executionPolicy?.values?.independentReview!==true) return null;
  if (!plan || !pinned || pinned!==plan.planHash) throw new TaskError('任务要求独立验收，但缺少有效的冻结 acceptance_v2 计划。');
  const canonical=freezeAcceptancePlanV2({version:2,maxRework:plan.maxRework,checks:plan.checks},{taskId:task.id,threadId:plan.threadId??null});
  if (canonical.planHash!==pinned || plan.taskId!==task.id || plan.version!==2) throw new TaskError('冻结 acceptance_v2 已改变，停止派发或验收。');
  return plan;
}

export async function newTask(args) {
  if (args.independent_review!==undefined && typeof args.independent_review!=='boolean') throw new TaskError('independent_review 必须是布尔值。');
  const explicitIndependent=args.independent_review===true||args.acceptance_v2!==undefined;
  if (explicitIndependent && args.acceptance_v2===undefined) throw new TaskError('任务要求独立验收；创建前必须提供可冻结的 acceptance_v2 计划。');
  const key = uuid(args.request_key, 'request_key');
  const cwd = await canonicalDirectory(args.cwd);
  const taskId = digest(cwd + '\0' + key).slice(0, 32);
  const prompt = safeText(args.prompt, 'prompt', 32_768, { secrets: [key] });
  const prepared = prepareTask(prompt, 'run', args.acceptance);
  safeText(prepared.prompt, '任务及验收条件', 92_000, { secrets: [key] });
  const requestHash = digest(JSON.stringify([cwd, prepared.prompt, prepared.acceptance, args.model, args.reasoning_effort, args.timeout_sec, args.sandbox, args.backend, args.acceptance_v2, args.run_id, args.parent_task_id, args.parent_request_key, executionOrigin(args.origin_conversation_id), args.wake_conversation_id]));
  const existing = await readTask(taskId);
  if (existing?.requestHash) {
    coordinator(existing, key);
    if (existing.requestHash !== requestHash) throw new TaskError('同一派单请求的参数发生变化。');
    requireFrozenIndependentPlan(existing,explicitIndependent);
    return existing;
  }
  const policy = await effectivePolicy('task', cwd, {model:args.model, effort:args.reasoning_effort, timeoutSec:args.timeout_sec, sandbox:args.sandbox, backend:args.backend, independentReview:explicitIndependent?true:undefined});
  if (policy.values.independentReview && args.acceptance_v2===undefined) throw new TaskError('任务要求独立验收；创建前必须提供可冻结的 acceptance_v2 计划。');
  const {model, effort, timeoutSec} = policy.values;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 30 || timeoutSec > 86_400) throw new TaskError('无效任务时限。');
  const acceptanceV2 = args.acceptance_v2===undefined ? null : freezeAcceptancePlanV2(args.acceptance_v2,{taskId,threadId:null});
  const options = { prompt: prepared.prompt, acceptance: prepared.acceptance, ...(acceptanceV2 && {acceptanceV2}), model, effort, timeoutSec,
    sandbox: policy.values.sandbox, executionPolicy:policy, cwd };
  const target = args.wake_conversation_id;
  if (target !== undefined && (typeof target !== 'string' || !THREAD_ID.test(target))) {
    throw new TaskError('wake_conversation_id 必须是已授权的原 Antigravity 对话 UUID。');
  }
  const wakeConversationId = target?.toLowerCase();
  let originConversationId = executionOrigin(args.origin_conversation_id);
  const runId = args.run_id === undefined ? randomUUID() : uuid(args.run_id, 'run_id');
  if (args.parent_task_id) {
    const parent = await readTask(args.parent_task_id);
    coordinator(parent, args.parent_request_key);
    if (parent.cwd !== cwd || parent.runId !== runId) throw new TaskError('父任务必须属于同一工作目录和 Run。');
    const parentOrigin = conversationId(parent.originConversationId);
    if (originConversationId && originConversationId !== parentOrigin) throw new TaskError('父子任务的发起对话必须一致。');
    originConversationId = parentOrigin;
  }
  const configHash = digest(JSON.stringify({ options, runId: args.run_id, parent: args.parent_task_id, wakeConversationId,
    ...(originConversationId && { originConversationId }) }));
  return updateTask(taskId, (previous) => {
    if (previous) {
      coordinator(previous, key);
      const legacyOptions = {prompt:prepared.prompt, acceptance:prepared.acceptance,
        model:args.model ?? 'gpt-6.2-sol', effort:args.reasoning_effort ?? 'max', timeoutSec:args.timeout_sec ?? 1800,
        sandbox:normalizeSandbox(args.sandbox), cwd};
      const legacyHash = digest(JSON.stringify({options:legacyOptions,runId:args.run_id,parent:args.parent_task_id,wakeConversationId,
        ...(originConversationId && {originConversationId})}));
      if (previous.requestHash ? previous.requestHash !== requestHash : previous.configHash !== legacyHash) throw new TaskError('同一派单请求的参数发生变化。');
      requireFrozenIndependentPlan(previous,explicitIndependent);
      return null;
    }
    const task = {
      schemaVersion: 1, id: taskId, runId, cwd, keyHash: digest(key), configHash, requestHash, options,
      ...(acceptanceV2 && {acceptancePlanV2Hash:acceptanceV2.planHash}),
      parentTaskId: args.parent_task_id || null, createdAt: Date.now(), status: 'queued',
      attempt: 0, reworks: 0, operations: [], threadId: '', dispatch: null,
      messages: [], gates: [], events: [], receipts: [], receipt: null, lastError: '', quotaPaused: false,
      ...(wakeConversationId && { wakeConversationId }),
      ...(originConversationId && { originConversationId }),
    };
    event(task, 'task_created', { to: 'queued', reason: '任务已持久化' }, { acknowledged: true });
    if(policy.values.handoff)recordTaskHandoff(task,{reason:'created'});
    return task;
  }, { create: true });
}

export function invalidatePending(task, now) {
  for (const gate of task.gates) {
    if (gate.status === 'pending') { gate.status = 'cancelled'; gate.resolvedAt = now; }
  }
  for (const message of task.messages) {
    if (message.deliveryStatus === 'pending') message.deliveryStatus = 'expired';
  }
}

export async function cancelTask(id, key) {
  return updateTask(id, (task) => {
    coordinator(task, key);
    if (task.cancelAt || CLOSED.has(task.status)) return null;
    task.cancelAt = Date.now();
    invalidatePending(task, task.cancelAt);
    event(task, 'cancel_request', { reason: '协调者请求取消' });
    if (!task.dispatch?.owner || task.dispatch.settledAt) {
      if (task.dispatch) task.dispatch.settledAt ||= task.cancelAt;
      task.quotaPaused = false;
      transition(task, 'cancelled', '没有活跃执行尝试', 'task_cancelled');
    }
    return task;
  });
}

export async function reconcileTask(id, key) {
  const observed = await readTask(id);
  coordinator(observed, key);
  const dispatch = observed.dispatch;
  if (!dispatch?.owner || dispatch.settledAt) {
    if (observed.status !== 'waiting_input' || !taskBlockers(observed).expiredQuestion) return observed;
    return updateTask(id, (task) => {
      coordinator(task, key);
      if (task.status !== 'waiting_input' || !task.dispatch?.settledAt || !taskBlockers(task).expiredQuestion) return null;
      task.lastError = '阻塞问题已过期，任务没有继续。';
      transition(task, 'failed', task.lastError, 'task_failed');
      return task;
    });
  }
  const owner = await observeProcess(dispatch.owner);
  if (owner === 'alive') return observed;
  const child = await observeProcess(dispatch.child);
  return updateTask(id, (task) => {
    coordinator(task, key);
    if (task.dispatch?.id !== dispatch.id || task.dispatch.settledAt || task.revision !== observed.revision) return null;
    if (owner === 'unknown' || child !== 'absent') {
      if (task.status === 'unknown') return null;
      task.dispatch.boundary = 'unconfirmed';
      task.lastError = 'Runner 失联，Codex 子进程尚未确认退出。';
      transition(task, 'unknown', task.lastError, 'task_recovery_failed');
      return task;
    }
    task.dispatch.settledAt = Date.now();
    task.dispatch.boundary = 'check_effects';
    task.quotaPaused = false;
    task.lastError = '原执行进程已退出，需要检查此前的外部副作用。';
    const blockers = taskBlockers(task);
    if (task.cancelAt) {
      transition(task, 'cancelled', '已确认原进程退出并保留取消请求', 'task_cancelled');
    } else if (blockers.denied || blockers.expiredQuestion) {
      transition(task, 'failed', '阻塞决策未获批准或回复已过期', 'task_failed');
    } else if (blockers.decisions.length || blockers.questions.length) {
      const waiting = blockers.decisions.length ? 'waiting_decision' : 'waiting_input';
      if (!transition(task, waiting, task.lastError, 'task_recovery_failed')) {
        event(task, 'task_recovery_failed', { reason: task.lastError });
      }
    } else {
      transition(task, 'waiting_retry', task.lastError, 'task_recovery_failed');
    }
    return task;
  });
}

export async function reserveDispatch(id, key, operationId, { resume = false, evidence, brief, checkLaunch } = {}) {
  uuid(operationId, 'operation_id');
  const newKey = randomUUID();
  const newId = randomUUID();
  const safeBrief = safeText(brief, 'brief', 8_192, { optional: true, secrets: [key] });
  const checked = safeText(evidence, 'evidence', 4_096, { optional: true, secrets: [key] });
  const fingerprint = digest(JSON.stringify([resume, safeBrief, checked]));
  const record = await updateTask(id, async (task) => {
    coordinator(task, key);
    const previousOp = task.operations.find((entry) => entry.id === operationId);
    if (previousOp && previousOp.fingerprint !== fingerprint) throw new TaskError('同一启动请求的参数发生变化。');
    if (previousOp && (task.dispatch?.id !== previousOp.dispatchId || task.dispatch.owner || task.dispatch.settledAt)) return null;
    if (task.cancelAt || CLOSED.has(task.status)) throw new TaskError('该任务已结束或取消。');
    requireFrozenIndependentPlan(task);
    if (previousOp) {
      if (Date.now() - task.dispatch.reservedAt < LAUNCH_WINDOW_MS) return null;
      await checkLaunch(task.cwd);
      task.dispatch.keyHash = digest(newKey);
      task.dispatch.reservedAt = Date.now();
      return task;
    }
    if (task.dispatch && !task.dispatch.settledAt &&
        (task.dispatch.owner || Date.now() - task.dispatch.reservedAt < LAUNCH_WINDOW_MS)) {
      throw new TaskError('已有一次执行在启动或运行。');
    }
    const blockers = taskBlockers(task);
    if (blockers.decisions.length || blockers.questions.length || blockers.denied || blockers.expiredQuestion) {
      throw new TaskError('仍有未通过的决策或待回复问题。');
    }
    if (task.attempt >= MAX_ATTEMPTS) throw new TaskError('已达到本任务执行尝试上限。');
    if (!resume && (task.status !== 'queued' || task.attempt)) throw new TaskError('此任务需要显式恢复。');
    if (resume && !['waiting_retry', 'waiting_decision', 'waiting_input', 'rejected', 'recovering'].includes(task.status)) {
      throw new TaskError('当前状态不能恢复。');
    }
    if (resume && task.dispatch?.boundary === 'check_effects' && !checked) {
      throw new TaskError('请核查原执行的文件、进程和外部副作用后填写 evidence。');
    }
    if (resume && !task.threadId && task.dispatch?.startedModel && (!checked || !safeBrief)) {
      throw new TaskError('原会话 ID 不可用。核查外部副作用后，提供新的精简任务单以重建会话。');
    }
    if (task.status === 'rejected' && (!safeBrief || task.reworks >= Math.min(MAX_REWORK, task.options.acceptanceV2?.maxRework ?? MAX_REWORK, task.options.executionPolicy?.values?.maxReworks ?? MAX_REWORK))) {
      throw new TaskError('返工需要明确的缺陷单，且不得超过任务冻结的返工上限。');
    }
    await checkLaunch(task.cwd);
    if (task.status === 'rejected') task.reworks++;
    if (task.status !== 'queued' && task.status !== 'recovering') transition(task, 'recovering', '协调者确认恢复');
    if (task.dispatch && !task.dispatch.settledAt) task.dispatch.settledAt = Date.now();
    task.dispatch = {
      id: newId, operationId, keyHash: digest(newKey), reservedAt: Date.now(), brief: safeBrief,
      recoveryEvidence: checked, boundary: 'reserved', owner: null, child: null, startedModel: false,
    };
    task.operations.push({ id: operationId, dispatchId: newId, fingerprint });
    event(task, 'task_reserved', { reason: '已保留一次派发' }, { acknowledged: true });
    return task;
  });
  return { record, key: record.dispatch?.keyHash === digest(newKey) ? newKey : null };
}

export async function claimDispatch(id, dispatchId, key, owner, workerKey) {
  return updateTask(id, (task) => {
    const dispatch = dispatchOwned(task, dispatchId);
    if (task.cancelAt || dispatch.owner || !matchesSecret(key, dispatch.keyHash) ||
        !['queued', 'recovering', 'waiting_retry'].includes(task.status)) throw new TaskError('派发已启动或授权失效。');
    requireFrozenIndependentPlan(task);
    dispatch.owner = owner;
    dispatch.keyHash = null;
    dispatch.workerHash = digest(workerKey);
    dispatch.boundary = 'preflight';
    task.attempt++;
    task.lastError = '';
    transition(task, 'starting', 'Runner 已取得执行权', 'task_dispatch');
    return task;
  });
}

export async function reviewTask(id, key, accepted, evidence, dispatchId) {
  const finding = safeText(evidence, 'evidence', 4_096, { secrets: [key] });
  uuid(dispatchId, 'dispatch_id');
  return updateTask(id, (task) => {
    coordinator(task, key);
    if (task.receipt?.dispatchId !== dispatchId) throw new TaskError('验收必须关联当前回执的执行尝试。');
    if (task.review?.evidence === finding && task.review.accepted === accepted &&
        ['accepted', 'rejected'].includes(task.status)) return null;
    if (task.status !== 'awaiting_review' || !task.receipt || task.cancelAt) throw new TaskError('没有可验收的执行回执。');
    const plan=accepted?requireFrozenIndependentPlan(task):null;
    if(plan){
      const receipt=task.independentAcceptance;
      const verifiedThread=receipt?.observedThreadId ?? receipt?.threadId;
      const pinned=task.acceptancePlanV2Hash;
      const required=plan.checks.filter(c=>c.required!==false);
      const checks=Array.isArray(receipt?.checks)?receipt.checks:[];
      if (!receipt || receipt.version!==2 || receipt.planHash!==pinned || receipt.taskId!==task.id ||
          receipt.dispatchId!==dispatchId || task.dispatch?.id!==dispatchId || !task.threadId || verifiedThread!==task.threadId ||
          (receipt.threadId!=null && receipt.threadId!==task.threadId) ||
          (plan.threadId && plan.threadId!==task.threadId) || receipt.source!=='independent' ||
          typeof receipt.hostId!=='string' || !receipt.hostId.trim() || receipt.accepted!==true || receipt.status!=='PASS' ||
          new Set(checks.map(c=>c?.id)).size!==checks.length ||
          required.some(check=>{const matches=checks.filter(c=>c.id===check.id && c.type===check.type); return matches.length!==1 || matches[0].status!=='PASS';})) {
        throw new TaskError('当前派发缺少与冻结计划、原会话匹配的独立 PASS 证据，不得接受。');
      }
    }
    if (accepted && task.acceptanceEvidence === 'failed') throw new TaskError('回执已有失败项，需先返工。');
    task.review = { accepted, evidence: finding, at: Date.now(), dispatchId: task.dispatch.id };
    transition(task, accepted ? 'accepted' : 'rejected', 'AGY 已记录独立验收', 'review_feedback',
      { accepted, evidence: finding });
    return task;
  });
}

export function safeReceipt(text, secrets) {
  return clipText(redact(text, secrets), 16_384);
}
