import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { codexHome, readSessionActivity, THREAD_ID } from '../../scripts/session-activity.mjs';
import { clipText, EFFORTS } from '../../scripts/codex-exec.mjs';
import { redact } from '../../scripts/task-store.mjs';
import { describeUsage, newTelemetry, observeTelemetry, telemetryView } from './model-telemetry.mjs';

const INDEX_TTL_MS = 8_000;
const EXTERNAL_ACTIVITY_MS = 30_000;
const HEADER_BYTES = 96 * 1024;
const INITIAL_PROMPT_BYTES = 512 * 1024;
const TAIL_BYTES = 96 * 1024;
const READ_CHUNK_BYTES = 128 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const LARGE_LINE_PREFIX_BYTES = 8192;
const MAX_STEPS = 200;
const STEP_BYTES = 384 * 1024;
const CACHE_BYTES = 12 * 1024 * 1024;
const CACHE_ENTRIES = 64;
const FILE_ID = /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;

let indexedRoot;
let watcher;
let lastScan = 0;
let indexWork;
let files = new Map();
let changedPaths = new Set();
let activityWork;
let activityExpires = 0;
const headers = new Map();
const parseCache = new Map();
const scans = new Map();
const initialPrompts = new Map();

export function getCodexSessionsDir() {
  return path.join(codexHome(), 'sessions');
}

async function mapConcurrent(items, limit, fn) {
  const result = Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      result[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return result;
}

async function listFiles(root) {
  const result = [];
  const dirs = [root];
  while (dirs.length) {
    const dir = dirs.pop();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(full);
      else if (entry.isFile() && /\.jsonl$/i.test(entry.name)) result.push(full);
    }
  }
  return result;
}

async function inspectFile(file, previous) {
  let stat;
  try { stat = await fsp.stat(file); } catch { return null; }
  if (!stat.isFile()) return null;
  const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
  const observedAt = previous && stat.size !== previous.size ? Date.now() : previous?.observedAt || 0;
  return {
    file, stamp, observedAt, size: stat.size, mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs, inode: stat.dev + ':' + stat.ino,
    id: FILE_ID.exec(path.basename(file))?.[1].toLowerCase() || path.basename(file, '.jsonl'),
  };
}

// Release the native recursive watch before its session directory is removed.
export function closeSessionWatcher() {
  watcher?.close();
  watcher = undefined;
  lastScan = 0;
}

function tryWatch(root) {
  if (watcher) return;
  try {
    const watched = fs.watch(root, { recursive: true, persistent: false }, (event, name) => {
      if (!name || !/\.jsonl$/i.test(name)) {
        if (event === 'rename') lastScan = 0;
        return;
      }
      const file = path.resolve(root, name);
      const relative = path.relative(root, file);
      if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
        changedPaths.add(file);
      }
    });
    watcher = watched;
    watched.on('error', () => {
      watched.close();
      if (watcher === watched) watcher = undefined;
      lastScan = 0;
    });
  } catch {
    // A new installation may not have a sessions directory yet.
  }
}

async function updateIndex(root) {
  const pending = changedPaths;
  changedPaths = new Set();
  if (Date.now() - lastScan >= INDEX_TTL_MS) {
    const names = await listFiles(root);
    const stats = await mapConcurrent(names, 16, (file) => inspectFile(file, files.get(file)));
    files = new Map(stats.filter(Boolean).map((entry) => [entry.file, entry]));
    lastScan = Date.now();
    tryWatch(root);
  } else if (pending.size) {
    const names = [...pending];
    const stats = await mapConcurrent(names, 16, (file) => inspectFile(file, files.get(file)));
    for (let i = 0; i < names.length; i++) {
      if (stats[i]) files.set(names[i], stats[i]);
      else files.delete(names[i]);
    }
  }
  return files;
}

async function getIndex() {
  const root = getCodexSessionsDir();
  if (root !== indexedRoot) {
    if (indexWork) await indexWork;
    closeSessionWatcher();
    indexedRoot = root;
    files = new Map();
    changedPaths = new Set();
    headers.clear();
    parseCache.clear();
    initialPrompts.clear();
    activityWork = undefined;
  }
  if (!indexWork) {
    indexWork = updateIndex(root).finally(() => { indexWork = undefined; });
  }
  return indexWork;
}

function currentActivity() {
  if (!activityWork || Date.now() >= activityExpires) {
    activityExpires = Date.now() + 500;
    activityWork = readSessionActivity().catch(() => new Map());
  }
  return activityWork;
}

