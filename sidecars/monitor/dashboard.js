'use strict';

const $ = (id) => document.getElementById(id);
const token = new URLSearchParams(location.search).get('token') || '';
const prefs = 'codex-live-v190:';
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const normalizeId = (value) => typeof value === 'string' && uuidPattern.test(value) ? value.toLowerCase() : '';
const hostConversation = normalizeId(window.sidecar?.conversationId);
const initialScope = preference('all-conversations');
let showAll = initialScope === 'true' ||
  (!initialScope && !hostConversation && window.parent === window && location.protocol !== 'plugin:');
let allFilter = normalizeId(preference('all-conversations-filter'));
let scopeRevision = 0;
const scopeOrigin = () => showAll ? allFilter : hostConversation;
const scopeKey = () => (showAll ? 'all:' : 'current:') + scopeOrigin();
const scopePreference = (key, value) => preference(scopeKey() + ':' + key, value);
const scopedUrl = (url) => {
  const origin = scopeOrigin();
  if (showAll && !origin) return url;
  const scope = origin ? 'scope=conversation&conversation=' + origin : 'scope=none';
  return url + (url.includes('?') ? '&' : '?') + scope;
};
const originLabel = (origin) => origin ? '对话 ' + origin.slice(0, 8) : '未关联对话';
const ordinaryTabs = ['execution', 'tasks', 'messages', 'decisions'];
const statusLabels = {
  idle: '空闲', running: '运行中', queued: '待派发', starting: '启动中', recovering: '正在恢复',
  waiting_input: '等待回复', waiting_decision: '等待决策', quota_paused: '额度暂停', waiting_retry: '等待核查恢复',
  completed: '执行完成', awaiting_review: '等待验收', accepted: '验收通过', rejected: '验收失败',
  failed: '执行失败', cancelled: '已取消', aborted: '已中止', unknown: '状态未知',
};
const eventLabels = {
  task_created: '任务创建', task_dispatch: '任务派发', task_state: '状态变化', task_progress: '进度播报',
  warning: '执行提示', question: 'Codex 提问', answer: 'AGY 答复', review_feedback: '验收反馈',
  decision_request: '决策请求', decision_response: '决策结果', receipt_created: '回执生成',
  task_completed: '任务完成', task_recovery_failed: '恢复受阻', task_failed: '执行失败',
  task_cancelled: '任务取消', quota_paused: '额度暂停', quota_recovered: '额度恢复',
};
const gateLabels = { pending: '待审批', approved: '已批准', rejected: '已拒绝', cancelled: '已取消', expired: '已过期', invalidated: '已失效' };
const decisionKinds = {
  technique: '技术方案', technical: '技术方案', verification: '验证方案', scope_change: '范围变更', destructive: '破坏性操作',
  permission: '权限变更', permissions: '权限变更', sensitive: '敏感数据', resources: '资源', release: '发布',
};
const logKinds = {
  commentary: ['·', '进度'], final: ['✓', '最终回复'], command: ['›_', '命令'],
  file: ['±', '文件'], tool: ['◇', '工具'], search: ['⌕', '搜索'],
  running: ['›', '调用中'], pending: ['…', '待确认'], reasoning: ['·', '思考'], error: ['!', '错误'],
};
const waiting = new Set(['waiting_input', 'waiting_decision', 'quota_paused', 'waiting_retry', 'awaiting_review', 'unknown']);
const good = new Set(['running', 'completed', 'accepted', 'approved', 'sent']);
const bad = new Set(['failed', 'rejected', 'aborted']);
const formatNumber = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
const formatTokenTotal = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 });
const formatExact = new Intl.NumberFormat('zh-CN');
const formatTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const formatDate = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });

function preference(name, value) {
  try {
    if (value !== undefined) localStorage.setItem(prefs + name, String(value));
    else return localStorage.getItem(prefs + name);
  } catch {}
}

function node(tag, css, value) {
  const element = document.createElement(tag);
  if (css) element.className = css;
  if (value !== undefined) element.textContent = value;
  return element;
}

function button(label, action, css) {
  const element = node('button', css, label);
  element.type = 'button';
  element.addEventListener('click', action);
  return element;
}

function time(value, short = false) {
  const date = new Date(value || NaN);
  return Number.isFinite(date.getTime()) ? (short ? formatTime : formatDate).format(date) : '';
}

function duration(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  return seconds >= 60 ? Math.floor(seconds / 60) + '分' + seconds % 60 + '秒' : seconds + '秒';
}

function number(value) {
  return Number.isFinite(value) ? formatNumber.format(value) : '—';
}

function pill(status, label = statusLabels[status] || gateLabels[status] || status) {
  const tone = good.has(status) ? 'ok' : bad.has(status) ? 'error' : waiting.has(status) || status === 'pending' ? 'wait' : '';
  return node('span', 'pill ' + tone, label);
}

let toastTimer;
function toast(text) {
  $('toast').hidden = false;
  $('toast').textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2200);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(String(text));
    toast('已复制');
  } catch {
    toast('复制失败，可展开后选中文字');
  }
}

function identifier(name, value) {
  if (!value) return null;
  const text = node('span', 'mono ellip', value);
  text.title = value;
  return append(node('div', 'identifier'), node('span', 'muted', name), text,
    button('复制', () => copyText(value), 'compact-button'));
}

function append(parent, ...children) {
  parent.append(...children.filter(Boolean));
  return parent;
}

function disclosure(label, content, key, open = false, css = '') {
  const details = node('details', css);
  const saved = openDetails.get(key);
  details.open = saved === undefined ? open : saved;
  if (key) details.addEventListener('toggle', () => {
    if (details.isConnected) {
      rememberDisclosure(key, details.open);
    }
  });
  return append(details, node('summary', '', label), content);
}

function metric(label, value) {
  return append(node('div', 'metric'), node('span', 'value', String(value)), node('span', 'label', label));
}

function replaceIfChanged(container, key, render) {
  if (container.dataset.render === key) return;
  container.dataset.render = key;
  container.replaceChildren(render());
}

function updateList(parent, rows, keyOf, create, update, emptyText) {
  const old = new Map([...parent.children].filter((item) => item.dataset.key)
    .map((item) => [item.dataset.key, item]));
  let next = parent.firstElementChild;
  for (const row of rows) {
    const key = String(keyOf(row));
    const item = old.get(key) || create(row);
    item.dataset.key = key;
    old.delete(key);
    if (item !== next) parent.insertBefore(item, next);
    update?.(item, row);
    next = item.nextElementSibling;
  }
  for (const item of old.values()) item.remove();
  for (const item of [...parent.children]) if (!item.dataset.key) item.remove();
  if (!rows.length && emptyText) parent.append(node('div', 'empty', emptyText));
}

function options(select, values, existing) {
  const key = JSON.stringify(values);
  if (select.dataset.options !== key && document.activeElement !== select) {
    select.replaceChildren(...values.map(([value, label]) => {
      const opt = node('option', '', label);
      opt.value = value;
      return opt;
    }));
    select.dataset.options = key;
  }
  if (select.value !== existing && [...select.options].some((item) => item.value === existing)) select.value = existing;
}

const openDetails = new Map();
function restoreDisclosures() {
  openDetails.clear();
  try {
    const saved = JSON.parse(scopePreference('details') || '[]');
    for (const key of saved.slice(-150)) openDetails.set(key, true);
  } catch {}
}

function rememberDisclosure(key, open) {
  openDetails.delete(key);
  if (open) openDetails.set(key, true);
  if (openDetails.size > 150) openDetails.delete(openDetails.keys().next().value);
  scopePreference('details', JSON.stringify([...openDetails.keys()]));
}

const networkCache = new Map();
const request = (url, options) => window.sidecar?.fetch ? window.sidecar.fetch(url, options) : fetch(url, options);
async function get(url, signal, cache = true) {
  if (!url.startsWith('/api/quota')) url = scopedUrl(url);
  const previous = cache ? networkCache.get(url) : null;
  const headers = { 'x-sidecar-token': token };
  if (previous?.etag) headers['If-None-Match'] = previous.etag;
  const response = await request(url, { headers, signal });
  if (response.status === 304 && previous) return previous.value;
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'HTTP ' + response.status);
  if (cache) {
    networkCache.delete(url);
    networkCache.set(url, { value, etag: response.headers.get('ETag') });
    if (networkCache.size > 22) networkCache.delete(networkCache.keys().next().value);
  }
  return value;
}

const savedTab = preference('tab');
let currentTab = ordinaryTabs.includes(savedTab) ? savedTab : 'execution';
let currentSession = '';
let sessionPinned = false;
let sessionList = [];
let sessionListPage = 1;
let moreSessions = false;
let currentTask = '';
let dashboard;
let activeDetail;
let displayedSession;
let scrollBefore = Number(scopePreference('scroll-execution')) || 0;
let restoreScroll = scrollBefore > 0;
let overviewVisible = (scopePreference('execution-overview') ?? preference('execution-overview')) !== 'false';
let following = !restoreScroll;
let frozen;
let reverseOrder = preference('newest-first') !== 'false';
const logKindsFilter = ['commentary', 'command', 'file', 'error', 'command_tools', 'key'];
let logKind = 'all';
let logQuery = '';
let logPage = [];
let historyCursor = null;
let historyLoading = false;
let historyRequest;
let searchDebounce;
let taskDebounce;
let taskPage = 1;
let requestGeneration = 0;
let refreshJob;
let refreshTimer;
let pendingQuota;
let quotaManual = false;
let lastQuotaRead = 0;
let quotaStatus;
let shownQuota;
let lastSuccess = 0;
let lastVisibleStep = 0;
const taskDetails = new Map();
const submissions = new Map();
const scrollPositions = new Map();

