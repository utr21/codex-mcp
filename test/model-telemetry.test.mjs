import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addUsage, describeUsage, newTelemetry, observeTelemetry, telemetryView } from '../sidecars/monitor/model-telemetry.mjs';
import { closeSessionWatcher, parseSessionFile, readExecutionTelemetry } from '../sidecars/monitor/session-parser.mjs';
import { taskTelemetry } from '../sidecars/monitor/task-telemetry.mjs';
import { bindThread } from '../scripts/task-store.mjs';

const epoch = Date.parse('2026-10-01T00:00:00Z');
const sid = '01969d35-2a00-7123-abcd-000000000001';
const tokens = (input, cached, output, reasoning = 0) => ({ input_tokens: input,
  cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output });
const event = (type, payload, at = 0) => ({ type, payload, timestamp: new Date(epoch + at).toISOString() });
const msg = (type, payload, at) => event('event_msg', { type, ...payload }, at);
const start = (id, at, window = 100_000) => msg('task_started', { turn_id: id, model_context_window: window }, at);
const usage = (total, last, at, window) => msg('token_count', { info: { total_token_usage: total,
  last_token_usage: last, model_context_window: window } }, at);
function rollup(...records) {
  const state = newTelemetry();
  for (const record of records) observeTelemetry(state, record);
  return telemetryView(state);
}

test('累计量加权，当前轮次差分，重复和乱序用量不会重计', () => {
  const first = tokens(100, 0, 10, 3);
  const later = tokens(1000, 900, 20, 5);
  const last = tokens(900, 900, 10, 2);
  const view = rollup(event('session_meta', {}), start('one', 1), usage(first, first, 2),
    start('two', 3), start('two', 3), usage(later, last, 4), usage(later, last, 5), usage(first, first, 2));
  assert.equal(view.turns, 2);
  assert.equal(view.usage.cachePercent, 90);
  assert.equal(view.usage.uncached_input_tokens, 100);
  assert.equal(view.usage.total_tokens, 1020);
  assert.equal(view.usage.reasoning_output_tokens, 5);
  assert.equal(view.turnUsage.cachePercent, 100);
  assert.equal(view.turnUsage.total_tokens, 910);
  assert.equal(view.lastUsage.cachePercent, 100);
  assert.equal(describeUsage(addUsage(rollup(usage(first, first, 1)).usage, rollup(usage(last, last, 2)).usage)).cachePercent, 90);
});

test('零分母、缺失及越界缓存和推理字段保留区别', () => {
  const check = (sample) => rollup(usage(sample, sample, 1)).usage;
  assert.equal(check(tokens(50, 0, 1)).cachePercent, 0);
  assert.equal(check(tokens(0, 0, 1)).cachePercent, null);
  assert.equal(check(tokens(50, undefined, 1)).uncached_input_tokens, null);
  assert.equal(check(tokens(50, 60, 1, 3)).cached_input_tokens, null);
  assert.equal(check(tokens(50, 60, 1, 3)).reasoning_output_tokens, null);
  assert.equal(check(tokens(50, 60, 1, 3)).total_tokens, 51);
  assert.equal(rollup(start('missing', 1)).status, 'missing');
});

test('当前上下文采用最新快照，压缩双表示与无用量的窗口切换', () => {
  const original = tokens(220000, 200000, 200);
  const sample = tokens(51100, 50000, 100);
  const compact = event('compacted', { compaction_response_id: 'compression-id' }, 10);
  const item = msg('item_completed', { item: { type: 'ContextCompaction', id: 'same-compaction' } }, 12);
  const data = [start('one', 1), usage(original, sample, 2)];
  const expected = (51200 - 12000) / (100000 - 12000) * 100;
  assert.equal(rollup(...data).context.percent, expected);
  assert.equal(rollup(...data, compact).context, null);
  const updated = rollup(...data, compact, usage(original, tokens(19900, 19000, 100), 11), item, item, compact);
  assert.equal(updated.compactions, 1);
  assert.equal(updated.context.used, 20000);
  assert.equal(updated.context.remaining, 80000);
  assert.equal(updated.lastUsage.total_tokens, 51200);
  assert.equal(rollup(...data, compact, item, start('two', 20, 48000)).context, null);
  assert.equal(rollup(...data, start('two', 20, 48000), usage(original, sample, 21)).context.window, 48000);
});

