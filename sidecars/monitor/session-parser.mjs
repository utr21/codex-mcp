import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LARGE_FILE_THRESHOLD = 4 * 1024 * 1024; // 4 MB
const HEAD_SLICE_BYTES = 192 * 1024;          // 192 KB head for session_meta / prompt
const TAIL_SLICE_BYTES = 768 * 1024;          // 768 KB tail for recent steps & status
const MAX_CACHE_ENTRIES = 64;

const parseCache = new Map();

export function getCodexSessionsDir() {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return path.join(codexHome, 'sessions');
}

function walkJsonlFiles(rootDir, out = []) {
  if (!fs.existsSync(rootDir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      walkJsonlFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try {
        const st = fs.statSync(full);
        out.push({
          path: full,
          name: entry.name,
          mtimeMs: st.mtimeMs,
          ctimeMs: st.ctimeMs,
          size: st.size,
        });
      } catch {}
    }
  }
  return out;
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      if (part && typeof part.output_text === 'string') return part.output_text;
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

function normalizeCommand(cmd) {
  if (Array.isArray(cmd)) {
    const idx = cmd.findIndex((c) => /^-c$|-command$/i.test(String(c)));
    if (idx >= 0 && cmd[idx + 1]) return String(cmd[idx + 1]).trim();
    return cmd.join(' ').trim();
  }
  return String(cmd || '').trim();
}

function shortenPath(filePath, cwd) {
  if (!filePath) return '';
  if (cwd) {
    try {
      const rel = path.relative(cwd, filePath);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
    } catch {}
  }
  return filePath;
}

function compactLine(text, max = 140) {
  const one = String(text || '').replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 1) + '…' : one;
}

function readBoundedLines(filePath, fileSize) {
  if (fileSize <= LARGE_FILE_THRESHOLD) {
    const text = fs.readFileSync(filePath, 'utf8');
    return { lines: text.split(/\r?\n/), truncatedHead: false };
  }

  // For huge session files (e.g. 50-100 MB+), only read head + tail slices so
  // we never stall the event loop or blow up memory.
  const fd = fs.openSync(filePath, 'r');
  try {
    const headLen = Math.min(HEAD_SLICE_BYTES, fileSize);
    const headBuf = Buffer.allocUnsafe(headLen);
    fs.readSync(fd, headBuf, 0, headLen, 0);
    const headLines = headBuf.toString('utf8').split(/\r?\n/);
    if (headLines.length > 1) headLines.pop(); // drop partial last line

    const tailStart = Math.max(headLen, fileSize - TAIL_SLICE_BYTES);
    const tailLen = fileSize - tailStart;
    const tailBuf = Buffer.allocUnsafe(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, tailStart);
    const tailLines = tailBuf.toString('utf8').split(/\r?\n/);
    if (tailStart > 0 && tailLines.length > 1) tailLines.shift(); // drop partial first line

    return { lines: [...headLines, ...tailLines], truncatedHead: true };
  } finally {
    fs.closeSync(fd);
  }
}

function pruneCache() {
  if (parseCache.size <= MAX_CACHE_ENTRIES) return;
  const entries = [...parseCache.entries()].sort((a, b) => a[1].accessedAt - b[1].accessedAt);
  while (parseCache.size > MAX_CACHE_ENTRIES && entries.length) {
    const [key] = entries.shift();
    parseCache.delete(key);
  }
}