const media = matchMedia('(prefers-color-scheme: dark)');
$('theme').value = ['auto', 'light', 'dark'].includes(preference('theme')) ? preference('theme') : 'auto';
function applyTheme() {
  const mode = $('theme').value;
  const root = document.documentElement;
  const bg = root.style.getPropertyValue('--background').trim();
  const fg = root.style.getPropertyValue('--foreground').trim();
  const host = mode === 'auto' && bg && fg && CSS.supports('color', bg) && CSS.supports('color', fg);
  let dark = media.matches;
  if (host) {
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.fillStyle = bg;
    const rgb = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(ctx.fillStyle);
    if (rgb) {
      const [r, g, b] = rgb.slice(1).map((part) => parseInt(part, 16));
      dark = .213 * r + .715 * g + .072 * b < 120;
    }
    const border = root.style.getPropertyValue('--border').trim();
    if (border && CSS.supports('color', border) && root.style.getPropertyValue('--host-border') !== border) {
      root.style.setProperty('--host-border', border);
    }
  }
  root.dataset.palette = host ? 'host' : mode === 'auto' ? (dark ? 'dark' : 'light') : mode;
  root.classList.toggle('host-dark', !!host && dark);
}
$('theme').addEventListener('change', () => { preference('theme', $('theme').value); applyTheme(); });
media.addEventListener('change', applyTheme);
new MutationObserver(applyTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
applyTheme();

function quotaName(window, i) {
  const minutes = window.minutes;
  if (minutes === 300) return '5 小时';
  if (minutes === 10080) return '每周';
  if (minutes && minutes % 60 === 0) return minutes / 60 + ' 小时';
  return minutes ? minutes + ' 分钟' : i === 0 ? '主要额度' : '次要额度';
}

function showQuota(data) {
  const { gate, windows = [], checkedAt } = data || {};
  const status = quotaStatus || (checkedAt ? '缓存 · ' + time(checkedAt, true) : '');
  $('quotaInfo').textContent = status;
  const key = JSON.stringify([gate?.paused, gate?.waitingCount, gate?.reason, gate?.resetsAt, windows, data?.status]);
  replaceIfChanged($('quotaBox'), key, () => {
    const fragment = document.createDocumentFragment();
    if (gate?.paused) {
      fragment.append(node('div', 'quota-note quota-paused',
        (gate.reason || '额度暂停') + ' · ' + (gate.waitingCount || 0) + ' 个任务等待' +
        (gate.resetsAt ? ' · ' + time(gate.resetsAt * 1000) + ' 重置' : '')));
    }
    for (const [i, window] of windows.entries()) {
      const remaining = window.remainingPercent;
      if (!Number.isFinite(remaining)) continue;
      const bar = node('progress', 'quota-track' + (remaining === 0 ? ' none' : remaining <= 20 ? ' low' : ''));
      bar.max = 100;
      bar.value = remaining;
      bar.setAttribute('aria-label', quotaName(window, i) + '剩余 ' + remaining + '%');
      const reset = window.resetsAt ? time(window.resetsAt * 1000) + ' 重置' : '重置时间待确认';
      fragment.append(append(node('div', 'quota-window'),
        append(node('div', 'quota-values'), node('span', 'ellip', quotaName(window, i)),
          node('strong', '', remaining + '%')),
        bar, node('span', 'quota-reset ellip', reset)));
    }
    if (!windows.length) fragment.append(node('span', 'quota-note muted',
      data?.status === 'empty' ? '当前登录未返回订阅额度' : data?.status === 'unavailable'
        ? '查询失败，可重试' : '点击查询额度查看剩余额度'));
    return fragment;
  });
}

async function loadQuota(manual = false) {
  if (pendingQuota && (!manual || quotaManual)) return pendingQuota;
  quotaManual = manual;
  const previous = pendingQuota;
  const current = (async () => {
    if (previous) await previous;
    if (manual) {
      $('queryQuotaBtn').disabled = true;
      $('queryQuotaBtn').textContent = '查询中…';
      quotaStatus = '正在查询';
      showQuota(shownQuota);
    }
    try {
      const result = await get('/api/quota' + (manual ? '?refresh=1' : ''), AbortSignal.timeout(23000), false);
      if (!manual && result.checkedAt !== shownQuota?.checkedAt) quotaStatus = '';
      if (manual) quotaStatus = result.status === 'ok' ? '本次查询 · ' + time(result.checkedAt, true) :
        result.status === 'stale' ? '查询失败 · 缓存 ' + time(result.checkedAt, true) :
        result.status === 'empty' ? '未返回额度' : '查询失败';
      shownQuota = result;
      showQuota(result);
    } catch {
      if (manual) quotaStatus = '查询失败';
      else if (shownQuota) quotaStatus = '缓存 · 连接中断';
      showQuota(shownQuota);
    } finally {
      lastQuotaRead = Date.now();
      if (manual) {
        $('queryQuotaBtn').disabled = false;
        $('queryQuotaBtn').textContent = '查询额度';
      }
      if (pendingQuota === current) { pendingQuota = undefined; quotaManual = false; }
    }
  })();
  pendingQuota = current;
  return current;
}

const scrollPane = $('content');
const closeToLatest = () => reverseOrder ? scrollPane.scrollTop < 40 :
  scrollPane.scrollHeight - scrollPane.scrollTop - scrollPane.clientHeight < 45;
let browsingHistory = false;
let historyBefore;
let historyTrail = [];
const newer = button('较新一页', () => loadHistory(historyTrail.pop() || Number.MAX_SAFE_INTEGER));
newer.id = 'historyNewer';
newer.hidden = true;
$('historyStart').append(newer);

function resetLogs() {
  historyRequest?.abort();
  historyRequest = undefined;
  historyLoading = false;
  browsingHistory = false;
  historyBefore = undefined;
  historyTrail = [];
  historyCursor = null;
  logPage = [];
  frozen = null;
}

function selectSession(id, explicit = false) {
  if (explicit) {
    sessionPinned = !!id;
    scopePreference('session', id);
  }
  if (id === currentSession) return;
  currentSession = id || '';
  resetLogs();
  lastVisibleStep = 0;
  displayedSession = null;
  if (explicit) {
    restoreScroll = false;
    following = true;
    scrollPane.scrollTop = 0;
  }
  $('copyIdBtn').disabled = !currentSession;
  renderExecution();
}

function sessionOptions() {
  const values = sessionList.map((session) => [
    session.id, (session.status === 'running' ? '运行中 · ' : session.status === 'completed' ? '已完成 · ' : '历史 · ') +
      (session.promptPreview || session.id.slice(0, 12)),
  ]);
  if (currentSession && !values.some(([id]) => id === currentSession)) {
    values.unshift([currentSession, '正在查看 · ' + (displayedSession?.meta?.promptPreview || currentSession.slice(0, 12))]);
  }
  options($('sessionSelect'), values.length ? values : [['', '暂无会话']], currentSession);
  $('nextSessions').disabled = !moreSessions && sessionListPage === 1;
  $('nextSessions').textContent = moreSessions ? '更多' : sessionListPage > 1 ? '最近' : '更多';
}

function taskForSession() {
  const taskId = displayedSession?.meta?.task_id || sessionList.find((session) => session.id === currentSession)?.task_id;
  if (scopeOrigin()) return taskId ? taskDetails.get(taskId) || dashboard?.tasks.find((item) => item.task_id === taskId) : null;
  if (activeDetail?.thread_id === currentSession) return activeDetail;
  return dashboard?.tasks.find((item) => item.thread_id === currentSession) || null;
}

function exact(value) {
  return Number.isFinite(value) ? formatExact.format(value) : null;
}

function percent(value) {
  return Number.isFinite(value) ? value.toFixed(1) + '%' : null;
}

function durationMs(value) {
  if (!Number.isFinite(value)) return null;
  return value < 1000 ? value + ' ms' : value < 60000 ? (value / 1000).toFixed(1) + ' 秒' : duration(Math.round(value / 1000));
}

function runtimeGroup(title, pairs) {
  const values = node('dl', 'runtime-values');
  for (const [label, value] of pairs) {
    if (value != null && value !== '') append(values, node('dt', '', label), node('dd', '', value));
  }
  return values.childElementCount ? append(node('section', 'runtime-group'), node('h3', '', title), values) : null;
}

function tokenRows(usage) {
  return [['输入', exact(usage?.input_tokens)], ['输出', exact(usage?.output_tokens)],
    ['其中推理', exact(usage?.reasoning_output_tokens)], ['Token 总量', exact(usage?.total_tokens)]];
}

function cacheRows(usage) {
  return [
    ['缓存读取', exact(usage?.cached_input_tokens)], ['未缓存输入', exact(usage?.uncached_input_tokens)],
    ['缓存写入', exact(usage?.cache_write_input_tokens)], ['缓存命中率', percent(usage?.cachePercent)],
  ];
}

function collaborationGroup(data) {
  if (!data) return null;
  return runtimeGroup(data.partial ? 'Agent 协同 · 部分记录' : 'Agent 协同', [
    ['派发 / 尝试', exact(data.dispatches) + ' / ' + exact(data.attempts)],
    ['完成通知已发送', exact(data.notificationsSent)],
    ['可核实的原会话恢复', exact(data.model?.resumes)], ['决策请求', exact(data.requestedDecisions)],
    ['用户决策累计等待', durationMs(data.userDecisionMs)], ['AGY 回复累计等待', durationMs(data.replyMs)],
    ['已配对额度暂停', durationMs(data.quotaMs)], ['独立验收记录', exact(data.reviews)],
    ['返工预留', exact(data.reworkReservations)], ['可核实的返工', exact(data.model?.reworksExecuted)],
    ['已记录轮次耗时之和', durationMs(data.model?.executionMs)], ['任务墙钟耗时', durationMs(data.wallMs)],
  ]);
}

function taskModelGroups(model) {
  if (!model) return null;
  const groups = append(node('div'), runtimeGroup(model.partial ? '任务用量 · 部分记录' : '任务用量', [
    ...tokenRows(model.usage), ...cacheRows(model.usage), ['已关联轮次', exact(model.turns)], ['上下文压缩', exact(model.compactions)],
  ]));
  for (const dispatch of model.dispatches) {
    append(groups, runtimeGroup('派发 ' + dispatch.id.slice(0, 8), [...tokenRows(dispatch.usage), ...cacheRows(dispatch.usage)]));
  }
  return groups;
}

function sessionTaskForRuntime() {
  if (scopeOrigin()) return taskForSession();
  if (activeDetail?.thread_id === currentSession) return activeDetail;
  const choices = (dashboard?.tasks || []).filter((row) => row.thread_id === currentSession);
  return choices.length === 1 ? taskDetails.get(choices[0].task_id) || choices[0] : null;
}

function runtimeExpanded(control) {
  return control.getAttribute('aria-expanded') === 'true';
}

function renderRuntimeSection(id, label, title, rows, task = null) {
  const control = $(id + 'Toggle');
  const content = $(id);
  control.hidden = !task && !rows.some(([, value]) => value != null && value !== '');
  content.hidden = control.hidden || !runtimeExpanded(control);
  if (control.hidden) return false;
  if (control.textContent !== label) control.textContent = label;
  if (!content.hidden) replaceIfChanged(content, JSON.stringify([title, rows, task?.telemetry]), () =>
    append(document.createDocumentFragment(), runtimeGroup(title, rows), collaborationGroup(task?.telemetry)));
  return true;
}

function renderRuntime(meta) {
  const panel = $('runtimeDetails');
  if (!meta) { panel.hidden = true; return; }
  const data = meta.telemetry || {};
  const usage = data.usage;
  const context = data.context;
  const compactions = Number.isInteger(data.compactions) && (data.turns > 0 || data.compactions > 0) ? data.compactions : null;
  const tokenLabel = meta.scoped ? '本次执行 Token' : data.status === 'partial' ? '会话部分 Token' : '会话 Token';
  const haveTokens = renderRuntimeSection('runtimeToken', Number.isFinite(usage?.total_tokens)
    ? tokenLabel + ' ' + formatTokenTotal.format(usage.total_tokens) : tokenLabel,
    meta.scoped ? 'Token 统计 · 本次执行' : 'Token 统计 · 会话累计', [
    ...tokenRows(usage), ['原生执行轮次', data.turns > 0 ? exact(data.turns) : null],
    ['当前轮次 Token', exact(data.turnUsage?.total_tokens)], ['最近请求 Token', exact(data.lastUsage?.total_tokens)],
    ['用量更新', time(data.updatedAt, true)],
  ]);
  const cachePercent = percent(usage?.cachePercent);
  const haveCache = renderRuntimeSection('runtimeCache', cachePercent ? '缓存 ' + cachePercent : '缓存', '提示词缓存', [
    ...cacheRows(usage), ['当前轮次缓存命中率', percent(data.turnUsage?.cachePercent)],
    ['最近请求缓存命中率', percent(data.lastUsage?.cachePercent)],
  ]);
  const contextPercent = percent(context?.percent);
  const haveContext = renderRuntimeSection('runtimeContext', contextPercent ? '上下文 ' + contextPercent : '上下文', '上下文窗口', [
    ['有效容量', exact(context?.window)], ['已用', exact(context?.used)], ['剩余', exact(context?.remaining)],
    ['占用率', contextPercent], ['压缩次数', exact(compactions)], ['最近压缩', time(data.lastCompactionAt)],
    ['快照更新', time(context?.at, true)],
  ]);
  $('runtimeContextToggle').classList.toggle('warn-text', context?.percent >= 85);
  const firstToken = durationMs(data.firstTokenMs);
  const havePerformance = renderRuntimeSection('runtimePerformance', firstToken ? '轮次首 Token ' + firstToken : '性能与协同',
    '模型性能', [['轮次首 Token', firstToken], ['工具耗时之和', durationMs(data.toolsMs)],
      ['其中命令执行', durationMs(data.tools?.CommandExecution)], ['其中文件工具', durationMs(data.tools?.FileChange)],
      ['其中 MCP 工具', durationMs(data.tools?.McpToolCall)]], sessionTaskForRuntime());
  const compression = $('runtimeCompactions');
  compression.hidden = compactions === null;
  const label = '压缩 ' + compactions + ' 次';
  if (!compression.hidden && compression.textContent !== label) compression.textContent = label;
  $('runtimeUsageLine').hidden = !haveTokens && !haveCache && !haveContext;
  $('runtimePerformanceLine').hidden = !havePerformance && compression.hidden;
  panel.hidden = $('runtimeUsageLine').hidden && $('runtimePerformanceLine').hidden;
}

function renderExecution() {
  const overview = $('executionOverview');
  const toggle = $('overviewToggle');
  overview.hidden = !overviewVisible;
  const label = overviewVisible ? '隐藏摘要' : '显示摘要';
  if (toggle.textContent !== label) {
    toggle.setAttribute('aria-expanded', String(overviewVisible));
    toggle.textContent = label;
  }
  if (!overviewVisible) { renderTimeline(); return; }
  const metaBox = $('metaBox');
  const detail = displayedSession;
  const task = taskForSession();
  if (!detail) {
    replaceIfChanged(metaBox, 'blank:' + currentSession, () =>
      node('div', 'empty', currentSession ? '读取会话记录…' : showAll && !allFilter ? '暂无 Codex 会话' : '当前对话暂无 Codex 执行记录。'));
    renderRuntime(null);
    renderTimeline();
    return;
  }
  const meta = detail.meta;
  const state = task?.status || meta.status;
  const effort = meta.effort || task?.effort;
  const that = 'session-' + meta.id;
  const elapsed = meta.status === 'running' && meta.turnStartedAt
    ? Math.max(meta.durationSec, Math.floor((Date.now() - Date.parse(meta.turnStartedAt)) / 1000)) : meta.durationSec;
  replaceIfChanged(metaBox, JSON.stringify([meta.id, task?.task_id, state, meta.promptPreview, meta.promptFull, meta.model, meta.cwd,
    effort, task?.sandbox, meta.thread_id, meta.receipt]), () => {
    const fragment = document.createDocumentFragment();
    const title = node('h2', 'wrap', task?.title || meta.promptPreview || 'Codex 会话');
    fragment.append(append(node('div', 'item-line'), title, pill(state)));
    const summaryLine = node('div', 'summary-meta');
    if (meta.model || task?.model) summaryLine.append(node('span', '', meta.model || task.model));
    if (effort) summaryLine.append(node('span', '', effort));
    if (task?.sandbox) summaryLine.append(node('span', '', task.sandbox));
    if (summaryLine.children.length) fragment.append(summaryLine);
    const metrics = node('div', 'metric-row');
    metrics.dataset.metrics = '1';
    fragment.append(metrics);
    const parameters = append(node('div', 'identifiers'), identifier('会话', meta.scoped ? meta.thread_id : meta.id),
      identifier('执行', meta.scoped ? meta.id : null), identifier('任务', task?.task_id || meta.task_id),
      identifier('AGY 后台任务', meta.taskNumber),
      identifier('目录', meta.cwd));
    if (task?.timeLimitSec) parameters.append(node('span', 'muted', '执行时限 ' + duration(task.timeLimitSec)));
    if (meta.promptFull) parameters.prepend(node('pre', 'prompt', meta.promptFull));
    if (task) parameters.append(button('查看任务详情', () => openTask(task.task_id), 'compact-button'));
    fragment.append(disclosure(meta.promptFull ? '完整任务单与会话标识' : '会话标识', parameters, that));
    if (meta.receipt) fragment.append(disclosure('执行回执', node('pre', 'prompt', meta.receipt), 'execution-receipt-' + meta.id));
    return fragment;
  });
  const metrics = metaBox.querySelector('[data-metrics]');
  const counters = meta.counts || {};
  if (metrics) replaceIfChanged(metrics, JSON.stringify([elapsed, detail.totalSteps, counters]), () => {
    const fragment = document.createDocumentFragment();
    const stepMetric = metric('命令 ' + number(counters.command) + ' / 文件 ' + number(counters.file), number(detail.totalSteps) + ' 步');
    fragment.append(metric('耗时', duration(elapsed)), stepMetric);
    return fragment;
  });
  renderRuntime(meta);
  renderTimeline();
}

function displayKind(row) {
  if (row.kind === 'error' || Number.isInteger(row.exitCode) && row.exitCode !== 0) return 'error';
  return row.kind;
}

function logMatches(row) {
  if (logKind === 'all') return true;
  if (logKind === 'error') return displayKind(row) === 'error';
  if (logKind === 'key') return ['commentary', 'file', 'final'].includes(row.kind);
  if (logKind === 'command_tools') return ['command', 'tool', 'search', 'running', 'pending'].includes(row.kind);
  return row.kind === logKind;
}

function rowDetails(row) {
  const records = node('div');
  if (row.files?.length) {
    for (const file of row.files) {
      const label = { add: '新增', create: '新增', update: '修改', modify: '修改', delete: '删除', remove: '删除' }[file.kind] || file.kind;
      const stats = [Number.isInteger(file.added) ? '+' + file.added : '', Number.isInteger(file.removed) ? '−' + file.removed : '']
        .filter(Boolean).join(' ');
      records.append(append(node('div', 'value-row'), node('span', 'pill', label),
        node('span', 'wrap mono', file.path), stats && node('span', 'muted mono', stats),
        button('复制路径', () => copyText(file.path), 'compact-button')));
    }
  } else if (row.kind === 'command') {
    const actions = node('div', 'btn-row');
    const command = node('pre', '', row.command || row.title);
    const output = row.output ? node('pre', '', row.output) : null;
    records.append(command);
    if (output) records.append(output);
    if (Number.isFinite(row.durationMs)) records.append(node('span', 'muted', '耗时 ' + row.durationMs + ' ms'));
    const copyCommand = button('复制命令', () => copyText(command.textContent), 'compact-button');
    const copyOutput = button('复制输出', () => copyText(output?.textContent || ''), 'compact-button');
    actions.append(copyCommand);
    if (output) actions.append(copyOutput);
    if (row.hasMore) {
      const full = button('读取完整记录', async () => {
        const revision = scopeRevision;
        full.disabled = true;
        try {
          const data = await get('/api/session-history?' + new URLSearchParams({ id: currentSession, step: row.idx }),
            AbortSignal.timeout(7000), false);
          if (revision !== scopeRevision || !full.isConnected) return;
          command.textContent = data.command || row.command;
          if (output) output.textContent = data.output || '';
          full.replaceWith(node('span', 'muted', data.truncated ? '记录过大，显示可读取的前段' : '已载入记录'));
        } catch (error) {
          full.disabled = false;
          if (revision === scopeRevision && full.isConnected) toast(error.message);
        }
      }, 'compact-button');
      actions.append(full);
    }
    records.append(actions);
  } else {
    records.append(node(row.kind === 'commentary' || row.kind === 'final' ? 'p' : 'pre', 'wrap', row.detail || row.title));
    if (row.detail) records.append(button('复制内容', () => copyText(row.detail), 'compact-button'));
  }
  return records;
}

function renderLog(row) {
  const log = node('article');
  const [icon, label] = logKinds[row.kind] || ['·', '步骤'];
  log.className = 'log is-' + displayKind(row);
  const type = node('span', 'log-icon', icon);
  type.title = label;
  const name = node('span', 'log-title ellip', row.title);
  name.title = row.title;
  const stepLabel = '第 ' + (row.stepNumber ?? row.idx) + ' 步';
  const heading = append(node('div', 'log-head'), type, node('span', 'log-id', stepLabel), name,
    node('time', '', time(row.ts, true)));
  heading.setAttribute('aria-label', stepLabel + '，' + label + ' ' + row.title);
  log.append(heading);
  if (row.detail || row.command || row.files?.length || Number.isInteger(row.exitCode)) {
    const action = row.kind === 'command' && Number.isInteger(row.exitCode) ? '退出码 ' + row.exitCode + ' · 展开命令与输出' :
      row.kind === 'file' ? '查看文件变更' : row.kind === 'final' ? '展开最终答复' : '展开详情';
    log.append(disclosure(action, rowDetails(row), 'step-' + currentSession + '-' + row.idx + '-' + row.kind));
  }
  log.dataset.signature = JSON.stringify(row);
  return log;
}

function renderTimeline() {
  const live = displayedSession?.steps || [];
  const visible = browsingHistory ? logPage : (frozen || live).filter(logMatches);
  const ordered = reverseOrder ? visible.slice().reverse() : visible;
  const hasRelevantRows = ordered.length > 0;
  updateList($('timeline'), ordered, (row) => row.idx + ':' + row.kind,
    renderLog, (element, row) => {
      if (element.dataset.signature !== JSON.stringify(row)) {
        const other = renderLog(row);
        element.className = other.className;
        element.dataset.signature = other.dataset.signature;
        element.replaceChildren(...other.childNodes);
      }
    }, displayedSession && !hasRelevantRows ? '当前条件下暂无日志'
      : !overviewVisible && !currentSession && (!showAll || allFilter) ? '当前对话暂无 Codex 执行记录。' : '');
  $('orderBtn').textContent = reverseOrder ? '最新在前' : '最新在后';
  const extra = displayedSession?.totalSteps > (live.length ? live.length : 0);
  $('historyMore').hidden = historyLoading || (browsingHistory ? !historyCursor : !extra);
  $('historyMore').textContent = browsingHistory ? '较早一页' : '加载较早记录';
  newer.hidden = !browsingHistory || !historyTrail.length;
  const historySlot = reverseOrder ? $('historyEnd') : $('historyStart');
  if ($('historyMore').parentElement !== historySlot) historySlot.append($('historyMore'));
  const follow = $('followBtn');
  const frozenEnd = frozen?.at(-1)?.idx;
  const count = !frozenEnd ? 0 : displayedSession?.meta?.source === 'agy-runner-log'
    ? live.filter(({ idx }) => idx > frozenEnd).length
    : Math.max(0, (live.at(-1)?.idx || frozenEnd) - frozenEnd);
  follow.hidden = (!browsingHistory || !!logQuery) && (!count || following);
  follow.textContent = count ? '回到最新 · +' + count : '回到最新';
  const latest = live.at(-1)?.idx || 0;
  if (restoreScroll && displayedSession && currentTab === 'execution') {
    restoreScroll = false;
    scrollPane.scrollTop = scrollBefore;
    following = closeToLatest();
    if (!following) frozen = live;
  } else if (following && lastVisibleStep && latest > lastVisibleStep && !browsingHistory && currentTab === 'execution') {
    scrollPane.scrollTop = reverseOrder ? 0 : scrollPane.scrollHeight;
  }
  lastVisibleStep = latest;
}

async function loadHistory(before = Number.MAX_SAFE_INTEGER) {
  if (!currentSession) return;
  historyRequest?.abort();
  const controller = new AbortController();
  historyRequest = controller;
  historyLoading = true;
  historyBefore = before;
  $('logNotice').hidden = false;
  $('logNotice').textContent = '读取日志…';
  const session = currentSession;
  try {
    const data = await get('/api/session-history?' + new URLSearchParams({
      id: session, kind: logKind, q: logQuery.trim(), before,
    }), AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]), false);
    if (historyRequest !== controller || session !== currentSession) return;
    historyLoading = false;
    browsingHistory = true;
    logPage = data.steps;
    historyCursor = data.before;
    $('logNotice').textContent = logQuery ? '搜索结果 · ' + logPage.length + ' 条' : '历史记录 · ' + logPage.length + ' 条';
    renderTimeline();
  } catch (error) {
    if (historyRequest === controller && !controller.signal.aborted) {
      historyLoading = false;
      $('logNotice').textContent = '读取日志失败 · ' + error.message;
      renderTimeline();
    }
  }
}

