import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Run separately from the simulator suite. This probe makes actual model turns.
const directory = await fs.mkdtemp(path.join(process.env.CODEX_MCP_TEST_OUTPUT || os.tmpdir(), 'codex-mcp-real-'));
const evidencePath = path.join(directory, 'evidence.jsonl');
const server = fileURLToPath(new URL('../scripts/codex-mcp-server.mjs', import.meta.url));
const child = spawn(process.execPath, [server], { windowsHide: true, env: {
  ...process.env, CODEX_MCP_STATE_DIR: path.join(directory, 'state'), TEMP: directory, TMP: directory, TMPDIR: directory,
} });
const closed = once(child, 'close');
let counter = 0;
const pending = new Map();
let diagnostics = '';
child.stderr.setEncoding('utf8').on('data', (chunk) => { diagnostics = (diagnostics + chunk).slice(-2048); });
child.stdin.on('error', () => {});
readline.createInterface({ input: child.stdout }).on('line', (line) => {
  const row = JSON.parse(line);
  pending.get(row.id)?.(row);
});

function rpc(method, params) {
  const id = ++counter;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('探测 MCP 回复超时 ' + method)), 20_000);
    pending.set(id, (row) => {
      clearTimeout(timer);
      pending.delete(id);
      if (row.error || row.result?.isError) reject(Error(row.error?.message || row.result.content[0].text));
      else resolve(row.result);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
const tool = async (name, args) => JSON.parse((await rpc('tools/call', { name, arguments: args })).content[0].text);
async function log(stage, detail) {
  const row = JSON.stringify({ stage, at: new Date().toISOString(), ...detail });
  await fs.appendFile(evidencePath, row + '\n');
  console.log(row);
}

let task;
async function waitFor(status, { stopped = false } = {}) {
  const end = Date.now() + 100_000;
  while (Date.now() < end) {
    const current = await tool('codex_task_status', task);
    if (current.status === status && (!stopped || current.checkpoint === 'stopped')) return current;
    if (['failed', 'cancelled', 'unknown', 'quota_paused', 'waiting_retry', 'awaiting_review'].includes(current.status)) {
      throw Error('非预期任务状态 ' + JSON.stringify({
        status: current.status, last_error: current.last_error, task_id: current.task_id, dispatch_id: current.dispatch_id,
        receipt: current.receipt?.text?.slice(-600),
      }));
    }
    await delay(1800);
  }
  throw Error('等待任务状态超时 ' + status);
}

function control(operation, extra = {}) {
  return tool('codex_task_control', { ...task, operation, operation_id: randomUUID(), ...extra });
}

try {
  const native = await tool('codex_status', {});
  await log('真实 CLI 与配额', { version: native.version, signed_in: native.loggedIn, quota_status: native.quota.status,
    paused: native.quotaGate.paused, evidence_path: evidencePath });
  assert(native.loggedIn && !native.quotaGate.paused);
  const request_key = randomUUID();
  const questionId = randomUUID();
  const gateId = randomUUID();
  const prompt = [
    '这是一个本地集成探测。禁止读、写项目文件，禁止运行 shell 或访问站点。只调用已配置的 codex_mcp_task_bridge 工具。',
    '第一轮调用 codex_worker_send，message_id 用 ' + questionId +
      '，type=question，body=验收颜色是什么，blocking=true。',
    '从原会话恢复后调用 codex_worker_inbox。读到颜色答案后，调用 codex_worker_gate，gate_id 用 ' + gateId +
      '，decision_type=technical，question=是否采用此颜色，options=["采用"]，blocking=true。',
    '再恢复一次后调用 codex_worker_inbox，收到批准结果时，最终回答中只输出「协同验收-朱砂-采用」。',
  ].join('\n');
  const created = await tool('codex_task_create', {
    cwd: directory, request_key, prompt, sandbox: 'read-only', reasoning_effort: 'low', timeout_sec: 100,
    ...(process.env.CODEX_MCP_REAL_MODEL && { model: process.env.CODEX_MCP_REAL_MODEL }),
  });
  task = { task_id: created.task_id, request_key };
  const dispatched = await control('start');
  await log('派单', { task_id: task.task_id, dispatch_id: dispatched.dispatch_id });
  const waiting = await waitFor('waiting_input', { stopped: true });
  const questions = await tool('codex_task_inbox', task);
  const question = questions.find((item) => item.id === questionId && item.type === 'question');
  assert(question, '未观察到真实 Codex 通过 MCP 发出问题');
  const answer = await tool('codex_task_send', {
    ...task, message_id: randomUUID(), correlation_id: questionId, type: 'answer', body: '验收颜色是朱砂。',
  });
  await log('原会话问题与回复', { task_id: task.task_id, thread_id: waiting.thread_id, dispatch_id: waiting.dispatch_id,
    message_id: questionId, answer_id: answer.id });
  await control('resume');
  const stopping = await waitFor('waiting_decision', { stopped: true });
  assert.equal(stopping.thread_id, waiting.thread_id);
  assert(stopping.gates.some((gate) => gate.id === gateId));
  await tool('codex_task_gate', { ...task, gate_id: gateId, decision: 'approve', option: '采用' });
  await log('原会话决策', { task_id: task.task_id, thread_id: stopping.thread_id, dispatch_id: stopping.dispatch_id, gate_id: gateId });
  await control('resume');
  const done = await waitFor('awaiting_review');
  assert.equal(done.thread_id, waiting.thread_id);
  assert.match(done.receipt.text, /协同验收-朱砂-采用/);
  const inbox = await tool('codex_task_inbox', { ...task, channel: 'events' });
  const event = inbox.find((entry) => entry.type === 'task_completed');
  assert(event && event.dispatchId === done.dispatch_id);
  const final = await control('accept', { dispatch_id: done.dispatch_id, evidence: '测试客户端独立核对原会话 ID、固定回执与实际完成事件。' });
  assert.equal(final.status, 'accepted');
  await log('真实 Codex 与测试协调端完成', { task_id: task.task_id, thread_id: done.thread_id, dispatch_id: done.dispatch_id,
    event_id: event.id, exit_code: done.receipt.cliExitCode, terminal: final.status });
} catch (error) {
  await log('探测未通过', { error: error.message, diagnostics });
  if (task) await control('cancel').catch(() => {});
  process.exitCode = 1;
} finally {
  child.stdin.end();
  await closed;
}
