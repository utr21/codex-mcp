import { coordinator, dispatchOwned, event, transition, uuid } from './task-lifecycle.mjs';
import { digest, matchesSecret, readTask, safeText, TaskError, updateTask } from './task-store.mjs';

const MAX_MESSAGES = 128;
const MAX_WORKER_PROGRESS = 24;
const DEFAULT_LIFETIME = 604_800;
const WORKER_TYPES = new Set(['question', 'task_progress', 'warning']);
const COORDINATOR_TYPES = new Set(['answer', 'review_feedback']);

export function authorize(task, actor) {
  if (actor.role === 'agy') {
    coordinator(task, actor.key);
    return;
  }
  if (actor.role !== 'codex') throw new TaskError('无消息访问权限。');
  const dispatch = dispatchOwned(task, actor.dispatchId);
  if (task.cancelAt || !matchesSecret(actor.key, dispatch.workerHash)) throw new TaskError('执行尝试授权已失效。');
}

export async function appendMessage(id, actor, args) {
  const messageId = uuid(args.message_id, 'message_id');
  const type = args.type;
  const permitted = actor.role === 'codex' ? WORKER_TYPES : COORDINATOR_TYPES;
  if (!permitted.has(type)) throw new TaskError('发送方无权提交该消息类型。');
  const body = safeText(args.body, 'body', 4_096, { secrets: [actor.key] });
  const lifetime = args.expires_in_sec ?? DEFAULT_LIFETIME;
  if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > DEFAULT_LIFETIME) {
    throw new TaskError('消息有效期须为 1 至 604800 秒。');
  }
  const correlation = args.correlation_id === undefined ? null : uuid(args.correlation_id, 'correlation_id');
  if ((type === 'answer') !== !!correlation) throw new TaskError('答复必须关联原问题。');
  const blocking = type === 'question' && args.blocking !== false;
  const signature = digest(JSON.stringify([actor.role, type, body, correlation, blocking, lifetime]));
  const record = await updateTask(id, (task) => {
    authorize(task, actor);
    const old = task.messages.find((item) => item.id === messageId);
    if (old) {
      if (old.signature !== signature) throw new TaskError('相同消息 ID 的提交内容不一致。');
      return null;
    }
    if (task.cancelAt || ['accepted', 'failed', 'cancelled'].includes(task.status)) throw new TaskError('任务已关闭。');
    if (actor.role === 'codex' && (task.status !== 'running' || task.dispatch.pause)) {
      throw new TaskError('执行已到达暂停边界。');
    }
    if (task.messages.length >= MAX_MESSAGES) throw new TaskError('任务消息已达到 128 条上限。');
    if (type === 'task_progress' && task.messages.filter((m) => m.type === type).length >= MAX_WORKER_PROGRESS) {
      throw new TaskError('重要进度消息已到上限，普通步骤请保留在 Codex Live。');
    }
    const now = Date.now();
    if (type === 'answer') {
      const question = task.messages.find((item) => item.id === correlation && item.type === 'question' && item.sender === 'codex');
      if (!question || question.answeredBy || question.expiresAt <= now) throw new TaskError('问题不存在、已回复或已过期。');
      question.answeredBy = messageId;
    }
    const message = {
      id: messageId, taskId: id, dispatchId: task.dispatch?.id || null,
      sender: actor.role, recipient: actor.role === 'codex' ? 'agy' : 'codex', type, at: now,
      payload: { body }, correlationId: correlation, blocking, signature,
      expiresAt: now + lifetime * 1000, deliveryStatus: 'pending',
    };
    task.messages.push(message);
    if (blocking) {
      task.dispatch.pause = { kind: 'question', id: messageId };
      task.dispatch.boundary = 'draining';
      transition(task, 'waiting_input', '问题已入队，正在等本轮停止', type, { correlationId: messageId });
    } else if (actor.role === 'codex') event(task, type, { correlationId: messageId });
    return task;
  });
  return present(record.messages.find((item) => item.id === messageId));
}

export function present({ signature, ...item }) {
  return item.deliveryStatus === 'pending' && item.expiresAt <= Date.now()
    ? { ...item, deliveryStatus: 'expired' } : item;
}

export async function feed(id, actor, { channel = 'messages', includeHandled = false, limit = 20 } = {}) {
  const task = await readTask(id);
  authorize(task, actor);
  if (!['messages', 'events'].includes(channel) || channel === 'events' && actor.role !== 'agy') {
    throw new TaskError('此身份无法读取该频道。');
  }
  return task[channel].filter((item) => item.recipient === actor.role).map(present)
    .filter((item) => includeHandled || item.deliveryStatus === 'pending').slice(0, limit);
}

export async function acknowledge(id, actor, channel, ids) {
  if (!['messages', 'events'].includes(channel) || channel === 'events' && actor.role !== 'agy' ||
      !Array.isArray(ids) || ids.length < 1 || ids.length > 50) throw new TaskError('确认请求无效。');
  const wanted = [...new Set(ids.map((entry) => uuid(entry, 'item_id')))];
  await updateTask(id, (task) => {
    authorize(task, actor);
    const records = wanted.map((entry) =>
      task[channel].find((item) => item.recipient === actor.role && item.id === entry));
    if (records.some((item) => !item)) throw new TaskError('当前任务中没有可确认的该消息或事件。');
    const now = Date.now();
    let changed = false;
    for (const record of records) {
      if (record.deliveryStatus !== 'pending') continue;
      record.deliveryStatus = record.expiresAt <= now ? 'expired' : 'acked';
      record.acknowledgedAt = now;
      changed = true;
    }
    return changed ? task : null;
  });
  return { acknowledged: wanted };
}
