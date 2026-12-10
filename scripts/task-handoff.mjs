import { createHash } from 'node:crypto';
import { TASK_ID, redact } from './task-store.mjs';
import { THREAD_ID } from './session-activity.mjs';

// Handoffs are data, not authority. They are persisted by the existing task-store CAS,
// never as an independently addressable file. Readers still require caller authorization.
export const HANDOFF_SCHEMA_VERSION = 1;
const MAX_HISTORY = 4, MAX_LIST = 8, MAX_LINE = 220;
const statuses = new Set(['queued','starting','running','quota_paused','waiting_decision','waiting_input','unknown','recovering','waiting_retry','awaiting_review','accepted','rejected','failed','cancelled','pause_requested','paused','cancel_requested']);
const reasons = new Set(['snapshot','created','checkpoint','phase_change','quota','pause','decision','failure','review','completed','cancelled','recovery','rework']);
const noteKeys = ['constraints','completed','remaining','decisions','changedFiles','testResults','artifacts','acceptanceEvidence','knownIssues','blockers','nextActions'];
const fromTask = (x) => typeof x === 'string' && THREAD_ID.test(x) ? x.toLowerCase() : null;
const nonnegative = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const isRecord = x => !!x && typeof x === 'object' && !Array.isArray(x);

function line(value, max = MAX_LINE) {
  if (typeof value !== 'string') return '';
  // Reject oversized free-form input instead of scanning unbounded logs.
  if (value.length > 131072) return '[内容过长，未导出]';
  // Redact first so truncation cannot leak part of a token.
  return redact(value)
    .replace(/(?:request[_ -]?key|worker[_ -]?key|dispatch[_ -]?key|password|passwd|private[_ -]?token)\s*["']?\s*[:=]\s*["']?[^\s,;"'\]}]+/gi, '[已隐去凭据]')
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/gu,' ')
    .trim().slice(0,max);
}
const lines = x => Array.isArray(x) ? x.slice(0,MAX_LIST).map(v=>line(v)).filter(Boolean) : [];
const closed = s => ['accepted','failed','cancelled'].includes(s);
const blocked = s => ['unknown','rejected','waiting_retry','waiting_decision','waiting_input','quota_paused','paused','pause_requested','cancel_requested','failed'].includes(s);
function ids(task) {
  if(!isRecord(task) || typeof task.id !== 'string' || !TASK_ID.test(task.id)) throw new TypeError('无效交接任务标识');
  const originConversationId = fromTask(task.originConversationId), threadId=fromTask(task.threadId);
  if ((task.originConversationId && !originConversationId) || (task.threadId && !threadId)) throw new TypeError('无效交接会话归属');
  return {taskId:task.id, runId:fromTask(task.runId), originConversationId, threadId};
}
function currentReceipt(task, origin) {
  const d=fromTask(task.dispatch?.id), r=task.receipt;
  if(!d || !isRecord(r) || fromTask(r.dispatchId)!==d || (r.originConversationId && !fromTask(r.originConversationId)) || fromTask(r.originConversationId)!==origin) return null;
  return {dispatchId:d, at:nonnegative(r.at), cliExitCode:Number.isInteger(r.cliExitCode)?r.cliExitCode:null,
    turnCompleted:typeof r.turnCompleted==='boolean'?r.turnCompleted:null};
}

/** Build only from the authorized task record. notes are ALWAYS unverified reports.
 * Deliberately omits full logs, API keys, gate reply tokens and operation/dispatch keys.
 * In-process capabilities, shell commands and permission upgrades are never serialized.
 */
export function buildTaskHandoff(task, {reason='snapshot', notes={}}={}) {
  if(!reasons.has(reason) || !isRecord(notes)) throw new TypeError('无效的交接触发原因或备注');
  const scope=ids(task), rawStatus=task.status, stage=statuses.has(rawStatus)?rawStatus:'unknown';
  const opts=isRecord(task.options)?task.options:{}, rec=currentReceipt(task,scope.originConversationId);
  const review=task.review;
  const recordedReview=rec && isRecord(review) && fromTask(review.dispatchId)===rec.dispatchId && typeof review.accepted==='boolean'
    ? {dispatchId:rec.dispatchId, accepted:review.accepted, at:nonnegative(review.at)}:null;
  const reported=Object.fromEntries(noteKeys.map(k=>[k,lines(notes[k])]));
  const decisions=(Array.isArray(task.gates)?task.gates:[]).slice(-MAX_LIST).map(g=> ({
    id:fromTask(g?.id), status:['pending','approved','rejected','expired','cancelled'].includes(g?.status)?g.status:'unknown',
    blocking:typeof g?.blocking==='boolean'?g.blocking:null
  }));
  const receiptState=rec && ['unverified','failed','passed','not_requested','not_required'].includes(task.acceptanceEvidence) ? task.acceptanceEvidence : null;
  const source=opts.executionPolicy?.values || opts;
  const constraints={sandbox:['read-only','workspace-write','danger-full-access'].includes(source.sandbox)?source.sandbox:null,
    backend:['exec','app-server'].includes(source.backend)?source.backend:null,
    executionChannel:['mcp','runner','task'].includes(opts.executionPolicy?.entry)?opts.executionPolicy.entry:null};
  const pending=[];
  if(!rec) pending.push('未获得本次执行的匹配回执');
  if(!recordedReview) pending.push('未记录与当前回执匹配的协调者验收');
  if(rec?.cliExitCode===0) pending.push('CLI 正常退出不能单独证明产物或验收条件通过');
  if(blocked(stage)) pending.push('按原任务记录核查阻塞；不自动恢复、换模型或重派');
  if(!scope.threadId && !closed(stage)) pending.push('缺少原 Codex 会话标识；不得据此创建替代任务');
  return {
    schemaVersion:HANDOFF_SCHEMA_VERSION,...scope, trigger:reason, stage,
    objective:line(opts.prompt,1800), constraints,
    // Verified only as observations. A recorded review is NOT a replacement for
    // an independently executed check. No PASS is minted here.
    observed:{attempt:nonnegative(task.attempt),reworks:nonnegative(task.reworks),
      currentReceipt:rec,receiptAcceptanceState:receiptState,recordedReview,decisions,
      cancellationRequested:!!task.cancelAt},
    reported, pending, lastReportedError:line(task.lastError,400)||null
  };
}