async function readWindow(handle, start, length) {
  const buffer = Buffer.alloc(length);
  let n = 0;
  while (n < length) {
    const { bytesRead } = await handle.read(buffer, n, length - n, start + n);
    if (!bytesRead) break;
    n += bytesRead;
  }
  return buffer.subarray(0, n);
}

function parseLine(buffer) {
  if (!buffer.length) return null;
  try {
    const result = JSON.parse(new TextDecoder().decode(buffer));
    return result && typeof result === 'object' && !Array.isArray(result) ? result : null;
  } catch {
    return null;
  }
}

function windowEvents(buf, startsInFile = true) {
  let from = 0;
  if (!startsInFile) {
    const firstNewline = buf.indexOf(10);
    if (firstNewline < 0) return [];
    from = firstNewline + 1;
  }
  const result = [];
  while (from < buf.length) {
    const newline = buf.indexOf(10, from);
    const end = newline < 0 ? buf.length : newline;
    const parsed = parseLine(buf.subarray(from, end));
    if (parsed) result.push(parsed);
    from = end + 1;
  }
  return result;
}

function textContent(content, limit = 8192) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  let chars = 0;
  for (const part of content) {
    const text = typeof part === 'string' ? part : (part?.text ?? part?.output_text);
    if (typeof text !== 'string') continue;
    const piece = text.slice(0, limit - chars);
    parts.push(piece);
    chars += piece.length;
    if (chars >= limit) break;
  }
  return parts.join('\n').trim();
}

function short(text, max = 150) {
  const value = typeof text === 'string' ? text.slice(0, 4096).replace(/\s+/g, ' ').trim() : '';
  return value.length > max ? value.slice(0, max - 1) + '…' : value;
}

function promptKey(text) {
  const normalized = redact(text).trim().replaceAll('\r\n', '\n');
  // Match complete task text. Older execution records cap it at 16 KiB.
  return normalized && Buffer.byteLength(normalized) < 16380
    ? createHash('sha256').update(normalized).digest('hex') : null;
}

function beginMetadata(entry) {
  return {
    id: entry.id, cwd: '', model: '', effort: '', startedAt: null, promptPreview: '', promptFull: '',
    lastEventAt: 0, lifecycle: null, lifecycleAt: 0, turnStartedAt: 0,
    usage: null,
  };
}

