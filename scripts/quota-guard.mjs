import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { resolveCodexBinary } from './codex-exec.mjs';
import { activityDir, checkDirectory, codexHome, processAlive } from './session-activity.mjs';

const CLIENT_VERSION = JSON.parse(await fs.readFile(new URL('../plugin.json', import.meta.url), 'utf8')).version;
const CACHE_MS = 60_000;
const STALE_MS = 5 * CACHE_MS;
const REQUEST_MS = 9_000;
const SHARED_PROBE_COOLDOWN_MS = 45_000;
const RECOVERY_STATE_CHECK_MS = 5_000;
const WAITER_NAME = /^waiter-\d+-[0-9a-f-]{36}\.json$/i;
const GATE_NAME = /^[0-9a-f]{24}\.json$/;
const MAX_GATE_STALE_MS = 24 * 60 * 60_000;

const STRONG_QUOTA_PATTERNS = [
  /usage_limit_reached/i,
  /you(?:'ve| have)\s+hit\s+your\s+(?:codex\s+)?usage\s+limit/i,
  /\bhit\s+your\s+(?:codex\s+)?usage\s+limit\b/i,
  /exceeded\s+your\s+current\s+quota/i,
  /\binsufficient_quota\b/i,
  /\brate_limit_exceeded\b/i,
  /\busage\s+limit\s+(?:reached|exceeded)\b/i,
  /out\s+of\s+(?:codex\s+)?quota/i,
  /codex\s+usage\s+cap/i,
];

const WEAK_QUOTA_PATTERNS = [
  /\brate\s*limit/i,
  /\btoo\s+many\s+requests\b/i,
  /\bhttp\s*429\b|\bstatus(?:\s+code)?\s*429\b/i,
  /\bquota\s+exceeded\b/i,
  /\btry\s+again\s+(?:at|in|after)\b/i,
  /\bresets?\s+(?:at|in)\b/i,
];

let cached;
let lastGood;
let loading;
let lastGatePrune = 0;

export async function readQuotaAuth() {
  const home = codexHome();
  // Use filesystem metadata only. auth.json contains the actual credentials.
  const stat = await fs.stat(path.join(home, 'auth.json'), { bigint: true }).catch(() => null);
  const parts = stat ? [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs] : [];
  const scope = process.platform === 'win32' ? home.toLowerCase() : home;
  const revision = createHash('sha256').update([scope, ...parts].join('\0')).digest('hex').slice(0, 24);
  return { revision, modifiedAt: stat ? Number(stat.mtimeNs / 1_000_000n) : 0 };
}

function gateDirectory() {
  return path.join(activityDir(), 'quota-gates');
}

function gateFilePath(auth) {
  return path.join(gateDirectory(), auth.revision + '.json');
}

function legacyGateFilePath() {
  return path.join(activityDir(), 'quota-gate.json');
}

function waitersDirPath() {
  return path.join(activityDir(), 'quota-waiters');
}

export function windowLabel(minutes, index = 0) {
  if (minutes === 300) return '5 小时';
  if (minutes === 10080) return '每周';
  if (minutes >= 60 && minutes % 60 === 0) return minutes / 60 + ' 小时';
  if (minutes) return minutes + ' 分钟';
  return index === 0 ? '主窗口' : '次窗口';
}

export function formatResetTime(resetsAtSec) {
  if (!Number.isFinite(resetsAtSec) || resetsAtSec <= 0) return '未知（将自动定时检测）';
  const d = new Date(resetsAtSec * 1000);
  if (!Number.isFinite(d.getTime())) return '未知（将自动定时检测）';
  return d.toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
}

export function formatWaitDuration(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return h + ' 小时 ' + m + ' 分';
  if (m > 0) return m + ' 分 ' + s + ' 秒';
  return s + ' 秒';
}

export function formatQuotaWindowsSummary(windows) {
  if (!Array.isArray(windows) || !windows.length) return '额度窗口不可用';
  return windows.map((w, i) => windowLabel(w.minutes, i) + ' 剩余 ' + w.remainingPercent + '%').join('，');
}

export function analyzeQuotaWindows(windows) {
  if (!Array.isArray(windows) || !windows.length) {
    return { exhausted: false, exhaustedWindows: [], resetsAt: null, reason: '' };
  }
  const exhaustedWindows = [];
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i];
    if (Number.isFinite(w?.remainingPercent) && w.remainingPercent <= 0) {
      exhaustedWindows.push({ ...w, label: windowLabel(w.minutes, i) });
    }
  }
  if (!exhaustedWindows.length) {
    return { exhausted: false, exhaustedWindows: [], resetsAt: null, reason: '' };
  }
  let resetsAt = null;
  for (const w of exhaustedWindows) {
    if (Number.isFinite(w.resetsAt) && w.resetsAt > 0) {
      resetsAt = resetsAt === null ? w.resetsAt : Math.max(resetsAt, w.resetsAt);
    }
  }
  const reason = exhaustedWindows.map((w) => w.label + '额度已耗尽（剩余 ' + w.remainingPercent + '%）').join('，');
  return { exhausted: true, exhaustedWindows, resetsAt, reason };
}