$('historyMore').addEventListener('click', () => {
  if (browsingHistory) {
    if (historyCursor) {
      historyTrail.push(historyBefore);
      void loadHistory(historyCursor);
    }
  } else {
    const first = displayedSession?.steps?.[0]?.idx;
    if (first) void loadHistory(first);
  }
});
$('followBtn').addEventListener('click', () => {
  resetLogs();
  $('logNotice').hidden = true;
  following = true;
  scrollBefore = 1;
  renderTimeline();
  scrollPane.scrollTop = reverseOrder ? 0 : scrollPane.scrollHeight;
});
$('orderBtn').addEventListener('click', () => {
  reverseOrder = !reverseOrder;
  preference('newest-first', reverseOrder);
  renderTimeline();
});
$('logFilters').addEventListener('click', (event) => {
  const kind = event.target.closest('button')?.dataset.kind;
  if (!kind) return;
  logKind = kind;
  scopePreference('filter', kind);
  for (const control of $('logFilters').children) control.setAttribute('aria-pressed', String(control.dataset.kind === kind));
  if (logQuery) { historyTrail = []; void loadHistory(); }
  else renderTimeline();
});
for (const control of $('logFilters').children) control.setAttribute('aria-pressed', String(control.dataset.kind === logKind));
$('logSearch').addEventListener('input', () => {
  scopePreference('log-query', $('logSearch').value);
  clearTimeout(searchDebounce);
  logQuery = $('logSearch').value;
  historyTrail = [];
  if (logQuery.trim()) searchDebounce = setTimeout(() => { void loadHistory(); }, 250);
  else {
    resetLogs();
    $('logNotice').hidden = true;
    renderTimeline();
  }
});
scrollPane.addEventListener('scroll', () => {
  if (currentTab !== 'execution' || !displayedSession || restoreScroll || browsingHistory) return;
  scrollBefore = scrollPane.scrollTop;
  if (closeToLatest()) {
    if (!following && frozen) {
      frozen = null;
      following = true;
      renderTimeline();
    } else following = true;
  } else if (following) {
    following = false;
    frozen = displayedSession.steps.slice();
  }
}, { passive: true });
window.addEventListener('pagehide', () => {
  scopePreference('scroll-execution', scrollBefore);
  refreshJob?.abort();
  historyRequest?.abort();
});

