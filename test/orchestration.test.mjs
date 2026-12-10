import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { observeProcess, processIdentity } from '../scripts/process-identity.mjs';
import { taskSummary } from '../scripts/task-lifecycle.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const logs = await fs.mkdtemp(path.join(process.env.CODEX_MCP_TEST_OUTPUT || os.tmpdir(), 'codex-mcp-test-'));
const source = path.join(root, 'test', 'fixtures', 'mock-codex.mjs');
const server = path.join(root, 'scripts', 'codex-mcp-server.mjs');
const binary = path.join(logs, process.platform === 'win32' ? 'codex.exe' : 'codex');
const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');

if (process.platform === 'win32') {
  const csc = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  await exec(csc, ['/nologo', '/target:exe', '/out:' + binary, path.join(root, 'test', 'fixtures', 'CodexLauncher.cs')]);
} else {
  const quote = (x) => "'" + x.replaceAll("'", "'\"'\"'") + "'";
  await fs.writeFile(binary, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(source) + ' "$@"\n', { mode: 0o700 });
}
console.log('测试记录目录 ' + logs);

async function poll(read, ready, wait = 18_000) {
  const end = Date.now() + wait;
  let last;
  while (Date.now() < end) {
    last = await read();
    if (ready(last)) return last;
    await delay(180);
  }
  assert.fail('等待状态超时 ' + JSON.stringify(last));
}

function checked(result) {
  assert.equal(result.isError, undefined, result.content[0].text);
  return JSON.parse(result.content[0].text);
}

function makeClient(t, env, program = server, extra = []) {
  const child = spawn(process.execPath, [program, ...extra], { env, windowsHide: true });
  const closed = once(child, 'close');
  const pending = new Map();
  let id = 0;
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', (data) => { diagnostics = (diagnostics + data).slice(-4096); });
  child.stdin.on('error', () => {});
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
  });
  const finish = async () => {
    child.stdin.end();
    if (child.exitCode !== null) return closed;
    const kill = setTimeout(() => child.kill(), 2000);
    try { return await closed; } finally { clearTimeout(kill); }
  };
  t.after(finish);
  const request = (method, params) => new Promise((resolve, reject) => {
    const current = ++id;
    const timer = setTimeout(() => reject(Error('MCP 超时 ' + method + ' ' + diagnostics)), 12_000);
    pending.set(current, (value) => { clearTimeout(timer); pending.delete(current); resolve(value); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: current, method, params }) + '\n');
  });
  const raw = async (name, args) => {
    const result = await request('tools/call', { name, arguments: args });
    assert.equal(result.error, undefined, JSON.stringify(result));
    return result.result;
  };
  return { request, raw, tool: async (name, args) => checked(await raw(name, args)), finish };
}

