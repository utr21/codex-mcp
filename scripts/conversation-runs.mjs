import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { conversationId } from './conversation-origin.mjs';
import { checkDirectory, processAlive } from './session-activity.mjs';
import { redact, taskHome } from './task-store.mjs';

const root = () => path.join(taskHome(), 'conversation-runs');
const settledRuns = new Map();
const missing = (error) => error.code === 'ENOENT' || error.code === 'ENOTDIR';
const FIELD_LIMIT = 262144;
const bounded = (value, limit = FIELD_LIMIT) => typeof value === 'string' ? redact(value.slice(0, limit)) : '';

function cliItem(item) {
  if (!item || typeof item !== 'object') return null;
  const id = bounded(item.id, 128);
  switch (item.type) {
    case 'agent_message': return { id, type: 'AgentMessage', content: [bounded(item.text, 16384)] };
    case 'reasoning': return { id, type: 'Reasoning', summary_text: bounded(item.text, 4096) };
    case 'command_execution': return { id, type: 'CommandExecution', command: bounded(item.command, 32768),
      aggregated_output: bounded(item.aggregated_output), exit_code: item.exit_code, duration_ms: item.duration_ms };
    case 'file_change': return { id, type: 'FileChange', changes: (Array.isArray(item.changes) ? item.changes : []).slice(0, 40)
      .map((change) => ({ path: bounded(change.path, 2048), kind: bounded(change.kind, 40) })) };
    case 'mcp_tool_call': return { id, type: 'McpToolCall', server: bounded(item.server, 128), tool: bounded(item.tool, 128),
      arguments: { code: bounded(JSON.stringify(item.arguments ?? {}), 4096) }, duration_ms: item.duration_ms };
    case 'web_search': return { id, type: 'Extension', kind: '网页搜索', query: bounded(item.query, 4096) };
    case 'error': return { id, type: 'AgentMessage', content: [bounded(item.message, 4096)] };
    default: return null;
  }
}

function runUsage(raw) {
  const usage = {};
  for (const name of ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens',
    'reasoning_output_tokens', 'total_tokens']) {
    if (Number.isSafeInteger(raw?.[name]) && raw[name] >= 0) usage[name] = raw[name];
  }
  const total = usage.input_tokens + usage.output_tokens;
  if (usage.total_tokens === undefined && Number.isSafeInteger(total)) usage.total_tokens = total;
  return Object.keys(usage).length ? usage : null;
}