function descriptionForTask(task) {
  return [task.model, '创建 ' + time(task.created_at), '更新 ' + time(task.updated_at),
    Number.isInteger(task.attempt) ? '尝试 ' + task.attempt : '',
    task.pending_messages ? '消息 ' + task.pending_messages : '',
    task.pending_decisions ? '决策 ' + task.pending_decisions : ''].filter(Boolean);
}

async function readTaskDetail(id, signal, runtime = false) {
  const revision = scopeRevision;
  const task = await get('/api/task?' + new URLSearchParams({ id, ...(runtime && { runtime: '1' }) }), signal);
  if (revision !== scopeRevision || signal.aborted) throw new DOMException('已切换对话', 'AbortError');
  taskDetails.delete(id);
  taskDetails.set(id, task);
  if (taskDetails.size > 16) taskDetails.delete(taskDetails.keys().next().value);
  if (currentTask === id) activeDetail = task;
  v112WatchTask(task);
  return task;
}

function selectTask(id) {
  currentTask = id;
  activeDetail = taskDetails.get(id);
  renderTaskSelectors();
}

function openTask(id) {
  selectTask(id);
  setTab('tasks');
  rememberDisclosure('task-' + id, true);
  renderTasks();
  const row = [...$('taskResults').children].find((item) => item.dataset.key === id);
  if (row) row.open = true;
  void refresh();
}

function taskRecord(row) {
  const item = node('details', 'record task-record');
  const header = node('summary');
  const detail = node('div', 'task-details');
  item.open = currentTask === row.task_id && !!openDetails.get('task-' + row.task_id);
  item.addEventListener('toggle', () => {
    if (!item.isConnected) return;
    rememberDisclosure('task-' + row.task_id, item.open);
    if (item.open) {
      selectTask(row.task_id);
      void readTaskDetail(row.task_id, AbortSignal.timeout(7000), true)
        .then((data) => renderTaskBody(detail, data))
        .catch((error) => { if (detail.isConnected) detail.textContent = error.message; });
    }
  });
  return append(item, header, detail);
}

function taskRecordUpdate(item, row) {
  const head = item.querySelector('summary');
  replaceIfChanged(head, JSON.stringify(row), () => {
    const fragment = document.createDocumentFragment();
    fragment.append(node('h3', '', row.title), pill(row.status));
    const facts = node('div', 'summary-meta');
    for (const text of descriptionForTask(row)) facts.append(node('span', '', text));
    if (showAll) facts.append(node('span', '', originLabel(row.origin_conversation_id)));
    fragment.append(facts);
    if (row.last_error) fragment.append(node('div', 'warning', row.last_error));
    return fragment;
  });
  const detail = item.querySelector('.task-details');
  const data = taskDetails.get(row.task_id);
  if (item.open) {
    if (data) renderTaskBody(detail, data);
    else if (!detail.hasChildNodes()) detail.textContent = '读取任务详情…';
  }
}

function errorEntries(task) {
  return task.events.filter((item) => item.error).slice().reverse().map((item) =>
    append(node('article', 'record'),
      append(node('div', 'value-row'), pill(item.error.active ? 'failed' : '', item.error.active ? '当前故障' : '历史错误'),
        item.error.code && node('span', 'mono', item.error.code), node('span', 'muted', time(item.at))),
      node('p', 'wrap', item.payload.reason || eventLabels[item.type]),
      identifier('派发', item.dispatchId)));
}

function receiptEntry(receipt, task) {
  const passage = node('div', 'task-details');
  const exit = receipt.cliExitCode;
  append(passage, append(node('div', 'value-row'), node('span', '', 'CLI 退出码 ' + (exit ?? '未记录')),
    node('span', 'muted', receipt.turnCompleted ? '模型轮次已完成' : '模型轮次未确认'),
    node('span', 'muted', time(receipt.at))),
    identifier('派发', receipt.dispatchId),
    node('pre', 'prompt', receipt.text || '回执没有正文'));
  if (task.review?.dispatchId === receipt.dispatchId) {
    passage.append(pill(task.review.accepted ? 'accepted' : 'rejected'), node('p', 'wrap', task.review.evidence));
  }
  return disclosure('执行回执 · ' + (time(receipt.at) || '执行尝试'), passage,
    'receipt-' + task.task_id + receipt.dispatchId);
}

function showWake(task) {
  const wake = task.completion_wake;
  if (!wake) return null;
  const state = { pending: '等待投递', attempted: '等待投递结果', sent: '完成通知已投递',
    failed: '投递失败', skipped: '已跳过投递' }[wake.status] || '投递状态待确认';
  const reason = {
    agentapi_not_found: '宿主未提供消息投递程序', agentapi_failed: '宿主投递返回错误',
    delivery_unconfirmed: '未确认送达', sidecar_stopped: '侧栏退出',
    event_no_longer_pending: '完成事件已处理或任务状态已更改',
  }[wake.reason];
  return append(node('div', 'value-row'), pill(wake.status, state),
    reason && node('span', 'muted wrap', reason),
    Number.isInteger(wake.exit_code) ? node('span', 'muted mono', '退出码 ' + wake.exit_code) : null,
    task.review && pill(task.review.accepted ? 'accepted' : 'rejected'));
}

function handlingInstruction(task) {
  return '请在原 Antigravity 对话用本任务此前派单时的 request_key 检查任务 ' + task.task_id +
    ' 的 codex_task_status 和 codex_task_inbox，按实际状态处理待回复、决策或验收。';
}

