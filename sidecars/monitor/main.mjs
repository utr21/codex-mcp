import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readCodexQuota } from './quota.mjs';
import { listRecentSessions, findSessionById, parseSessionFile, readSessionHistory } from './session-parser.mjs';
import { conversationOrigins, conversationRun, listConversationRuns } from '../../scripts/conversation-runs.mjs';
import { agyRunnerDetail, agyRunnerHistory, agyRunnerLogs } from './agy-runner-log.mjs';
import { readScope, isInScope } from './conversation-scope.mjs';
import { taskSummary } from '../../scripts/task-lifecycle.mjs';
import { resolveDecision } from '../../scripts/task-gates.mjs';
import { listTaskRecords, readTask, TASK_ID, TaskError } from '../../scripts/task-store.mjs';
import { THREAD_ID } from '../../scripts/session-activity.mjs';
import { readMcpPresence } from '../../scripts/mcp-presence.mjs';
import { startTaskWake } from './task-wake.mjs';
import { v112Config, v112Control } from './v112-api.mjs';
import { dashboardPage, dashboardTask, invalidateDashboardTask, readDashboard, screenText } from './dashboard-data.mjs';

const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.CODEX_LIVE_PORT);
const token = Buffer.from(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '');
const LOOPBACK = '127.0.0.1';
const USER = { role: 'user' };
let attention;
let attentionExpires = 0;

async function readPreload() {
  const candidates = [
    process.env.ANTIGRAVITY_APP_DATA_DIR &&
      path.join(process.env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ].filter(Boolean);
  for (const file of candidates) {
    try { return await fs.readFile(file, 'utf8'); } catch {}
  }
  return '';
}

function isAuthorized(req, url) {
  const supplied = req.headers['x-sidecar-token'] || (url.pathname === '/' ? url.searchParams.get('token') : '');
  if (!token.length || typeof supplied !== 'string') return false;
  const received = Buffer.from(supplied);
  return received.length === token.length && timingSafeEqual(received, token);
}

const BASE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

function respond(res, status, type, body, headers = {}) {
  res.writeHead(status, { ...BASE_HEADERS, 'Content-Type': type + '; charset=utf-8', ...headers });
  res.end(body);
}

function json(res, status, body, headers) {
  respond(res, status, 'application/json', JSON.stringify(body), headers);
}

function conditioned(req, res, data, revision = JSON.stringify(data)) {
  const etag = '"' + createHash('sha256').update(revision).digest('base64url') + '"';
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ...BASE_HEADERS, ETag: etag });
    return res.end();
  }
  return json(res, 200, data, { ETag: etag });
}

function displayStep(step) {
  return { ...step, title: screenText(step.title, 512), detail: screenText(step.detail),
    ...(step.command !== undefined && { command: screenText(step.command, 32768) }),
    ...(step.output !== undefined && { output: screenText(step.output, 262144) }),
    ...(step.files && { files: step.files.map((file) => ({ ...file, path: screenText(file.path, 512), kind: screenText(file.kind, 30) })) }),
  };
}

function readAttention() {
  if (!attention || Date.now() >= attentionExpires) {
    attentionExpires = Date.now() + 4_000;
    attention = listTaskRecords({ limit: 50 }).then((tasks) => {
      if (!tasks.length) return undefined;
      const summaries = tasks.map((task) => taskSummary(task));
      return {
        pending: summaries.reduce((sum, task) => sum + task.pending_events, 0),
        tasks: summaries.filter((task) => !['accepted', 'cancelled'].includes(task.status) ||
          task.pending_events).slice(0, 15).map(({ cwd, ...task }) => task),
        gates: tasks.flatMap((task) => task.gates.filter((gate) =>
          gate.status === 'pending' && gate.requiredApprover === 'user' &&
          !task.cancelAt && gate.expiresAt > Date.now()).map((gate) => ({
          task_id: task.id, gate_id: gate.id, question: gate.question, impact: gate.impact,
          evidence: gate.evidence, context: gate.context, options: gate.options, type: gate.type,
          recommended: gate.recommendedOption,
        }))).slice(0, 6),
      };
    }).catch(() => ({ unavailable: true }));
  }
  return attention;
}