test('累计回退隔断轮次差分，保留可核实的新快照', () => {
  const older = tokens(500, 100, 10);
  const newer = tokens(40, 20, 1);
  const view = rollup(event('session_meta', {}), start('one', 1), usage(older, older, 2), usage(newer, newer, 3));
  assert.equal(view.status, 'partial');
  assert.equal(view.usage.total_tokens, 41);
  assert.equal(view.turnUsage, null);
});

test('轮次原生首 Token 和工具之和，各自拒绝非法边界', () => {
  const tool = (id, from, to) => msg('item_completed', { item: { type: 'CommandExecution', id },
    started_at_ms: epoch + from, completed_at_ms: epoch + to }, to);
  const finish = (id, ttft, elapsed, at) => msg('task_complete', { turn_id: id, time_to_first_token_ms: ttft, duration_ms: elapsed }, at);
  const view = rollup(start('one', 1), tool('a', 2, 10), tool('b', 4, 13), tool('a', 2, 10), tool('bad', 23, 20),
    finish('one', 4, 22, 24), finish('one', 10, 22, 24), start('two', 25), finish('two', 13, 5, 31));
  assert.equal(view.firstTokenMs, 4);
  assert.equal(view.toolsMs, 17);
  assert.equal(view.tools.CommandExecution, 17);
  assert.equal('requestCount' in view, false);
  assert.equal('tokensPerSecond' in view, false);
});

test('尾行预览和重新解析不重复，识别超长压缩记录，两个文件隔离', async (t) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-telemetry-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'one-' + sid + '.jsonl');
  const other = path.join(folder, 'two-01969d35-2a00-7123-abcd-000000000002.jsonl');
  const sample = tokens(100, 50, 3);
  const records = [event('session_meta', { id: sid }), start('one', 1), usage(sample, sample, 2),
    event('compacted', { message: 'x'.repeat(1_200_000) }, 3)];
  await fs.writeFile(file, records.map((row) => JSON.stringify(row)).join('\n') + '\n' +
    JSON.stringify(msg('item_completed', { item: { type: 'ContextCompaction', id: 'comp' } }, 4)));
  assert.equal((await parseSessionFile(file)).meta.telemetry.compactions, 1);
  await fs.appendFile(file, '\n{invalid}\n' + JSON.stringify(start('two', 5)) + '\n');
  const resumed = (await parseSessionFile(file)).meta.telemetry;
  assert.equal(resumed.compactions, 1);
  assert.equal(resumed.turns, 2);
  assert.equal(resumed.usage.total_tokens, 103);
  assert.equal(resumed.corruptLines, 1);
  await fs.copyFile(file, other);
  assert.deepEqual((await parseSessionFile(other)).meta.telemetry, resumed);
  await fs.writeFile(other, JSON.stringify(start('other', 6)) + '\n');
  assert.equal((await parseSessionFile(other)).meta.telemetry.usage, null);
  assert.equal((await parseSessionFile(file)).meta.telemetry.turns, 2);
});

