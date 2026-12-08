import { spawn } from 'node:child_process';
import os from 'node:os';
import readline from 'node:readline';
import { resolveCodexBinary } from '../../scripts/codex-exec.mjs';
import { codexHome } from '../../scripts/session-activity.mjs';

const CACHE_MS = 60_000;
const STALE_MS = 5 * CACHE_MS;
const REQUEST_MS = 9_000;
let cached;
let lastGood;
let loading;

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

function requestLimits(binary, args, version) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary.path, args, {
      cwd: os.homedir(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CODEX_HOME: codexHome(), NO_COLOR: '1' },
    });
    const output = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    let settled = false;
    let stderr = '';
    const timer = setTimeout(() => finish(new Error('Codex quota request timed out')), REQUEST_MS);

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      output.close();
      child.stdin.end();
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }, 200);
      killTimer.unref();
      child.once('close', () => clearTimeout(killTimer));
      if (error) reject(error);
      else resolve(value);
    }

    function send(message) {
      child.stdin.write(JSON.stringify(message) + '\n');
    }

    child.stdin.on('error', () => {
      // The close handler can read the full CLI option diagnostic.
    });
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
    send({ method: 'initialize', id: 1, params: { clientInfo: { name: 'codex-live', version } } });
  });
}

async function fetchQuota(version) {
  try {
    const { selected: binary } = await resolveCodexBinary();
    let windows;
    try {
      windows = await requestLimits(binary, ['--no-daemon', 'app-server', '--stdio'], version);
    } catch (error) {
      if (!error.oldCli) throw error;
      // Older releases already use stdio by default.
      windows = await requestLimits(binary, ['app-server'], version);
    }
    const checkedAt = Date.now();
    const value = { status: windows.length ? 'ok' : 'empty', windows, checkedAt };
    lastGood = windows.length ? value : undefined;
    return value;
  } catch {
    if (lastGood && Date.now() - lastGood.checkedAt < STALE_MS) return { ...lastGood, status: 'stale' };
    return { status: 'unavailable', windows: [] };
  }
}

export async function readCodexQuota(version) {
  if (cached && Date.now() < cached.expires) return cached.value;
  if (!loading) {
    loading = fetchQuota(version).then((value) => {
      cached = { value, expires: Date.now() + CACHE_MS };
      return value;
    }).finally(() => { loading = undefined; });
  }
  return loading;
}