function updateMetadata(meta, event, { headOnly = false } = {}) {
  const ts = Date.parse(event.timestamp) || 0;
  const p = event.payload || {};
  if (!headOnly) meta.lastEventAt = Math.max(ts, meta.lastEventAt);
  if (event.type === 'session_meta') {
    const id = p.id || p.session_id;
    if (typeof id === 'string' && id) meta.id = id.toLowerCase();
    if (typeof p.cwd === 'string') meta.cwd = clipText(p.cwd, 1024);
    if (typeof p.timestamp === 'string' && !meta.startedAt) meta.startedAt = p.timestamp;
  } else if (event.type === 'world_state') {
    const model = p.state?.collaboration_mode?.model;
    if (!meta.model && typeof model === 'string') meta.model = clipText(model, 128);
  } else if (event.type === 'turn_context') {
    if (typeof p.model === 'string') meta.model = clipText(p.model, 128);
    if (EFFORTS.includes(p.effort)) meta.effort = p.effort;
  } else if (event.type === 'event_msg') {
    if (p.type === 'thread_settings_applied' && typeof p.thread_settings?.model === 'string') {
      meta.model = clipText(p.thread_settings.model, 128);
    } else if (!headOnly && (p.type === 'task_started' || p.type === 'turn_started')) {
      meta.lifecycle = 'started';
      meta.lifecycleAt = ts;
      meta.turnStartedAt = ts;
      if (!meta.startedAt) meta.startedAt = event.timestamp || null;
    } else if (!headOnly && (p.type === 'task_complete' || p.type === 'turn_complete')) {
      meta.lifecycle = 'completed';
      meta.lifecycleAt = ts;
    } else if (!headOnly && p.type === 'turn_aborted') {
      meta.lifecycle = 'aborted';
      meta.lifecycleAt = ts;
    } else if (p.type === 'item_completed' && p.item?.type === 'UserMessage' && !meta.promptPreview) {
      const full = textContent(p.item.content, 16384);
      meta.promptPreview = short(full.replace(/^#+\s*/, ''), 110);
      meta.promptFull = clipText(full, 16384);
    } else if (!headOnly && p.type === 'token_count' && p.info?.total_token_usage) {
      const usage = p.info.total_token_usage;
      meta.usage = Object.fromEntries(['total_tokens', 'input_tokens', 'cached_input_tokens', 'output_tokens']
        .filter((name) => Number.isFinite(usage[name])).map((name) => [name, usage[name]]));
    }
  }
}

function recordApplies(meta, record) {
  if (!record) return false;
  // A newer native turn supersedes an older plugin marker. Allow small timing
  // differences between the marker and the first Codex lifecycle record.
  if (meta.turnStartedAt > (record.status === 'running' ? record.updatedAt : record.finishedAt || record.updatedAt) + 1500) {
    return false;
  }
  if (record.status !== 'running' && meta.lifecycle === 'started' &&
      meta.lastEventAt > (record.finishedAt || record.updatedAt) + 1500) return false;
  return true;
}

function resolveStatus(meta, record, entry, uncertainWindow = false) {
  const marker = recordApplies(meta, record) ? record : null;
  if (marker?.status === 'running') return 'running';
  if (['aborted', 'completed'].includes(meta.lifecycle) &&
      (!marker || meta.lifecycleAt >= marker.startedAt)) return meta.lifecycle;
  if (marker && ['aborted', 'completed'].includes(marker.status)) return marker.status;
  if (meta.lifecycle === 'started') {
    const recentAppend = entry.observedAt && Date.now() - entry.observedAt < EXTERNAL_ACTIVITY_MS;
    const recentEvent = meta.lastEventAt && Date.now() - meta.lastEventAt < EXTERNAL_ACTIVITY_MS;
    return recentAppend || recentEvent ? 'running' : 'unknown';
  }
  if (uncertainWindow || marker?.status === 'unknown') return 'unknown';
  return 'idle';
}

function cacheHeader(entry, meta) {
  headers.delete(entry.file);
  headers.set(entry.file, { stamp: entry.stamp, meta });
  if (headers.size > CACHE_ENTRIES * 2) headers.delete(headers.keys().next().value);
  return meta;
}

async function summarize(entry, record) {
  const full = parseCache.get(entry.file);
  let meta;
  let uncertainWindow = false;
  if (full?.stamp === entry.stamp && full.offset === entry.size) {
    meta = withFinalLine(full).meta;
  } else {
    const probe = headers.get(entry.file);
    if (probe?.stamp === entry.stamp) {
      meta = probe.meta;
      uncertainWindow = entry.size > HEADER_BYTES + TAIL_BYTES;
    } else {
      meta = beginMetadata(entry);
      let handle;
      try {
        handle = await fsp.open(entry.file, 'r');
        if (entry.size <= HEADER_BYTES + TAIL_BYTES) {
          const all = await readWindow(handle, 0, entry.size);
          for (const event of windowEvents(all)) updateMetadata(meta, event);
        } else {
          uncertainWindow = true;
          const head = await readWindow(handle, 0, HEADER_BYTES);
          for (const event of windowEvents(head)) updateMetadata(meta, event, { headOnly: true });
          // Read one byte before the window so a complete first line is kept
          // when the boundary lands exactly on the start of that line.
          const tail = await readWindow(handle, entry.size - TAIL_BYTES - 1, TAIL_BYTES + 1);
          for (const event of windowEvents(tail, false)) updateMetadata(meta, event);
        }
      } catch {
        return null;
      } finally {
        await handle?.close();
      }
      cacheHeader(entry, meta);
    }
  }
  const status = resolveStatus(meta, record, entry, uncertainWindow && !meta.lifecycle);
  return {
    id: meta.id, promptPreview: meta.promptPreview, status,
    updatedAt: new Date(Math.max(meta.lastEventAt || entry.mtimeMs,
      entry.observedAt, status === 'running' ? record?.startedAt || 0 : 0)).toISOString(),
  };
}

export async function listRecentSessions({ limit = 15, offset = 0, paged = false } = {}) {
  const [index, activity] = await Promise.all([getIndex(), currentActivity()]);
  const rank = (e) => Math.max(e.mtimeMs, e.ctimeMs, e.observedAt,
    headers.get(e.file)?.meta.lastEventAt || 0, parseCache.get(e.file)?.meta.lastEventAt || 0,
    activity.get(e.id)?.startedAt || 0);
  const compare = (a, b) => rank(b) - rank(a) || a.id.localeCompare(b.id);
  const candidates = [...index.values()].sort(compare).slice(offset, offset + (paged ? limit : limit * 2));
  const results = await mapConcurrent(candidates, 4, (entry) => summarize(entry, activity.get(entry.id)));
  if (paged) return results.filter(Boolean);
  return results.filter(Boolean).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
}

function beginParse(entry, measure = true) {
  return {
    meta: beginMetadata(entry), stamp: entry.stamp, inode: entry.inode, offset: 0, size: 0,
    lastSpan: [], spanBytes: 0, longLine: false,
    steps: [], stepBytes: 0, totalSteps: 0, inflight: new Map(),
    pendingReasoning: 0, reasoningTs: null, lastFinal: '',
    telemetry: measure ? newTelemetry() : null,
    counts: { commentary: 0, command: 0, file: 0, tool: 0, search: 0, reasoning: 0 },
  };
}

function rememberStep(state, kind, ts, title, detail = '', exitCode, fields = {}) {
  const { fullOutput, fullCommand, ...visible } = fields;
  const step = { idx: ++state.totalSteps, kind, ts, title: clipText(title, 512), detail: clipText(detail, 4096), ...visible };
  if (Number.isInteger(exitCode)) step.exitCode = exitCode;
  if (state.onStep) {
    state.onStep(step, { fullOutput, fullCommand });
    return;
  }
  const bytes = Buffer.byteLength(JSON.stringify(step));
  state.stepBytes += bytes;
  state.steps.push({ step, bytes });
  while (state.steps.length > MAX_STEPS || state.stepBytes > STEP_BYTES) {
    state.stepBytes -= state.steps.shift().bytes;
  }
}

function flushReasoning(state) {
  if (!state.pendingReasoning) return;
  rememberStep(state, 'reasoning', state.reasoningTs, '深度思考 ×' + state.pendingReasoning);
  state.pendingReasoning = 0;
}

function normalizeCommand(command) {
  if (!Array.isArray(command)) return typeof command === 'string' ? command : '';
  const i = command.findIndex((c) => /^-c$|-command$/i.test(String(c)));
  return i >= 0 && command[i + 1] ? String(command[i + 1]) : command.join(' ');
}

function addMessage(state, ts, content, final) {
  const text = clipText(textContent(content), 4096);
  if (!text || (final && state.lastFinal === text)) return;
  flushReasoning(state);
  if (final) state.lastFinal = text;
  else state.counts.commentary++;
  rememberStep(state, final ? 'final' : 'commentary', ts, final ? '最终答复' : short(text), text);
}

function addFileChanges(state, ts, changes) {
  const entries = Array.isArray(changes)
    ? changes.slice(0, 40).map((c) => [c?.path, c])
    : Object.entries(changes || {}).slice(0, 40);
  const files = entries.filter(([file]) => typeof file === 'string' && file).map(([file, info]) => {
    const relative = state.meta.cwd ? path.relative(state.meta.cwd, file) : '';
    const inside = relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    return { path: clipText(inside ? relative : file, 512), kind: short(info?.kind || info?.type, 30) || 'update',
      ...(Number.isInteger(info?.added) && { added: info.added }),
      ...(Number.isInteger(info?.removed) && { removed: info.removed }) };
  });
  const lines = files.map((file) => '[' + file.kind + '] ' + file.path);
  state.counts.file++;
  rememberStep(state, 'file', ts, short(lines.join(', ')) || '修改工作区文件', lines.join('\n'), undefined, { files });
}

function addCompleted(state, ts, item) {
  if (!item) return;
  if (item.type === 'Reasoning') {
    state.counts.reasoning++;
    const summary = clipText(textContent(item.summary_text), 4096);
    if (summary) {
      flushReasoning(state);
      rememberStep(state, 'reasoning', ts, short(summary), summary);
    } else {
      state.pendingReasoning++;
      state.reasoningTs = ts || state.reasoningTs;
    }
    return;
  }
  if (item.type === 'AgentMessage') {
    addMessage(state, ts, item.content, item.phase === 'final' || item.phase === 'final_answer');
  } else if (item.type === 'CommandExecution') {
    flushReasoning(state);
    const fullCommand = normalizeCommand(item.command);
    const fullOutput = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
    const command = clipText(fullCommand, 2048);
    const output = clipText(fullOutput, 1200);
    state.counts.command++;
    rememberStep(state, 'command', ts, short(command) || '执行终端命令',
      command + (output ? '\n\n--- 输出预览 ---\n' + output : ''), item.exit_code ?? item.exitCode,
      { command, output, fullCommand, fullOutput, hasMore: fullOutput.length > output.length || fullCommand.length > command.length,
        ...(Number.isFinite(item.duration_ms) && { durationMs: item.duration_ms }) });
  } else if (item.type === 'FileChange') {
    flushReasoning(state);
    addFileChanges(state, ts, item.changes);
  } else if (item.type === 'McpToolCall') {
    flushReasoning(state);
    const name = short([item.server, item.tool].filter(Boolean).join('.'), 90) || 'tool';
    const input = clipText(typeof item.arguments?.code === 'string'
      ? item.arguments.code : JSON.stringify(item.arguments || {}, null, 2), 1200);
    state.counts.tool++;
    rememberStep(state, 'tool', ts, name + (input ? ' ' + short(input, 80) : ''), input);
  } else if (item.type === 'Extension') {
    flushReasoning(state);
    const query = typeof item.query === 'string' ? item.query : item.action?.queries?.join?.(' | ') || '';
    state.counts.search++;
    rememberStep(state, 'search', ts, (short(item.kind, 40) || 'extension') + ' ' + short(query, 100), query);
  }
}

function parseEvent(state, event) {
  updateMetadata(state.meta, event);
  const p = event.payload || {};
  if (state.telemetry && (!event.payload?.thread_id || event.payload.thread_id === state.meta.id)) {
    observeTelemetry(state.telemetry, event);
    const turn = state.telemetry.current;
    if (turn && !turn.end && turn.promptKey === undefined && event.type === 'event_msg' &&
        (p.type === 'user_message' || p.type === 'item_completed' && p.item?.type === 'UserMessage')) {
      const at = Date.parse(event.timestamp);
      if (at >= turn.start && turn.start !== null) {
        const text = textContent(p.type === 'user_message' ? p.message : p.item.content, 16384);
        if (text) turn.promptKey = promptKey(text);
      }
    }
  }
  const ts = typeof event.timestamp === 'string' ? event.timestamp : null;
  if (event.type === 'event_msg') {
    if (['task_started', 'turn_started', 'task_complete', 'turn_complete', 'turn_aborted'].includes(p.type)) {
      flushReasoning(state);
      state.inflight.clear();
      if (p.type === 'task_started' || p.type === 'turn_started') state.lastFinal = '';
    } else if (p.type === 'item_completed') {
      addCompleted(state, ts, p.item);
    } else if (p.type === 'error' || p.type === 'stream_error') {
      flushReasoning(state);
      const message = typeof p.message === 'string' ? p.message : '';
      rememberStep(state, 'error', ts, short(message) || '执行错误', message);
    }
  } else if (event.type === 'response_item') {
    if (p.type === 'message' && p.role === 'assistant' && p.phase === 'final_answer') {
      addMessage(state, ts, p.content, true);
    } else if ((p.type === 'custom_tool_call' || p.type === 'function_call') && typeof p.call_id === 'string') {
      const input = typeof p.input === 'string' ? p.input : JSON.stringify(p.arguments ?? p.input ?? '');
      state.inflight.set(clipText(p.call_id, 128), { ts, name: short(p.name, 80) || 'tool', input: clipText(input, 1200) });
      if (state.inflight.size > 32) state.inflight.delete(state.inflight.keys().next().value);
    } else if ((p.type === 'custom_tool_call_output' || p.type === 'function_call_output') && typeof p.call_id === 'string') {
      state.inflight.delete(clipText(p.call_id, 128));
    }
  }
}

function largeLineEvent(prefix) {
  // Native Codex JSONL records place these structural fields before the
  // payload body. Preserve turn boundaries even when the body is oversized.
  const text = prefix.toString('utf8');
  const compacted = /^\{"timestamp":"([^"]+)","type":"compacted","payload":\{/.exec(text);
  if (compacted) return { timestamp: compacted[1], type: 'compacted' };
  const match = /^\{"timestamp":"([^"]+)","type":"([^"]+)","payload":\{"type":"([^"]+)"/.exec(text);
  if (!match) return null;
  return { timestamp: match[1], type: match[2], payload: { type: match[3] } };
}

function consume(state, chunk) {
  let start = 0;
  while (start < chunk.length) {
    const newline = chunk.indexOf(10, start);
    const end = newline < 0 ? chunk.length : newline;
    const part = chunk.subarray(start, end);
    if (state.longLine) {
      // The bounded prefix has already been saved. Skip the remaining bytes.
    } else if (state.spanBytes + part.length > MAX_LINE_BYTES) {
      const prefix = Buffer.concat([...state.lastSpan, part]).subarray(0, LARGE_LINE_PREFIX_BYTES);
      state.lastSpan = [Buffer.from(prefix)];
      state.spanBytes = prefix.length;
      state.longLine = true;
    } else if (part.length) {
      state.lastSpan.push(Buffer.from(part));
      state.spanBytes += part.length;
    }
    if (newline >= 0) {
      const line = Buffer.concat(state.lastSpan, state.spanBytes);
      const event = state.longLine ? largeLineEvent(line) : parseLine(line);
      if (event) parseEvent(state, event);
      else if (state.telemetry && !state.longLine && line.toString('utf8').trim()) state.telemetry.corruptLines++;
      state.lastSpan = [];
      state.spanBytes = 0;
      state.longLine = false;
    }
    start = end + 1;
  }
}

function parseCost(state) {
  const runtime = state.telemetry;
  return 4096 + state.stepBytes + state.spanBytes + state.inflight.size * 2048 +
    (runtime ? runtime.turns.length * 1536 + runtime.items.size * 192 : 0);
}

function cacheParse(entry, state) {
  parseCache.delete(entry.file);
  parseCache.set(entry.file, state);
  let bytes = [...parseCache.values()].reduce((sum, item) => sum + parseCost(item), 0);
  while (parseCache.size > CACHE_ENTRIES || bytes > CACHE_BYTES) {
    const [file, value] = parseCache.entries().next().value;
    bytes -= parseCost(value);
    parseCache.delete(file);
  }
}

function withFinalLine(state) {
  if (!state.spanBytes || state.longLine) return state;
  const event = parseLine(Buffer.concat(state.lastSpan, state.spanBytes));
  if (!event) return state;
  // A complete final JSON record may lack its newline. Preview it without
  // advancing the committed state so a later append cannot count it twice.
  const preview = {
    ...state, meta: { ...state.meta }, counts: { ...state.counts },
    steps: state.steps.slice(), inflight: new Map(state.inflight),
    telemetry: state.telemetry ? structuredClone(state.telemetry) : null,
  };
  parseEvent(preview, event);
  return preview;
}

async function readDetail(entry) {
  const hit = parseCache.get(entry.file);
  if (hit?.stamp === entry.stamp && hit.offset === entry.size) {
    cacheParse(entry, hit);
    return hit;
  }
  if (scans.has(entry.file)) return scans.get(entry.file);
  const scan = (async () => {
    const canAppend = hit && hit.inode === entry.inode && entry.size > hit.size;
    const state = canAppend ? hit : beginParse(entry);
    if (canAppend) parseCache.delete(entry.file);
    const handle = await fsp.open(entry.file, 'r');
    try {
      const buffer = Buffer.alloc(READ_CHUNK_BYTES);
      while (state.offset < entry.size) {
        const count = Math.min(buffer.length, entry.size - state.offset);
        const { bytesRead } = await handle.read(buffer, 0, count, state.offset);
        if (!bytesRead) break;
        consume(state, buffer.subarray(0, bytesRead));
        state.offset += bytesRead;
      }
    } finally {
      await handle.close();
    }
    state.stamp = entry.stamp;
    state.size = entry.size;
    cacheParse(entry, state);
    return state;
  })().finally(() => scans.delete(entry.file));
  scans.set(entry.file, scan);
  return scan;
}

function detailView(entry, state, activity, maxSteps) {
  const raw = state.meta;
  const marker = recordApplies(raw, activity) ? activity : null;
  const status = resolveStatus(raw, marker, entry);
  const latest = Math.max(raw.lastEventAt || entry.mtimeMs, entry.observedAt);
  const start = raw.turnStartedAt || marker?.startedAt || Date.parse(raw.startedAt) || latest;
  const end = status === 'running' ? Date.now() : Math.max(raw.lifecycleAt || latest, marker?.finishedAt || 0);
  const meta = {
    id: raw.id, cwd: raw.cwd, model: raw.model, effort: raw.effort, status,
    promptPreview: raw.promptPreview, promptFull: raw.promptFull,
    startedAt: raw.startedAt, updatedAt: new Date(latest).toISOString(),
    turnStartedAt: new Date(start).toISOString(),
    durationSec: Math.max(0, Math.round((end - start) / 1000)),
    usage: raw.usage, counts: { ...state.counts }, size: entry.size, mtimeMs: latest,
    telemetry: telemetryView(state.telemetry),
  };
  const steps = state.steps.map(({ step }) => step);
  let next = state.totalSteps;
  if (state.pendingReasoning) {
    steps.push({ idx: ++next, kind: 'reasoning', ts: state.reasoningTs,
      title: '深度思考 ×' + state.pendingReasoning, detail: '' });
  }
  if (['running', 'unknown'].includes(status) && raw.lifecycle === 'started') {
    for (const call of state.inflight.values()) {
      steps.push({
        idx: ++next, ts: call.ts, kind: status === 'running' ? 'running' : 'pending',
        title: '工具 ' + call.name + (call.input ? ' ' + short(call.input) : ''), detail: call.input,
      });
    }
  }
  return {
    meta, steps: steps.slice(-maxSteps), totalSteps: next,
    revision: entry.stamp + ':' + state.offset + ':' + status + ':' + (marker?.startedAt || 0),
  };
}

export async function parseSessionFile(filePath, { maxSteps = MAX_STEPS, execution = null } = {}) {
  const [entry, activity] = await Promise.all([inspectFile(filePath, files.get(filePath)), execution ? null : currentActivity()]);
  if (!entry) return null;
  // Publish the new index entry when a selected file was appended after the
  // last sweep. An older open NTFS handle may still report the original mtime.
  if (files.has(filePath)) files.set(filePath, entry);
  try {
    const state = withFinalLine(await readDetail(entry));
    const detail = detailView(entry, state, activity?.get(state.meta.id.toLowerCase()),
      Math.max(1, Math.min(MAX_STEPS, maxSteps)));
    if (execution) {
      const { id, status, receipt, task_id, thread_id, dispatch_id, run_id, origin_conversation_id, startedAt, finishedAt } = execution;
      Object.assign(detail.meta, { id, status, receipt: receipt || '', task_id, thread_id, dispatch_id, run_id,
        origin_conversation_id, startedAt: new Date(startedAt).toISOString(), scoped: true,
        promptPreview: execution.promptPreview || detail.meta.promptPreview,
        durationSec: Math.max(0, Math.round(((finishedAt || Date.now()) - startedAt) / 1000)) });
      detail.revision += ':' + execution.updatedAt + ':' + status;
      const captured = detail.meta.telemetry;
      captured.compactions = null;
      const native = state.telemetry.turnCount === 1 ? await readExecutionTelemetry(thread_id, {
        startedAt, turnStartedAt: state.meta.turnStartedAt,
        end: finishedAt || (status === 'running' ? Date.now() : state.meta.lastEventAt),
        prompt: detail.meta.promptFull,
      }).catch(() => null) : null;
      if (native) {
        // CLI completion can report the session's cumulative counters after a resume.
        const usage = native.usage ?? captured.usage;
        const status = native.status === 'missing' && usage ? captured.status : native.status;
        detail.meta.telemetry = { ...native, usage, status };
        detail.revision += ':' + createHash('sha256').update(JSON.stringify(detail.meta.telemetry)).digest('hex');
      }
      if (execution.partial) detail.meta.telemetry.status = 'partial';
    }
    return detail;
  } catch {
    return null;
  }
}

async function sessionEntry(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256) return null;
  const needle = sessionId.toLowerCase();
  const index = await getIndex();
  for (const entry of index.values()) {
    const known = headers.get(entry.file)?.meta.id || parseCache.get(entry.file)?.meta.id || entry.id;
    if (known.toLowerCase() === needle || entry.id.toLowerCase() === needle) {
      return entry;
    }
  }
  return null;
}