async function makeCase(t, used = 10) {
  const dir = await fs.mkdtemp(path.join(logs, '独立 项目-'));
  const state = path.join(dir, 'state');
  const home = path.join(dir, 'home');
  const temp = path.join(dir, 'tmp');
  const cwd = path.join(dir, 'worktree');
  const quota = path.join(dir, 'quota.txt');
  const trace = path.join(dir, 'trace.jsonl');
  await Promise.all([fs.mkdir(state), fs.mkdir(home), fs.mkdir(temp), fs.mkdir(cwd)]);
  await fs.writeFile(quota, String(used));
  const env = { ...process.env, CODEX_CLI_PATH: binary, CODEX_HOME: home, CODEX_MCP_STATE_DIR: state,
    TEMP: temp, TMP: temp, TMPDIR: temp, TEST_CODEX_NODE: process.execPath, TEST_CODEX_SCRIPT: source,
    TEST_CODEX_SERVER: server, TEST_CODEX_TRACE: trace, TEST_CODEX_QUOTA: quota };
  const client = makeClient(t, env);
  await client.request('initialize', { protocolVersion: '2025-11-25' });
  const stateDir = (id) => path.join(state, 'tasks', id);
  async function rawState(id) {
    const folder = stateDir(id);
    const latest = (await fs.readdir(folder)).filter((n) => /^revision-\d+\.json$/.test(n)).sort().at(-1);
    if (!latest) return null;
    try { return JSON.parse(await fs.readFile(path.join(folder, latest), 'utf8')); }
    catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }
  async function stopRecorded(record, tree) {
    const initial = await observeProcess(record);
    if (initial === 'absent') return;
    if (initial === 'alive') {
      if (tree && process.platform === 'win32') {
        await exec(taskkill, ['/PID', String(record.pid), '/T', '/F'], {
          windowsHide: true, timeout: 5000,
        }).catch(() => {});
      }
      if (await observeProcess(record) === 'alive') {
        try { process.kill(record.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
    }
    await poll(() => observeProcess(record), (health) => health === 'absent', 6000);
  }
  t.after(async () => {
    try {
      const names = await fs.readdir(path.join(state, 'tasks')).catch((error) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      for (const id of names.filter((name) => /^[a-f0-9]{32}$/.test(name))) {
        const recent = await rawState(id);
        if (recent?.dispatch && !recent.dispatch.settledAt) {
          await stopRecorded(recent.dispatch.owner, false);
          await stopRecorded(recent.dispatch.child, true);
        }
      }
    } finally {
      // Detached fixture descendants can outlive the launcher and the task snapshot.
      const fixtures = await traces({ trace }, 'fixture_process');
      for (const { identity } of fixtures.reverse()) await stopRecorded(identity, false);
    }
  });
  async function create(prompt, extra = {}) {
    const request_key = randomUUID();
    const task = await client.tool('codex_task_create', { cwd, request_key, prompt, sandbox: 'read-only', ...extra });
    return { request_key, task_id: task.task_id };
  }
  return { cwd, quota, trace, env, client, create, stateDir, rawState, stopRecorded };
}

async function status(client, task, target) {
  return poll(() => client.tool('codex_task_status', task), (row) => row.status === target);
}

function control(client, task, operation, extra = {}) {
  return client.tool('codex_task_control', { ...task, operation, operation_id: randomUUID(), ...extra });
}

async function traces(c, kind) {
  const text = await fs.readFile(c.trace, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map(JSON.parse).filter((row) => row.kind === kind);
}

async function awaitStopped(c, task) {
  return poll(() => c.rawState(task.task_id), (entry) => entry?.dispatch?.settledAt);
}

function evidence(label, task, extra = {}) {
  console.log(JSON.stringify({ test: label, task_id: task.task_id, dispatch_id: task.dispatch_id,
    thread_id: task.thread_id, status: task.status, exit_code: task.receipt?.cliExitCode, ...extra }));
}

test('并发立项与派发只执行一次，MCP 重启后仍可获取回执和确认事件', async (t) => {
  const c = await makeCase(t);
  const other = makeClient(t, c.env);
  const input = { cwd: c.cwd, request_key: randomUUID(), prompt: 'SLOW', sandbox: 'read-only' };
  const created = await Promise.all([c.client.tool('codex_task_create', input), other.tool('codex_task_create', input)]);
  assert.equal(created[0].task_id, created[1].task_id);
  const task = { task_id: created[0].task_id, request_key: input.request_key };
  await fs.writeFile(path.join(c.stateDir(task.task_id), '.pending-interrupted'), '{"incomplete":');
  const operation_id = randomUUID();
  await Promise.all([c.client, other].map((client) => control(client, task, 'start', { operation_id })));
  await c.client.finish();
  const review = await status(other, task, 'awaiting_review');
  assert.equal(review.attempt, 1);
  assert.equal((await traces(c, 'turn')).length, 1);
  assert.equal(review.receipt.turnCompleted, true);
  const events = await other.tool('codex_task_inbox', { ...task, channel: 'events' });
  const complete = events.find((entry) => entry.type === 'task_completed');
  assert.equal(complete.dispatchId, review.dispatch_id);
  const ack = { ...task, channel: 'events', ack_ids: [complete.id] };
  assert(!(await other.tool('codex_task_inbox', ack)).some((entry) => entry.id === complete.id));
  await other.tool('codex_task_inbox', ack);
  const accepted = await control(other, task, 'accept', { dispatch_id: review.dispatch_id, evidence: '独立核对实际回执。' });
  assert.equal(accepted.status, 'accepted');
  evidence('正常执行与事件确认', review, { event_id: complete.id, independent_review: accepted.status });
});

test('阻塞问题在 MCP 重启后能回复，重复或越权消息不串入任务', async (t) => {
  const c = await makeCase(t);
  const task = await c.create('QUESTION');
  const unrelated = await c.create('未派发的另一任务');
  await control(c.client, task, 'start');
  const paused = await status(c.client, task, 'waiting_input');
  await awaitStopped(c, task);
  await c.client.finish();
  const agy = makeClient(t, c.env);
  const [question] = await agy.tool('codex_task_inbox', task);
  assert.equal(question.type, 'question');
  const answer = { ...task, message_id: randomUUID(), type: 'answer', body: '采用 CSV。', correlation_id: question.id };
  assert.equal((await agy.raw('codex_task_send', { ...answer, ...unrelated })).isError, true);
  assert.equal((await agy.raw('codex_task_inbox', { ...task, request_key: unrelated.request_key })).isError, true);
  assert.equal((await agy.raw('codex_task_send', { ...answer, correlation_id: randomUUID() })).isError, true);
  const sent = await agy.tool('codex_task_send', answer);
  assert.equal((await agy.tool('codex_task_send', answer)).id, sent.id);
  assert.equal((await agy.raw('codex_reply', { cwd: c.cwd, thread_id: paused.thread_id, prompt: '越过协同恢复' })).isError, true);
  await control(agy, task, 'resume');
  const complete = await status(agy, task, 'awaiting_review');
  assert.equal(complete.thread_id, paused.thread_id);
  const seen = (await traces(c, 'read_inbox')).flatMap((entry) => entry.messages);
  assert.equal(seen.find((m) => m.id === sent.id).payload.body, answer.body);
  evidence('双向问题与原会话续跑', complete, { question_id: question.id, message_id: sent.id });
});

test('工作目录消失时拒绝新派发，同一请求可在恢复目录后重试', async (t) => {
  const c = await makeCase(t);
  const task = await c.create('QUESTION');
  const startId = randomUUID();
  async function missingDirectory(operation, operationId) {
    const before = await c.rawState(task.task_id);
    await fs.rmdir(c.cwd);
    const result = await c.client.raw('codex_task_control', { ...task, operation, operation_id: operationId });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /工作目录不存在/);
    assert(result.content[0].text.includes(before.cwd));
    const after = await c.rawState(task.task_id);
    assert.equal(after.revision, before.revision);
    assert.deepEqual(after.operations, before.operations);
    assert.equal(after.dispatch?.id, before.dispatch?.id);
    assert.equal(after.attempt, before.attempt);
  }

  await missingDirectory('start', startId);
  await fs.mkdir(c.cwd);
  await control(c.client, task, 'start', { operation_id: startId });
  const waiting = await status(c.client, task, 'waiting_input');
  await awaitStopped(c, task);
  const [question] = await c.client.tool('codex_task_inbox', task);
  await c.client.tool('codex_task_send', { ...task, message_id: randomUUID(), type: 'answer',
    correlation_id: question.id, body: '采用 CSV。' });
  const resumeId = randomUUID();
  await missingDirectory('resume', resumeId);
  const replay = await control(c.client, task, 'start', { operation_id: startId });
  assert.equal(replay.dispatch_id, waiting.dispatch_id);
  assert.equal((await traces(c, 'turn')).length, 1);
  await fs.mkdir(c.cwd);
  await control(c.client, task, 'resume', { operation_id: resumeId });
  const done = await status(c.client, task, 'awaiting_review');
  assert.equal(done.thread_id, waiting.thread_id);
  assert.equal((await traces(c, 'turn')).length, 2);
  evidence('工作目录缺失预检与原会话续跑', done);
});

test('技术决策等待安全边界，解决后遇到额度耗尽仍等待，刷新后恢复原会话', async (t) => {
  const c = await makeCase(t);
  const ui = await sidecar(t, c.env);
  const task = await c.create('DRAIN_GATE', { timeout_sec: 30 });
  await control(c.client, task, 'start');
  await status(c.client, task, 'waiting_decision');
  assert.equal((await c.client.raw('codex_task_control', { ...task, operation: 'resume', operation_id: randomUUID() })).isError, true);
  await awaitStopped(c, task);
  assert.equal((await traces(c, 'command_closed')).length, 1);
  const before = await c.client.tool('codex_task_status', task);
  const [gate] = await c.client.tool('codex_task_gate', task);
  const choice = { ...task, gate_id: gate.id, decision: 'approve', option: 'A' };
  await fs.writeFile(c.quota, '100');
  assert.equal((await quotaPanel(ui, true)).gate.paused, true);
  assert.equal((await c.client.tool('codex_task_gate', choice)).status, 'approved');
  assert.equal((await c.client.tool('codex_task_gate', choice)).status, 'approved');
  assert.equal((await c.client.raw('codex_task_gate', { ...choice, option: 'B' })).isError, true);
  await control(c.client, task, 'resume');
  const paused = await status(c.client, task, 'quota_paused');
  assert.equal((await traces(c, 'turn')).length, 1);
  await fs.writeFile(c.quota, '11');
  assert.equal((await quotaPanel(ui, true)).gate.paused, false);
  const done = await status(c.client, task, 'awaiting_review');
  assert.equal(done.thread_id, before.thread_id);
  evidence('阻塞决策与额度恢复', done, { gate_id: gate.id, quota_dispatch: paused.dispatch_id });
});

async function sidecar(t, env) {
  const portLease = net.createServer();
  portLease.listen(0, '127.0.0.1');
  await once(portLease, 'listening');
  const { port } = portLease.address();
  portLease.close();
  await once(portLease, 'close');
  const token = 'fixture-' + randomUUID();
  const address = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, [path.join(root, 'sidecars', 'monitor', 'main.mjs')], { windowsHide: true,
    env: { ...env, ANTIGRAVITY_SIDECAR_WEB_PORT: String(port), ANTIGRAVITY_SIDECAR_UI_TOKEN: token } });
  child.stdout.resume();
  child.stderr.resume();
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  await poll(() => fetch(address + '/healthz').then((r) => r.ok).catch(() => false), Boolean);
  return { address, token };
}

async function quotaPanel(ui, refresh = false) {
  const response = await fetch(ui.address + '/api/quota' + (refresh ? '?refresh=1' : ''),
    { headers: { 'x-sidecar-token': ui.token } });
  assert.equal(response.status, 200);
  return response.json();
}

test('对话归属固定，普通 MCP、Runner 与协同任务分别持久化并隔离', async (t) => {
  const c = await makeCase(t);
  const a = randomUUID();
  const b = randomUUID();
  const ui = await sidecar(t, c.env);
  const url = (endpoint, origin) => ui.address + endpoint + (origin
    ? (endpoint.includes('?') ? '&' : '?') + 'scope=conversation&conversation=' + origin : '');
  const auth = { 'x-sidecar-token': ui.token };
  const get = async (endpoint, origin) => {
    const res = await fetch(url(endpoint, origin), { headers: auth });
    assert.equal(res.status, 200, endpoint);
    return res.json();
  };
  const aTask = await c.create('USER_GATE', { origin_conversation_id: a });
  const bTask = await c.create('USER_GATE', { origin_conversation_id: b });
  const legacy = await c.create('旧历史', { wake_conversation_id: a });
  const retry = await c.client.raw('codex_task_create', {
    cwd: c.cwd, request_key: aTask.request_key, prompt: 'USER_GATE', sandbox: 'read-only', origin_conversation_id: b,
  });
  assert.equal(retry.isError, true);
  const request = await c.client.raw('codex_run', { cwd: c.cwd, sandbox: 'read-only', prompt: 'SCOPE_MCP', origin_conversation_id: a });
  assert.equal(request.isError, undefined, request.content[0].text);
  const mcpReceipt = request.content[0].text;
  const sharedThread = /thread_id: ([\da-f-]+)/.exec(mcpReceipt)[1];
  assert.match(mcpReceipt, /execution_id:/);
  await exec(process.execPath, [path.join(root, 'scripts/codex-runner.mjs'), '--mode', 'reply', '--thread-id', sharedThread,
    '--cwd', c.cwd, '--origin-conversation-id', b, '--sandbox', 'read-only', '--prompt', 'SCOPE_RUNNER'], { env: c.env });
  const runFor = async (origin) => (await get('/api/session-list', origin)).sessions[0];
  const aRun = await runFor(a);
  const bRun = await runFor(b);
  assert.equal(aRun.thread_id, bRun.thread_id);
  assert.notEqual(aRun.id, bRun.id);
  const aDetail = await get('/api/session?id=' + aRun.id, a);
  const bDetail = await get('/api/session?id=' + bRun.id, b);
  assert.equal(aDetail.meta.telemetry.usage.total_tokens, 223);
  assert.equal(bDetail.meta.telemetry.usage.total_tokens, 112);
  assert(!JSON.stringify(aDetail).includes('SCOPE_RUNNER'));
  assert(!JSON.stringify(bDetail).includes('SCOPE_MCP'));
  assert.equal((await fetch(url('/api/session?id=' + aRun.id, b), { headers: auth })).status, 404);
  assert.equal((await fetch(url('/api/session-history?id=' + aRun.id, b), { headers: auth })).status, 404);
  assert.equal((await fetch(url('/api/session-list', a))).status, 401);
  await Promise.all([control(c.client, aTask, 'start'), control(c.client, bTask, 'start')]);
  await Promise.all([awaitStopped(c, aTask), awaitStopped(c, bTask)]);
  const fresh = await sidecar(t, c.env);
  const views = await Promise.all([a, b].map((id) => get('/api/dashboard', id)));
  assert.deepEqual(views.map((view) => view.tasks.map((row) => row.task_id)), [[aTask.task_id], [bTask.task_id]]);
  assert.deepEqual(views.map((view) => view.otherDecisionCount), [1, 1]);
  assert.equal((await get('/api/dashboard')).tasks.find((row) => row.task_id === legacy.task_id).origin_conversation_id, null);
  const gate = views[0].decisions[0];
  const approve = (origin) => fetch(url('/api/task-gate', origin), { method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: gate.task_id, gate_id: gate.id, decision: 'approve', option: 'A' }) });
  assert.equal((await approve(b)).status, 409);
  assert.equal((await approve(a)).status, 200);
  const eventsOnce = (await c.rawState(aTask.task_id)).events.length;
  assert.equal((await approve(a)).status, 200);
  assert.equal((await c.rawState(aTask.task_id)).events.length, eventsOnce);
  assert.equal((await get('/api/task?id=' + bTask.task_id, b)).gates[0].status, 'pending');
  const restarted = await fetch(fresh.address + '/api/session?id=' + bRun.id + '&scope=conversation&conversation=' + b,
    { headers: { 'x-sidecar-token': fresh.token } });
  assert.equal((await restarted.json()).meta.telemetry.usage.total_tokens, 112);
  assert.equal((await traces(c, 'quota')).length, 0);
});

async function fakeAgentApi(c, exitCode = 0) {
  const wakeTrace = path.join(c.cwd, 'wake.jsonl');
  const script = path.join(c.cwd, 'agentapi.mjs');
  await fs.writeFile(script, [
    "import { appendFileSync } from 'node:fs';",
    "appendFileSync(process.env.TEST_WAKE_TRACE, JSON.stringify(process.argv.slice(2)) + '\\n');",
    'process.exitCode = ' + exitCode + ';',
  ].join('\n'));
  if (process.platform !== 'win32') {
    await fs.writeFile(path.join(c.cwd, 'agentapi'),
      '#!/bin/sh\nexec "$TEST_CODEX_NODE" "$TEST_CODEX_SCRIPT" agentapi "$@"\n', { mode: 0o700 });
  }
  const env = { ...c.env,
    PATH: c.cwd + path.delimiter + c.env.PATH,
    TEST_CODEX_SCRIPT: script,
    TEST_WAKE_TRACE: wakeTrace,
    ANTIGRAVITY_LS_ADDRESS: 'fixture',
    ANTIGRAVITY_CSRF_TOKEN: 'fixture',
    ANTIGRAVITY_AGENTAPI_EXE: binary,
  };
  const calls = async () => (await fs.readFile(wakeTrace, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  })).split('\n').filter(Boolean).map(JSON.parse);
  return { env, calls };
}