test('任务事件按所属任务和 ID 去重，区分投递和成功唤醒', async () => {
  const row = (id, type, offset, payload = {}, taskId = 'task') => ({
    id, type, taskId, at: epoch + offset, dispatchId: 'dispatch', payload,
  });
  const base = { id: 'task', createdAt: epoch, status: 'cancelled', attempt: 1, reworks: 0,
    events: [row('create', 'task_created', 0), row('dispatch', 'task_dispatch', 1), row('dispatch', 'task_dispatch', 1),
      row('pause', 'quota_paused', 2), row('recover', 'quota_recovered', 13),
      row('foreign', 'task_dispatch', 15, {}, 'other-task'), row('cancel', 'task_cancelled', 21, { to: 'cancelled' })],
    messages: [{ id: 'q', type: 'question', blocking: true, at: epoch + 4, answeredBy: 'a' },
      { id: 'a', type: 'answer', sender: 'agy', at: epoch + 8 }],
    gates: [{ id: 'gate', requiredApprover: 'user', status: 'approved', createdAt: epoch + 1,
      resolvedAt: epoch + 16, resolution: { approver: 'user' } }], completionWake: { status: 'sent' } };
  const result = await taskTelemetry(base, false);
  assert.equal(result.dispatches, 1);
  assert.equal(result.notificationsSent, 1);
  assert.equal(result.wakeStatus, 'sent');
  assert.equal(result.wallMs, 21);
  assert.equal(result.userDecisionMs, 15);
  assert.equal(result.quotaMs, 11);
  assert.equal(result.replyMs, 4);
  assert.equal(result.model, null);
  assert.equal('wakes' in result, false);
  assert.equal((await taskTelemetry({ ...base, completionWake: { status: 'failed' } }, false)).notificationsSent, 0);
});