async function userDecision(req, res, scope) {
  if (req.headers['sec-fetch-site'] === 'cross-site' ||
      !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
    return json(res, 403, { error: '仅允许受信任的侧栏请求。' });
  }
  let body = '';
  for await (const chunk of req.setEncoding('utf8')) {
    body += chunk;
    if (Buffer.byteLength(body) > 8192) return json(res, 413, { error: '决策请求过大。' });
  }
  try {
    const data = JSON.parse(body);
    if (!data || Object.keys(data).some((key) => !['task_id', 'gate_id', 'decision', 'option', 'option_index', 'note'].includes(key))) {
      return json(res, 400, { error: '无效决策参数。' });
    }
    const task = typeof data.task_id === 'string' && TASK_ID.test(data.task_id) ? await readTask(data.task_id) : null;
    if (!task || !isInScope(task.originConversationId, scope)) return json(res, 409, { error: '决策不在当前范围内或已失效。' });
    if (data.option_index !== undefined) {
      if (data.option !== undefined || !Number.isInteger(data.option_index) || data.option_index < 0) {
        return json(res, 400, { error: '无效决策选项。' });
      }
      const decision = task?.gates.find((gate) => gate.id === data.gate_id);
      if (typeof decision?.options?.[data.option_index] !== 'string') {
        return json(res, 409, { error: '决策或选项已失效。' });
      }
      data.option = decision.options[data.option_index];
    }
    const gate = await resolveDecision(data.task_id, USER, data);
    attentionExpires = 0;
    invalidateDashboardTask(data.task_id);
    return json(res, 200, { gate });
  } catch (error) {
    if (error instanceof TaskError || error instanceof SyntaxError || error.code === 'ENOENT') {
      return json(res, 409, { error: error instanceof TaskError ? error.message : '决策已失效。' });
    }
    throw error;
  }
}