function renderTaskBody(parent, task) {
  replaceIfChanged(parent, task.task_id + ':' + task.revision + ':' + JSON.stringify(task.telemetry), () => {
    const fragment = document.createDocumentFragment();
    const actions = node('div', 'btn-row');
    if (task.thread_id) actions.append(button('查看执行', async () => {
      const generation = scopeRevision;
      try {
        const list = scopeOrigin() ? await get('/api/session-list?task_id=' + task.task_id, AbortSignal.timeout(8000), false) : null;
        if (generation !== scopeRevision || !parent.isConnected) return;
        const id = list ? list.sessions?.[0]?.id : task.thread_id;
        if (!id) { toast('暂无此任务的执行记录'); return; }
        selectSession(id, true);
        setTab('execution');
      } catch (error) {
        if (generation === scopeRevision) toast(error.message);
      }
    }));
    actions.append(button('消息', () => { selectTask(task.task_id); setTab('messages'); }),
      button('决策', () => { selectTask(task.task_id); setTab('decisions'); }),
      button('复制处理指令', () => copyText(handlingInstruction(task))));
    actions.append(button('任务控制与交接', () => openV112('task', task.task_id)));
    fragment.append(actions);
    const technical = append(node('div', 'identifiers'), identifier('任务', task.task_id), identifier('批次', task.run_id),
      identifier('会话', task.thread_id), identifier('派发', task.dispatch_id), identifier('目录', task.cwd),
      node('span', 'muted', [task.checkpoint && '检查点 ' + task.checkpoint,
        task.sandbox, task.effort && '推理 ' + task.effort].filter(Boolean).join(' · ')));
    fragment.append(disclosure('任务目标与执行参数', append(technical, node('pre', 'prompt', task.prompt)),
      'task-params-' + task.task_id));
    const wakes = showWake(task);
    if (wakes) fragment.append(wakes);
    if (task.telemetry) fragment.append(disclosure('任务运行指标', append(node('div'),
      collaborationGroup(task.telemetry), taskModelGroups(task.telemetry.model)), 'task-runtime-' + task.task_id));
    const completion = task.events.filter((item) => item.type === 'task_completed');
    for (const event of completion.slice(-1)) {
      fragment.append(node('span', 'muted', '完成事件 ' + deliveryLabel(event.deliveryStatus) + ' · ' + time(event.at)));
    }
    for (const receipt of task.receipts.slice().reverse()) fragment.append(receiptEntry(receipt, task));
    if (task.attempts?.length) {
      const attempts = append(node('div'), ...task.attempts.slice().reverse().map((attempt) =>
        append(node('div', 'record'), append(node('div', 'value-row'), node('span', '', eventLabels[attempt.lastEvent] || '执行尝试'),
          node('span', 'muted', time(attempt.lastAt)), Number.isInteger(attempt.exitCode) && node('span', 'mono muted', '退出码 ' + attempt.exitCode)),
        identifier('派发', attempt.dispatchId))));
      fragment.append(disclosure('执行尝试 · ' + task.attempts.length, attempts, 'attempts-' + task.task_id));
    }
    if (task.acceptance?.commands?.length || task.acceptance?.artifacts?.length) {
      fragment.append(disclosure('验收计划', node('pre', 'prompt',
        [...(task.acceptance.commands || []), ...(task.acceptance.artifacts || [])].join('\n')), 'accept-plan-' + task.task_id));
    }
    const errors = errorEntries(task);
    if (errors.length) fragment.append(disclosure('错误记录 · ' + errors.length, append(node('div'), ...errors), 'errors-' + task.task_id));
    return fragment;
  });
}

function renderTasks() {
  if (!dashboard) return;
  const { tasks, counts, total, page, pageSize, indexing } = dashboard;
  replaceIfChanged($('taskTotals'), JSON.stringify(counts), () => {
    const fragment = document.createDocumentFragment();
    for (const [key, label] of [['running','运行中'], ['attention','待处理'], ['review','待验收'], ['completed','已验收'], ['errors','异常']]) {
      fragment.append(metric(label, counts[key]));
    }
    return fragment;
  });
  updateList($('taskResults'), tasks, (task) => task.task_id, taskRecord, taskRecordUpdate,
    indexing ? '正在读取历史任务…' : '暂无符合条件的任务');
  $('prevTasks').disabled = taskPage <= 1;
  $('nextTasks').disabled = page * pageSize >= total;
  $('taskPageInfo').textContent = indexing ? '正在索引任务' : total ? page + ' / ' + Math.ceil(total / pageSize) + ' 页 · ' + total + ' 个任务' : '0 个任务';
}

function renderTaskSelectors() {
  const rows = dashboard?.tasks || [];
  const values = rows.map((row) => [row.task_id, row.title]);
  if (currentTask && !values.some(([id]) => id === currentTask)) {
    values.unshift([currentTask, activeDetail?.title || currentTask.slice(0, 12)]);
  }
  options($('messageTask'), [['', '选择任务'], ...values], currentTask);
  options($('decisionTask'), [['', '查看任务决策记录'], ...values], currentTask);
}

function deliveryLabel(status) {
  return { acked: '已确认', pending: '待确认', expired: '已过期' }[status] || '状态待确认';
}

function messageGroup(item, task) {
  if (item.deliveryStatus !== 'pending' || ['expired', 'cancelled'].includes(task.status)) return 'history';
  if (item.type === 'quota_paused' && task.status === 'quota_paused' || item.error?.active ||
      item.type === 'decision_request' && item.payload.approver === 'user' &&
      task.gates.some((gate) => gate.id === item.correlationId && gate.actionable)) return 'user';
  if (item.type === 'question' && task.status === 'waiting_input' &&
      task.messages.some((message) => message.type === 'question' && !message.answeredBy && message.deliveryStatus === 'pending') ||
      item.type === 'decision_request' && task.status === 'waiting_decision' && item.payload.approver === 'agy' ||
      item.type === 'task_completed' && task.status === 'awaiting_review') return 'agy';
  return 'process';
}

const groupLabels = { user: '待用户处理', agy: '待 AGY 处理', process: '过程记录', history: '历史记录' };
const actors = { agy: 'AGY', codex: 'Codex', runner: 'Runner', user: '用户' };
function messageRow(item) {
  const row = node('article', 'record message');
  const headline = append(node('div', 'item-line'),
    node('strong', '', eventLabels[item.type] || item.type),
    node('span', 'muted', time(item.at)));
  const attributes = append(node('div', 'value-row plain-info'),
    pill(item.group === 'user' ? 'pending' : '', groupLabels[item.group]),
    node('span', 'muted', deliveryLabel(item.deliveryStatus)),
    node('span', 'muted', (actors[item.sender] || item.sender || '') + ' → ' + (actors[item.recipient] || item.recipient || '')),
    item.blocking ? node('span', 'pill wait', '阻塞') : null);
  row.append(headline, attributes);
  if (item.payload.body || item.payload.reason) row.append(node('p', 'body wrap', item.payload.body || item.payload.reason));
  if (item.correlationId) row.append(disclosure('关联记录', append(node('div'), identifier('ID', item.id),
    identifier('关联', item.correlationId)), 'message-' + item.id));
  return row;
}

function renderMessages() {
  const parent = $('messageResults');
  const task = activeDetail;
  replaceIfChanged($('messageActions'), currentTask + ':' + (task?.revision || ''), () => {
    const result = node('div', 'value-row');
    if (task) result.append(node('span', 'muted ellip', task.title), button('复制处理指令', () => copyText(handlingInstruction(task)), 'compact-button'));
    return result;
  });
  const filter = $('messageFilter').value;
  const items = task ? [...task.messages, ...task.events]
    .map((item) => ({ ...item, group: messageGroup(item, task) }))
    .filter((item) => filter === 'all' || item.group === filter).sort((a, b) => b.at - a.at) : [];
  // Historical activity is bounded per task by the state store. A visible window keeps the DOM small.
  const slice = items.slice(0, messageLimit);
  updateList(parent, slice, (item) => item.id, (item) => {
    const element = messageRow(item);
    element.dataset.signature = JSON.stringify(item);
    return element;
  }, (element, item) => {
    const key = JSON.stringify(item);
    if (element.dataset.signature !== key) {
      element.dataset.signature = key;
      element.replaceChildren(...messageRow(item).childNodes);
    }
  }, currentTask ? '此分类暂无记录' : '选择一个任务查看消息和事件');
  const loadMore = $('messageMore');
  if (loadMore) loadMore.hidden = messageLimit >= items.length;
}
let messageLimit = 40;
const messageMore = button('加载更多消息', () => { messageLimit += 40; renderMessages(); });
messageMore.id = 'messageMore';
messageMore.hidden = true;
$('messages').append(messageMore);