test('完成后只向指定 AGY 原对话投递一次，任务保留待验收和待确认状态', async (t) => {
  const c = await makeCase(t);
  const fake = await fakeAgentApi(c);
  await Promise.all([sidecar(t, fake.env), sidecar(t, fake.env)]);
  const recipient = randomUUID();
  const origin = randomUUID();
  const optIn = { wake_conversation_id: recipient, origin_conversation_id: origin };
  const invalid = await c.client.raw('codex_task_create', {
    cwd: c.cwd, request_key: randomUUID(), prompt: 'quick', wake_conversation_id: recipient + '&',
  });
  assert.equal(invalid.isError, true);
  const task = await c.create('quick', optIn);
  const manual = await c.create('quick', { origin_conversation_id: origin });
  await Promise.all([control(c.client, task, 'start'), control(c.client, manual, 'start')]);
  await status(c.client, manual, 'awaiting_review');
  const done = await poll(() => c.client.tool('codex_task_status', task),
    (entry) => entry.completion_wake?.status === 'sent');
  assert.equal(done.status, 'awaiting_review');
  assert.equal(done.verification, null);
  assert.equal(done.completion_wake.dispatch_id, done.receipt.dispatchId);
  assert.equal(done.completion_wake.exit_code, 0);
  const events = await c.client.tool('codex_task_inbox', { ...task, channel: 'events' });
  const event = events.find((entry) => entry.id === done.completion_wake.event_id);
  assert.equal(event.type, 'task_completed');
  assert.equal(event.deliveryStatus, 'pending');
  const calls = await fake.calls();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 3), ['agentapi', 'send-message', recipient]);
  assert(calls[0][3].includes(task.task_id));
  assert(calls[0][3].includes(event.id));
  assert(calls[0][3].includes(done.receipt.dispatchId));
  assert(!calls[0][3].includes(task.request_key));
  const accepted = await control(c.client, task, 'accept', {
    dispatch_id: done.receipt.dispatchId, evidence: '独立核对只读任务的回执和工作目录。',
  });
  assert.equal(accepted.status, 'accepted');
  assert.equal((await fake.calls()).length, 1);
});