test('同一会话的任务统计只使用有归属的派发区间，重启后可复算', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-telemetry-scope-'));
  const oldHome = process.env.CODEX_HOME;
  const oldState = process.env.CODEX_MCP_STATE_DIR;
  const taskId = 'a'.repeat(32);
  process.env.CODEX_HOME = base;
  process.env.CODEX_MCP_STATE_DIR = path.join(base, 'tasks');
  t.after(async () => {
    closeSessionWatcher();
    if (oldHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldHome;
    if (oldState === undefined) delete process.env.CODEX_MCP_STATE_DIR;
    else process.env.CODEX_MCP_STATE_DIR = oldState;
    await fs.rm(base, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(base, 'sessions'));
  await bindThread(sid, taskId);
  const first = tokens(100, 0, 1);
  const second = tokens(200, 50, 2);
  const third = tokens(300, 100, 3);
  const increment = tokens(100, 50, 1);
  const end = (id, at) => msg('task_complete', { turn_id: id, duration_ms: 2 }, at);
  const rows = [event('session_meta', { id: sid }), start('before', 1), usage(first, first, 2), end('before', 3),
    start('owned-one', 14), usage(second, increment, 15), end('owned-one', 16),
    start('owned-two', 24), usage(third, increment, 25), end('owned-two', 26),
    start('after', 41), usage(tokens(400, 150, 4), increment, 42), end('after', 43)];
  await fs.writeFile(path.join(base, 'sessions', 'rollout-' + sid + '.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const record = (id, dispatchId, type, at, to) => ({ id, taskId, dispatchId, type, at: epoch + at, payload: { to } });
  const task = { id: taskId, threadId: sid, attempt: 2, reworks: 0, createdAt: epoch + 9, status: 'accepted', messages: [], gates: [],
    events: [record('created', null, 'task_created', 9, 'queued'), record('claim-one', 'one', 'task_dispatch', 10, 'starting'),
      record('run-one', 'one', 'task_state', 12, 'running'), record('receipt-one', 'one', 'receipt_created', 19),
      record('claim-two', 'two', 'task_dispatch', 20, 'starting'), record('run-two', 'two', 'task_state', 22, 'running'),
      record('receipt-two', 'two', 'receipt_created', 29)], review: { at: epoch + 35 } };
  const before = JSON.stringify(task);
  const data = await taskTelemetry(task, true);
  assert.equal(data.model.usage.total_tokens, 202);
  assert.equal(data.model.usage.cachePercent, 50);
  assert.equal(data.model.resumes, 1);
  assert.equal(data.model.executionMs, 4);
  assert.equal(data.model.dispatches[1].usage.total_tokens, 101);
  assert.equal(data.model.partial, false);
  assert.equal((await taskTelemetry({ ...task, id: 'b'.repeat(32) }, true)).model, null);
  assert.deepEqual(await taskTelemetry(task, true), data);
  assert.equal(JSON.stringify(task), before);
});

test('当前对话恢复超时轮次的原生指标，排除同一会话的其他执行', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-execution-metrics-'));
  const oldHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = base;
  t.after(async () => {
    closeSessionWatcher();
    if (oldHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldHome;
    await fs.rm(base, { recursive: true, force: true });
  });
  const sessions = path.join(base, 'sessions');
  await fs.mkdir(sessions);
  const native = path.join(sessions, 'rollout-' + sid + '.jsonl');
  const executionFile = path.join(base, 'execution.jsonl');
  const first = tokens(20_000, 19_000, 1_000);
  const current = tokens(30_000, 21_000, 2_000);
  const cumulative = addUsage(first, current);
  const later = tokens(50_000, 39_000, 3_000);
  const prompt = (text, at) => msg('item_completed', { item: { type: 'UserMessage', content: [text] } }, at);
  const tool = (id, duration, at) => msg('item_completed', {
    item: { id, type: 'CommandExecution', duration_ms: duration },
  }, at);
  const write = (file, rows) => fs.writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const runId = '0'.repeat(32);
  const scoped = [event('session_meta', { id: runId }, 200), prompt('当前任务原文\r\n第二行', 200),
    start(runId, 204), tool('scoped-only', 20, 260)];
  await write(native, [event('session_meta', { id: sid }), start('earlier', 10), prompt('前一轮任务', 11),
    usage(first, first, 20), tool('earlier-tool', 90, 30),
    msg('turn_complete', { turn_id: 'earlier', time_to_first_token_ms: 40 }, 90),
    start('target', 203), prompt('当前任务原文\n第二行', 205),
    event('compacted', { compaction_response_id: 'target-compaction' }, 230),
    usage(cumulative, current, 240), tool('target-tool', 20, 250),
    start('later', 500), prompt('另一对话的续跑', 510), usage(addUsage(cumulative, later), later, 520)]);
  await write(executionFile, [...scoped, msg('turn_aborted', { turn_id: runId }, 300)]);
  const execution = { id: runId, thread_id: sid, status: 'aborted',
    startedAt: epoch + 200, finishedAt: epoch + 300, updatedAt: epoch + 300 };
  const read = () => parseSessionFile(executionFile, { execution });
  const detail = await read();
  assert.equal(detail.totalSteps, 1);
  assert.equal(detail.meta.telemetry.usage.total_tokens, 32_000);
  assert.equal(detail.meta.telemetry.usage.cachePercent, 70);
  assert.equal(detail.meta.telemetry.context.used, 32_000);
  assert.equal(detail.meta.telemetry.compactions, 1);
  assert.equal(detail.meta.telemetry.toolsMs, 20);
  assert.equal(detail.meta.telemetry.firstTokenMs, null);
  assert.notEqual((await parseSessionFile(native)).meta.telemetry.usage.cachePercent, 70);

  await write(executionFile, [...scoped, usage(cumulative, null, 270), msg('turn_complete', { turn_id: runId }, 300)]);
  assert.equal((await read()).meta.telemetry.usage.total_tokens, 32_000);
  assert.equal(await readExecutionTelemetry(sid, {
    startedAt: epoch + 200, turnStartedAt: epoch + 204, end: epoch + 300, prompt: '错误任务',
  }), null);
  assert.equal(await readExecutionTelemetry(sid, {
    startedAt: epoch + 200, turnStartedAt: epoch + 204, end: epoch + 550, prompt: '当前任务原文\n第二行',
  }), null);
  assert.equal(await readExecutionTelemetry(sid, {
    startedAt: epoch + 200, end: epoch + 300, initialOnly: true,
  }), null);
});