export function detectQuotaErrorInResult(result) {
  if (!result) return { matched: false, strong: false, matchedText: '' };
  const sources = [];
  if (Array.isArray(result.errors)) sources.push(...result.errors);
  if (result.failed && typeof result.reply === 'string' && result.reply) sources.push(result.reply);
  const text = sources.filter(Boolean).join('\n');
  if (!text) return { matched: false, strong: false, matchedText: '' };
  for (const re of STRONG_QUOTA_PATTERNS) {
    const m = re.exec(text);
    if (m) return { matched: true, strong: true, matchedText: m[0] };
  }
  for (const re of WEAK_QUOTA_PATTERNS) {
    const m = re.exec(text);
    if (m) return { matched: true, strong: false, matchedText: m[0] };
  }
  return { matched: false, strong: false, matchedText: '' };
}

function quotaWindows(result) {
  const report = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  const windows = [];
  for (const value of [report?.primary, report?.secondary]) {
    if (!Number.isFinite(value?.usedPercent)) continue;
    const used = Math.min(100, Math.max(0, value.usedPercent));
    windows.push({
      remainingPercent: Math.round((100 - used) * 10) / 10,
      minutes: Number.isInteger(value.windowDurationMins) && value.windowDurationMins > 0
        ? value.windowDurationMins : null,
      resetsAt: Number.isFinite(value.resetsAt) && value.resetsAt > 0 ? value.resetsAt : null,
    });
  }
  return windows;
}

function requestLimits(binary, args, version, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('Aborted'));
      return;
    }
    const child = spawn(binary.path, args, {
      cwd: os.homedir(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CODEX_HOME: codexHome(), NO_COLOR: '1' },
    });
    const output = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    let settled = false;
    let stderr = '';
    const timer = setTimeout(() => finish(new Error('Codex quota request timed out')), REQUEST_MS);

    function onAbort() {
      finish(signal.reason || new Error('Codex quota request cancelled'));
    }

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      output.close();
      child.stdin.end();
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill(); } catch {}
        }
      }, 200);
      killTimer.unref();
      child.once('close', () => clearTimeout(killTimer));
      if (error) reject(error);
      else resolve(value);
    }

    function send(message) {
      child.stdin.write(JSON.stringify(message) + '\n');
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8').on('data', (data) => { stderr = (stderr + data).slice(-2048); });
    child.on('error', (error) => finish(error));
    child.on('close', () => {
      const error = new Error('Codex app-server closed before returning quota');
      error.oldCli = /unexpected argument.*(?:--no-daemon|--stdio)/i.test(stderr);
      finish(error);
    });
    output.on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message?.id !== 1 && message?.id !== 2) return;
      if (message.error) {
        finish(new Error('Codex app-server quota RPC failed'));
      } else if (message.id === 1) {
        send({ method: 'initialized' });
        send({ method: 'account/rateLimits/read', id: 2 });
      } else {
        finish(null, quotaWindows(message.result));
      }
    });
    send({ method: 'initialize', id: 1, params: { clientInfo: { name: 'codex-mcp', version } } });
  });
}