export async function findSessionById(sessionId) {
  const entry = await sessionEntry(sessionId);
  return entry ? parseSessionFile(entry.file) : null;
}

// Match a native turn to a scoped execution without exposing other turns from the same thread.
export async function readExecutionTelemetry(sessionId, { startedAt, turnStartedAt, end, prompt, initialOnly = false }) {
  if (!THREAD_ID.test(sessionId || '') || !Number.isFinite(startedAt) || !Number.isFinite(end) || end < startedAt) return null;
  const key = initialOnly ? null : promptKey(prompt);
  if (!initialOnly && (!key || !Number.isFinite(turnStartedAt) || turnStartedAt < startedAt || turnStartedAt > end)) return null;
  const indexed = await sessionEntry(sessionId);
  const entry = indexed && await inspectFile(indexed.file, indexed);
  if (!entry) return null;
  const { meta, telemetry } = withFinalLine(await readDetail(entry));
  if (meta.id !== sessionId.toLowerCase() || !telemetry.seenHeader) return null;
  const turns = telemetry.turns.filter((turn) => turn.start !== null && turn.start >= startedAt && turn.start <= end);
  if (turns.length !== 1) return null;
  const [turn] = turns;
  if (turn.end > end || turn.metricsAt > end || turn.usageAt > end) return null;
  if (initialOnly ? turn.number !== 1 : turn.promptKey !== key || Math.abs(turn.start - turnStartedAt) > 2000) return null;
  const usage = describeUsage(turn.usage);
  const tools = Object.values(turn.tools);
  return { usage, turnUsage: usage, lastUsage: describeUsage(turn.last), turns: 1,
    updatedAt: turn.context?.at ?? turn.usageAt, context: turn.context,
    compactions: turn.compactions, lastCompactionAt: turn.lastCompactionAt, firstTokenMs: turn.firstTokenMs,
    toolsMs: tools.length ? tools.reduce((sum, ms) => sum + ms, 0) : null, tools: turn.tools,
    status: telemetry.partial || telemetry.corruptLines ? 'partial' : usage ? 'observed' : 'missing' };
}

