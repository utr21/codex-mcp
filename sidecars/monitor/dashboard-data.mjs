import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { checkDirectory } from '../../scripts/session-activity.mjs';
import { taskBlockers, taskSummary } from '../../scripts/task-lifecycle.mjs';
import { readTask, redact, TASK_ID, taskHome } from '../../scripts/task-store.mjs';
import { taskTelemetry } from './task-telemetry.mjs';
import { conversationId } from '../../scripts/conversation-origin.mjs';
import { isInScope } from './conversation-scope.mjs';

const PRIVATE_FIELD = /((?:["']?\b(?:request_key|dispatch_key|worker_token|key_?hash|authorization|api_key|token|(?:[a-z0-9]+_)*csrf_token|(?:[a-z0-9]+_)*ui_token)\b["']?)\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;"}&]+)/gi;
const HOST_ADDRESS = /(?:\b(?:https?:\/\/)?(?:127\.0\.0\.1|localhost):\d{2,5}\b|\bANTIGRAVITY_LS_ADDRESS\s*=\s*[^\s,;"}]+)/gi;
const ACTIVE = new Set(['starting', 'running', 'recovering']);
const NEEDS_INPUT = new Set(['waiting_input', 'waiting_decision', 'quota_paused', 'waiting_retry']);
const FAILED = new Set(['failed', 'rejected', 'unknown']);
const STATUSES = new Set(['queued', ...ACTIVE, ...NEEDS_INPUT, ...FAILED, 'awaiting_review', 'accepted', 'cancelled']);
const TASK_FILE = /^([a-f0-9]{32})(?:[\\/]revision-\d{6}\.json)?$/;
const PAGE_SIZE = 20;
const queue = new Set();
const summaries = new Map();
let scan;
let watcher;
let lastSweep = 0;
let sweepOffset = 0;

export function screenText(value, limit = 16384) {
  return redact(value).replace(PRIVATE_FIELD, '$1[已隐去凭据]').replace(HOST_ADDRESS, '[本机宿主地址]').slice(0, limit);
}

function strings(record, names) {
  return Object.fromEntries(names.filter((name) => typeof record?.[name] === 'string')
    .map((name) => [name, screenText(record[name])]));
}

function taskTitle(task) {
  return screenText(task.options.prompt, 1024).split('\n').find((line) => line.trim())?.trim().slice(0, 120) || '协同任务';
}

function decisionCard(task, gate, now = Date.now()) {
  const expired = gate.status === 'pending' && gate.expiresAt <= now;
  return {
    ...strings(gate, ['id', 'dispatchId', 'type', 'question', 'context', 'evidence', 'impact', 'requiredApprover', 'recommendedOption']),
    status: expired ? 'expired' : gate.status,
    task_id: task.id, task_title: taskTitle(task), createdAt: gate.createdAt,
    origin_conversation_id: conversationId(task.originConversationId),
    expiresAt: gate.expiresAt, resolvedAt: gate.resolvedAt, blocking: !!gate.blocking,
    actionable: gate.status === 'pending' && !expired && gate.requiredApprover === 'user' && !task.cancelAt,
    options: gate.options?.map((option) => screenText(option, 512)) || [],
    resolution: gate.resolution ? strings(gate.resolution, ['status', 'by', 'approver', 'option', 'note']) : null,
  };
}

function summarize(task) {
  const now = Date.now();
  const summary = taskSummary(task, now);
  const { decisions, questions } = taskBlockers(task, now);
  const hasUserDecision = decisions.some((gate) => gate.requiredApprover === 'user') && !task.cancelAt;
  return {
    row: { ...summary, title: taskTitle(task), cwd: screenText(task.cwd), model: screenText(summary.model),
      last_error: summary.last_error ? screenText(summary.last_error) : null,
      needsUser: hasUserDecision || ['quota_paused', 'waiting_retry', 'unknown'].includes(summary.status),
      needsAgy: questions.length > 0 || decisions.some((gate) => gate.requiredApprover === 'agy') ||
        summary.status === 'awaiting_review' },
    gates: task.gates.filter((gate) => gate.status === 'pending')
      .map((gate) => decisionCard(task, gate, now)),
  };
}

async function updateIndex() {
  const root = path.join(taskHome(), 'tasks');
  const now = Date.now();
  if (!lastSweep || now - lastSweep > 6000) {
    lastSweep = now;
    try {
      await checkDirectory(taskHome(), false);
      await checkDirectory(root, false);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return;
      throw error;
    }
    if (!watcher) {
      try {
        watcher = watch(root, { persistent: false, recursive: true }, (_kind, file) => {
          const match = typeof file === 'string' && TASK_FILE.exec(file);
          if (match) queue.add(match[1]);
        });
        watcher.on('error', () => { watcher.close(); watcher = undefined; });
      } catch {
        // The bounded sweep also picks up updates on filesystems without a watcher.
      }
    }
    const entries = (await fs.readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && TASK_ID.test(entry.name)).map((entry) => entry.name);
    const existing = new Set(entries);
    for (const id of summaries.keys()) if (!existing.has(id)) summaries.delete(id);
    for (const id of entries) if (!summaries.has(id)) queue.add(id);
    for (const [id, { row }] of summaries) if (ACTIVE.has(row.status) || row.pending_decisions) queue.add(id);
    // Catch dropped directory notifications without repeatedly opening every historical snapshot.
    for (const id of entries.slice(sweepOffset, sweepOffset + 32)) queue.add(id);
    sweepOffset = sweepOffset + 32 >= entries.length ? 0 : sweepOffset + 32;
  }
  const batch = [...queue].slice(0, 48);
  for (const id of batch) queue.delete(id);
  for (let i = 0; i < batch.length; i += 8) {
    await Promise.all(batch.slice(i, i + 8).map(async (id) => {
      try {
        const record = await readTask(id);
        if (record) summaries.set(id, summarize(record));
        else summaries.delete(id);
      } catch {
        summaries.delete(id);
      }
    }));
  }
}

function priority(row) {
  if (row.needsUser || NEEDS_INPUT.has(row.status)) return 0;
  if (ACTIVE.has(row.status)) return 1;
  if (row.status === 'awaiting_review') return 2;
  return 3;
}

export function invalidateDashboardTask(id) {
  if (TASK_ID.test(id)) queue.add(id);
}

export function dashboardPage(params) {
  const status = params.get('status') || '';
  const q = (params.get('q') || '').trim();
  const page = Number(params.get('page') || 1);
  if ((status && !STATUSES.has(status)) || q.length > 160 || !Number.isInteger(page) || page < 1 || page > 100000) return null;
  return { status, q: q.toLowerCase(), page };
}

export async function readDashboard({ status, q, page }, scope = { value: 'all' }) {
  scan ??= updateIndex().finally(() => { scan = undefined; });
  await scan;
  const indexed = [...summaries.values()];
  const all = indexed.filter(({ row }) => isInScope(row.origin_conversation_id, scope));
  const now = Date.now();
  const otherDecisionCount = scope.value === 'conversation' ? indexed
    .filter(({ row }) => row.origin_conversation_id && row.origin_conversation_id !== scope.origin)
    .reduce((count, item) => count + item.gates.filter((gate) => gate.actionable && gate.expiresAt > now).length, 0) : 0;
  const counts = { running: 0, attention: 0, review: 0, completed: 0, errors: 0 };
  for (const { row } of all) {
    if (ACTIVE.has(row.status)) counts.running++;
    if (row.needsUser || row.needsAgy && row.status !== 'awaiting_review' || NEEDS_INPUT.has(row.status)) counts.attention++;
    if (row.status === 'awaiting_review') counts.review++;
    if (row.status === 'accepted') counts.completed++;
    if (FAILED.has(row.status)) counts.errors++;
  }
  const matches = all.map(({ row }) => row).filter((row) => (!status || row.status === status) &&
    (!q || [row.title, row.task_id, row.thread_id, row.run_id, row.status, row.cwd,
      new Date(row.updated_at).toLocaleDateString('sv-SE')].some((v) => String(v || '').toLowerCase().includes(q))));
  matches.sort((a, b) => priority(a) - priority(b) || b.updated_at - a.updated_at || a.task_id.localeCompare(b.task_id));
  const gates = all.flatMap((item) => item.gates).filter((gate) => gate.actionable && gate.expiresAt > now)
    .sort((a, b) => a.createdAt - b.createdAt);
  return {
    tasks: matches.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), decisions: gates.slice(0, PAGE_SIZE), decisionCount: gates.length,
    total: matches.length, page, pageSize: PAGE_SIZE, counts, indexing: queue.size > 0,
    otherDecisionCount,
    origins: [...new Set(indexed.map(({ row }) => row.origin_conversation_id).filter(Boolean))],
    pendingMessages: all.reduce((sum, { row }) => sum + row.pending_messages, 0),
  };
}

function activityItem(item, activeError, lastDispatchId) {
  const error = ['task_failed', 'task_recovery_failed'].includes(item.type);
  const delivery = item.deliveryStatus === 'pending' && item.expiresAt <= Date.now() ? 'expired' : item.deliveryStatus;
  return {
    ...strings(item, ['id', 'dispatchId', 'sender', 'recipient', 'type', 'correlationId', 'answeredBy']),
    at: item.at, acknowledgedAt: item.acknowledgedAt || null, blocking: !!item.blocking, deliveryStatus: delivery,
    payload: { ...strings(item.payload, ['body', 'reason', 'phase', 'from', 'to', 'approver', 'decision', 'acceptanceEvidence']),
      exitCode: Number.isInteger(item.payload?.exitCode) ? item.payload.exitCode : null },
    error: error ? { code: /\b(?:ENOENT|EACCES|EPERM|CODEX_QUOTA_EXHAUSTED|ETIMEDOUT)\b/.exec(item.payload?.reason || '')?.[0] || null,
      active: !!activeError && item.dispatchId === lastDispatchId } : null,
  };
}

function executionAttempts(task) {
  const attempts = new Map();
  for (const event of task.events) {
    if (!event.dispatchId || !['task_dispatch', 'task_recovery_failed', 'task_failed', 'task_completed', 'receipt_created'].includes(event.type)) continue;
    attempts.set(event.dispatchId, { dispatchId: event.dispatchId, lastAt: event.at, lastEvent: event.type });
  }
  for (const receipt of task.receipts || []) {
    const attempt = attempts.get(receipt.dispatchId) || { dispatchId: receipt.dispatchId, lastAt: receipt.at, lastEvent: 'receipt_created' };
    attempts.set(receipt.dispatchId, { ...attempt, exitCode: receipt.cliExitCode });
  }
  return [...attempts.values()].sort((a, b) => a.lastAt - b.lastAt);
}

export async function dashboardTask(id, withModel = false, scope = { value: 'all' }) {
  const task = await readTask(id);
  if (!task || !isInScope(task.originConversationId, scope)) return null;
  const { row } = summarize(task);
  return {
    ...row, prompt: screenText(task.options.prompt, 32768), effort: screenText(task.options.effort, 40),
    timeLimitSec: task.options.timeoutSec ?? null,
    v112: {
      policy: task.options.executionPolicy || null,
      handoff: task.handoffs?.at(-1) || null,
      acceptance: task.independentAcceptance?.dispatchId === task.dispatch?.id
        ? task.independentAcceptance || null : null,
      control: task.v112Control?.dispatchId && task.v112Control.dispatchId === task.dispatch?.id
        ? {
          backend: task.options.executionPolicy?.values?.backend || 'exec',
          actions: scope.value === 'conversation' && !task.dispatch.settledAt && !task.cancelAt
            ? task.v112Control.actions : [],
          dispatch_id: task.v112Control.dispatchId,
          thread_id: task.v112Control.threadId,
          turn_id: task.v112Control.turnId,
          receipts: (task.v112Control.receipts || []).slice(-24),
          requests: (task.v112Control.requests || []).slice(-24).map(({id,kind,state,createdAt}) => ({
            request_id:id, action:kind, state, at:createdAt, execution:'unverified',
          })),
        }
        : { backend: task.options.executionPolicy?.values?.backend || 'exec', actions: [], receipts: [] },
    },
    telemetry: await taskTelemetry(task, withModel),
    attempts: executionAttempts(task),
    gates: task.gates.map((gate) => decisionCard(task, gate)),
    events: task.events.map((item) => activityItem(item, row.last_error, row.dispatch_id)),
    messages: task.messages.map((item) => activityItem(item, row.last_error, row.dispatch_id)),
    receipts: (task.receipts?.length ? task.receipts : task.receipt ? [task.receipt] : []).map((receipt) => ({
      ...strings(receipt, ['dispatchId', 'text', 'executionId']), at: receipt.at, cliExitCode: receipt.cliExitCode, turnCompleted: receipt.turnCompleted,
    })),
    review: task.review ? {
      ...strings(task.review, ['dispatchId', 'evidence']), at: task.review.at, accepted: task.review.accepted,
    } : null,
    acceptance: task.options.acceptance ? {
      commands: (task.options.acceptance.commands || []).map((line) => screenText(line)),
      artifacts: (task.options.acceptance.artifacts || []).map((file) => screenText(file)),
    } : null,
  };
}