async function fetchQuota(version, { signal, binary, auth }) {
  const observedAt = Date.now();
  try {
    const resolved = binary || (await resolveCodexBinary()).selected;
    let windows;
    try {
      windows = await requestLimits(resolved, ['--no-daemon', 'app-server', '--stdio'], version, signal);
    } catch (error) {
      if (!error.oldCli) throw error;
      windows = await requestLimits(resolved, ['app-server'], version, signal);
    }
    const checkedAt = Date.now();
    const value = { status: windows.length ? 'ok' : 'empty', windows, checkedAt };
    if ((await readQuotaAuth()).revision === auth.revision) {
      const gate = await syncGateFromQuota(value, auth, observedAt);
      const latest = gate?.observedAt > observedAt && gate.windows.length ? quotaFromGate(gate) : value;
      lastGood = latest.windows.length ? { auth, value: latest } : undefined;
      return latest;
    }
    return value;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (lastGood?.auth.revision === auth.revision && Date.now() - lastGood.value.checkedAt < STALE_MS) {
      return { ...lastGood.value, status: 'stale' };
    }
    return { status: 'unavailable', windows: [] };
  }
}

export async function readCodexQuota(version = CLIENT_VERSION, opts = {}) {
  const { force = false, signal, binary } = opts;
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    const auth = await readQuotaAuth();
    if (!force && cached?.auth.revision === auth.revision && Date.now() < cached.expires) return cached.value;
    if (loading?.auth.revision !== auth.revision || (force && !loading.force) ||
        (loading.signal && loading.signal !== signal)) {
      const pending = fetchQuota(version, { signal, binary, auth }).then((value) => {
        // Discard superseded probes instead of restoring their cache on completion.
        if (loading?.pending === pending) cached = { auth, value, expires: Date.now() + CACHE_MS };
        return value;
      }).finally(() => {
        if (loading?.pending === pending) loading = undefined;
      });
      loading = { auth, force, signal, pending };
    }
    const value = await loading.pending;
    signal?.throwIfAborted();
    if ((await readQuotaAuth()).revision === auth.revision) return value;
  }
  return { status: 'unavailable', windows: [] };
}

export async function countActiveWaiters() {
  const dir = waitersDirPath();
  let entries;
  try {
    await checkDirectory(dir, false);
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !WAITER_NAME.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    try {
      const data = JSON.parse(await fs.readFile(file, 'utf8'));
      if (Number.isSafeInteger(data.pid) && data.pid > 0 && processAlive(data.pid)) {
        count++;
      } else {
        await fs.rm(file, { force: true }).catch(() => {});
      }
    } catch {
      await fs.rm(file, { force: true }).catch(() => {});
    }
  }
  return count;
}

async function registerWaiter(meta = {}) {
  const dir = waitersDirPath();
  await checkDirectory(dir, true);
  const file = path.join(dir, 'waiter-' + process.pid + '-' + randomUUID() + '.json');
  const tmp = file + '.tmp';
  const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now(), ...meta });
  await fs.writeFile(tmp, payload, { mode: 0o600 });
  await fs.rename(tmp, file);
  return async () => {
    await fs.rm(file, { force: true }).catch(() => {});
    await fs.rm(tmp, { force: true }).catch(() => {});
  };
}