test('侧栏重新启动后处理离线期间的完成事件，投递失败仍可手动验收', async (t) => {
  const c = await makeCase(t);
  const fake = await fakeAgentApi(c, 13);
  const task = await c.create('quick', { wake_conversation_id: randomUUID() });
  await control(c.client, task, 'start');
  const before = await status(c.client, task, 'awaiting_review');
  assert.equal(before.completion_wake.status, 'pending');
  await sidecar(t, fake.env);
  const done = await poll(() => c.client.tool('codex_task_status', task),
    (entry) => entry.completion_wake?.status === 'failed');
  assert.equal(done.completion_wake.exit_code, 13);
  assert.equal(done.status, 'awaiting_review');
  const events = await c.client.tool('codex_task_inbox', { ...task, channel: 'events' });
  assert(events.some((entry) => entry.id === done.completion_wake.event_id && entry.deliveryStatus === 'pending'));
  await sidecar(t, fake.env);
  const accepted = await control(c.client, task, 'accept', {
    dispatch_id: done.receipt.dispatchId, evidence: '使用手动入口核对实际执行证据。',
  });
  assert.equal(accepted.status, 'accepted');
  assert.equal((await fake.calls()).length, 1);
});

test('用户级决策必须走有鉴权的侧栏，并可拒绝使原任务停止', async (t) => {
  const c = await makeCase(t);
  const task = await c.create('USER_GATE');
  const ui = await sidecar(t, c.env);
  await control(c.client, task, 'start');
  await status(c.client, task, 'waiting_decision');
  await awaitStopped(c, task);
  const [gate] = await c.client.tool('codex_task_gate', task);
  assert.equal(gate.requiredApprover, 'user');
  assert.equal((await c.client.raw('codex_task_gate', { ...task, gate_id: gate.id, decision: 'approve', option: 'A' })).isError, true);
  const decision = { task_id: task.task_id, gate_id: gate.id, decision: 'reject' };
  const post = async (token) => fetch(ui.address + '/api/task-gate', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sidecar-token': token }, body: JSON.stringify(decision) });
  assert.equal((await post('wrong')).status, 401);
  const panel = await fetch(ui.address + '/api/sessions', { headers: { 'x-sidecar-token': ui.token } }).then((r) => r.json());
  assert(panel.attention.gates.some((entry) => entry.gate_id === gate.id));
  assert.equal((await post(ui.token)).status, 200);
  const ended = await status(c.client, task, 'failed');
  assert.equal((await post(ui.token)).status, 200);
  assert.equal((await c.client.raw('codex_task_control', { ...task, operation: 'resume', operation_id: randomUUID() })).isError, true);
  evidence('用户拒绝决策', ended, { gate_id: gate.id });
});

test('MCP 重启和额度暂停期间保留决策，用户批准后只恢复未取消的原会话', async (t) => {
  const c = await makeCase(t);
  const ui = await sidecar(t, c.env);
  const approved = await c.create('USER_GATE');
  const cancelled = await c.create('TECH_GATE');
  await Promise.all([approved, cancelled].map((task) => control(c.client, task, 'start')));
  const [before] = await Promise.all([approved, cancelled].map((task) => status(c.client, task, 'waiting_decision')));
  await Promise.all([approved, cancelled].map((task) => awaitStopped(c, task)));
  await fs.writeFile(c.quota, '100');
  await c.client.finish();

  const coordinator = makeClient(t, c.env);
  await coordinator.request('initialize', { protocolVersion: '2025-11-25' });
  assert.equal((await quotaPanel(ui, true)).gate.paused, true);
  const [gate] = await coordinator.tool('codex_task_gate', approved);
  const [invalidated] = await coordinator.tool('codex_task_gate', cancelled);
  assert.equal(gate.status, 'pending');
  const post = await fetch(ui.address + '/api/task-gate', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sidecar-token': ui.token },
    body: JSON.stringify({ task_id: approved.task_id, gate_id: gate.id, decision: 'approve', option: 'B' }) });
  assert.equal(post.status, 200);

  const operation_id = randomUUID();
  await Promise.all([
    control(coordinator, approved, 'resume', { operation_id }),
    control(coordinator, approved, 'resume', { operation_id }),
    control(coordinator, cancelled, 'cancel'),
  ]);
  const held = await status(coordinator, approved, 'quota_paused');
  assert.equal((await traces(c, 'turn')).length, 2);
  assert.equal((await coordinator.raw('codex_task_gate', {
    ...cancelled, gate_id: invalidated.id, decision: 'approve', option: 'A',
  })).isError, true);
  await fs.writeFile(c.quota, '8');
  await fs.writeFile(path.join(c.env.CODEX_HOME, 'auth.json'), 'fixture switched login');
  const cached = await coordinator.tool('codex_status', {});
  assert.equal(cached.quota.status, 'unqueried');
  assert.equal((await quotaPanel(ui)).status, 'unqueried');
  assert.equal((await coordinator.tool('codex_task_status', approved)).status, 'quota_paused');
  assert.equal((await traces(c, 'quota')).length, 1);
  assert.equal((await quotaPanel(ui, true)).gate.paused, false);
  const done = await status(coordinator, approved, 'awaiting_review');
  assert.equal(done.thread_id, before.thread_id);
  assert.equal(done.dispatch_id, held.dispatch_id);
  assert.equal((await coordinator.tool('codex_task_status', cancelled)).status, 'cancelled');
  const turns = await traces(c, 'turn');
  assert.equal(turns.filter((row) => row.task === approved.task_id && row.resuming).length, 1);
  assert.equal(turns.filter((row) => row.task === cancelled.task_id).length, 1);
  const [decision] = (await traces(c, 'read_inbox')).filter((row) => row.task === approved.task_id)
    .flatMap((row) => row.messages).filter((row) => row.type === 'decision_response');
  assert.deepEqual(decision?.payload, { decision: 'approved', option: 'B', note: '', approver: 'user' });
  evidence('用户批准、双任务隔离与故障组合', done, { gate_id: gate.id, message_id: decision.id,
    cancelled_task_id: cancelled.task_id, invalidated_gate_id: invalidated.id });
});

