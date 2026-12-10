const FIELDS = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens',
  'reasoning_output_tokens', 'total_tokens'];
const ZERO = Object.fromEntries(FIELDS.map((key) => [key, 0]));
const BASELINE = 12000;
const MAX_TURNS = 96;
const MAX_RECENT_ITEMS = 192;
const START = new Set(['task_started', 'turn_started']);
const END = new Set(['task_complete', 'turn_complete', 'turn_aborted']);
const TOOL = new Set(['CommandExecution', 'FileChange', 'McpToolCall', 'Extension']);

const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const timeAt = (timestamp) => Number.isFinite(Date.parse(timestamp)) ? Date.parse(timestamp) : null;

function readUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const usage = Object.fromEntries(FIELDS.map((key) => [key, count(raw[key])]));
  if (usage.cached_input_tokens > usage.input_tokens && usage.input_tokens !== null) usage.cached_input_tokens = null;
  if (usage.reasoning_output_tokens > usage.output_tokens && usage.output_tokens !== null) usage.reasoning_output_tokens = null;
  return FIELDS.some((key) => usage[key] !== null) ? usage : null;
}

function usageDelta(after, before) {
  if (!after || !before) return null;
  return readUsage(Object.fromEntries(FIELDS.map((key) => [key,
    after[key] !== null && before[key] !== null ? count(after[key] - before[key]) : null])));
}

export function addUsage(left, right) {
  if (!left || !right) return null;
  return readUsage(Object.fromEntries(FIELDS.map((key) => [key,
    left[key] !== null && right[key] !== null ? count(left[key] + right[key]) : null])));
}

export function describeUsage(usage) {
  if (!usage) return null;
  const { input_tokens: input, cached_input_tokens: cached } = usage;
  return { ...usage, uncached_input_tokens: input !== null && cached !== null ? input - cached : null,
    cachePercent: input > 0 && cached !== null ? cached * 100 / input : null };
}

export function newTelemetry() {
  return { seenHeader: false, partial: false, corruptLines: 0, total: null, last: null, updatedAt: null,
    context: null, window: null, turns: [], current: null, turnCount: 0, turnsTruncated: false,
    lastFirstTokenMs: null, tools: {}, compactions: 0, lastCompactionAt: null, compactKinds: {},
    items: new Set(), usageAt: null, toolAt: null };
}

function rememberId(state, key) {
  if (state.items.has(key)) return false;
  state.items.add(key);
  if (state.items.size > MAX_RECENT_ITEMS) state.items.delete(state.items.values().next().value);
  return true;
}

function freshTurn(state, payload, at) {
  const id = typeof payload.turn_id === 'string' && payload.turn_id.length <= 128 ? payload.turn_id : null;
  if (at !== null && state.current?.start != null && at < state.current.start) return;
  if (id && state.turns.some((turn) => turn.id === id)) return;
  if (!id && (!at || at <= (state.current?.start ?? 0))) return;
  const turn = { id, number: state.turnCount + 1, start: at, end: null, durationMs: null, usage: null, usageAt: null,
    base: state.total, invalidUsage: false, compactions: 0, lastCompactionAt: null, context: null, last: null,
    firstTokenMs: null, tools: {}, metricsAt: null };
  state.turnCount++;
  state.turns.push(turn);
  if (state.turns.length > MAX_TURNS) {
    state.turns.shift();
    state.turnsTruncated = true;
  }
  state.current = turn;
  state.context = null;
  state.window = count(payload.model_context_window);
  state.compactKinds = {};
}

function observeUsage(state, info, at) {
  if (!info || (at !== null && state.usageAt !== null && at < state.usageAt)) return;
  const total = readUsage(info.total_token_usage);
  const last = readUsage(info.last_token_usage);
  const previous = state.total;
  const turn = state.current;
  if (total) {
    if (previous && FIELDS.some((key) => total[key] !== null && previous[key] !== null && total[key] < previous[key])) {
      state.partial = true;
      if (turn) turn.invalidUsage = true;
    }
    const changed = !previous || FIELDS.some((key) => total[key] !== previous[key]);
    state.total = total;
    if (changed && turn && !turn.end && at !== null && turn.start !== null && at >= turn.start) {
      if (!previous && state.turnCount === 1 && state.seenHeader && last && total.total_tokens !== null &&
          total.total_tokens === last.total_tokens) turn.base = ZERO;
      turn.usage = turn.invalidUsage ? null : usageDelta(total, turn.base);
      turn.usageAt = at;
    }
  }
  // A compaction can publish a context-only snapshot without a new billed
  // response. The unchanged cumulative counter identifies that case.
  const newRequest = last && total && (!previous || total.total_tokens !== previous.total_tokens);
  if (newRequest) state.last = last;
  state.updatedAt = at ?? state.updatedAt;
  state.usageAt = at ?? state.usageAt;
  const window = count(info.model_context_window) ?? state.window;
  const used = last?.total_tokens;
  state.context = window > 0 && used != null ? { used, window, remaining: Math.max(0, window - used), at,
    percent: window <= BASELINE ? null : Math.min(100, Math.max(0, used - BASELINE) * 100 / (window - BASELINE)) } : null;
  if (turn && !turn.end && at !== null && at >= turn.start) {
    if (newRequest) turn.last = last;
    turn.context = state.context;
    turn.metricsAt = Math.max(at, turn.metricsAt);
  }
}

