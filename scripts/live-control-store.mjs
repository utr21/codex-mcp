import { randomUUID } from 'node:crypto';
import { redact, safeText, TaskError, updateTask } from './task-store.mjs';
import { THREAD_ID } from './session-activity.mjs';

const actions = ['queue','steer','interrupt'];
const token = /^[A-Za-z0-9_-]{8,96}$/;
const validToken = (v) => typeof v === 'string' && token.test(v);
const validThread = (v) => typeof v === 'string' && THREAD_ID.test(v);
const active = (task, dispatch) => task.dispatch?.id === dispatch && !task.dispatch.settledAt && !task.cancelAt;
const same = (a,b) => a?.dispatchId === b?.dispatchId && a?.threadId === b?.threadId && a?.turnId === b?.turnId;
const statuses = new Set(['received','pending','queued','submitted','delivered','failed','unknown','claimed','interrupted','not_supported']);

export async function bindLiveControl(taskId, dispatchId, info = {}) {
  const {threadId,turnId} = info;
  const requested = Array.isArray(info.actions) ? info.actions : [];
  if (!validThread(threadId) || (turnId != null && !validToken(turnId))) return;
  const binding = {dispatchId,threadId,turnId:turnId || null};
  await updateTask(taskId, task => {
    if (!active(task,dispatchId) || task.threadId !== threadId) return null;
    const nextActions = actions.filter(kind => requested.includes(kind) && (kind === 'queue' || binding.turnId));
    const old = task.v112Control;
    if (same(old,binding) && JSON.stringify(old.actions) === JSON.stringify(nextActions)) return null;
    const owned = old?.dispatchId === dispatchId;
    // 元组改变时，旧轮次的实时请求失效；未确认发送的请求绝不重试。
    const requests = owned ? (old.requests || []).map(row => same(row,binding) || row.kind === 'queue' ? row : {
      ...row, state: row.state === 'dispatching' ? 'unknown' : row.state === 'queued' ? 'failed' : row.state,
    }) : [];
    task.v112Control = {...binding,actions:nextActions,requests,receipts:owned ? old.receipts || [] : []};
    return task;
  });
}

export async function submitLiveControl(taskId, originConversationId, request) {
  const {action:kind, request_id:id, dispatch_id:dispatchId, thread_id:threadId, turn_id} = request;
  const turnId = turn_id ?? null;
  const raw = request.instruction;
  if (!actions.includes(kind) || !validToken(id) || !validToken(dispatchId) ||
      !validThread(threadId) || (turnId !== null && !validToken(turnId)) ||
      (kind === 'interrupt' && raw !== undefined)) {
    throw new TaskError('无效的动态干预请求。');
  }
  const input = {kind,id,dispatchId,threadId,turnId,...(kind !== 'interrupt' && {text:safeText(raw,'补充指令',6000)})};
  const now = Date.now();
  const task = await updateTask(taskId, t => {
    if (t.originConversationId !== originConversationId || !active(t,dispatchId) ||
        !same(t.v112Control,input) || !t.v112Control.actions?.includes(kind)) {
      throw new TaskError('任务归属、轮次或干预能力已变化，请刷新后再试。');
    }
    const requests = t.v112Control.requests || [];
    const prior = requests.find(row => row.id === id);
    if (prior) {
      if (!same(prior,input) || prior.kind !== kind || prior.text !== input.text) throw new TaskError('请求标识已绑定不同的干预内容。');
      return null;
    }
    if (requests.length >= 24) throw new TaskError('本轮干预请求达到上限。');
    t.v112Control.requests = [...requests,{...input,state:'queued',createdAt:now}];
    return t;
  });
  const row = task.v112Control.requests.find(item => item.id === id);
  return {request_id:id,state:row.state};
}

export async function claimLiveControl(taskId,dispatchId,binding) {
  if (!binding) return null;
  const proposed = randomUUID();
  const task = await updateTask(taskId,t => {
    const state = t.v112Control;
    if (!active(t,dispatchId) || !same(state,{dispatchId,...binding})) return null;
    const request = state.requests.find(row => row.kind !== 'queue' && row.state === 'queued' && same(row,state));
    if (!request) return null;
    request.state = 'dispatching';
    request.claim = proposed;
    return t;
  });
  return task.v112Control?.requests.find(row => row.claim === proposed) || null;
}

export async function finishLiveControl(taskId,dispatchId,id,receipt = {}) {
  const now = Date.now();
  await updateTask(taskId,t => {
    const s = t.v112Control;
    if (!s || s.dispatchId !== dispatchId) return null;
    const r = s.requests.find(row => row.id === id);
    if (!r || ['unknown','failed','delivered','interrupted','not_supported'].includes(r.state)) return null;
    const candidate = receipt.state || receipt.status;
    const state = statuses.has(candidate) ? candidate : 'unknown';
    if (r.state === state && s.receipts.some(x => x.request_id === id && x.state === state)) return null;
    r.state = state;
    s.receipts = [...s.receipts,{request_id:id,action:r.kind,state,at:now,
      ...(typeof (receipt.note || receipt.reason) === 'string' && {reason:redact(receipt.note || receipt.reason).slice(0,500)}),
      execution:'unverified'}].slice(-24);
    return t;
  });
}

export async function closeLiveControl(taskId,dispatchId) {
  await updateTask(taskId,t => {
    const s = t.v112Control;
    if (!s || s.dispatchId !== dispatchId) return null;
    s.actions = [];
    s.requests = s.requests.map(row => row.state === 'dispatching' ? {...row,state:'unknown'} :
      row.state === 'queued' && row.kind !== 'queue' ? {...row,state:'failed'} : row);
    return t;
  });
}

export async function claimQueuedLiveControl(taskId,dispatchId,threadId,canResume) {
  if (!THREAD_ID.test(threadId || '')) return null;
  const proposed = randomUUID(), now=Date.now();
  const task = await updateTask(taskId,t => {
    const state = t.v112Control;
    if (!active(t,dispatchId) || t.threadId !== threadId || t.dispatch.boundary !== 'stopped' ||
        state?.dispatchId !== dispatchId || state.threadId !== threadId || !canResume(t)) return null;
    const request = state.requests.find(row => row.kind === 'queue' && row.state === 'queued' && row.threadId === threadId);
    if (!request || state.requests.filter(row=>row.kind === 'queue' && row.claim).length >= 6) return null;
    request.state = 'dispatching';
    request.claim = proposed;
    state.receipts = [...state.receipts,{request_id:request.id,action:'queue',state:'claimed',at:now,execution:'unverified'}].slice(-24);
    return t;
  });
  const request = task.v112Control?.requests.find(row => row.claim === proposed);
  return request ? {id:request.id,threadId:request.threadId,text:request.text} : null;
}