function gateElement(gate, interactive = false) {
  const row = node('details', 'record gate');
  row.open = !!openDetails.get('gate-' + gate.id);
  const required = gate.requiredApprover === 'user' ? '用户审批' : 'AGY 决策';
  const heading = append(node('summary'), node('h3', '', gate.question || '决策'),
    pill(gate.status), append(node('div', 'summary-meta'),
      node('span', '', decisionKinds[gate.type] || gate.type || '决策'),
      node('span', '', required + (gate.blocking ? ' · 阻塞' : '')),
      showAll ? node('span', '', originLabel(gate.origin_conversation_id)) : null,
      node('span', '', time(gate.createdAt)), node('span', '', gate.task_title || '')));
  const body = node('div', 'decision-body');
  body.append(node('span', 'muted', '有效至 ' + (time(gate.expiresAt) || '—')));
  for (const [name, text] of [['背景', gate.context], ['证据', gate.evidence], ['影响', gate.impact],
    ['建议方案', gate.recommendedOption]]) {
    if (text) body.append(append(node('div'), node('span', 'muted', name + ' '), node('span', 'wrap', text)));
  }
  const optionsBox = node('fieldset');
  if (gate.options.length) {
    optionsBox.append(node('legend', '', '候选方案'));
    for (const [idx, choice] of gate.options.entries()) {
      const label = node('label', 'choice');
      if (interactive && gate.actionable) {
        const input = node('input');
        input.type = 'radio'; input.name = 'choice-' + gate.id; input.value = idx;
        label.append(input);
      }
      label.append(node('span', 'wrap', choice));
      optionsBox.append(label);
    }
    body.append(optionsBox);
  }
  if (interactive && gate.actionable) {
    const note = node('textarea');
    note.rows = 2; note.maxLength = 512; note.placeholder = '审批备注（可选）';
    note.setAttribute('aria-label', '审批备注');
    const feedback = node('div', 'feedback muted');
    feedback.setAttribute('role', 'status');
    const approve = button('批准', () => submit('approve'), 'primary');
    const reject = button('拒绝', () => submit('reject'), 'reject');
    if (gate.options.length) approve.disabled = true;
    optionsBox.addEventListener('change', () => {
      if (!submissions.has(gate.id)) approve.disabled = false;
    });
    const expiryLabel = node('span', 'muted');
    async function submit(decision) {
      if (!row.isConnected || submissions.has(gate.id)) return;
      const generation = scopeRevision;
      if (gate.expiresAt <= Date.now()) {
        approve.disabled = reject.disabled = true;
        feedback.textContent = '决策已过期';
        return;
      }
      const choice = optionsBox.querySelector('input:checked');
      if (decision === 'approve' && gate.options.length && !choice) {
        feedback.textContent = '请先选择方案';
        return;
      }
      submissions.set(gate.id, true);
      approve.disabled = reject.disabled = note.disabled = optionsBox.disabled = true;
      feedback.textContent = '正在提交…';
      let done = false;
      try {
        const response = await request(scopedUrl('/api/task-gate'), { method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-sidecar-token': token },
          body: JSON.stringify({ task_id: gate.task_id, gate_id: gate.id, decision, note: note.value || undefined,
            option_index: decision === 'approve' && choice ? Number(choice.value) : undefined }),
          signal: AbortSignal.timeout(8000),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '提交失败');
        if (!data.gate || data.gate.status !== (decision === 'approve' ? 'approved' : 'rejected')) {
          throw new Error('宿主未确认结果，请核查任务');
        }
        done = true;
        feedback.textContent = '已记录';
        if (generation === scopeRevision) {
          toast('已记录' + (decision === 'approve' ? '批准' : '拒绝'));
          const detail = taskDetails.get(gate.task_id);
          if (detail) taskDetails.set(gate.task_id, { ...detail, gates: detail.gates.map((g) =>
            g.id === gate.id ? { ...g, status: data.gate.status, actionable: false } : g) });
        }
      } catch (error) {
        feedback.textContent = error.name === 'TimeoutError' ? '提交结果待确认，正在查询实际状态' : error.message;
      } finally {
        submissions.delete(gate.id);
        if (!done) {
          approve.disabled = gate.options.length > 0 && !choice;
          reject.disabled = note.disabled = optionsBox.disabled = false;
        }
        networkCache.clear();
        void refresh();
      }
    }
    body.append(note, append(node('div', 'btn-row'), approve, reject), expiryLabel, feedback);
  } else if (gate.resolution?.option || gate.resolution?.note) {
    body.append(node('p', 'wrap', [gate.resolution.option, gate.resolution.note].filter(Boolean).join(' · ')));
  }
  row.addEventListener('toggle', () => { if (row.isConnected) rememberDisclosure('gate-' + gate.id, row.open); });
  return append(row, heading, body);
}

function renderDecisions() {
  const queue = dashboard?.decisions.filter((gate) => gate.expiresAt > Date.now()) || [];
  $('decisionSummary').textContent = (dashboard?.decisionCount ?? queue.length) + ' 项';
  $('decisionBadge').hidden = !dashboard?.decisionCount;
  $('decisionBadge').textContent = dashboard?.decisionCount || '';
  updateList($('decisionResults'), queue, (gate) => gate.id, (gate) => gateElement(gate, true), null,
    '当前没有待用户审批的事项');
  const history = activeDetail?.gates || [];
  replaceIfChanged($('decisionHistory'), JSON.stringify(history), () => {
    const result = document.createDocumentFragment();
    if (history.length) result.append(...history.map((gate) => gateElement(gate)));
    else if (currentTask) result.append(node('div', 'empty', '该任务暂无决策记录'));
    return result;
  });
}

function setTab(name, run = true) {
  if (!ordinaryTabs.includes(name)) return;
  const same = currentTab === name;
  if (!same) scrollPositions.set(currentTab, scrollPane.scrollTop);
  currentTab = name;
  for (const tab of ordinaryTabs) {
    const active = tab === name;
    $('tab-' + tab).setAttribute('aria-selected', String(active));
    $('tab-' + tab).tabIndex = active ? 0 : -1;
    $(tab).hidden = !active;
  }
  preference('tab', name);
  if (!same) scrollPane.scrollTop = scrollPositions.get(name) || 0;
  if (name === 'execution') renderExecution();
  if (name === 'tasks') renderTasks();
  if (name === 'messages') renderMessages();
  if (name === 'decisions') renderDecisions();
  if (run) void refresh();
}

for (const tab of ordinaryTabs) {
  const control = $('tab-' + tab);
  control.addEventListener('click', () => setTab(tab));
  control.addEventListener('keydown', (event) => {
    const index = ordinaryTabs.indexOf(tab);
    const next = event.key === 'ArrowRight' ? (index + 1) % ordinaryTabs.length :
      event.key === 'ArrowLeft' ? (index + ordinaryTabs.length - 1) % ordinaryTabs.length :
      event.key === 'Home' ? 0 : event.key === 'End' ? ordinaryTabs.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    setTab(ordinaryTabs[next]);
    $('tab-' + ordinaryTabs[next]).focus();
  });
}

function connection(ok, partial = false) {
  const place = $('connection');
  if (ok) lastSuccess = Date.now();
  place.dataset.state = ok ? partial ? 'stale' : 'online' : 'stale';
  place.lastElementChild.textContent = ok ? partial ? '数据待更新' : '侧栏已连接' : '连接中断';
  $('lastUpdated').textContent = lastSuccess ? '更新 ' + time(lastSuccess, true) : '';
}

function renderScope() {
  const current = !showAll;
  $('scopeCurrent').setAttribute('aria-pressed', String(current));
  $('scopeAll').setAttribute('aria-pressed', String(showAll));
  const origins = [...new Set([hostConversation, ...(dashboard?.origins || []), allFilter].filter(Boolean))];
  const filter = $('scopeFilter');
  filter.hidden = !showAll || !origins.length;
  if (!filter.hidden) options(filter, [['', '所有记录'], ...origins.map((id) => [id, id === hostConversation ? '当前' + originLabel(id) : originLabel(id)])], allFilter);
  const origin = scopeOrigin() || (showAll ? hostConversation : '');
  $('scopeInfo').hidden = !origin;
  replaceIfChanged($('scopeIdentifier'), origin, () => identifier('AGY 对话', origin) || document.createDocumentFragment());
  $('scopeStatus').textContent = current && !hostConversation ? '未取得对话标识'
    : dashboard?.counts.running ? dashboard.counts.running + ' 个任务运行中' : '';
  const other = current ? dashboard?.otherDecisionCount || 0 : 0;
  $('otherDecisions').hidden = !other;
  $('otherDecisions').textContent = other ? '其他对话有 ' + other + ' 项待审批' : '';
  const messages = dashboard?.pendingMessages || 0;
  $('messageBadge').hidden = !messages;
  $('messageBadge').textContent = messages || '';
}

function restoreScope() {
  restoreDisclosures();
  const saved = normalizeId(scopePreference('session'));
  currentSession = saved;
  sessionPinned = !!saved;
  scrollBefore = Number(scopePreference('scroll-execution')) || 0;
  restoreScroll = scrollBefore > 0;
  following = !restoreScroll;
  overviewVisible = (scopePreference('execution-overview') ?? preference('execution-overview')) !== 'false';
  const filter = scopePreference('filter');
  logKind = logKindsFilter.includes(filter) ? filter : 'all';
  logQuery = scopePreference('log-query') || '';
  $('logSearch').value = logQuery;
  $('taskSearch').value = scopePreference('task-search') || '';
  $('taskFilter').value = scopePreference('task-filter') || '';
  $('messageFilter').value = scopePreference('message-filter') || 'all';
  for (const control of $('logFilters').querySelectorAll('button')) {
    control.setAttribute('aria-pressed', String(control.dataset.kind === logKind));
  }
  for (const control of $('runtimeDetails').querySelectorAll('button[aria-controls]')) {
    control.setAttribute('aria-expanded', String(openDetails.has(control.id)));
  }
  $('copyIdBtn').disabled = !saved;
}

function changeScope(all, filter = allFilter) {
  if (showAll === all && allFilter === filter) return;
  scopePreference('scroll-execution', scrollBefore);
  showAll = all;
  allFilter = filter;
  preference('all-conversations', showAll);
  preference('all-conversations-filter', filter);
  if ($('v112Dialog').open) $('v112Dialog').close();
  scopeRevision++;
  requestGeneration++;
  refreshJob?.abort();
  resetLogs();
  clearTimeout(searchDebounce);
  clearTimeout(taskDebounce);
  dashboard = activeDetail = displayedSession = null;
  sessionList = [];
  sessionListPage = taskPage = 1;
  currentTask = '';
  moreSessions = false;
  messageLimit = 40;
  lastVisibleStep = 0;
  taskDetails.clear();
  networkCache.clear();
  scrollPositions.clear();
  restoreScope();
  scrollPane.scrollTop = 0;
  $('logNotice').hidden = true;
  sessionOptions();
  renderScope();
  renderExecution();
  renderTasks();
  renderTaskSelectors();
  renderMessages();
  renderDecisions();
  void refresh();
}

async function refresh() {
  clearTimeout(refreshTimer);
  if (document.hidden) return;
  refreshJob?.abort();
  const controller = new AbortController();
  refreshJob = controller;
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
  const epoch = ++requestGeneration;
  const taskQuery = new URLSearchParams({ q: $('taskSearch').value.trim(), status: $('taskFilter').value, page: taskPage });
  const [taskResult, sessionResult] = await Promise.allSettled([
    get('/api/dashboard?' + taskQuery, signal),
    get('/api/session-list?page=' + sessionListPage, signal),
  ]);
  if (epoch !== requestGeneration || controller.signal.aborted) return;
  const hasTasks = taskResult.status === 'fulfilled';
  const hasSessions = sessionResult.status === 'fulfilled';
  let partial = !hasTasks || !hasSessions;
  if (hasTasks) {
    dashboard = taskResult.value;
    $('version').textContent = dashboard.version || '';
    const mcp = dashboard.mcp;
    $('mcpStatus').textContent = mcp?.initialized ? 'MCP 已初始化' : 'MCP 待确认';
    $('mcpStatus').title = mcp?.initialized && mcp.version ? '本机 MCP ' + mcp.version : '尚未核实本机 MCP 初始化';
    renderTaskSelectors();
    renderScope();
  }
  if (hasSessions) {
    sessionList = sessionResult.value.sessions || [];
    moreSessions = sessionResult.value.more;
    if (!sessionPinned) {
      const best = sessionList.find((s) => s.status === 'running') || sessionList[0];
      if (best && (!currentSession || best.status === 'running' && displayedSession?.meta?.status !== 'running')) selectSession(best.id);
    }
    sessionOptions();
  }
  const tasksToRead = [];
  const runtimeTask = currentTab === 'execution' && overviewVisible && runtimeExpanded($('runtimePerformanceToggle'))
    ? sessionTaskForRuntime()?.task_id : null;
  if (currentTask && currentTask !== runtimeTask) tasksToRead.push(readTaskDetail(currentTask, signal, currentTab === 'tasks'));
  if (runtimeTask) tasksToRead.push(readTaskDetail(runtimeTask, signal, true));
  if (currentTab === 'execution' && currentSession) {
    const session = currentSession;
    tasksToRead.push(get('/api/session?' + new URLSearchParams({ id: session }), signal).then((value) => {
      if (epoch === requestGeneration && currentSession === session) displayedSession = value;
    }));
  }
  const details = await Promise.allSettled(tasksToRead);
  if (epoch !== requestGeneration || controller.signal.aborted) return;
  partial ||= details.some((value) => value.status === 'rejected');
  connection(hasTasks || hasSessions, partial);
  renderTaskSelectors();
  if (currentTab === 'execution') renderExecution();
  if (currentTab === 'tasks') renderTasks();
  if (currentTab === 'messages') renderMessages();
  renderDecisions();
  if (Date.now() - lastQuotaRead > 12000) void loadQuota();
  const busy = displayedSession?.meta?.status === 'running' || dashboard?.counts.running || dashboard?.indexing;
  const next = hasTasks || hasSessions ? (busy ? 1600 : 5000) : 6000;
  refreshTimer = setTimeout(refresh, next);
}

$('sessionSelect').addEventListener('change', () => {
  selectSession($('sessionSelect').value, true);
  setTab('execution');
  if (logQuery.trim()) void loadHistory();
});
$('scopeCurrent').addEventListener('click', () => changeScope(false));
$('scopeAll').addEventListener('click', () => changeScope(true));
$('scopeFilter').addEventListener('change', () => changeScope(true, normalizeId($('scopeFilter').value)));
$('otherDecisions').addEventListener('click', () => { changeScope(true, ''); setTab('decisions'); });
$('runtimeDetails').addEventListener('click', (event) => {
  const control = event.target.closest('button[aria-controls]');
  if (!control || !displayedSession) return;
  const opening = !runtimeExpanded(control);
  control.setAttribute('aria-expanded', String(opening));
  rememberDisclosure(control.id, opening);
  renderRuntime(displayedSession.meta);
  if (opening && control.id === 'runtimePerformanceToggle' && sessionTaskForRuntime()) void refresh();
});
$('overviewToggle').addEventListener('click', () => {
  overviewVisible = !overviewVisible;
  scopePreference('execution-overview', overviewVisible);
  renderExecution();
  scrollPane.scrollTop = 0;
});
$('nextSessions').addEventListener('click', () => {
  sessionListPage = moreSessions ? sessionListPage + 1 : 1;
  void refresh();
});
$('copyIdBtn').addEventListener('click', () => {
  const id = scopeOrigin() ? displayedSession?.meta?.thread_id || sessionList.find((session) => session.id === currentSession)?.thread_id : currentSession;
  if (id) void copyText(id);
});
$('refreshBtn').addEventListener('click', () => { void refresh(); void loadQuota(); });
$('queryQuotaBtn').addEventListener('click', () => { void loadQuota(true); });
$('taskSearch').addEventListener('input', () => {
  scopePreference('task-search', $('taskSearch').value);
  clearTimeout(taskDebounce);
  taskPage = 1;
  taskDebounce = setTimeout(refresh, 220);
});
for (const state of ['running','waiting_input','waiting_decision','quota_paused','awaiting_review','accepted',
  'recovering','unknown','waiting_retry','failed','rejected','cancelled','queued','starting']) {
  const option = node('option', '', statusLabels[state]);
  option.value = state;
  $('taskFilter').append(option);
}
$('taskFilter').addEventListener('change', () => {
  scopePreference('task-filter', $('taskFilter').value);
  taskPage = 1;
  void refresh();
});
$('prevTasks').addEventListener('click', () => { if (taskPage > 1) { taskPage--; void refresh(); } });
$('nextTasks').addEventListener('click', () => { taskPage++; void refresh(); });
$('messageTask').addEventListener('change', () => { selectTask($('messageTask').value); messageLimit = 40; void refresh(); });
$('decisionTask').addEventListener('change', () => { selectTask($('decisionTask').value); void refresh(); });
$('messageFilter').addEventListener('change', () => {
  scopePreference('message-filter', $('messageFilter').value);
  messageLimit = 40;
  renderMessages();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    clearTimeout(refreshTimer);
    refreshJob?.abort();
  } else {
    void refresh();
    void loadQuota();
  }
});