function observeCompaction(state, kind, id, at) {
  if (at !== null && state.current?.start != null && at < state.current.start) return;
  const key = id || at;
  if (key == null || !rememberId(state, kind + ':' + key)) return;
  const before = Math.max(0, ...Object.values(state.compactKinds));
  state.compactKinds[kind] = (state.compactKinds[kind] || 0) + 1;
  if (state.compactKinds[kind] > before) {
    state.compactions++;
    if (state.current && !state.current.end && at !== null) {
      const turn = state.current;
      turn.compactions++;
      turn.lastCompactionAt = Math.max(at, turn.lastCompactionAt);
      turn.metricsAt = Math.max(at, turn.metricsAt);
      if (turn.context && at >= turn.context.at) turn.context = null;
    }
    if (at == null || state.usageAt == null || at >= state.usageAt) state.context = null;
  }
  if (at !== null && at >= (state.lastCompactionAt ?? 0)) state.lastCompactionAt = at;
}

function toolTime(state, payload, item, at) {
  const start = count(payload.started_at_ms);
  const end = count(payload.completed_at_ms);
  const duration = start !== null && end !== null ? count(end - start) : count(item.duration_ms);
  const id = typeof item.id === 'string' && item.id.length <= 128 ? item.id : null;
  if (!id || duration === null || (at !== null && state.toolAt !== null && at < state.toolAt) ||
      !rememberId(state, 'tool:' + id)) return;
  state.toolAt = at ?? state.toolAt;
  state.tools[item.type] = (state.tools[item.type] || 0) + duration;
  if (state.current && !state.current.end && at !== null && at >= state.current.start) {
    const turn = state.current;
    turn.tools[item.type] = (turn.tools[item.type] || 0) + duration;
    turn.metricsAt = Math.max(at, turn.metricsAt);
  }
}

export function observeTelemetry(state, { type, payload: data, timestamp }) {
  const p = data || {};
  if (type === 'session_meta') { state.seenHeader = true; return; }
  if (type === 'compacted') {
    observeCompaction(state, 'rollout', p.compaction_response_id, timeAt(timestamp));
    return;
  }
  if (type !== 'event_msg') return;
  if (p.type === 'token_count') observeUsage(state, p.info, timeAt(timestamp));
  else if (START.has(p.type)) freshTurn(state, p, timeAt(timestamp));
  else if (END.has(p.type)) {
    const turn = state.current;
    if (!turn || turn.end || p.turn_id && turn.id && p.turn_id !== turn.id) return;
    const at = timeAt(timestamp);
    if (at === null || (turn.start !== null && at < turn.start)) return;
    turn.end = at;
    turn.durationMs = count(p.duration_ms);
    const first = count(p.time_to_first_token_ms);
    if (first !== null && (turn.durationMs === null || first <= turn.durationMs)) {
      turn.firstTokenMs = first;
      state.lastFirstTokenMs = first;
    }
  } else if (p.type === 'context_compacted') {
    observeCompaction(state, 'event', null, timeAt(timestamp));
  } else if (p.type === 'item_completed') {
    const item = p.item;
    if (item?.type === 'ContextCompaction') observeCompaction(state, 'item', item.id, timeAt(timestamp));
    else if (TOOL.has(item?.type)) toolTime(state, p, item, timeAt(timestamp));
  }
}

export function telemetryView(state) {
  const tools = Object.values(state.tools);
  return { usage: describeUsage(state.total), lastUsage: describeUsage(state.last),
    turnUsage: describeUsage(state.current?.usage), turns: state.turnCount,
    updatedAt: state.updatedAt, context: state.context, compactions: state.compactions,
    lastCompactionAt: state.lastCompactionAt, firstTokenMs: state.lastFirstTokenMs,
    toolsMs: tools.length ? tools.reduce((a, b) => a + b, 0) : null, tools: { ...state.tools },
    status: state.partial || state.corruptLines ? 'partial' : state.total ? 'observed' : 'missing',
    corruptLines: state.corruptLines };
}