export async function readInitialSessionPrompt(sessionId) {
  if (!THREAD_ID.test(sessionId || '')) return '';
  const entry = await sessionEntry(sessionId);
  if (!entry) return '';
  const saved = initialPrompts.get(entry.file);
  if (saved?.inode === entry.inode && (saved.prompt || saved.size === entry.size)) return saved.prompt;
  let handle;
  try {
    handle = await fsp.open(entry.file, 'r');
    const buffer = await readWindow(handle, 0, Math.min(entry.size, INITIAL_PROMPT_BYTES));
    let verified = false;
    let turnId;
    let prompt = '';
    for (const event of windowEvents(buffer)) {
      const p = event.payload;
      if (event.type === 'session_meta') {
        if (String(p?.id || p?.session_id || '').toLowerCase() !== sessionId) break;
        verified = true;
      }
      if (!verified || event.type !== 'event_msg') continue;
      if ((p?.type === 'turn_started' || p?.type === 'task_started') && p.turn_id) {
        if (turnId && turnId !== p.turn_id) break;
        turnId = p.turn_id;
      }
      if (['turn_complete', 'task_complete', 'turn_aborted'].includes(p?.type)) break;
      if (p?.type === 'item_completed' && p.item?.type === 'UserMessage') {
        prompt = clipText(textContent(p.item.content, 65536), 65536);
        break;
      }
      if (p?.type === 'user_message') {
        prompt = clipText(textContent(p.message), 65536);
        if (prompt) break;
      }
    }
    initialPrompts.set(entry.file, { inode: entry.inode, size: entry.size, prompt });
    if (initialPrompts.size > 64) initialPrompts.delete(initialPrompts.keys().next().value);
    return prompt;
  } catch {
    return '';
  } finally {
    await handle?.close();
  }
}

