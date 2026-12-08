import { threadOwner } from '../../scripts/task-store.mjs';
import { addUsage, describeUsage } from './model-telemetry.mjs';
import { readTelemetryTurns } from './session-parser.mjs';

function dated(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function difference(start, end) {
  return dated(start) && dated(end) && end >= start ? end - start : null;
}

function waitingTotal(intervals) {
  const values = intervals.filter((ms) => ms !== null);
  return values.length ? values.reduce((sum, ms) => sum + ms, 0) : null;
}

function unique(records) {
  return [...new Map(records.filter((record) => record.id).map((record) => [record.id, record])).values()];
}

function quotaWait(events) {
  const open = new Map();
  const intervals = [];
  for (const item of events) {
    if (!item.dispatchId) continue;
    if (item.type === 'quota_paused' && !open.has(item.dispatchId)) open.set(item.dispatchId, item.at);
    if (item.type === 'quota_recovered' && open.has(item.dispatchId)) {
      intervals.push(difference(open.get(item.dispatchId), item.at));
      open.delete(item.dispatchId);
    }
  }
  return waitingTotal(intervals);
}

function executionWindows(task, dispatches, events) {
  const boundaries = new Map(events.filter((event) => event.type === 'receipt_created' && dated(event.at))
    .map((event) => [event.dispatchId, event.at]));
  for (const receipt of task.receipts || []) if (dated(receipt.at)) boundaries.set(receipt.dispatchId, receipt.at);
  const starts = new Map();
  for (const event of events) {
    if (event.payload?.to === 'running' && dated(event.at) && !starts.has(event.dispatchId)) {
      starts.set(event.dispatchId, event.at);
    }
  }
  return dispatches.flatMap((event, index) => {
    const start = starts.get(event.dispatchId);
    const end = boundaries.get(event.dispatchId);
    return difference(start, end) !== null ? [{ id: event.dispatchId, start, end, index }] : [];
  });
}

function scopedExecution(windows, sample, reviews, dispatchCount) {
  const matched = windows.map((window) => ({ window, turns: sample.turns.filter((turn) =>
    dated(turn.start) && turn.start >= window.start && turn.start <= window.end &&
    (turn.end == null || turn.end <= window.end) && (turn.usageAt == null || turn.usageAt <= window.end)) }));
  const used = matched.filter(({ turns }) => turns.length);
  const turns = used.flatMap((entry) => entry.turns);
  const resumes = used.filter(({ window }) => window.index > 0 && used.some((prior) => prior.window.index < window.index));
  const reworked = new Set();
  for (const review of reviews.filter((item) => item.payload.accepted === false)) {
    const next = resumes.find(({ window }) => window.start >= review.at);
    if (next) reworked.add(next.window.id);
  }
  return {
    turns: turns.length,
    usage: describeUsage(turns.map((turn) => turn.usage).reduce((sum, usage, index) => index ? addUsage(sum, usage) : usage, null)),
    dispatches: used.map(({ window, turns }) => ({ id: window.id, turns: turns.length,
      usage: describeUsage(turns.map((turn) => turn.usage).reduce((sum, usage, index) => index ? addUsage(sum, usage) : usage, null)) })),
    compactions: turns.reduce((sum, turn) => sum + turn.compactions, 0),
    executionMs: waitingTotal(turns.map((turn) => turn.durationMs)),
    resumes: resumes.length, reworksExecuted: reworked.size,
    partial: sample.partial || used.length !== dispatchCount || turns.some((turn) => turn.durationMs === null || !turn.usage),
  };
}

export async function taskTelemetry(task, withModel) {
  const events = unique(task.events).filter((event) => event.taskId === task.id).sort((a, b) => a.at - b.at);
  const completeHistory = events.some((event) => event.type === 'task_created');
  const dispatches = [...new Map(events.filter((event) => event.type === 'task_dispatch' && event.dispatchId)
    .map((event) => [event.dispatchId, event])).values()];
  const reviews = events.filter((event) => event.type === 'review_feedback' && typeof event.payload?.accepted === 'boolean');
  const messages = unique(task.messages);
  const responses = new Map(messages.filter((message) => message.type === 'answer' && message.sender === 'agy')
    .map((message) => [message.id, message]));
  const replyMs = waitingTotal(messages.filter((message) => message.type === 'question' && message.blocking)
    .map((question) => difference(question.at, responses.get(question.answeredBy)?.at)));
  const gates = unique(task.gates);
  const userDecisionMs = waitingTotal(gates.filter((gate) => gate.requiredApprover === 'user' &&
    ['approved', 'rejected'].includes(gate.status) && gate.resolution?.approver === 'user')
    .map((gate) => difference(gate.createdAt, gate.resolvedAt)));
  const closed = task.status === 'accepted' ? task.review?.at : ['cancelled', 'failed'].includes(task.status)
    ? events.findLast((event) => event.payload?.to === task.status)?.at : null;
  const model = withModel && task.threadId && await threadOwner(task.threadId) === task.id
    ? await readTelemetryTurns(task.threadId).catch(() => null) : null;
  return { dispatches: dispatches.length, attempts: task.attempt, requestedDecisions: gates.length,
    reviews: reviews.length, reworkReservations: task.reworks, wallMs: difference(task.createdAt, closed),
    userDecisionMs, replyMs, quotaMs: quotaWait(events), notificationsSent: task.completionWake?.status === 'sent' ? 1 : 0,
    wakeStatus: task.completionWake?.status ?? null, partial: !completeHistory || dispatches.length !== task.attempt,
    model: model ? scopedExecution(executionWindows(task, dispatches, events), model, reviews, dispatches.length) : null };
}