// Codex Live 1.12: controls deliberately share the authenticated dashboard script and CSP.
const v112Fields = Object.freeze({
  model: ['模型'], effort: ['思考强度', ['low','medium','high','xhigh','max','ultra']],
  sandbox: ['沙箱', ['read-only','workspace-write','danger-full-access']],
  channel: ['通道', ['auto','mcp','runner','task']], backend: ['后端', ['exec','app-server']],
  timeoutSec: ['超时（秒）'], independentReview: ['独立验收', ['true','false']],
  handoff: ['结构化交接', ['true','false']], maxReworks: ['最多返工次数'],
});
const v112Source = {default:'插件默认',global:'全局',project:'项目',confirmed:'已冻结',explicit:'本次任务','foreground-limit':'前台时限'};
const v112Actions = {queue:'排队补充指令',steer:'向当前轮次补充指令',interrupt:'中断当前轮次'};
const v112States = {received:'已收到',queued:'已登记，待投递',pending:'待投递',dispatching:'投递中，执行未确认',claimed:'已领取，执行未确认',submitted:'已提交，执行未确认',delivered:'已投递，执行未确认',interrupted:'已记录中断',not_supported:'不支持',failed:'投递失败',unknown:'结果未知',cancelled:'已取消'};
const v112Pending = new Map();
let v112Session;
const v112Object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const v112Text = (x, max=240) => (typeof x === 'string' || Number.isFinite(x) || typeof x === 'boolean') ? String(x).slice(0,max) : '';
function v112Json(x) {
  try { return JSON.stringify(x, (k,v) => /(?:password|secret|authorization|(?:api|request|dispatch)[_-]?key|^(?:worker|ui)[_-]?token$)/i.test(k)
    ? '[已隐藏]' : typeof v === 'string' ? v.slice(0,1600) : Array.isArray(v) ? v.slice(0,64) : v, 2).slice(0,16000); }
  catch { return '无法显示'; }
}
function v112Select(items, value) {
  const el = node('select');
  for (const [id,label] of items) { const o = node('option','',label); o.value = id; el.append(o); }
  el.value=value; return el;
}
function v112Row(label, el) { return append(node('label','v112-field'),node('span','muted',label),el); }
function v112Current(s) { return v112Session === s && $('v112Dialog').open && s.generation === scopeRevision; }
function v112Writable(task) {
  return !showAll && !!hostConversation && task?.origin_conversation_id === hostConversation;
}
function v112Note(s,text) { if (v112Current(s)) $('v112Note').textContent = text; }
async function v112Post(url,body) {
  const resp=await request(scopedUrl(url),{method:'POST',headers:{'Content-Type':'application/json','x-sidecar-token':token},
    body:JSON.stringify(body),signal:AbortSignal.timeout(8000)});
  let data; try { data=await resp.json(); } catch {}
  if (!resp.ok) {
    const e=new Error(v112Text(data?.error)||'宿主拒绝或未完成请求（HTTP '+resp.status+'）');
    e.definitive=[400,401,403,404,405,413,422].includes(resp.status) ||
      (resp.status===409 && (url!=='/api/v112/control' || data?.recorded===false));
    throw e;
  }
  return data;
}
function v112Policy(policy) {
  const box=node('div','v112-facts');
  if (!v112Object(policy?.values)) return node('p','muted','无已记录的配置快照。');
  for (const [key,[label]] of Object.entries(v112Fields)) {
    if (!Object.hasOwn(policy.values,key)) continue;
    const val=policy.values[key], src=policy.sources?.[key];
    box.append(node('span','muted',label),node('span','wrap',(val===null?'跟随 Codex':v112Text(val))+' · '+(v112Source[src]||v112Text(src)||'来源未知')));
  }
  if (policy.route) box.append(node('span','muted','路由'),node('span','wrap',[policy.route.channel,policy.route.reason].map(x=>v112Text(x)).filter(Boolean).join(' · ')));
  return box;
}
function v112Evidence(section,title,data,missing,copy=false) {
  const details=node('details','v112-section');
  details.append(node('summary','',title));
  if (v112Object(data) || Array.isArray(data)) {
    const display=v112Json(data);
    details.append(node('pre','prompt',display));
    if (copy) details.append(button('复制当前显示的交接记录',()=>copyText(display)));
  } else details.append(node('p','muted',missing));
  section.append(details);
}
function v112Ledger(control) {
  const rows=new Map();
  // requests 是宿主持久状态；receipts 补充已观测的回执，不显示指令正文。
  for (const source of [control?.receipts,control?.requests]) {
    if (!Array.isArray(source)) continue;
    for (const r of source.slice(-24)) {
      if (!v112Object(r)||typeof r.request_id!=='string'||!r.request_id) continue;
      const old=rows.get(r.request_id)||{};
      rows.set(r.request_id,{...old,...r,at:Math.max(Number(old.at)||0,Number(r.at)||0)});
    }
  }
  return [...rows.values()].sort((a,b)=>a.at-b.at);
}
function v112Receipts(control) {
  const list=node('div','v112-reading');
  const receipts=v112Ledger(control);
  if (!receipts.length) list.append(node('p','muted','没有动态指令回执。'));
  for (const item of receipts.slice(-16).reverse()) {
    if (!v112Object(item)) continue;
    list.append(node('p','wrap',[
      v112Actions[item.action]||v112Text(item.action),Object.hasOwn(v112States,item.state)?v112States[item.state]:'状态未知','模型行为未验证',
      v112Text(item.request_id),v112Text(item.evidence) || v112Text(item.reason)].filter(Boolean).join(' · ')));
  }
  return list;
}
function v112Key(task) { return 'codex-live-v112-op:'+hostConversation+':'+task.task_id; }
function v112Lock(key,id) {
  if (id) v112Pending.set(key,id); else v112Pending.delete(key);
  try { if (id) sessionStorage.setItem(key,id); else sessionStorage.removeItem(key); } catch {}
}
function v112GetLock(key) {
  try { return v112Pending.get(key)||sessionStorage.getItem(key)||''; } catch { return v112Pending.get(key)||''; }
}
function v112Section(body,title) {
  const sec=node('section','v112-section');sec.append(node('h3','',title));body.append(sec);return sec;
}
function v112ActionsFor(task) {
  const control=task.v112?.control;
  if (!v112Writable(task) || !control || !Array.isArray(control.actions) || !task.thread_id || !task.dispatch_id) return [];
  return Object.keys(v112Actions).filter(a=>control.actions.includes(a) &&
    (a==='queue' || (control.backend==='app-server' && !!control.turn_id)));
}
function v112Binding(task) {
  const c=task?.v112?.control;
  return JSON.stringify([task?.dispatch_id,task?.thread_id,c?.turn_id,c?.backend,v112ActionsFor(task)]);
}
function v112WatchTask(task) {
  const s=v112Session;
  if (!s || s.mode!=='task' || !v112Current(s) || s.id!==task.task_id || !s.binding || s.binding===v112Binding(task)) return;
  s.stale=true;
  for (const el of $('v112Body').querySelectorAll('select,textarea,input,[data-control-submit]')) el.disabled=true;
  if (!s.busy) v112Note(s,'任务的派发、活动轮次或能力已变化。请重新读取任务与回执，再确认操作。');
}
function v112DrawTask(s,task) {
  s.binding=v112Binding(task);s.stale=false;
  const body=$('v112Body'),v=task.v112||{},control=v.control||{};
  body.replaceChildren();
  body.append(node('p','muted wrap',[task.title,task.task_id].filter(Boolean).join(' · ')));
  const section=v112Section(body,'动态干预');
  section.append(node('p','muted wrap',control.backend?'执行后端：'+v112Text(control.backend):'当前执行后端未确认。'));
  const available=v112ActionsFor(task), key=v112Key(task), lock=v112GetLock(key);
  // Release a transport-uncertainty lock only after a matching persisted host receipt.
  if (lock && v112Ledger(control).some(r=>r.request_id===lock && Object.hasOwn(v112States,r.state))) v112Lock(key,'');
  const unresolved=v112GetLock(key);
  if (unresolved) section.append(node('p','warning wrap','上次请求 '+unresolved+' 的结果待核查，未自动重发。'));
  section.append(v112Receipts(control));
  if (!available.length) section.append(node('p','muted wrap', !v112Writable(task)?'仅当前关联对话可控制其任务。':
    (v112Text(control.reason)||'宿主未公布可用操作；未发送指令。')));
  if (available.length && !unresolved) {
    const choose=v112Select([['','请选择操作'],...available.map(k=>[k,v112Actions[k]])],'');
    const input=node('textarea');input.rows=3;input.maxLength=2000;input.placeholder='填写补充指令，不会自动提交';
    const label=v112Row('补充指令',input);
    const warning=node('p','muted wrap','Queue 只排队；Steer 必须有活动轮次。');
    const confirmBox=node('input');confirmBox.type='checkbox';
    const approve=append(node('label','v112-check'),confirmBox,node('span','','确认对本任务执行所选操作'));
    const send=button('提交操作',async()=>{
      const action=choose.value;
      if (!v112Current(s)||s.stale||s.busy||v112GetLock(key)||!available.includes(action)||!confirmBox.checked||!v112Writable(task)) return;
      if (action!=='interrupt' && !input.value.trim()) return;
      if (typeof crypto.randomUUID!=='function') { v112Note(s,'无法生成唯一请求标识，未发送。');return; }
      const id=crypto.randomUUID();
      const payload={task_id:task.task_id,action,request_id:id,thread_id:task.thread_id,dispatch_id:task.dispatch_id};
      if (control.turn_id) payload.turn_id=control.turn_id;
      if (action!=='interrupt') payload.instruction=input.value.trim();
      s.busy=true;v112Lock(key,id);choose.disabled=input.disabled=confirmBox.disabled=send.disabled=true;
      v112Note(s,'正在向宿主登记请求…');
      try {
        const ack=await v112Post('/api/v112/control',payload);
        if (ack?.request_id!==id || ack?.state!=='queued') throw new Error('回执与本次请求不匹配');
        v112Note(s,'已登记，等待投递或执行证据。请求 '+id+'。'+(s.stale?'活动轮次已变化，请重新读取任务。':'请刷新回执。'));
      } catch(e) {
        if (e.definitive) v112Lock(key,'');
        v112Note(s,e.definitive?e.message:('结果未知，不重发。请求 '+id+'；'+e.message));
      } finally {s.busy=false;}
    });
    send.dataset.controlSubmit='1';
    function update() {
      const code=choose.value;
      label.hidden=code==='interrupt';
      warning.textContent=code==='interrupt'?'中断不等于无损暂停，已执行操作不会回滚。':code==='steer'?'只有观察到同轮行为或产物，才能确认实际执行。':'指令只在安全停止点排队处理，不会改为实时干预。';
      send.disabled=s.stale||!available.includes(code)||!confirmBox.checked||(code!=='interrupt'&&!input.value.trim());
    }
    choose.addEventListener('change',()=>{confirmBox.checked=false;update();});
    input.addEventListener('input',()=>{confirmBox.checked=false;update();});
    confirmBox.addEventListener('change',update);update();
    section.append(v112Row('操作',choose),label,warning,approve,send);
  }
  const policy=v112Section(body,'任务配置');
  policy.append(v112Policy(v.policy),node('p','muted','这是配置快照；实际执行以运行记录为准。'));
  if (v112Object(v.requested)) v112Evidence(policy,'本次请求值',v.requested,'');
  if (v112Object(v.observed)) v112Evidence(policy,'运行时观测',v.observed,'');
  v112Evidence(body,'版本化交接与证据',v.handoff,'这个任务没有记录结构化交接。',true);
  const acc=v.acceptance, status=acc && ['PASS','FAIL','NOT_RUN','UNKNOWN'].includes(acc.status)?acc.status:'NOT_RUN';
  v112Evidence(body,'独立验收 · '+status,acc,'没有可信独立验收记录；未执行不等于通过。');
  body.append(button('重新读取任务与回执',()=>{if (!s.busy) void openV112('task',task.task_id);}));
}