// Each invocation captures only its own child stdout. A native thread can be
// resumed from elsewhere without extending this invocation's log or usage.
export async function openConversationRun(options) {
  const origin = conversationId(options.originConversationId);
  if (!origin || options.ephemeral) return null;
  const id = randomUUID();
  const dir = path.join(root(), origin);
  await checkDirectory(taskHome(), true);
  await checkDirectory(root(), true);
  await checkDirectory(dir, true);
  const metaPath = path.join(dir, id + '.json');
  const logPath = path.join(dir, id + '.jsonl');
  const at = Date.now();
  const prompt = bounded(options.prompt || options.title || 'Codex 审查', 16384);
  const record = { id, origin_conversation_id: origin, run_id: options.runId || id,
    task_id: options.managedTaskId || null, dispatch_id: options.dispatchId || null,
    thread_id: null, resumedThreadId: conversationId(options.threadId), source: options.source, startedAt: at,
    pid: process.pid, status: 'running', promptPreview: prompt.replace(/\s+/g, ' ').slice(0, 120) };
  let write = Promise.resolve();
  let failure;
  const stream = createWriteStream(logPath, { flags: 'wx', mode: 0o600 });
  const drained = finished(stream).catch((error) => { failure = error; });
  function publish() {
    const json = JSON.stringify(record);
    const next = write.then(async () => {
      await fs.writeFile(metaPath + '.tmp', json, { mode: 0o600 });
      await fs.rename(metaPath + '.tmp', metaPath);
    });
    write = next.catch((error) => { failure = error; });
    return next;
  }
  function log(type, payload) {
    if (failure || stream.writableEnded) return;
    if (stream.writableLength > 2 * 1024 * 1024) {
      record.partial = true;
      return;
    }
    stream.write(JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n');
  }
  const event = (type, rest = {}) => log('event_msg', { type, ...rest });
  log('session_meta', { id, timestamp: new Date(at).toISOString(), cwd: bounded(options.cwd, 2048) });
  log('turn_context', { model: bounded(options.model, 128) });
  event('item_completed', { item: { type: 'UserMessage', content: [prompt] } });
  try { await publish(); }
  catch (error) { stream.end(); await drained; throw error; }
  const heartbeat = setInterval(() => { void publish().catch(() => {}); }, 5000);
  heartbeat.unref();
  let lastMessage = '';
  return {
    id,
    event(message) {
      if (message.type === 'thread.started') {
        record.thread_id = conversationId(message.thread_id) || record.thread_id;
        void publish().catch(() => {});
      } else if (message.type === 'turn.started') {
        event('turn_started', { turn_id: id });
      } else if (message.type === 'turn.completed') {
        const usage = runUsage(message.usage);
        if (usage) {
          record.usage = usage;
          record.usageAt = Date.now();
          event('token_count', { info: { total_token_usage: usage } });
        }
        if (lastMessage) event('item_completed', { item: { type: 'AgentMessage', phase: 'final', content: [lastMessage] } });
      } else if (message.type === 'item.completed') {
        const item = cliItem(message.item);
        if (item) event('item_completed', { item });
        if (item?.type === 'AgentMessage') lastMessage = item.content[0];
      } else if (message.type === 'item.started' && ['command_execution', 'mcp_tool_call'].includes(message.item?.type)) {
        const item = cliItem(message.item);
        // A progress entry remains local to this invocation, even before the tool returns.
        event('item_completed', { item: { type: 'AgentMessage',
          content: ['开始执行 · ' + (item.command || [item.server, item.tool].join('.')).slice(0, 512)] } });
      } else if (message.type === 'error' || message.type === 'turn.failed') {
        event('error', { message: bounded(message.message || message.error?.message, 4096) });
      }
    },
    async finish(status, receipt) {
      clearInterval(heartbeat);
      event(status === 'completed' ? 'turn_complete' : 'turn_aborted', { turn_id: id });
      record.status = status;
      record.finishedAt = Date.now();
      record.receipt = bounded(receipt, 16000);
      stream.end();
      await drained;
      if (failure) record.partial = true;
      await publish();
      if (failure) throw failure;
    },
  };
}

export async function conversationOrigins() {
  try {
    await checkDirectory(root(), false);
    const entries = await fs.readdir(root(), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && conversationId(entry.name) === entry.name).map((entry) => entry.name);
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

export async function conversationRun(origin, id, listed = false) {
  if (!conversationId(origin) || !conversationId(id)) return null;
  const dir = path.join(root(), origin.toLowerCase());
  const file = path.join(dir, id.toLowerCase() + '.json');
  if (listed && settledRuns.has(file)) return settledRuns.get(file);
  try {
    await checkDirectory(root(), false);
    await checkDirectory(dir, false);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 65536) return null;
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    if (data.id !== id || data.origin_conversation_id !== origin || !Number.isFinite(data.startedAt) ||
        !['running', 'completed', 'aborted'].includes(data.status)) return null;
    if (data.status === 'running' && (!Number.isSafeInteger(data.pid) || data.pid < 1 ||
        Date.now() - stat.mtimeMs > 30000 || !processAlive(data.pid))) data.status = 'unknown';
    const logPath = file + 'l';
    if (!(await fs.lstat(logPath)).isFile()) return null;
    const record = { ...data, file: logPath, updatedAt: stat.mtimeMs };
    if (record.status === 'completed' || record.status === 'aborted') {
      settledRuns.set(file, record);
      if (settledRuns.size > 4000) settledRuns.delete(settledRuns.keys().next().value);
    }
    return record;
  } catch (error) {
    if (missing(error) || error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function listConversationRuns(origin, taskId = null) {
  if (!origin) return [];
  let entries;
  try {
    await checkDirectory(root(), false);
    const dir = path.join(root(), origin);
    await checkDirectory(dir, false);
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  const ids = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name.slice(0, -5)).filter(conversationId);
  const rows = [];
  for (let offset = 0; offset < ids.length; offset += 16) {
    rows.push(...(await Promise.all(ids.slice(offset, offset + 16).map((id) => conversationRun(origin, id, true))))
      .filter((row) => row && (!taskId || row.task_id === taskId)));
  }
  rows.sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || b.startedAt - a.startedAt);
  return rows;
}

export async function conversationRuns(origin, page, taskId) {
  const rows = await listConversationRuns(origin, taskId);
  return { sessions: rows.slice((page - 1) * 20, page * 20).map(({ id, status, promptPreview, thread_id, task_id }) =>
    ({ id, status, promptPreview, thread_id, task_id })), more: rows.length > page * 20 };
}
