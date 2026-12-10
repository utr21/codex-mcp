import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { codexHome, createSessionActivity, THREAD_ID } from './session-activity.mjs';
import { captureGitBaseline, summarizeGitChanges } from './git-receipt.mjs';
import { createAcceptanceTracker, parseAcceptanceTask } from './acceptance-receipt.mjs';
import { threadOwner } from './task-store.mjs';
import { openConversationRun } from './conversation-runs.mjs';
import { runAppServerChild } from './app-server-backend.mjs';
import { SteeringController, backendCapabilities } from './live-steering.mjs';

const execFileAsync = promisify(execFile);
const isWindows = process.platform === 'win32';
const BINARY_CACHE_TTL_MS = 60_000;
const STOP_TIMEOUT_MS = 4_000;
const MAX_REPLY_BYTES = 8192;
const MAX_ERROR_BYTES = 2048;
export const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const DEFAULT_SANDBOX = 'danger-full-access';
export const MAX_MCP_TIMEOUT_SEC = 160;

export class ArgumentError extends Error {}

export function prepareTask(prompt, mode, acceptance) {
  try {
    return parseAcceptanceTask(prompt, mode, acceptance);
  } catch (e) {
    throw new ArgumentError(e.message);
  }
}

export function normalizeSandbox(sandbox = DEFAULT_SANDBOX) {
  if (!SANDBOXES.includes(sandbox)) throw new ArgumentError('Invalid sandbox: ' + sandbox);
  return sandbox;
}

export function normalizeThreadId(id) {
  if (typeof id !== 'string' || !THREAD_ID.test(id.trim())) {
    throw new ArgumentError('thread_id must be a Codex session UUID.');
  }
  return id.trim().toLowerCase();
}

export function validateCwd(cwd = process.cwd()) {
  const resolved = path.resolve(cwd);
  if (!cwd || !fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
    throw new ArgumentError('Working directory does not exist or is not a directory: ' + resolved);
  }
  return resolved;
}

export function decodePrompt(bytes) {
  if ((bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0xfe && bytes[3] === 0xff) ||
      (bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0 && bytes[3] === 0)) {
    throw new ArgumentError('Unsupported UTF-32 prompt file. Save it as UTF-8.');
  }
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes).trim();
  } catch {
    throw new ArgumentError('Invalid prompt file encoding. Save it as UTF-8.');
  }
}

export function clipText(value, budget) {
  const text = String(value ?? '');
  if (Buffer.byteLength(text) <= budget) return text;
  const suffix = '…';
  const candidate = Buffer.from(text.slice(0, budget));
  const prefix = new TextDecoder().decode(
    candidate.subarray(0, budget - Buffer.byteLength(suffix)),
    { stream: true },
  );
  return prefix + suffix;
}

function childEnv() {
  const env = { ...process.env, CODEX_HOME: codexHome(), NO_COLOR: '1' };
  if (env.TERM === 'dumb') delete env.TERM;
  env.PYTHONUTF8 ??= '1';
  env.PYTHONIOENCODING ??= 'utf-8';
  env.MWLOCALE_TRANSLATED ??= 'OFF';
  return env;
}