export async function readTelemetryTurns(sessionId) {
  const entry = await sessionEntry(sessionId);
  if (!entry) return null;
  const { telemetry } = withFinalLine(await readDetail(entry));
  return { turns: telemetry.turns, partial: telemetry.turnsTruncated || telemetry.partial || !!telemetry.corruptLines };
}

// History is read from the original session file, with bounded results and a stable step cursor.
export async function readSessionHistory(sessionId, { before, q = '', kind = 'all', step, signal, execution } = {}) {
  const entry = execution ? await inspectFile(execution.file) : await sessionEntry(sessionId);
  if (!entry) return null;
  const state = beginParse(entry, false);
  const selected = [];
  let total = 0;
  let content = null;
  state.onStep = (row, full) => {
    if (step) {
      if (row.idx === step) {
        const limit = 262144;
        const output = full.fullOutput ?? row.output ?? '';
        const command = full.fullCommand ?? row.command ?? '';
        content = { ...row, output: output.slice(0, limit), command: command.slice(0, 32768),
          truncated: output.length > limit || command.length > 32768 };
      }
      return;
    }
    if (row.idx >= before || !matchesStep(row, kind)) return;
    if (q && ![row.title, row.detail, full.fullOutput, full.fullCommand].some((value) => value?.toLowerCase().includes(q))) return;
    total++;
    selected.push(row);
    if (selected.length > 60) selected.shift();
  };
  const file = await fsp.open(entry.file, 'r');
  try {
    const buffer = Buffer.alloc(READ_CHUNK_BYTES);
    for (let offset = 0; offset < entry.size && !content && state.totalSteps < before - 1;) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, entry.size - offset), offset);
      if (!bytesRead) break;
      consume(state, buffer.subarray(0, bytesRead));
      offset += bytesRead;
      if (offset === entry.size && state.spanBytes && !state.longLine) {
        const event = parseLine(Buffer.concat(state.lastSpan, state.spanBytes));
        if (event) parseEvent(state, event);
      }
    }
    return step ? content : { steps: selected, before: total > selected.length ? selected[0].idx : null };
  } finally {
    await file.close();
  }
}

function matchesStep(step, kind) {
  if (kind === 'all') return true;
  if (kind === 'error') return step.kind === 'error' || Number.isInteger(step.exitCode) && step.exitCode !== 0;
  if (kind === 'key') return ['commentary', 'file', 'final'].includes(step.kind);
  if (kind === 'command_tools') return ['command', 'tool', 'search'].includes(step.kind);
  return step.kind === kind;
}