async function start() {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Set a valid ANTIGRAVITY_SIDECAR_WEB_PORT or CODEX_LIVE_PORT.');
  }
  const [indexHtml, preload, manifest, style, dashboardScript] = await Promise.all([
    fs.readFile(new URL('index.html', import.meta.url), 'utf8'), readPreload(),
    fs.readFile(new URL('../../plugin.json', import.meta.url), 'utf8').then(JSON.parse),
    fs.readFile(new URL('dashboard.css', import.meta.url), 'utf8'),
    fs.readFile(new URL('dashboard.js', import.meta.url), 'utf8'),
  ]);

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url || '/', 'http://' + LOOPBACK + ':' + port); } catch {
      return json(res, 400, { error: 'invalid request URL' });
    }
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return json(res, 200, { ok: true, version: manifest.version });
    }
    if (req.method === 'GET' && url.pathname === '/preload.js') {
      return respond(res, 200, 'application/javascript', preload);
    }
    if (req.method === 'GET' && url.pathname === '/dashboard.css') return respond(res, 200, 'text/css', style);
    if (req.method === 'GET' && url.pathname === '/dashboard.js') return respond(res, 200, 'application/javascript', dashboardScript);
    if (!isAuthorized(req, url)) return json(res, 401, { error: 'unauthorized' });
    const scope = readScope(url.searchParams);
    if (!scope) return json(res, 400, { error: '对话范围无效。' });
    if (url.pathname === '/api/v112/config') return v112Config(req, res, url, scope, json);
    if (url.pathname === '/api/v112/control') return v112Control(req, res, scope, json);
    if (req.method === 'POST' && url.pathname === '/api/task-gate') return userDecision(req, res, scope);
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
    if (url.pathname === '/') {
      const nonce = randomBytes(18).toString('base64');
      const script = '<script nonce="' + nonce + '"';
      const page = indexHtml
        .replace('<script src="/preload.js">', script + ' src="/preload.js">')
        .replace('<script src="/dashboard.js">', script + ' src="/dashboard.js">');
      return respond(res, 200, 'text/html', page, {
        'Content-Security-Policy': "default-src 'none'; script-src 'nonce-" + nonce +
          "'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
      });
    }
    if (url.pathname === '/api/sessions') {
      const [sessions, tasks] = await Promise.all([listRecentSessions({ limit: 15 }), readAttention()]);
      return json(res, 200, { sessions, ...(tasks && { attention: tasks }) });
    }
    if (url.pathname === '/api/quota') {
      return json(res, 200, await readCodexQuota(manifest.version, { force: url.searchParams.get('refresh') === '1' }));
    }
    if (url.pathname === '/api/dashboard') {
      const params = dashboardPage(url.searchParams);
      if (!params) return json(res, 400, { error: '无效的任务筛选或分页。' });
      const [dashboard, mcp, runOrigins] = await Promise.all([readDashboard(params, scope), readMcpPresence(), conversationOrigins()]);
      return conditioned(req, res, { version: manifest.version, mcp, ...dashboard,
        origins: [...new Set([...dashboard.origins, ...runOrigins])].sort() });
    }
    if (url.pathname === '/api/task') {
      const id = url.searchParams.get('id');
      const runtime = url.searchParams.get('runtime');
      if (!TASK_ID.test(id || '') || (runtime !== null && runtime !== '1')) return json(res, 400, { error: '无效任务查询参数。' });
      const data = await dashboardTask(id, runtime === '1', scope);
      return data ? conditioned(req, res, data) : json(res, 404, { error: '任务不存在。' });
    }
    if (url.pathname === '/api/session-list') {
      const page = Number(url.searchParams.get('page') || 1);
      if (!Number.isInteger(page) || page < 1 || page > 100000) return json(res, 400, { error: '无效会话页码。' });
      if (scope.value !== 'all') {
        const taskId = url.searchParams.get('task_id');
        if (taskId !== null && !TASK_ID.test(taskId)) return json(res, 400, { error: '无效任务 ID。' });
        const [structured, background] = await Promise.all([listConversationRuns(scope.origin, taskId),
          !taskId && scope.origin ? agyRunnerLogs(scope.origin) : []]);
        const runs = structured.concat(background).sort((a, b) =>
          Number(b.status === 'running') - Number(a.status === 'running') || b.startedAt - a.startedAt);
        return conditioned(req, res, { more: runs.length > page * 20,
          sessions: runs.slice((page - 1) * 20, page * 20).map(({ id, status, promptPreview, thread_id, task_id }) =>
            ({ id, status, thread_id, task_id, promptPreview: screenText(promptPreview, 180) })) });
      }
      const sessions = await listRecentSessions({ limit: 21, offset: (page - 1) * 20, paged: true });
      return conditioned(req, res, { sessions: sessions.slice(0, 20)
        .map((session) => ({ ...session, promptPreview: screenText(session.promptPreview, 180) })), more: sessions.length > 20 });
    }
    if (url.pathname === '/api/session-history') {
      const id = url.searchParams.get('id');
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      const kind = url.searchParams.get('kind') || 'all';
      const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER);
      const step = Number(url.searchParams.get('step') || 0);
      if (!THREAD_ID.test(id || '') || q.length > 160 || !Number.isSafeInteger(before) || before < 1 ||
          !Number.isSafeInteger(step) || step < 0 ||
          !['all', 'commentary', 'command', 'file', 'error', 'final', 'tool', 'key', 'command_tools'].includes(kind)) {
        return json(res, 400, { error: '无效日志查询参数。' });
      }
      const controller = new AbortController();
      const onClose = () => controller.abort();
      res.once('close', onClose);
      try {
        const execution = await conversationRun(scope.origin, id);
        const fallback = !execution && scope.origin ? await agyRunnerLogs(scope.origin, id) : null;
        const data = scope.value === 'all' || execution
          ? await readSessionHistory(id, { before, q, kind, step, signal: controller.signal, execution })
          : fallback ? agyRunnerHistory(fallback, { before, q, kind, step }) : null;
        if (!data) return json(res, 404, { error: '会话或日志条目不存在。' });
        return json(res, 200, step ? displayStep(data) : { ...data, steps: data.steps.map(displayStep) });
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        return;
      } finally {
        res.removeListener('close', onClose);
      }
    }
    if (url.pathname === '/api/session') {
      const id = url.searchParams.get('id');
      const execution = await conversationRun(scope.origin, id);
      const fallback = !execution && scope.origin && THREAD_ID.test(id || '')
        ? await agyRunnerLogs(scope.origin, id, { includePrompt: true }) : null;
      const data = scope.value === 'all' ? await findSessionById(id)
        : execution ? await parseSessionFile(execution.file, { execution }) : fallback ? await agyRunnerDetail(fallback) : null;
      if (!data) return json(res, 404, { error: 'session not found' });
      const { meta } = data;
      return conditioned(req, res, { ...data, meta: { ...meta, cwd: screenText(meta.cwd), model: screenText(meta.model),
        promptPreview: screenText(meta.promptPreview), promptFull: screenText(meta.promptFull, 65536),
        ...(meta.scoped && { receipt: screenText(meta.receipt, 16000) }) },
      steps: data.steps.map(displayStep) }, meta.id + ':' + data.revision);
    }
    return json(res, 404, { error: 'not found' });
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      console.error('[codex-live] ' + error.message);
      if (!res.headersSent) json(res, 500, { error: 'request failed' });
      else res.destroy();
    });
  });
  const wakeController = new AbortController();
  server.on('error', (error) => {
    console.error('[codex-live] ' + error.message);
    process.exitCode = 1;
  });
  server.listen(port, LOOPBACK, () => {
    console.log('[codex-live] listening on http://' + LOOPBACK + ':' + port);
    void startTaskWake(wakeController.signal).catch((error) => {
      if (!wakeController.signal.aborted) console.error('[codex-live] 无法监听协同任务完成事件：' + error.message);
    });
  });
  const shutdown = () => {
    wakeController.abort();
    server.close();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

start().catch((error) => {
  console.error('[codex-live] ' + error.message);
  process.exitCode = 1;
});