function isFile(file) {
  try {
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

export function resolveWindowsNpmShim(shim) {
  const dir = path.dirname(shim);
  const prefix = path.basename(dir).toLowerCase() === '.bin'
    ? path.dirname(dir)
    : path.join(dir, 'node_modules');
  const base = path.join(prefix, '@openai', 'codex');
  for (const arch of new Set([process.arch, 'x64'])) {
    if (!['x64', 'arm64'].includes(arch)) continue;
    const triple = (arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc';
    const packageName = '@openai/codex-win32-' + arch;
    let platformRoot = path.join(prefix, '@openai', 'codex-win32-' + arch);
    try {
      const entry = fs.realpathSync(path.join(base, 'package.json'));
      platformRoot = path.dirname(createRequire(entry).resolve(packageName + '/package.json'));
    } catch {
      // Standalone vendor bundles and flat npm installs need no package resolution.
    }
    for (const root of [platformRoot, base]) {
      for (const subdir of ['bin', 'codex']) {
        const binary = path.join(root, 'vendor', triple, subdir, 'codex.exe');
        if (isFile(binary)) return binary;
      }
    }
  }
  return null;
}

function winShim(file) {
  return isWindows && /\.(cmd|bat|ps1)$/i.test(file);
}

function collectBinaries() {
  const explicit = process.env.CODEX_CLI_PATH;
  if (explicit) {
    const file = path.resolve(explicit);
    const binary = winShim(file) ? resolveWindowsNpmShim(file) : file;
    if (!binary || !isFile(binary)) {
      throw new Error('CODEX_CLI_PATH did not resolve to a usable Codex binary: ' + file +
        (isWindows ? '. Set it to the native codex.exe.' : '.'));
    }
    return [binary];
  }
  const candidates = new Map();
  function add(file) {
    if (!isFile(file)) return;
    const binary = winShim(file) ? resolveWindowsNpmShim(file) : path.resolve(file);
    if (binary) candidates.set(isWindows ? binary.toLowerCase() : binary, binary);
  }
  const searchDirs = (process.env.PATH || '').split(path.delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/, '$1')).filter(Boolean);
  if (isWindows) {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const binDir = path.join(local, 'OpenAI', 'Codex', 'bin');
    add(path.join(binDir, 'codex.exe'));
    try {
      for (const entry of fs.readdirSync(binDir, { withFileTypes: true })) {
        if (entry.isDirectory()) add(path.join(binDir, entry.name, 'codex.exe'));
      }
    } catch {}
    searchDirs.push(path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'npm'));
  } else {
    searchDirs.push(path.join(os.homedir(), '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin');
  }
  for (const dir of searchDirs) {
    for (const name of isWindows ? ['codex.exe', 'codex.cmd'] : ['codex']) {
      add(path.join(dir, name));
    }
  }
  return [...candidates.values()];
}

function parseVersion(text) {
  const match = /(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?/.exec(text);
  if (!match) return null;
  return { numbers: match.slice(1, 4).map(Number), prerelease: match[4]?.split('.') ?? [] };
}

function compareVersions(a, b) {
  if (!a || !b) return Number(!!a) - Number(!!b);
  for (let i = 0; i < 3; i++) {
    if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] - b.numbers[i];
  }
  const ap = a.prerelease;
  const bp = b.prerelease;
  if (!ap.length || !bp.length) return Number(!ap.length) - Number(!bp.length);
  for (let i = 0; i < Math.min(ap.length, bp.length); i++) {
    if (ap[i] === bp[i]) continue;
    const an = /^\d+$/.test(ap[i]);
    const bn = /^\d+$/.test(bp[i]);
    if (an && bn) return Number(ap[i]) - Number(bp[i]);
    if (an !== bn) return an ? -1 : 1;
    return ap[i] < bp[i] ? -1 : 1;
  }
  return ap.length - bp.length;
}

let binaryCache;
let probing;

export async function resolveCodexBinary(force = false) {
  if (!force && binaryCache && Date.now() - binaryCache.at < BINARY_CACHE_TTL_MS &&
      isFile(binaryCache.selected.path)) return binaryCache;
  if (!probing) {
    probing = (async () => {
      const candidates = collectBinaries();
      if (!candidates.length) throw new Error('Codex CLI not found. Install it or set CODEX_CLI_PATH.');
      const probes = await Promise.all(candidates.map(async (file) => {
        try {
          const { stdout, stderr } = await execFileAsync(file, ['--version'], {
            timeout: 3000, maxBuffer: 16 * 1024, windowsHide: true, env: childEnv(),
          });
          const versionText = (stdout || stderr || '').trim().split(/\r?\n/, 1)[0];
          return { path: file, versionText, version: parseVersion(versionText), mtime: fs.statSync(file).mtimeMs };
        } catch {
          return null;
        }
      }));
      const all = probes.filter(Boolean).sort((a, b) =>
        compareVersions(b.version, a.version) || b.mtime - a.mtime);
      if (!all.length) throw new Error('No Codex binary answered --version: ' + candidates.join(', '));
      binaryCache = { selected: all[0], all, at: Date.now() };
      return binaryCache;
    })().finally(() => { probing = null; });
  }
  return probing;
}

export async function loginStatus(binary, signal) {
  try {
    const { stdout, stderr } = await execFileAsync(binary.path, ['login', 'status'], {
      timeout: 5000, maxBuffer: 16 * 1024, windowsHide: true, env: childEnv(), signal,
    });
    return { loggedIn: true, loginStatus: clipText((stdout || stderr || '').trim(), MAX_ERROR_BYTES) };
  } catch (e) {
    signal?.throwIfAborted();
    return { loggedIn: false, loginStatus: clipText(String(e.stderr || e.stdout || e.message).trim(), MAX_ERROR_BYTES) };
  }
}

function quotedWindowsLength(arg) {
  if (arg && !/[ \t"]/.test(arg)) return arg.length;
  let length = 2;
  let backslashes = 0;
  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i];
    length++;
    if (ch === '\\') {
      backslashes++;
    } else {
      if (ch === '"') length += backslashes + 1;
      backslashes = 0;
    }
  }
  return length + backslashes;
}

export function windowsCommandLength(binary, args) {
  return 1 + quotedWindowsLength(binary) + args.reduce((n, arg) => n + 1 + quotedWindowsLength(arg), 0);
}

export function buildCodexArgs(opts, outputFile) {
  const args = ['exec', '-C', opts.cwd, '-s', normalizeSandbox(opts.sandbox)];
  if (opts.mode === 'reply') args.push('resume');
  if (opts.mode === 'review') args.push('review');
  args.push('--json', '-o', outputFile);
  if (opts.mode !== 'review') args.push('--skip-git-repo-check');
  if (opts.mode === 'run') args.push('--color', 'never');
  if (opts.model) args.push('--model=' + opts.model);
  if (opts.effort) {
    if (!EFFORTS.includes(opts.effort)) throw new ArgumentError('Invalid reasoning effort: ' + opts.effort);
    args.push('-c', 'model_reasoning_effort="' + opts.effort + '"');
  }

  if (opts.mode === 'reply') {
    if (opts.all) args.push('--all');
    args.push(normalizeThreadId(opts.threadId), '-');
  } else if (opts.mode === 'review') {
    if (opts.title) args.push('--title=' + opts.title);
    if (opts.commit) args.push('--commit=' + opts.commit);
    else if (opts.base) args.push('--base=' + opts.base);
    else if (opts.uncommitted || !opts.prompt) args.push('--uncommitted');
    else args.push('-');
  } else {
    if (opts.ephemeral) args.push('--ephemeral');
    for (const image of opts.images || []) args.push('-i', path.resolve(opts.cwd, image));
    args.push('-');
  }
  return opts.workerSettings ? ['-c', opts.workerSettings.config, ...args] : args;
}

async function stopProcessTree(child) {
  if (!child.pid) return '';
  if (isWindows) {
    if (child.exitCode !== null || child.signalCode !== null) {
      return 'Codex exited before its remaining Windows descendants could be confirmed stopped.';
    }
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    try {
      await execFileAsync(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
        timeout: STOP_TIMEOUT_MS, maxBuffer: 16 * 1024, windowsHide: true,
      });
      return '';
    } catch (e) {
      // ChildProcess.kill uses the original process handle on Windows.
      // It is still usable when taskkill could not enumerate the tree.
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
      return 'Windows process tree could not be confirmed stopped: ' +
        clipText(String(e.stderr || e.message).trim(), 512);
    }
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
    return '';
  } catch (e) {
    if (e.code === 'ESRCH') return '';
    try { child.kill('SIGKILL'); } catch {}
    return 'Process group could not be confirmed stopped: ' + e.message;
  }
}

async function readReply(file) {
  let handle;
  try {
    handle = await fsp.open(file, 'r');
    const buffer = Buffer.alloc(MAX_REPLY_BYTES + 4);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = new TextDecoder().decode(buffer.subarray(0, bytesRead), {
      stream: bytesRead === buffer.length,
    });
    return clipText(text.trim(), MAX_REPLY_BYTES);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return '';
  } finally {
    await handle?.close();
  }
}

function runChild(binary, args, opts, activity) {
  return new Promise((resolve, reject) => {
    opts.signal?.throwIfAborted();
    const env = childEnv();
    if (opts.workerSettings) {
      for (const key of Object.keys(env)) if (/^ANTIGRAVITY_/i.test(key)) delete env[key];
      Object.assign(env, opts.workerSettings.env);
    }
    const child = spawn(binary.path, args, {
      cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      detached: !isWindows, env,
    });
    const state = { threadId: opts.threadId || '', usage: null, reply: '', errors: [], code: null,
      turnCompleted: false, stopConfirmed: true };
    let rawTail = '';
    let stderr = '';
    let closed = false;
    let settled = false;
    let terminalFailure = false;
    let stopping;
    let starting = Promise.resolve();
    let activityUpdate = Promise.resolve();
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });

    const addError = (error) => {
      if (!error) return;
      state.errors.push(clipText(error, 512));
      if (state.errors.length > 6) state.errors.shift();
    };

    function finish(error) {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', abort);
      rl.close();
      if (error) {
        reject(error);
        return;
      }
      if (state.code !== 0 || terminalFailure || opts.signal?.aborted) {
        const diagnostic = stderr.trim() || (!state.errors.length ? rawTail.trim() : '');
        if (diagnostic) state.errors.unshift(clipText(diagnostic, 768));
      }
      if (opts.signal?.aborted) state.errors.unshift(opts.signal.reason?.message || 'Codex execution cancelled.');
      state.failed = state.code !== 0 || terminalFailure || !!opts.signal?.aborted;
      resolve({ ...state, activityUpdate });
    }

    function stop(reason) {
      if (stopping || settled) return;
      opts.onStop?.(reason);
      stopping = stopProcessTree(child).then((warning) => {
        state.stopConfirmed = !warning;
        addError(warning);
        if (!closed) {
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          // A surviving descendant may still own the original pipes.
          child.unref();
        }
        finish();
      });
    }

    function abort() { stop(opts.signal?.reason || new Error('Codex execution cancelled.')); }

    opts.signal?.addEventListener('abort', abort, { once: true });
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8').on('data', (text) => { stderr = (stderr + text).slice(-4096); });
    rl.on('line', (line) => {
      rawTail = (rawTail + line.slice(-1024) + '\n').slice(-2048);
      if (!line.startsWith('{')) return;
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
        state.threadId = event.thread_id;
        if (activity) activityUpdate = activity.start(event.thread_id).catch((e) => addError(e.message));
      } else if (event.type === 'turn.completed') {
        state.turnCompleted = true;
        if (event.usage) state.usage = event.usage;
      } else if (event.type === 'item.completed') {
        if (event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
          state.reply = clipText(event.item.text, MAX_REPLY_BYTES);
        } else if (event.item?.type === 'error') addError(event.item.message);
      } else if (event.type === 'error' || event.type === 'turn.failed') {
        terminalFailure ||= event.type === 'turn.failed';
        addError(event.message || event.error?.message);
      }
      opts.onEvent?.(event);
    });
    child.on('error', (error) => {
      if (!stopping) finish(error);
      else addError(error.message);
    });
    child.on('close', (code) => {
      closed = true;
      state.code = code;
      void starting.then(() => { if (!stopping) finish(); });
    });
    if (opts.signal?.aborted) abort();
    const sendPrompt = () => child.stdin.end(!opts.signal?.aborted && args.at(-1) === '-' ? opts.prompt : '', 'utf8');
    if (opts.onChild) {
      child.once('spawn', () => {
        starting = Promise.resolve().then(() => opts.onChild(child.pid)).then(() => {
          if (!settled && !stopping) sendPrompt();
        }).catch((error) => {
          terminalFailure = true;
          addError(error.message);
          stop(error);
        });
      });
    } else sendPrompt();
  });
}