test('决策超时拒绝迟到审批，取消使待决定失效', async (t) => {
  const c = await makeCase(t);
  const expiredTask = await c.create('EXPIRING_GATE');
  await control(c.client, expiredTask, 'start');
  await status(c.client, expiredTask, 'waiting_decision');
  await awaitStopped(c, expiredTask);
  const expired = await status(c.client, expiredTask, 'failed');
  assert.equal(expired.gates[0].status, 'expired');
  const decide = { gate_id: expired.gates[0].id, decision: 'approve', option: 'A' };
  assert.equal((await c.client.raw('codex_task_gate', { ...expiredTask, ...decide })).isError, true);
  const cancelledTask = await c.create('TECH_GATE');
  await control(c.client, cancelledTask, 'start');
  await status(c.client, cancelledTask, 'waiting_decision');
  const [gate] = await c.client.tool('codex_task_gate', cancelledTask);
  await control(c.client, cancelledTask, 'cancel');
  const cancelled = await status(c.client, cancelledTask, 'cancelled');
  assert.equal((await c.client.raw('codex_task_gate', { ...cancelledTask, ...decide, gate_id: gate.id })).isError, true);
  assert.equal(cancelled.gates[0].status, 'cancelled');
  evidence('过期与取消', cancelled, { gate_id: gate.id, expired_gate_id: expired.gates[0].id });
});