async function readGateFile(file) {
  try {
    await checkDirectory(path.dirname(file), false);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 16_384) return null;
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    if (typeof parsed?.paused !== 'boolean') return null;
    const updatedAt = Number(parsed.updatedAt) || stat.mtimeMs;
    if (Date.now() - updatedAt > MAX_GATE_STALE_MS) return null;
    return {
      paused: parsed.paused,
      reason: typeof parsed.reason === 'string' ? parsed.reason : 'Codex 额度已耗尽',
      pausedAt: Number(parsed.pausedAt) || updatedAt,
      resetsAt: Number.isFinite(parsed.resetsAt) && parsed.resetsAt > 0 ? parsed.resetsAt : null,
      updatedAt,
      observedAt: Number(parsed.observedAt) || updatedAt,
      windows: Array.isArray(parsed.windows) ? parsed.windows : [],
      sourcePid: Number.isSafeInteger(parsed.sourcePid) ? parsed.sourcePid : null,
    };
  } catch {}
  return null;
}

export async function readQuotaGate({ includeWaiters = true, auth } = {}) {
  auth ??= await readQuotaAuth();
  let gate = await readGateFile(gateFilePath(auth));
  if (!gate) {
    const legacy = await readGateFile(legacyGateFilePath());
    if (legacy?.paused && legacy.updatedAt >= auth.modifiedAt) gate = { ...legacy, legacy: true };
  }
  const waitingCount = includeWaiters ? await countActiveWaiters() : 0;
  if (!gate) {
    return { paused: false, reason: '', resetsAt: null, updatedAt: 0, windows: [], waitingCount };
  }
  return { ...gate, waitingCount };
}

async function atomicWriteFile(file, content) {
  const tmp = file + '.' + process.pid + '.' + randomUUID().slice(0, 8) + '.tmp';
  await fs.writeFile(tmp, content, { mode: 0o600 });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(tmp, file);
        return;
      } catch (e) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(e?.code) || attempt >= 6) {
          if (['EPERM', 'EACCES', 'EBUSY'].includes(e?.code)) {
            await fs.writeFile(file, content, { mode: 0o600 });
            return;
          }
          throw e;
        }
        await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
      }
    }
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

async function writeQuotaGate(auth, payload) {
  await checkDirectory(activityDir(), true);
  const dir = gateDirectory();
  await checkDirectory(dir, true);
  const file = gateFilePath(auth);
  const existing = await readGateFile(file);
  if (existing && existing.observedAt > payload.observedAt) return existing;
  await atomicWriteFile(file, JSON.stringify(payload, null, 2));

  if (Date.now() - lastGatePrune >= MAX_GATE_STALE_MS) {
    lastGatePrune = Date.now();
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !GATE_NAME.test(entry.name) || entry.name === path.basename(file)) continue;
      const candidate = path.join(dir, entry.name);
      const stat = await fs.lstat(candidate).catch(() => null);
      if (stat?.isFile() && Date.now() - stat.mtimeMs > MAX_GATE_STALE_MS) {
        await fs.rm(candidate, { force: true }).catch(() => {});
      }
    }
  }
  return payload;
}

async function markQuotaPaused({ reason, resetsAt = null, windows = [], auth, observedAt = Date.now() }) {
  const existing = await readQuotaGate({ includeWaiters: false, auth });
  const now = Date.now();
  const payload = {
    paused: true,
    reason: reason || existing.reason || 'Codex 额度已耗尽',
    pausedAt: existing.paused ? existing.pausedAt : now,
    resetsAt: Number.isFinite(resetsAt) && resetsAt > 0 ? resetsAt : (existing.paused ? existing.resetsAt : null),
    updatedAt: now,
    observedAt,
    windows: windows.length || !existing.paused ? windows : existing.windows,
    sourcePid: process.pid,
  };
  return writeQuotaGate(auth, payload);
}

async function syncGateFromQuota(quota, auth, observedAt) {
  if (quota.status !== 'ok' || !quota.windows.length) return;
  const analysis = analyzeQuotaWindows(quota.windows);
  if (analysis.exhausted) {
    return markQuotaPaused({
      reason: analysis.reason, resetsAt: analysis.resetsAt, windows: quota.windows, auth, observedAt,
    }).catch(() => {});
  }
  const gate = await writeQuotaGate(auth, {
    paused: false, reason: '', resetsAt: null, updatedAt: quota.checkedAt || Date.now(),
    observedAt, windows: quota.windows, sourcePid: process.pid,
  }).catch(() => {});
  // Already-running 1.7.1 processes still read the old shared file.
  if (gate && !gate.paused && (await readQuotaAuth()).revision === auth.revision) {
    await fs.rm(legacyGateFilePath(), { force: true }).catch(() => {});
  }
  return gate;
}