export async function executeCodex(binary, opts) {
  const activity = opts.ephemeral ? null : createSessionActivity();
  const knownThread = opts.mode === 'reply' ? normalizeThreadId(opts.threadId) : '';
  const acceptance = opts.acceptance && createAcceptanceTracker(opts.acceptance, opts.cwd);
  let execution;
  const backend = opts.executionPolicy?.values?.backend || 'exec';
  backendCapabilities(backend);
  const execControl = backend === 'exec' && new SteeringController({backend, onReceipt:opts.onControlReceipt});
  let controlReady, execThread;
  const childOpts = {
    ...opts,
    onEvent(event) {
      if (execControl && event.type === 'thread.started' && typeof event.thread_id === 'string') {
        execThread = event.thread_id; execControl.bindThread(execThread); execControl.bindTurn(execThread);
        controlReady ??= Promise.resolve().then(() => opts.onControlReady?.(execControl)).catch(e => opts.onDiagnostic?.('控制接线失败：' + e.message));
      }
      acceptance?.record(event);
      execution?.event(event);
      opts.onEvent?.(event);
    },
  };
  let status = 'aborted';
  let receipt;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'codex-mcp-run-'));
  const file = path.join(dir, 'last-message.txt');
  try {
    const args = buildCodexArgs(opts, file);
    if (isWindows && windowsCommandLength(binary.path, args) > 32_767) {
      throw new ArgumentError('Codex command line exceeds the Windows limit (32767 UTF-16 units). Reduce the number or length of image paths.');
    }
    opts.signal?.throwIfAborted();
    if (knownThread) {
      const owner = await threadOwner(knownThread);
      if (owner && owner !== opts.managedTaskId) {
        throw new ArgumentError('该 Codex 会话归属任务 ' + owner + '，请通过任务恢复入口续跑。');
      }
      await activity?.start(knownThread, true);
    }
    const [baseline, before] = await Promise.all([
      captureGitBaseline(opts.cwd, opts.signal),
      acceptance?.snapshot(),
    ]);
    execution = await openConversationRun(opts);
    if (execution) opts.onConversationExecution?.(execution.id);
    let result;
    if (backend === 'app-server') {
      const env = childEnv();
      if (opts.workerSettings) {
        for (const key of Object.keys(env)) if (/^ANTIGRAVITY_/i.test(key)) delete env[key];
        Object.assign(env, opts.workerSettings.env);
      }
      result = await runAppServerChild(binary, {...childOpts, sandbox:normalizeSandbox(opts.sandbox)}, activity, {env,stopProcessTree});
    } else {
      result = await runChild(binary, args, childOpts, activity);
      if (execThread) execControl.finish(execThread,execControl.binding().turnId,
        result.turnCompleted && !result.failed && result.stopConfirmed ? 'completed' : 'unknown');
    }
    const [gitChanges, acceptanceResult] = await Promise.all([
      summarizeGitChanges(baseline, dir),
      acceptance?.finish(before),
      result.activityUpdate,
    ]);
    let reply = result.reply;
    try { reply = (await readReply(file)) || reply; } catch (e) { result.errors.push(e.message); }
    status = result.failed ? 'aborted' : 'completed';
    const response = { ...result, reply, gitChanges, acceptance: acceptanceResult,
      ...(execution && { executionId: execution.id, originConversationId: opts.originConversationId,
        runId: opts.runId || execution.id }) };
    if (execution) receipt = formatReceipt(response, binary);
    return response;
  } catch (error) {
    if (execution) receipt = clipText(error.message, MAX_ERROR_BYTES);
    throw error;
  } finally {
    if (execControl && controlReady) {
      await controlReady; execControl.disconnected();
      try { await opts.onControlClosed?.(execControl); } catch(e) { opts.onDiagnostic?.('保存控制交接失败：'+e.message); }
    }
    try {
      await execution?.finish(status, receipt);
    } catch (e) {
      opts.onDiagnostic?.('无法保存 Codex Live 执行回执：' + e.message);
    }
    try {
      await activity?.finish(status);
    } catch (e) {
      opts.onDiagnostic?.('Could not update Codex Live status: ' + e.message);
    }
    try {
      await fsp.rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
    } catch (e) {
      opts.onDiagnostic?.('Could not clean Codex temporary directory: ' + e.message);
    }
  }
}