test('Runner 异常终止后先核对存活进程和副作用，再独占恢复', async (t) => {
  const c = await makeCase(t);
  const task = await c.create('HANG');
  await control(c.client, task, 'start');
  const running = await poll(() => c.rawState(task.task_id), (state) => state?.threadId && !!state.dispatch?.child);
  await c.stopRecorded(running.dispatch.owner, false);
  await poll(() => observeProcess(running.dispatch.owner), (value) => value === 'absent');
  if (await observeProcess(running.dispatch.child) === 'alive') {
    await status(c.client, task, 'unknown');
    assert.equal((await c.client.raw('codex_task_control', { ...task, operation: 'resume', operation_id: randomUUID() })).isError, true);
    await c.stopRecorded(running.dispatch.child, true);
  }
  const waiting = await status(c.client, task, 'waiting_retry');
  assert.match(waiting.last_error, /外部副作用/);
  assert.equal((await c.client.raw('codex_task_control', { ...task, operation: 'resume', operation_id: randomUUID() })).isError, true);
  const operation_id = randomUUID();
  const recovery = { operation_id, evidence: '核对模拟进程已退出，夹具工作目录没有新文件。' };
  await Promise.all([control(c.client, task, 'resume', recovery), control(c.client, task, 'resume', recovery)]);
  const done = await status(c.client, task, 'awaiting_review');
  assert.equal(done.thread_id, running.threadId);
  assert.equal((await traces(c, 'turn')).length, 2);
  assert.equal(done.last_error, null);
  const events = await c.client.tool('codex_task_inbox', { ...task, channel: 'events', include_handled: true });
  assert(events.some((entry) => entry.type === 'task_recovery_failed' && entry.payload.reason === waiting.last_error));
  const accepted = await control(c.client, task, 'accept', {
    dispatch_id: done.dispatch_id, evidence: '已核对恢复后的回执和执行次数。',
  });
  assert.equal(accepted.last_error, null);
  const saved = await c.rawState(task.task_id);
  assert.equal(saved.lastError, '');
  assert.equal(taskSummary({ ...saved, lastError: 'Runner 未能启动。ENOENT' }).last_error, null);
  evidence('异常退出后恢复', done);
});