export async function confirmQuotaExhausted(result, { version = CLIENT_VERSION, signal, binary, probeFn, auth } = {}) {
  const textHit = detectQuotaErrorInResult(result);
  if (!textHit.matched) return { exhausted: false, gate: null, quota: null };
  auth ??= await readQuotaAuth();
  const probe = probeFn || ((opts) => readCodexQuota(version, opts));
  if ((await readQuotaAuth()).revision !== auth.revision) return { exhausted: false, gate: null, quota: null };
  const quota = await probe({ force: true, signal, binary }).catch(() => ({ status: 'unavailable', windows: [] }));
  signal?.throwIfAborted();
  if ((await readQuotaAuth()).revision !== auth.revision) return { exhausted: false, gate: null, quota };
  if (quota.status === 'ok' && quota.windows.length) {
    const analysis = analyzeQuotaWindows(quota.windows);
    if (analysis.exhausted) {
      const gate = await markQuotaPaused({
        reason: analysis.reason,
        resetsAt: analysis.resetsAt,
        windows: quota.windows,
        auth,
      });
      return { exhausted: true, gate, quota };
    }
    if (!textHit.strong) return { exhausted: false, gate: null, quota };
  }
  if (!textHit.strong) return { exhausted: false, gate: null, quota };
  const gate = await markQuotaPaused({
    reason: 'Codex 返回额度耗尽错误（' + textHit.matchedText + '）',
    windows: quota.windows || [],
    auth,
  });
  return { exhausted: true, gate, quota };
}

function quotaFromGate(gate) {
  return { status: 'ok', windows: gate.windows, checkedAt: gate.updatedAt };
}

export async function checkPreFlightQuota({ version = CLIENT_VERSION, signal, binary, probeFn } = {}) {
  const probe = probeFn || ((opts) => readCodexQuota(version, opts));
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    const auth = await readQuotaAuth();
    const gate = await readQuotaGate({ includeWaiters: false, auth });
    if ((await readQuotaAuth()).revision !== auth.revision) continue;
    const now = Date.now();
    const pastReset = gate.resetsAt && now >= gate.resetsAt * 1000 + 5_000;
    if (gate.paused && !gate.legacy && !pastReset && now - gate.updatedAt < SHARED_PROBE_COOLDOWN_MS) {
      return { exhausted: true, gate, quota: quotaFromGate(gate), auth };
    }
    if (!gate.paused && gate.windows.length && now - gate.updatedAt < CACHE_MS) {
      return { exhausted: false, gate: null, quota: quotaFromGate(gate), auth };
    }

    const observedAt = Date.now();
    const quota = await probe({ force: gate.paused, signal, binary });
    if ((await readQuotaAuth()).revision !== auth.revision) continue;
    if (probeFn) await syncGateFromQuota(quota, auth, observedAt);
    if (quota.status === 'ok' && quota.windows.length) {
      const analysis = analyzeQuotaWindows(quota.windows);
      if (!analysis.exhausted) return { exhausted: false, gate: null, quota, auth };
      const latest = await readQuotaGate({ includeWaiters: false, auth });
      const pause = latest.paused ? latest : { ...analysis, paused: true, windows: quota.windows };
      return { exhausted: true, gate: pause, quota, auth };
    }
    return { exhausted: gate.paused, gate: gate.paused ? gate : null, quota, auth };
  }
  return { exhausted: false, gate: null, quota: { status: 'unavailable', windows: [] } };
}