function formatGitChanges(gitChanges) {
  if (!gitChanges) return '';
  if (gitChanges.unavailable) return 'Git 改动摘要暂不可用';
  const { files, skipped } = gitChanges;
  if (!files.length && !skipped) return 'Git 本轮无净文件改动';
  const counted = files.filter((file) => Number.isInteger(file.added) && Number.isInteger(file.deleted));
  const added = counted.reduce((sum, file) => sum + file.added, 0);
  const deleted = counted.reduce((sum, file) => sum + file.deleted, 0);
  const lines = [
    'Git 本轮改动（相对派单前）',
    files.length + ' 个文件' + (counted.length ? '，新增 ' + added + ' 行、删除 ' + deleted + ' 行' : ''),
  ];
  if (files.length !== counted.length) lines.push((files.length - counted.length) + ' 个文件无行数统计');
  if (skipped) lines.push(skipped + ' 个候选路径未核对，摘要不完整');
  let listed = 0;
  let bytes = Buffer.byteLength(lines.join('\n'));
  for (const file of files) {
    const name = clipText(JSON.stringify(file.name), 250);
    const stat = Number.isInteger(file.added) ? '  +' + file.added + ' / -' + file.deleted : '  （行数不可用）';
    const line = '- ' + file.kind + ' ' + name + stat;
    bytes += Buffer.byteLength(line) + 1;
    if (listed === 16 || bytes > 2300) break;
    lines.push(line);
    listed++;
  }
  if (listed < files.length) lines.push('另有 ' + (files.length - listed) + ' 个文件');
  return lines.join('\n');
}