function v112SettingsForm(s,task,data) {
  const body=$('v112Body'); body.replaceChildren();
  body.append(node('p','muted wrap','设置仅影响后续新任务；历史任务保留已冻结的配置。'));
  const effective=v112Section(body,'当前配置与来源');effective.append(v112Policy(data?.effective),node('p','muted','已有快照时显示本任务的冻结配置；保存新设置不会改变它。'));
  if (!v112Object(data?.layers?.project) || !v112Object(data?.layers?.global) || typeof data.revision!=='string' || !data.revision) {
    body.append(node('p','warning','宿主没有返回可核验的配置版本，禁止保存。'));return;
  }
  const area=v112Section(body,'修改配置');
  const scopeSel=v112Select([['project','当前项目'],['global','全局默认']],'project');
  const host=node('div','v112-form');area.append(v112Row('保存范围',scopeSel),host);
  const draw=()=>{
    const scope=scopeSel.value, init=data.layers[scope]||{};
    const writable=v112Writable(task) && (data.canWrite===true || data.canWrite?.[scope]===true);
    const edits=new Map();
    host.replaceChildren(node('p','muted wrap',scope==='global'?'全局设置可能影响其他项目。留空表示不覆盖上一层。':'只对当前任务所属项目生效，留空表示继承。'));
    const fields=new Map();
    const confirmBox=node('input');confirmBox.type='checkbox';
    const check=append(node('label','v112-check'),confirmBox,node('span','',scope==='global'?'确认更改全局默认设置':'确认更改当前项目设置'));
    const save=button('保存配置',async()=>{
      if (!v112Current(s)||!writable||s.busy||!confirmBox.checked||!edits.size) return;
      const values={...init};
      for(const [k,val] of edits) {if(val===undefined) delete values[k];else values[k]=val;}
      s.busy=true;scopeSel.disabled=confirmBox.disabled=save.disabled=true;
      for(const el of fields.values()) el.disabled=true;
      v112Note(s,'正在保存…');
      try {
        await v112Post('/api/v112/config',{task_id:task.task_id,scope,values,revision:data.revision});
        const saved=await get('/api/v112/config?task_id='+encodeURIComponent(task.task_id),AbortSignal.timeout(8000),false);
        if (!v112Object(saved?.layers?.[scope]) || !Object.keys({...values,...saved.layers[scope]}).every(k=>values[k]===saved.layers[scope][k])) {
          throw new Error('重新读取的配置与提交不一致');
        }
        if (!v112Current(s)) return;
        s.busy=false;v112SettingsForm(s,task,saved);v112Note(s,'已回读确认配置。');
      } catch(e) {
        v112Note(s,e.definitive?e.message:'保存结果未确认，请重新读取后核对：'+e.message);
      } finally{s.busy=false;}
    });
    function valid(){return [...fields.values()].every(el=>el.checkValidity());}
    function sync(){save.disabled=!writable||!edits.size||!confirmBox.checked||!valid();}
    for (const [k,[label,choices]] of Object.entries(v112Fields)) {
      const old=init[k],asText=old==null?'':String(old);
      let el;
      if (choices) {
        const opts=[['','继承'],...choices.map(v=>[v,v==='true'?'启用':v==='false'?'关闭':v])];
        if (asText&&!choices.includes(asText)) opts.push([asText,asText+'（已保存）']);
        el=v112Select(opts,asText);
      } else {
        el=node('input');el.type=k==='model'?'text':'number';el.placeholder='继承';el.value=asText;
        if (k==='model'){el.maxLength=128;el.pattern='[A-Za-z0-9][A-Za-z0-9._:\\/\\-]{0,127}';}
        else {el.min=k==='maxReworks'?'0':'10';el.max=k==='maxReworks'?'3':'86400';el.step='1';}
      }
      el.disabled=!writable;el.dataset.setting=k;fields.set(k,el);
      const changed=()=>{
        const v=el.value.trim();
        if (v===asText) edits.delete(k); else edits.set(k,v===''?undefined:
          ['maxReworks','timeoutSec'].includes(k)?Number(v):['independentReview','handoff'].includes(k)?v==='true':v);
        confirmBox.checked=false;sync();
      };
      el.addEventListener('input',changed);el.addEventListener('change',changed);
      host.append(v112Row(label,el));
    }
    confirmBox.disabled=!writable;confirmBox.addEventListener('change',sync);sync();
    host.append(check,save);
    if (!writable) host.append(node('p','muted','当前对话或宿主仅允许查看。'));
  };
  scopeSel.addEventListener('change',draw);draw();
  body.append(button('重新读取配置',()=>{if(!s.busy) void openV112('config',task.task_id);}));
}
async function openV112(mode,id=currentTask) {
  const dialog=$('v112Dialog'),body=$('v112Body');
  const s={mode,id,generation:scopeRevision,busy:false};
  v112Session=s;
  $('v112Title').textContent=mode==='config'?'模型与任务设置':'任务控制与交接';
  body.replaceChildren();$('v112Note').textContent='';
  if (!dialog.open) dialog.showModal();
  if (!id) {
    body.append(node('p','muted','选择当前对话中的任务，用其项目目录读取配置。'));
    const tasks=(dashboard?.tasks||[]).filter(t=>t?.task_id);
    if (tasks.length) { const sel=v112Select([['','选择任务'],...tasks.map(t=>[t.task_id,v112Text(t.title)||t.task_id])],'');
      sel.addEventListener('change',()=>{if(sel.value) void openV112(mode,sel.value);});body.append(v112Row('任务',sel)); }
    return;
  }
  v112Note(s,'正在读取当前任务…');
  try {
    const task=await get('/api/task?id='+encodeURIComponent(id),AbortSignal.timeout(8000),false);
    if (!v112Current(s)) return;
    if (task?.task_id!==id) throw new Error('任务标识不匹配');
    if (mode==='task') { v112DrawTask(s,task);v112Note(s,'');return; }
    if (!v112Writable(task)) {body.append(node('p','muted','请回到该任务的当前关联对话查看和修改配置。'));v112Note(s,'');return;}
    const data=await get('/api/v112/config?task_id='+encodeURIComponent(id),AbortSignal.timeout(8000),false);
    if (!v112Current(s)) return;
    v112SettingsForm(s,task,data);v112Note(s,'');
  } catch(e) {v112Note(s,'无法读取：'+e.message+'。尚未提交更改。');}
}
$('v112Settings').addEventListener('click',()=>void openV112('config'));
$('v112Close').addEventListener('click',()=>$('v112Dialog').close());
$('v112Dialog').addEventListener('close',()=>{if(!$('v112Dialog').open) v112Session=null;});

restoreScope();
renderScope();
setTab(currentTab, false);
void loadQuota();
void refresh();