export function computeNextSleepMs(resetsAtSec, nowMs = Date.now(), attempt = 0) {
  if (Number.isFinite(resetsAtSec) && resetsAtSec > 0) {
    const remainingMs = resetsAtSec * 1000 - nowMs;
    if (remainingMs > 10 * 60_000) return 3 * 60_000;
    if (remainingMs > 2 * 60_000) return 60_000;
    if (remainingMs > 0) return Math.min(60_000, remainingMs + 10_000);
    return attempt < 4 ? 30_000 : 60_000;
  }
  return Math.min(180_000, 60_000 + attempt * 30_000);
}

export function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('Aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function waitForQuotaRecovery({
  version = CLIENT_VERSION,
  signal,
  binary,
  probeFn,
  sleepFn = sleepAbortable,
  computeSleep = computeNextSleepMs,
  jitterMaxMs = 1_500,
  heartbeatIntervalMs = 15 * 60_000,
  waiterMeta = {},
  onPauseStart,
  onHeartbeat,
  onRecovered,
} = {}) {
  const unregister = await registerWaiter(waiterMeta);
  const pauseStartedAt = Date.now();
  let lastHeartbeatAt = pauseStartedAt;
  let notifiedStart = false;
  let attempt = 0;
  let previousRevision;
  let nextProbeAt = 0;

  try {
    while (true) {
      signal?.throwIfAborted();
      const auth = await readQuotaAuth();
      let gate = await readQuotaGate({ includeWaiters: false, auth });
      const now = Date.now();
      let quota;
      if (!gate.paused && gate.windows.length && now - gate.updatedAt < CACHE_MS) {
        quota = quotaFromGate(gate);
      } else if (previousRevision !== auth.revision || now >= nextProbeAt) {
        if (previousRevision !== auth.revision) attempt = 0;
        const check = await checkPreFlightQuota({ version, signal, binary, probeFn });
        if (check.auth?.revision !== auth.revision) {
          await sleepFn(RECOVERY_STATE_CHECK_MS, signal);
          continue;
        }
        previousRevision = auth.revision;
        if (!check.exhausted && check.quota.status === 'ok' && check.quota.windows.length) {
          quota = check.quota;
        }
        if (check.gate) gate = check.gate;
        const now = Date.now();
        nextProbeAt = now + computeSleep(gate.resetsAt, now, attempt++);
      }

      if (quota) {
        if (jitterMaxMs > 0 && notifiedStart) await sleepFn(Math.floor(Math.random() * jitterMaxMs), signal);
        if ((await readQuotaAuth()).revision !== auth.revision) continue;
        const recovered = { quota, waitedMs: Date.now() - pauseStartedAt };
        onRecovered?.(recovered);
        return recovered;
      }

      if (!notifiedStart) {
        notifiedStart = true;
        if (onPauseStart) onPauseStart({ ...gate, waitingCount: await countActiveWaiters() });
      } else if (Date.now() - lastHeartbeatAt >= heartbeatIntervalMs) {
        lastHeartbeatAt = Date.now();
        if (onHeartbeat) onHeartbeat({ ...gate, waitingCount: await countActiveWaiters() }, Date.now() - pauseStartedAt);
      }

      const sleepMs = Math.min(RECOVERY_STATE_CHECK_MS, Math.max(1, nextProbeAt - Date.now()));
      await sleepFn(sleepMs, signal);
    }
  } finally {
    await unregister();
  }
}

export function formatQuotaPausedMessage(gate, { includeRunnerHint = false } = {}) {
  const lines = [
    'CODEX_QUOTA_EXHAUSTED: ' + (gate?.reason || 'Codex 额度已耗尽') + '，当前 Codex 登录下的插件任务已暂停，等待额度恢复。',
    '预计恢复时间: ' + formatResetTime(gate?.resetsAt),
  ];
  if (Array.isArray(gate?.windows) && gate.windows.length) {
    lines.push('当前窗口: ' + formatQuotaWindowsSummary(gate.windows));
  }
  if (includeRunnerHint) {
    lines.push('可用后台运行器等待恢复。切换 Codex 登录或兑换用量重置卡后，可点击 Codex Live 的「查询额度」。');
  }
  return lines.join('\n');
}