function formatAcceptance(acceptance, failed) {
  if (!acceptance) return '';
  const artifactLabels = {
    created: '已生成', updated: '已更新', unchanged: '已有文件，未观察到变化',
    missing: '文件缺失', other: '路径指向目录或特殊文件', unavailable: '文件状态无法核实',
  };
  const lines = [];
  let hasFailure = false;
  let needsEvidence = failed;

  for (const { name, status, exitCode } of acceptance.commands) {
    let detail;
    if (status === 'declined') {
      needsEvidence = true;
      detail = '执行被拒绝';
    } else if (status === 'failed' || (status === 'completed' && exitCode !== undefined && exitCode !== 0)) {
      hasFailure = true;
      detail = exitCode === undefined ? '执行失败，缺少退出码' : '执行失败，退出码 ' + exitCode;
    } else if (status === 'completed' && exitCode === 0) {
      detail = '退出码 0';
    } else {
      needsEvidence = true;
      detail = status === 'unobserved' ? '未观察到执行' : '未观察到退出码';
    }
    lines.push('- 命令 ' + clipText(JSON.stringify(name), 200) + ' · ' + detail);
  }
  for (const { name, status } of acceptance.artifacts) {
    hasFailure ||= status === 'missing';
    needsEvidence ||= !['created', 'updated', 'missing'].includes(status);
    lines.push('- 产物 ' + clipText(JSON.stringify(name), 200) + ' · ' + artifactLabels[status]);
  }
  const summary = hasFailure ? '未通过' : needsEvidence ? '待核实' : '通过';
  if (failed) lines.push('- 本轮 Codex 执行未正常结束');
  return ['验收' + summary, ...lines].join('\n');
}