function buildParsedSession(filePath, stat) {
  const { lines, truncatedHead } = readBoundedLines(filePath, stat.size);

  const meta = {
    id: path.basename(filePath, '.jsonl'),
    filePath,
    cwd: '',
    model: '',
    startedAt: null,
    updatedAt: new Date(stat.mtimeMs).toISOString(),
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    truncatedLargeFile: truncatedHead,
    status: 'idle',
    promptPreview: '',
    usage: null,
    counts: {
      commentary: 0,
      command: 0,
      file: 0,
      tool: 0,
      search: 0,
      reasoning: 0,
    },
  };

  let lastLifecycle = null;
  let lastEventMs = stat.mtimeMs;
  const rawSteps = [];
  let pendingReasoningCount = 0;
  let pendingReasoningTs = null;
  const inflightCalls = new Map();

  const flushReasoning = () => {
    if (pendingReasoningCount > 0) {
      rawSteps.push({
        ts: pendingReasoningTs,
        kind: 'reasoning',
        title: `深度思考 ×${pendingReasoningCount}`,
        detail: '',
        count: pendingReasoningCount,
      });
      pendingReasoningCount = 0;
      pendingReasoningTs = null;
    }
  };

  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = obj.timestamp || null;
    if (ts) {
      const parsedTs = Date.parse(ts);
      if (Number.isFinite(parsedTs) && parsedTs > lastEventMs) lastEventMs = parsedTs;
    }
    const p = obj.payload || {};

    if (obj.type === 'session_meta') {
      if (p.session_id || p.id) meta.id = p.session_id || p.id;
      if (p.cwd) meta.cwd = p.cwd;
      if (p.timestamp && !meta.startedAt) meta.startedAt = p.timestamp;
      continue;
    }

    if (obj.type === 'world_state') {
      const m = p.state?.collaboration_mode?.model;
      if (m && !meta.model) meta.model = m;
      continue;
    }

    if (obj.type === 'response_item') {
      if ((p.type === 'custom_tool_call' || p.type === 'function_call') && p.call_id) {
        inflightCalls.set(p.call_id, {
          ts,
          name: p.name || 'tool',
          input: typeof p.input === 'string' ? p.input : JSON.stringify(p.arguments || p.input || ''),
        });
      } else if ((p.type === 'custom_tool_call_output' || p.type === 'function_call_output') && p.call_id) {
        inflightCalls.delete(p.call_id);
      } else if (p.type === 'message' && p.role === 'assistant' && p.phase === 'final_answer') {
        const text = extractTextFromContent(p.content);
        if (text) {
          const prev = rawSteps[rawSteps.length - 1];
          if (!prev || prev.detail !== text) {
            flushReasoning();
            rawSteps.push({ ts, kind: 'final', title: '最终答复', detail: text });
          }
        }
      }
      continue;
    }

    if (obj.type === 'event_msg') {
      if (p.type === 'thread_settings_applied' && p.thread_settings?.model) {
        meta.model = p.thread_settings.model;
      } else if (p.type === 'task_started') {
        lastLifecycle = 'started';
        if (!meta.startedAt && ts) meta.startedAt = ts;
      } else if (p.type === 'task_complete' || p.type === 'turn_complete') {
        lastLifecycle = 'completed';
        inflightCalls.clear();
      } else if (p.type === 'turn_aborted') {
        lastLifecycle = 'aborted';
        inflightCalls.clear();
      } else if (p.type === 'token_count' && p.info?.total_token_usage) {
        meta.usage = p.info.total_token_usage;
      } else if (p.type === 'item_completed' && p.item) {
        const item = p.item;
        if (item.type === 'UserMessage') {
          const text = extractTextFromContent(item.content);
          if (text && !meta.promptPreview) {
            meta.promptPreview = compactLine(text.replace(/^#+\s*/, ''), 110);
          }
        } else if (item.type === 'Reasoning') {
          meta.counts.reasoning++;
          const summary = Array.isArray(item.summary_text)
            ? item.summary_text.filter(Boolean).join('\n').trim()
            : '';
          if (summary) {
            flushReasoning();
            rawSteps.push({
              ts,
              kind: 'reasoning',
              title: compactLine(summary, 140),
              detail: summary,
            });
          } else {
            pendingReasoningCount++;
            pendingReasoningTs = ts || pendingReasoningTs;
          }
        } else if (item.type === 'AgentMessage') {
          flushReasoning();
          const text = extractTextFromContent(item.content);
          if (text) {
            const isFinal = item.phase === 'final' || item.phase === 'final_answer';
            meta.counts.commentary++;
            rawSteps.push({
              ts,
              kind: isFinal ? 'final' : 'commentary',
              title: isFinal ? '最终答复' : compactLine(text, 160),
              detail: text,
            });
          }
        } else if (item.type === 'CommandExecution') {
          flushReasoning();
          meta.counts.command++;
          const cmd = normalizeCommand(item.command);
          const exitCode = item.exit_code ?? item.exitCode ?? null;
          const output = typeof item.aggregated_output === 'string'
            ? item.aggregated_output.slice(0, 1200)
            : '';
          rawSteps.push({
            ts,
            kind: 'command',
            title: compactLine(cmd, 120) || '执行终端命令',
            detail: cmd + (output ? `\n\n--- 输出预览 ---\n${output}` : ''),
            exitCode,
            durationMs: item.duration_ms ?? null,
          });
        } else if (item.type === 'FileChange') {
          flushReasoning();
          meta.counts.file++;
          const entries = [];
          if (Array.isArray(item.changes)) {
            for (const c of item.changes) {
              entries.push({ path: shortenPath(c.path || '', meta.cwd), type: c.kind || c.type || 'update' });
            }
          } else if (item.changes && typeof item.changes === 'object') {
            for (const [fp, info] of Object.entries(item.changes)) {
              entries.push({ path: shortenPath(fp, meta.cwd), type: info?.type || 'update' });
            }
          }
          const label = entries.length
            ? entries.map((e) => `[${e.type}] ${e.path}`).join(', ')
            : '修改工作区文件';
          rawSteps.push({
            ts,
            kind: 'file',
            title: compactLine(label, 140),
            detail: entries.map((e) => `${e.type.toUpperCase()}  ${e.path}`).join('\n'),
            files: entries,
          });
        } else if (item.type === 'McpToolCall') {
          flushReasoning();
          meta.counts.tool++;
          const name = [item.server, item.tool].filter(Boolean).join('.') || 'tool';
          const codePreview = typeof item.arguments?.code === 'string'
            ? item.arguments.code
            : JSON.stringify(item.arguments || {}, null, 2);
          rawSteps.push({
            ts,
            kind: 'tool',
            title: `${name}: ${compactLine(codePreview, 95)}`,
            detail: codePreview.slice(0, 1200),
          });
        } else if (item.type === 'Extension') {
          flushReasoning();
          meta.counts.search++;
          const kind = item.kind || 'extension';
          const query = item.query || (Array.isArray(item.action?.queries) ? item.action.queries.join(' | ') : '');
          rawSteps.push({
            ts,
            kind: 'search',
            title: `${kind}: ${compactLine(query, 120)}`,
            detail: query,
          });
        }
      }
    }
  }

  flushReasoning();

  // Surface any in-flight tool call so long commands (e.g. MATLAB) visibly show as running
  if (lastLifecycle === 'started' && inflightCalls.size > 0) {
    for (const call of inflightCalls.values()) {
      rawSteps.push({
        ts: call.ts,
        kind: 'running',
        title: `正在执行 ${call.name}: ${compactLine(call.input, 120)}`,
        detail: String(call.input || '').slice(0, 1200),
      });
    }
  }

  meta.mtimeMs = lastEventMs;
  meta.updatedAt = new Date(lastEventMs).toISOString();

  return { meta, lastLifecycle, rawSteps };
}

function finalizeView(cached, maxSteps) {
  const meta = { ...cached.meta };
  const ageMs = Date.now() - meta.mtimeMs;
  if (cached.lastLifecycle === 'completed') {
    meta.status = 'completed';
  } else if (cached.lastLifecycle === 'aborted') {
    meta.status = 'aborted';
  } else if (ageMs < 360_000) {
    meta.status = 'running';
  } else {
    meta.status = 'idle';
  }

  const startMs = meta.startedAt ? Date.parse(meta.startedAt) : meta.mtimeMs;
  const endMs = meta.status === 'running' ? Date.now() : meta.mtimeMs;
  meta.durationSec = Number.isFinite(startMs) ? Math.max(0, Math.round((endMs - startMs) / 1000)) : 0;

  const totalSteps = cached.rawSteps.length;
  const steps = cached.rawSteps.slice(-maxSteps).map((s, idx) => ({
    idx: totalSteps - Math.min(totalSteps, maxSteps) + idx + 1,
    ...s,
  }));

  return { meta, totalSteps, steps };
}

export function parseSessionFile(filePath, { maxSteps = 200 } = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    parseCache.delete(filePath);
    return null;
  }

  const hit = parseCache.get(filePath);
  if (hit && hit.size === stat.size && hit.rawMtimeMs === stat.mtimeMs) {
    hit.accessedAt = Date.now();
    return finalizeView(hit, maxSteps);
  }

  let built;
  try {
    built = buildParsedSession(filePath, stat);
  } catch {
    return null;
  }

  const entry = {
    size: stat.size,
    rawMtimeMs: stat.mtimeMs,
    accessedAt: Date.now(),
    ...built,
  };
  parseCache.set(filePath, entry);
  pruneCache();
  return finalizeView(entry, maxSteps);
}

export function listRecentSessions({ limit = 15 } = {}) {
  const dir = getCodexSessionsDir();
  const files = walkJsonlFiles(dir);
  files.sort((a, b) => Math.max(b.mtimeMs, b.ctimeMs) - Math.max(a.mtimeMs, a.ctimeMs));
  const results = [];
  for (const f of files.slice(0, Math.max(limit * 2, 25))) {
    const parsed = parseSessionFile(f.path, { maxSteps: 1 });
    if (parsed) {
      results.push({
        ...parsed.meta,
        totalSteps: parsed.totalSteps,
        lastStep: parsed.steps[parsed.steps.length - 1] || null,
      });
    }
  }
  results.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  return results.slice(0, limit);
}

export function findSessionById(sessionId) {
  if (!sessionId) return null;
  const dir = getCodexSessionsDir();
  const files = walkJsonlFiles(dir);
  files.sort((a, b) => Math.max(b.mtimeMs, b.ctimeMs) - Math.max(a.mtimeMs, a.ctimeMs));
  const needle = String(sessionId).toLowerCase();
  for (const f of files) {
    if (f.name.toLowerCase().includes(needle)) {
      return parseSessionFile(f.path);
    }
  }
  return null;
}