/** Call inside the authenticated existing updateTask(...) transaction. No I/O here.
 * Equal content, not timestamps, determines deduplication. The four newest distinct
 * consecutive checkpoints are retained; the task store atomically persists them.
 */
export function recordTaskHandoff(task, options={}) {
  if(task?.options?.executionPolicy?.values?.handoff===false) return null;
  const payload=buildTaskHandoff(task,options), digest=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const history=Array.isArray(task.handoffs)?task.handoffs.filter(h=>h?.schemaVersion===HANDOFF_SCHEMA_VERSION && h.taskId===task.id && h.originConversationId===payload.originConversationId):[];
  if(history.at(-1)?.digest===digest) return history.at(-1);
  const item={...payload,digest,recordedAt:Date.now(),sourceRevision:nonnegative(task.revision)};
  task.handoffs=[...history.slice(1-MAX_HISTORY),item];
  return item;
}

/** Scope binding checks supplement (never replace) coordinator authorization. Legacy
 * originless tasks can only be read with an explicitly null origin + matching task.
 */
export function readTaskHandoff(task, scope) {
  const expected=ids(task);
  if(!isRecord(scope) || scope.taskId!==expected.taskId || !Object.hasOwn(scope,'originConversationId') ||
     (scope.originConversationId!==null && !fromTask(scope.originConversationId)) ||
     fromTask(scope.originConversationId)!==expected.originConversationId ||
     (Object.hasOwn(scope,'threadId') && ((scope.threadId!==null && !fromTask(scope.threadId)) || fromTask(scope.threadId)!==expected.threadId)))
     throw new Error('交接记录不可访问：任务或会话归属不匹配');
  if(task?.options?.executionPolicy?.values?.handoff===false) return null;
  const item=Array.isArray(task.handoffs)?task.handoffs.at(-1):null;
  if(!item) return null;
  if(item.schemaVersion!==HANDOFF_SCHEMA_VERSION || item.taskId!==expected.taskId || item.originConversationId!==expected.originConversationId ||
     (item.threadId && item.threadId!==expected.threadId)) throw new Error('交接记录与原任务不匹配');
  return structuredClone(item);
}
export function summarizeHandoff(h) {
  if(!h || h.schemaVersion!==HANDOFF_SCHEMA_VERSION) return '';
  const shown=s=>line(s,1800)||'未记录';
  const obs=h.observed||{}, r=obs.currentReceipt, rev=obs.recordedReview;
  const labels={constraints:'约束',completed:'已做',remaining:'待做',decisions:'决策',changedFiles:'修改文件',testResults:'测试',artifacts:'产物',acceptanceEvidence:'验收资料',knownIssues:'问题',blockers:'阻塞',nextActions:'下一步'};
  const notes=noteKeys.flatMap(k=>lines(h.reported?.[k]).map(v=>'  '+labels[k]+'：'+v));
  return ['任务 '+shown(h.taskId)+'；阶段 '+shown(h.stage)+'；原会话 '+shown(h.threadId),
    '原始目标：'+shown(h.objective),
    '已观测：'+(r?'匹配回执，CLI 退出码 '+(r.cliExitCode??'未知')+'，轮次完成标志 '+String(r.turnCompleted??'未知'):'无匹配回执'),
    '协调者验收记录：'+(rev?(rev.accepted?'接受':'拒绝'):'无')+'（不替代独立复测）',
    '模型或调用者报告（未经独立核实）：',...notes,
    ...(h.lastReportedError?['  最近错误：'+shown(h.lastReportedError)]:[]),
    '待核查：',...lines(h.pending).map(v=>'  '+v)].join('\n');
}