export function formatReceipt(result, binary) {
  const meta = [];
  if (result.threadId) meta.push('thread_id: ' + result.threadId);
  if (result.executionId) meta.push('execution_id: ' + result.executionId, 'run_id: ' + result.runId,
    'origin_conversation_id: ' + result.originConversationId);
  if (binary?.versionText) meta.push('codex: ' + clipText(binary.versionText, 128));
  if (result.failed) meta.push('exit_code: ' + (result.code ?? 1));
  if (result.usage) {
    const usage = Object.entries({ in: result.usage.input_tokens, cached: result.usage.cached_input_tokens,
      out: result.usage.output_tokens }).filter(([, n]) => Number.isFinite(n));
    if (usage.length) meta.push('tokens: ' + usage.map(([key, n]) => key + '=' + n).join(', '));
  }
  const diagnostics = clipText((result.errors || []).join('\n'), MAX_ERROR_BYTES);
  const reply = clipText(result.reply, MAX_REPLY_BYTES);
  if (diagnostics) meta.push((result.failed ? 'errors:\n' : 'notes:\n') + diagnostics);
  const gitSummary = formatGitChanges(result.gitChanges);
  if (gitSummary) meta.push(gitSummary);
  const acceptance = formatAcceptance(result.acceptance, result.failed);
  if (acceptance) meta.push(acceptance);
  if (reply) meta.push((result.failed ? 'Last available message:\n' : '') + reply);
  return meta.join('\n\n') || '(No output returned by Codex)';
}
