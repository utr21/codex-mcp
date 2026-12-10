import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EFFORTS } from '../../scripts/codex-exec.mjs';
import { conversationId } from '../../scripts/conversation-origin.mjs';
import { readSessionActivity } from '../../scripts/session-activity.mjs';
import { executionTitle } from '../../scripts/execution-title.mjs';
import { readExecutionTelemetry, readInitialSessionPrompt } from './session-parser.mjs';

const LOG_NAME = /^task-\d{1,12}\.log$/;
const START = /^\[(?:[01]\d|2[0-4]):[0-5]\d:[0-5]\d\] 🚀 启动 Codex \(codex-cli [^()\r\n]{1,60}\) \| 模式=(run|reply|review) \| 模型=(.*?)(?: \| 档位=([a-z]+))? \| 沙箱=(?:read-only|workspace-write|danger-full-access)(?: \| thread_id=[\da-f-]{36})?$/i;
const STEP = /^\[((?:[01]\d|2[0-4]):[0-5]\d:[0-5]\d)\] (\S+) (.+)$/;
const THREAD = /^\[\d\d:\d\d:\d\d\] 🧵 会话已建立 thread_id=([a-f0-9-]{36})$/i;
const MAX_BYTES = 256 * 1024;
const HEADER_BYTES = 16 * 1024;
const HEADER_CHARS = 140;
const HISTORY_PAGE = 60;
const KINDS = new Map([['💻', 'command'], ['⚠', 'error'], ['🔧', 'tool'], ['🔎', 'search'],
  ['💭', 'reasoning'], ['💬', 'commentary'], ['📝', 'file'], ['📋', 'commentary'],
  ['❌', 'error'], ['⏸', 'pending'], ['▶', 'commentary'], ['⏰', 'error']]);
const cached = new Map();

function executionId(origin, name) {
  const hex = createHash('sha256').update('agy-runner-log\0' + origin + '\0' + name).digest('hex');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');
}