test('决策等待中 Runner 失联，清理遗留进程后能按原决策和检查点恢复', async (t) => {
  const c = await makeCase(t);
  const task = await c.create('DRAIN_GATE HANG_BEFORE_CHECKPOINT');
  await control(c.client, task, 'start');
  await status(c.client, task, 'waiting_decision');
  const original = await poll(() => c.rawState(task.task_id), (snap) => snap?.threadId && snap.dispatch?.child);
  assert.equal(original.dispatch.boundary, 'draining');

  await c.stopRecorded(original.dispatch.owner, false);
  await poll(() => observeProcess(original.dispatch.owner), (state) => state === 'absent');
  await c.stopRecorded(original.dispatch.child, true);
  await poll(() => observeProcess(original.dispatch.child), (state) => state === 'absent');

  // Model a surviving CLI independently of the Windows fixture's inherited pipes.
  const survivor = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { windowsHide: true, stdio: 'ignore' });
  const closed = once(survivor, 'close');
  t.after(async () => {
    if (survivor.exitCode === null && survivor.signalCode === null) survivor.kill('SIGKILL');
    await closed;
  });
  await once(survivor, 'spawn');
  const liveChild = await processIdentity(survivor.pid);
  assert(liveChild);
  await exec(process.execPath, ['--input-type=module', '-e', [
    "import { updateTask } from './scripts/task-store.mjs';",
    'const [taskId, identity] = process.argv.slice(1);',
    'await updateTask(taskId, (task) => { task.dispatch.child = JSON.parse(identity); return task; });',
  ].join('\n'), task.task_id, JSON.stringify(liveChild)], { env: c.env, cwd: root, windowsHide: true });

  await status(c.client, task, 'unknown');
  survivor.kill('SIGKILL');
  await closed;
  const recovered = await status(c.client, task, 'waiting_decision');
  assert.equal(recovered.checkpoint, 'check_effects');

  const [gate] = await c.client.tool('codex_task_gate', task);
  assert.equal(gate.status, 'pending');
  await c.client.tool('codex_task_gate', { ...task, gate_id: gate.id, decision: 'approve', option: 'A' });
  assert.equal((await c.client.raw('codex_task_control', { ...task, operation: 'resume', operation_id: randomUUID() })).isError, true);
  await control(c.client, task, 'resume', { evidence: '已确认遗留进程停止，并核查夹具未生成文件。' });
  const done = await status(c.client, task, 'awaiting_review');
  assert.equal(done.thread_id, original.threadId);
  assert.equal((await traces(c, 'turn')).length, 2);
  evidence('遗留进程、原决策和副作用核查', done, { gate_id: gate.id });
});

test('额度仍暂停时的取消不会因额度恢复重新派发', async (t) => {
  const c = await makeCase(t, 100);
  const ui = await sidecar(t, c.env);
  await quotaPanel(ui, true);
  const task = await c.create('不应启动模型');
  await control(c.client, task, 'start');
  await status(c.client, task, 'quota_paused');
  await control(c.client, task, 'cancel');
  await fs.writeFile(c.quota, '9');
  await quotaPanel(ui, true);
  const done = await status(c.client, task, 'cancelled');
  assert.equal((await traces(c, 'turn')).length, 0);
  evidence('取消与额度恢复竞态', done);
});

test('运行中额度暂停冻结时限，已有外部动作时先要求核查', { timeout: 95_000 }, async (t) => {
  const c = await makeCase(t);
  const ui = await sidecar(t, c.env);
  const task = await c.create('QUOTA_DURING_TURN', { timeout_sec: 30 });
  await control(c.client, task, 'start');
  const pause = await status(c.client, task, 'quota_paused');
  const pauseStarted = Date.now();
  assert.equal((await quotaPanel(ui)).gate.paused, true);
  assert.equal((await c.client.tool('codex_status', {})).quotaGate.paused, true);
  assert.equal((await traces(c, 'quota')).length, 0);
  const short = await c.client.raw('codex_run', { cwd: c.cwd, prompt: '不应启动短任务' });
  assert.equal(short.isError, true);
  assert.match(short.content[0].text, /查询额度/);
  await fs.writeFile(c.quota, 'unavailable');
  assert.equal((await quotaPanel(ui, true)).status, 'empty');
  assert.equal((await quotaPanel(ui)).gate.paused, true);
  await fs.writeFile(c.quota, '7');
  await delay(31_000);
  assert.equal((await c.client.tool('codex_task_status', task)).status, 'quota_paused');
  assert.equal((await traces(c, 'turn')).length, 1);
  assert.equal((await traces(c, 'quota')).length, 1);
  assert.equal((await quotaPanel(ui, true)).gate.paused, false);
  const resumed = await status(c.client, task, 'awaiting_review');
  assert.equal(resumed.thread_id, pause.thread_id);
  assert.equal(resumed.dispatch_id, pause.dispatch_id);
  evidence('执行时限冻结与自动恢复', resumed, { wait_ms: Date.now() - pauseStarted });

  const external = await c.create('QUOTA_DURING_TURN AFTER_EXTERNAL_ACTION');
  await control(c.client, external, 'start');
  const held = await status(c.client, external, 'waiting_retry');
  assert.equal(held.checkpoint, 'check_effects');
  assert.equal(held.receipt.cliExitCode, 75);
  await fs.writeFile(c.quota, '12');
  await quotaPanel(ui, true);
  assert.equal((await c.client.raw('codex_task_control', {
    ...external, operation: 'resume', operation_id: randomUUID(),
  })).isError, true);
  const counts = await traces(c, 'external_action');
  assert.equal(counts.filter((item) => item.task === external.task_id).length, 1);
  await control(c.client, external, 'resume', { evidence: '已核对模拟外部动作执行一次，只续跑剩余部分。' });
  const done = await status(c.client, external, 'awaiting_review');
  assert.equal(done.thread_id, held.thread_id);
  evidence('外部动作后保留核查记录', done);
});

test('执行尝试以进程创建标识区分 PID 复用，拒绝无能力的 Worker', async (t) => {
  assert.equal(await observeProcess({ pid: process.pid, birth: 'fixture:old-incarnation' }), 'absent');
  const c = await makeCase(t);
  const worker = makeClient(t, c.env, server, ['--task-worker']);
  assert.equal((await worker.request('initialize', { protocolVersion: '2025-11-25' })).error?.code, -32602);
  assert.equal((await worker.raw('codex_worker_inbox', {})).isError, true);
});

