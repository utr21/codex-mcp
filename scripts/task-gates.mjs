import { randomUUID } from 'node:crypto';
import { coordinator, event, transition, uuid } from './task-lifecycle.mjs';
import { authorize } from './task-messages.mjs';
import { digest, readTask, safeText, TaskError, updateTask } from './task-store.mjs';

export const DECISION_TYPES = ['technical', 'verification', 'scope', 'destructive', 'permissions',
  'resources', 'sensitive_data', 'release', 'other'];
const AGY_DECISIONS = new Set(['technical', 'verification']);

function publicGate({ signature, ...gate }) {
  return gate;
}

export async function requestDecision(id, actor, args) {
  if (actor.role !== 'codex') throw new TaskError('只有当前执行尝试可发起决策。');
  const gateId = uuid(args.gate_id, 'gate_id');
  const kind = args.decision_type;
  if (!DECISION_TYPES.includes(kind)) throw new TaskError('无效决策类型。');
  const approver = AGY_DECISIONS.has(kind) ? 'agy' : 'user';
  const secret = { optional: true, secrets: [actor.key] };
  const question = safeText(args.question, 'question', 2_048, { secrets: [actor.key] });
  const context = safeText(args.context, 'context', 4_096, secret);
  const evidence = safeText(args.evidence, 'evidence', 2_048, secret);
  const impact = safeText(args.impact, 'impact', 2_048, secret);
  const recommended = safeText(args.recommended_option, 'recommended_option', 512, secret);
  const options = args.options ?? [];
  if (!Array.isArray(options) || options.length > 6) throw new TaskError('决策选项最多六项。');
  const choices = options.map((choice) => safeText(choice, 'option', 512, { secrets: [actor.key] }));
  if (new Set(choices).size !== choices.length || recommended && !choices.includes(recommended)) {
    throw new TaskError('建议选项必须在去重后的选项中。');
  }
  const expiresIn = args.expires_in_sec ?? 86_400;
  if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 604_800) throw new TaskError('决策有效期无效。');
  const blocking = approver === 'user' || args.blocking !== false;
  const signature = digest(JSON.stringify([kind, question, context, choices, recommended, evidence, impact, blocking, expiresIn]));
  const current = await updateTask(id, (task) => {
    authorize(task, actor);
    const previous = task.gates.find((entry) => entry.id === gateId);
    if (previous) {
      if (previous.signature !== signature || previous.dispatchId !== actor.dispatchId) {
        throw new TaskError('相同决策 ID 的提交来源或内容发生变化。');
      }
      return null;
    }
    if (task.status !== 'running' || task.dispatch.pause) throw new TaskError('执行已到达暂停边界。');
    if (task.gates.length >= 16) throw new TaskError('该任务的决策记录已达上限。');
    const now = Date.now();
    task.gates.push({
      id: gateId, taskId: id, dispatchId: actor.dispatchId, type: kind, question, context,
      options: choices, recommendedOption: recommended, evidence, impact, requiredApprover: approver,
      blocking, status: 'pending', createdAt: now, expiresAt: now + expiresIn * 1000,
      resolvedAt: null, resolution: null, signature,
    });
    if (blocking) {
      task.dispatch.pause = { kind: 'decision', id: gateId };
      task.dispatch.boundary = 'draining';
      transition(task, 'waiting_decision', '阻塞决策已建立，正在等本轮停止',
        'decision_request', { correlationId: gateId, approver });
    } else event(task, 'decision_request', { correlationId: gateId, approver });
    return task;
  });
  return publicGate(current.gates.find((gate) => gate.id === gateId));
}

function gateAccess(task, actor) {
  if (actor.role === 'agy') coordinator(task, actor.key);
  else if (actor.role !== 'user' || !task) throw new TaskError('无权处理该决策。');
}

function expireGates(task, now) {
  let changed = false;
  for (const gate of task.gates) {
    if (gate.status !== 'pending' || gate.expiresAt > now) continue;
    gate.status = 'expired';
    gate.resolvedAt = now;
    changed = true;
    event(task, 'decision_response', { correlationId: gate.id, decision: 'expired' });
    if (gate.blocking && task.status === 'waiting_decision' && task.dispatch?.settledAt) {
      task.lastError = '阻塞决策已过期，任务没有继续。';
      transition(task, 'failed', task.lastError, 'task_failed');
    }
  }
  return changed;
}

export async function taskGates(id, actor) {
  let task = await readTask(id);
  gateAccess(task, actor);
  if (task.gates.some((gate) => gate.status === 'pending' && gate.expiresAt <= Date.now())) {
    task = await updateTask(id, (current) => {
      gateAccess(current, actor);
      return expireGates(current, Date.now()) ? current : null;
    });
  }
  return task.gates.map(publicGate);
}

export async function resolveDecision(id, actor, args) {
  const gateId = uuid(args.gate_id, 'gate_id');
  if (!['approve', 'reject'].includes(args.decision)) throw new TaskError('无效决策结果。');
  const approved = args.decision === 'approve';
  const status = approved ? 'approved' : 'rejected';
  const option = safeText(args.option, 'option', 512, { optional: true, secrets: [actor.key] });
  const note = safeText(args.note, 'note', 2048, { optional: true, secrets: [actor.key] });
  await taskGates(id, actor);
  const record = await updateTask(id, (task) => {
    gateAccess(task, actor);
    const gate = task.gates.find((item) => item.id === gateId);
    if (!gate || task.cancelAt || ['accepted', 'cancelled'].includes(task.status)) throw new TaskError('决策已失效。');
    if (gate.requiredApprover === 'user' && actor.role !== 'user') throw new TaskError('此决策需要用户在侧栏确认。');
    if (approved && (gate.options.length ? !gate.options.includes(option) : !!option)) {
      throw new TaskError('请从该决策的原选项中选择一项。');
    }
    const outcome = { decision: status, option, note, approver: actor.role };
    if (gate.status === status && JSON.stringify(gate.resolution) === JSON.stringify(outcome)) return null;
    if (gate.status !== 'pending' || gate.expiresAt <= Date.now() || task.status === 'failed') {
      throw new TaskError('决策已处理或过期。');
    }
    if (task.messages.length >= 128) throw new TaskError('任务消息已达到上限。');
    const now = Date.now();
    gate.status = status;
    gate.resolvedAt = now;
    gate.resolution = outcome;
    task.messages.push({
      id: randomUUID(), taskId: id, dispatchId: gate.dispatchId, sender: actor.role,
      recipient: 'codex', type: 'decision_response', at: now, payload: outcome,
      correlationId: gateId, expiresAt: now + 604_800_000, deliveryStatus: 'pending', blocking: false,
    });
    event(task, 'decision_response', { correlationId: gateId, decision: status, approver: actor.role });
    if (!approved && gate.blocking && task.status === 'waiting_decision' && task.dispatch?.settledAt) {
      task.lastError = '阻塞决策已拒绝，任务没有继续。';
      transition(task, 'failed', task.lastError, 'task_failed');
    }
    return task;
  });
  return publicGate(record.gates.find((gate) => gate.id === gateId));
}