async function taskLogDirectory(origin) {
  if (conversationId(origin) !== origin) return null;
  let dir = path.resolve(process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity'));
  try {
    for (const part of ['brain', origin, '.system_generated', 'tasks']) {
      dir = path.join(dir, part);
      if (!(await fs.lstat(dir)).isDirectory()) return null;
    }
    return dir;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return null;
    throw error;
  }
}

function header(lines) {
  const start = START.exec(lines[0]?.replace(/^\uFEFF/, '') || '');
  if (!start) return null;
  const ids = new Set();
  let title = '';
  let progress = '';
  for (const line of lines.slice(1)) {
    if (line === '=== CODEX FINAL RESULT ===') break;
    if (/^\[\d\d:\d\d:\d\d\] 📌 Codex Live execution_id=[\da-f-]{36}$/i.test(line)) return null;
    const match = THREAD.exec(line);
    if (match) ids.add(conversationId(match[1]));
    const currentTitle = /^\[\d\d:\d\d:\d\d\] 🏷️? 本次任务：(.+)$/.exec(line);
    if (currentTitle && !ids.size && !title) title = currentTitle[1];
    const currentProgress = /^\[\d\d:\d\d:\d\d\] 💬 步骤 #\d+ 阶段播报: (.+)$/.exec(line);
    if (currentProgress && !progress) progress = currentProgress[1];
  }
  const id = ids.size === 1 ? [...ids][0] : null;
  return id ? { id, model: start[2].slice(0, HEADER_CHARS), mode: start[1],
    effort: EFFORTS.includes(start[3]) ? start[3] : '', title, progress } : null;
}

function finish(lines) {
  const marker = lines.indexOf('=== CODEX FINAL RESULT ===');
  if (marker < 1) return null;
  const terminal = lines[marker - 1] || lines[marker - 2] || '';
  if (!/^\[\d\d:\d\d:\d\d\] (?:✅|❌) 结束 \(exit=-?\d+/.test(terminal)) return null;
  const code = /\bexit=(-?\d+)/.exec(terminal);
  return code ? { status: Number(code[1]) === 0 ? 'completed' : 'aborted', marker,
    receipt: lines.slice(marker + 1).join('\n').trim().slice(0, 16000) } : null;
}

async function readLog(origin, dir, name) {
  const file = path.join(dir, name);
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || !stat.size) return null;
    const stamp = [stat.ino, stat.size, stat.mtimeMs].join(':');
    const previous = cached.get(file);
    if (previous?.stamp === stamp) return previous.value;
    const handle = await fs.open(file, 'r');
    let value = null;
    try {
      const head = Buffer.alloc(Math.min(HEADER_BYTES, stat.size));
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      const prefix = head.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
      const info = header(prefix);
      if (info) {
        const tail = Buffer.alloc(Math.min(stat.size, MAX_BYTES));
        const tailStart = stat.size - tail.length;
        const { bytesRead: count } = await handle.read(tail, 0, tail.length, tailStart);
        const lines = [];
        const offsets = [];
        let offset = tailStart ? tail.indexOf(10) + 1 : 0;
        while (offset < count) {
          const newline = tail.indexOf(10, offset);
          if (newline < 0 || newline >= count) break;
          offsets.push(tailStart + offset + 1);
          lines.push(tail.subarray(offset, newline).toString('utf8').replace(/\r$/, ''));
          offset = newline + 1;
        }
        const ended = finish(lines);
        const launch = stat.birthtimeMs || stat.mtimeMs;
        const taskNumber = name.slice(5, -4);
        const base = { id: executionId(origin, name), thread_id: info.id, task_id: null, origin_conversation_id: origin,
          model: info.model, effort: info.effort, title: info.title, mode: info.mode, progress: info.progress,
          taskNumber, source: 'agy-runner-log',
          status: ended?.status || 'unknown', startedAt: launch, updatedAt: stat.mtimeMs, receipt: ended?.receipt || '',
          revision: stamp, truncated: tailStart > 0 };
        // Only keep recent parsed entries. Full native thread data is separate
        // and can include turns from several AGY conversations.
        const steps = [];
        const stop = ended ? ended.marker : lines.length;
        for (let i = 0; i < stop; i++) {
          const thread = THREAD.exec(lines[i]);
          if (thread && conversationId(thread[1]) !== info.id) return null;
          const match = STEP.exec(lines[i]);
          const kind = match && KINDS.get(match[2].replaceAll('\uFE0F', ''));
          if (!kind) continue;
          const text = match[3].slice(0, 512);
          const exit = /^命令退出码=(-?\d+):/.exec(text);
          const command = kind === 'command' ? text.replace(/^步骤 #\d+ 执行命令: /, '') : null;
          const [hours, minutes, seconds] = match[1].split(':').map(Number);
          const at = new Date(stat.mtimeMs);
          at.setHours(hours % 24, minutes, seconds, 0);
          if (at.getTime() > stat.mtimeMs + 60_000) at.setDate(at.getDate() - 1);
          steps.push({ idx: offsets[i], stepNumber: steps.length + 1, kind, ts: at.toISOString(),
            title: command || text, detail: text,
            ...(command && { command }),
            ...(exit && { exitCode: Number(exit[1]) }) });
        }
        value = { ...base, steps };
      }
    } finally {
      await handle.close();
    }
    cached.delete(file);
    cached.set(file, { stamp, value });
    if (cached.size > 48) cached.delete(cached.keys().next().value);
    return value;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return null;
    throw error;
  }
}

function withStatus(record, activity) {
  if (!record || record.status !== 'unknown') return record;
  const marker = activity.get(record.thread_id);
  if (marker?.status !== 'running' || marker.startedAt < record.startedAt - 2000 ||
      marker.startedAt > record.updatedAt + 2000) return record;
  return { ...record, status: 'running' };
}

async function forDisplay(record, activity, includePrompt = false) {
  if (!record) return null;
  const { mode, title, progress, ...visible } = withStatus(record, activity);
  // A resume may belong to another conversation. Never reuse its thread's first prompt.
  const initialPrompt = mode === 'run' && (includePrompt || !title) ? await readInitialSessionPrompt(record.thread_id) : '';
  const promptPreview = title || executionTitle(initialPrompt) || executionTitle(progress) || 'AGY 后台任务 ' + record.taskNumber;
  const promptFull = includePrompt ? initialPrompt : '';
  const promptRevision = promptFull ? createHash('sha256').update(promptFull).digest('hex') : '';
  return { ...visible, initialRun: mode === 'run', promptPreview, promptFull,
    revision: [record.revision, promptPreview, promptRevision].join(':') };
}

export async function agyRunnerLogs(origin, id, { includePrompt = false } = {}) {
  const dir = await taskLogDirectory(origin);
  if (!dir) return id ? null : [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error) => {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return [];
    throw error;
  });
  const names = entries.filter((entry) => entry.isFile() && LOG_NAME.test(entry.name)).map(({ name }) => name);
  const activity = await readSessionActivity().catch(() => new Map());
  if (id) {
    const name = names.find((entry) => executionId(origin, entry) === id);
    return name ? forDisplay(await readLog(origin, dir, name), activity, includePrompt) : null;
  }
  const records = [];
  for (let i = 0; i < names.length; i += 8) {
    const batch = await Promise.all(names.slice(i, i + 8).map(async (name) => forDisplay(await readLog(origin, dir, name), activity)));
    for (const record of batch) {
      if (record) {
        const { steps, receipt, ...summary } = record;
        records.push(summary);
      }
    }
  }
  return records;
}

export async function agyRunnerDetail(record) {
  const { steps, revision, initialRun, ...meta } = record;
  const counts = {};
  for (const step of steps) counts[step.kind] = (counts[step.kind] || 0) + 1;
  const end = meta.status === 'running' ? Date.now() : meta.updatedAt;
  const telemetry = initialRun ? await readExecutionTelemetry(meta.thread_id, {
    startedAt: meta.startedAt, end, initialOnly: true,
  }).catch(() => null) : null;
  const metricsRevision = telemetry ? createHash('sha256').update(JSON.stringify(telemetry)).digest('hex') : '';
  return { meta: { ...meta, telemetry, scoped: true, startedAt: new Date(meta.startedAt).toISOString(),
    updatedAt: new Date(meta.updatedAt).toISOString(), turnStartedAt: new Date(meta.startedAt).toISOString(),
    durationSec: Math.max(0, Math.round((end - meta.startedAt) / 1000)), counts },
  steps: steps.slice(-200), totalSteps: steps.length, revision: [revision, meta.status, metricsRevision].join(':') };
}

export function agyRunnerHistory(record, { before, kind, q, step }) {
  if (step) return record.steps.find(({ idx }) => idx === step) || null;
  const matches = record.steps.filter((row) => row.idx < before &&
    (kind === 'all' || kind === row.kind || kind === 'command_tools' && ['command', 'tool', 'search'].includes(row.kind) ||
      kind === 'key' && ['commentary', 'file', 'final'].includes(row.kind)) && row.title.toLowerCase().includes(q));
  const page = matches.slice(-HISTORY_PAGE);
  return { steps: page, before: matches.length > page.length ? page[0].idx : null };
}