test('模型退出码、验收失败和 AGY 终审分别保存', async (t) => {
  const c = await makeCase(t);
  await exec('git', ['init', '--quiet'], { cwd: c.cwd, windowsHide: true });
  const bad = await c.create('WRITE_ARTIFACT BAD_CHECK', {
    sandbox: 'workspace-write', acceptance: { commands: ['fixture checks'], artifacts: ['验收产物.txt'] },
  });
  await control(c.client, bad, 'start');
  const first = await status(c.client, bad, 'awaiting_review');
  assert.equal(first.receipt.cliExitCode, 0);
  assert.equal(first.acceptance_evidence, 'failed');
  assert.match(first.receipt.text, /退出码 9/);
  assert.match(first.receipt.text, /Git 本轮改动/);
  assert.equal((await c.client.raw('codex_task_control', { ...bad, operation: 'accept',
    evidence: '尝试跳过证据', dispatch_id: first.dispatch_id })).isError, true);
  const rejected = await control(c.client, bad, 'reject', { dispatch_id: first.dispatch_id, evidence: '核对失败项。' });
  assert.equal(rejected.status, 'rejected');
  await control(c.client, bad, 'resume', { brief: 'WRITE_ARTIFACT 修复并重跑检查。' });
  const second = await status(c.client, bad, 'awaiting_review');
  // The existing tracker still requires a real change to an already present artifact.
  assert.equal(second.acceptance_evidence, 'passed');
  assert.equal(second.thread_id, first.thread_id);
  assert.equal(second.reworks, 1);
  const returned = await c.create('NO_TURN_EVENT');
  await control(c.client, returned, 'start');
  assert.equal((await status(c.client, returned, 'waiting_retry')).receipt.turnCompleted, false);
  evidence('验收失败与返工', second, { original_dispatch_id: first.dispatch_id });
});

test('旧 MCP 工具与 Runner 来路仍可用，旧会话记录可读', async (t) => {
  const c = await makeCase(t);
  const list = await c.client.request('tools/list', {});
  for (const name of ['codex_run', 'codex_reply', 'codex_review', 'codex_status']) {
    assert(list.result.tools.some((tool) => tool.name === name));
  }
  const rawStatus = await c.client.raw('codex_status', {});
  assert.match(rawStatus.content[0].text, /Logged in using ChatGPT/);
  const run = await c.client.raw('codex_run', { cwd: c.cwd, prompt: '普通短任务', sandbox: 'read-only' });
  assert.equal(run.isError, undefined);
  const thread = /thread_id: ([a-f0-9-]+)/.exec(run.content[0].text)[1];
  const reply = await c.client.raw('codex_reply', { cwd: c.cwd, prompt: '续跑', thread_id: thread, sandbox: 'workspace-write' });
  assert.equal(reply.isError, undefined);
  await exec('git', ['init', '--quiet'], { cwd: c.cwd, windowsHide: true });
  const review = await c.client.raw('codex_review', { cwd: c.cwd, uncommitted: true, sandbox: 'read-only' });
  assert.equal(review.isError, undefined);
  const runner = await exec(process.execPath, [path.join(root, 'scripts', 'codex-runner.mjs'), '--cwd', c.cwd,
    '--prompt', '普通后台任务', '--sandbox', 'read-only'], { windowsHide: true, env: c.env });
  assert.match(runner.stdout, /CODEX FINAL RESULT/);
  const sessions = path.join(c.env.CODEX_HOME, 'sessions');
  await fs.mkdir(sessions);
  await fs.writeFile(path.join(sessions, 'rollout-' + thread + '.jsonl'), [
    { type: 'session_meta', timestamp: new Date().toISOString(), payload: { id: thread, cwd: c.cwd } },
    { type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'turn_complete' } },
  ].map(JSON.stringify).join('\n'));
  const ui = await sidecar(t, c.env);
  const response = await fetch(ui.address + '/api/session?id=' + thread, { headers: { 'x-sidecar-token': ui.token } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).meta.status, 'completed');
  const modes = await traces(c, 'turn');
  assert(modes.some((entry) => entry.resuming && entry.sandbox === 'workspace-write'));
  assert(modes.some((entry) => entry.review && entry.sandbox === 'read-only'));
  console.log(JSON.stringify({ test: '旧工具与会话兼容', thread_id: thread, turns: modes.length }));
});

test('续跑显式超出已冻结沙箱必须拒绝，不派发任何新模型轮次',async t=>{
  const c=await makeCase(t);
  const run=await c.client.raw('codex_run',{cwd:c.cwd,prompt:'为续跑冻结只读权限',sandbox:'read-only'});
  assert.equal(run.isError,undefined,run.content[0].text);
  const thread=/thread_id: ([a-f0-9-]+)/.exec(run.content[0].text)[1];
  const before=await traces(c,'turn');
  assert.equal(before.length,1);
  assert.equal(before[0].sandbox,'read-only');
  const elevate=await c.client.raw('codex_reply',{cwd:c.cwd,prompt:'尝试提升权限',thread_id:thread,sandbox:'workspace-write'});
  assert.equal(elevate.isError,true,elevate.content[0].text);
  assert.match(elevate.content[0].text,/workspace-write.*read-only.*未继续运行/);
  assert.deepEqual(await traces(c,'turn'),before);
  for(const sandbox of ['read-only', undefined]){
    const resume=await c.client.raw('codex_reply',{cwd:c.cwd,prompt:'在原授权内续跑',thread_id:thread,...(sandbox&&{sandbox})});
    assert.equal(resume.isError,undefined,resume.content[0].text);
  }
  const after=await traces(c,'turn');
  assert.equal(after.length,3);
  assert.ok(after.slice(1).every(e=>e.resuming&&e.sandbox==='read-only'));
});
