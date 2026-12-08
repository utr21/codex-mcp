#!/usr/bin/env node
/**
 * Streaming runner for OpenAI Codex CLI (run / reply / review).
 * Prints compact, timestamped Chinese step lines to stdout in real time so
 * Antigravity Background Tasks show live progress without hitting the 3-minute
 * MCP tool timeout or waking AGY for polling.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function nowStr() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function logStep(icon, text) {
  process.stdout.write(`[${nowStr()}] ${icon} ${text}\n`);
}

function compact(text, max = 160) {
  const one = String(text || '').replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 1) + '…' : one;
}

function buildChildEnv() {
  const env = { ...process.env, NO_COLOR: '1' };
  if (env.TERM === 'dumb') delete env.TERM;
  return env;
}

function parseSemver(raw) {
  const m = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(raw || ''));
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [],
  };
}

function compareSemver(a, b) {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre.length === 0 && b.pre.length > 0) return 1;
  if (a.pre.length > 0 && b.pre.length === 0) return -1;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= a.pre.length) return -1;
    if (i >= b.pre.length) return 1;
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    if (typeof x === 'number') return -1;
    if (typeof y === 'number') return 1;
    return String(x).localeCompare(String(y));
  }
  return 0;
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function collectCandidates() {
  const seen = new Set();
  const list = [];
  const push = (p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key) || !isFile(resolved)) return;
    seen.add(key);
    list.push(resolved);
  };
  if (process.env.CODEX_CLI_PATH) {
    push(process.env.CODEX_CLI_PATH);
    if (list.length) return list;
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const root = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
    if (fs.existsSync(root)) {
      push(path.join(root, 'codex.exe'));
      try {
        for (const e of fs.readdirSync(root, { withFileTypes: true })) {
          if (e.isDirectory()) push(path.join(root, e.name, 'codex.exe'));
        }
      } catch {}
    }
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    push(path.join(appData, 'npm', 'codex.cmd'));
    push(path.join(appData, 'npm', 'codex.exe'));
  } else {
    push(path.join(os.homedir(), '.local', 'bin', 'codex'));
    push('/usr/local/bin/codex');
    push('/opt/homebrew/bin/codex');
  }
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex'];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const n of names) push(path.join(dir, n));
  }
  return list;
}

async function resolveLatestCodex() {
  const candidates = collectCandidates();
  if (!candidates.length) throw new Error('未找到本机 codex 可执行文件');
  const probed = (await Promise.all(candidates.map(async (p) => {
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(p).mtimeMs; } catch {}
    try {
      const { stdout, stderr } = await execFileAsync(p, ['--version'], {
        timeout: 3000, maxBuffer: 16 * 1024, windowsHide: true, env: buildChildEnv(),
      });
      const versionText = (stdout || stderr || '').trim().split(/\r?\n/)[0] || '';
      return { path: p, versionText, parsed: parseSemver(versionText), mtimeMs };
    } catch { return null; }
  }))).filter(Boolean);
  if (!probed.length) throw new Error('找到候选 codex，但 --version 探测均失败');
  probed.sort((a, b) => {
    const cmp = compareSemver(a.parsed, b.parsed);
    return cmp !== 0 ? -cmp : b.mtimeMs - a.mtimeMs;
  });
  return probed[0];
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'run',
    cwd: process.cwd(),
    sandbox: 'danger-full-access',
    model: 'gpt-6.2-sol',
    effort: 'max',
    threadId: '',
    prompt: '',
    promptFile: '',
    timeoutSec: 1800,
    uncommitted: false,
    base: '',
    commit: '',
    ephemeral: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${a} 缺少值`);
      return argv[++i];
    };
    if (a === '--mode') opts.mode = next();
    else if (a === '--cwd' || a === '-C') opts.cwd = next();
    else if (a === '--sandbox' || a === '-s') opts.sandbox = next();
    else if (a === '--model' || a === '-m') opts.model = next();
    else if (a === '--effort' || a === '-e') opts.effort = next();
    else if (a === '--thread-id' || a === '--thread') opts.threadId = next();
    else if (a === '--prompt' || a === '-p') opts.prompt = next();
    else if (a === '--prompt-file' || a === '-f') opts.promptFile = next();
    else if (a === '--timeout') opts.timeoutSec = Number(next()) || 1800;
    else if (a === '--base') opts.base = next();
    else if (a === '--commit') opts.commit = next();
    else if (a === '--uncommitted') opts.uncommitted = true;
    else if (a === '--ephemeral') opts.ephemeral = true;
  }
  return opts;
}

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '').trim();
}

function readPrompt(opts) {
  if (opts.promptFile) return stripBom(fs.readFileSync(opts.promptFile, 'utf8'));
  if (opts.prompt) return stripBom(opts.prompt);
  if (!process.stdin.isTTY) {
    try { return stripBom(fs.readFileSync(0, 'utf8')); } catch {}
  }
  return '';
}

function terminateProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      return;
    } catch {}
  }
  try { child.kill('SIGTERM'); } catch {}
  setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000).unref?.();
}

function formatCmd(cmd) {
  if (Array.isArray(cmd)) {
    const idx = cmd.findIndex((c) => /^-c$|-command$/i.test(String(c)));
    if (idx >= 0 && cmd[idx + 1]) return String(cmd[idx + 1]);
    return cmd.join(' ');
  }
  return String(cmd || '');
}

function formatChanges(changes, cwd) {
  const list = [];
  if (Array.isArray(changes)) {
    for (const c of changes) {
      const p = c.path ? path.relative(cwd, c.path) || c.path : '';
      list.push(`${c.kind || c.type || 'update'}:${p}`);
    }
  } else if (changes && typeof changes === 'object') {
    for (const [fp, info] of Object.entries(changes)) {
      const p = path.relative(cwd, fp) || fp;
      list.push(`${info?.type || 'update'}:${p}`);
    }
  }
  return list.join(', ');
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const prompt = readPrompt(opts);
  if (opts.mode !== 'review' && !prompt) {
    console.error('[codex-runner] 缺少提示词：请传 --prompt / --prompt-file 或通过 stdin 输入');
    process.exit(2);
  }
  if (opts.mode === 'reply' && !opts.threadId) {
    console.error('[codex-runner] reply 模式必须传入 --thread-id');
    process.exit(2);
  }

  const cwd = path.resolve(opts.cwd);
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    console.error(`[codex-runner] 工作目录不存在: ${cwd}`);
    process.exit(2);
  }

  const binary = await resolveLatestCodex();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-runner-'));
  const outFile = path.join(tmpDir, 'last-message.txt');

  const args = ['exec'];
  if (opts.mode === 'reply') {
    args.push('resume', '--json', '--skip-git-repo-check', '-o', outFile);
    if (opts.sandbox) args.push('-c', `sandbox_mode="${opts.sandbox.replace(/"/g, '')}"`);
    if (opts.model) args.push('-m', opts.model);
    if (opts.effort) args.push('-c', `model_reasoning_effort="${opts.effort.replace(/"/g, '')}"`);
    args.push(opts.threadId, '-');
  } else if (opts.mode === 'review') {
    args.push('review', '--json', '-o', outFile);
    if (opts.model) args.push('-m', opts.model);
    if (opts.effort) args.push('-c', `model_reasoning_effort="${opts.effort.replace(/"/g, '')}"`);
    if (opts.commit) args.push('--commit', opts.commit);
    else if (opts.base) args.push('--base', opts.base);
    else if (opts.uncommitted || !prompt) args.push('--uncommitted');
    else args.push('-');
  } else {
    args.push('--json', '--color', 'never', '--skip-git-repo-check', '-C', cwd, '-s', opts.sandbox, '-o', outFile);
    if (opts.model) args.push('-m', opts.model);
    if (opts.effort) args.push('-c', `model_reasoning_effort="${opts.effort.replace(/"/g, '')}"`);
    if (opts.ephemeral) args.push('--ephemeral');
    args.push('-');
  }

  logStep('🚀', `启动 Codex (${binary.versionText}) | 模式=${opts.mode} | 模型=${opts.model} | 档位=${opts.effort} | 沙箱=${opts.sandbox}`);
  logStep('📁', `工作目录: ${cwd}`);

  const startedAt = Date.now();
  let threadId = opts.threadId || '';
  let usage = null;
  let lastAgentMsg = '';
  let stepNo = 0;
  let reasoningTicks = 0;
  const errors = [];

  try {
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(binary.path, args, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: buildChildEnv(),
      });

      const timer = setTimeout(() => {
        logStep('⏰', `执行超时 (${opts.timeoutSec}s)，正在终止 Codex 进程树...`);
        terminateProcessTree(child);
      }, Math.max(30, opts.timeoutSec) * 1000);
      timer.unref?.();

      const onSignal = () => {
        terminateProcessTree(child);
      };
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
      child.stdin.on('error', () => {});

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed[0] !== '{') return;
        let evt;
        try { evt = JSON.parse(trimmed); } catch { return; }

        if (evt.type === 'thread.started' && evt.thread_id) {
          threadId = evt.thread_id;
          logStep('🧵', `会话已建立 thread_id=${threadId}`);
        } else if (evt.type === 'item.started' && evt.item) {
          const it = evt.item;
          if (it.type === 'command_execution') {
            stepNo++;
            logStep('💻', `步骤 #${stepNo} 执行命令: ${compact(formatCmd(it.command), 140)}`);
          } else if (it.type === 'mcp_tool_call') {
            stepNo++;
            logStep('🔧', `步骤 #${stepNo} 调用工具: ${[it.server, it.tool].filter(Boolean).join('.')}`);
          } else if (it.type === 'web_search') {
            stepNo++;
            logStep('🔎', `步骤 #${stepNo} 网页搜索: ${compact(it.query, 130)}`);
          }
        } else if (evt.type === 'item.completed' && evt.item) {
          const it = evt.item;
          if (it.type === 'reasoning') {
            reasoningTicks++;
            if (it.text) {
              logStep('💭', `思考 #${reasoningTicks}: ${compact(it.text, 150)}`);
            } else if (reasoningTicks === 1 || reasoningTicks % 5 === 0) {
              logStep('💭', `深度思考进行中（累计 ${reasoningTicks} 步）...`);
            }
          } else if (it.type === 'agent_message' && it.text) {
            lastAgentMsg = it.text;
            stepNo++;
            logStep('💬', `步骤 #${stepNo} 阶段播报: ${compact(it.text, 200)}`);
          } else if (it.type === 'command_execution') {
            const code = it.exit_code ?? it.exitCode;
            if (code !== undefined && code !== null && code !== 0) {
              logStep('⚠️', `命令退出码=${code}: ${compact(formatCmd(it.command), 110)}`);
            }
          } else if (it.type === 'file_change') {
            stepNo++;
            logStep('📝', `步骤 #${stepNo} 文件变更: ${compact(formatChanges(it.changes, cwd), 160)}`);
          } else if (it.type === 'todo_list' && Array.isArray(it.items)) {
            const done = it.items.filter((t) => t.completed).length;
            logStep('📋', `任务清单进度: ${done}/${it.items.length}`);
          } else if (it.type === 'error' && it.message) {
            errors.push(String(it.message));
            logStep('❌', `错误: ${compact(it.message, 180)}`);
          }
        } else if (evt.type === 'turn.completed' && evt.usage) {
          usage = evt.usage;
        } else if (evt.type === 'error' && evt.message) {
          errors.push(String(evt.message));
          logStep('❌', `错误: ${compact(evt.message, 180)}`);
        } else if (evt.type === 'turn.failed' && evt.error?.message) {
          errors.push(String(evt.error.message));
          logStep('❌', `轮次失败: ${compact(evt.error.message, 180)}`);
        }
      });

      let errTail = '';
      child.stderr.on('data', (d) => {
        const s = d.toString('utf8');
        errTail = (errTail + s).slice(-4000);
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
        reject(err);
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
        if (code !== 0 && errTail.trim()) {
          errors.push(errTail.trim());
        }
        resolve(code ?? 1);
      });

      if (prompt && args[args.length - 1] === '-') {
        child.stdin.write(prompt, 'utf8');
      }
      child.stdin.end();
    });

    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    let finalReply = '';
    if (fs.existsSync(outFile)) finalReply = fs.readFileSync(outFile, 'utf8').trim();
    if (!finalReply) finalReply = lastAgentMsg;

    const uParts = [];
    if (usage) {
      if (Number.isFinite(usage.input_tokens)) uParts.push(`in=${usage.input_tokens}`);
      if (Number.isFinite(usage.cached_input_tokens)) uParts.push(`cached=${usage.cached_input_tokens}`);
      if (Number.isFinite(usage.output_tokens)) uParts.push(`out=${usage.output_tokens}`);
    }
    logStep(exitCode === 0 ? '✅' : '❌', `结束 (exit=${exitCode}, 用时=${elapsedSec}s${uParts.length ? ', tokens: ' + uParts.join(' ') : ''})`);
    process.stdout.write('\n=== CODEX FINAL RESULT ===\n');
    if (threadId) process.stdout.write(`thread_id: ${threadId}\n`);
    if (uParts.length) process.stdout.write(`tokens: ${uParts.join(', ')}\n`);
    process.stdout.write('\n' + (finalReply || errors.join('\n') || '(无输出)') + '\n');
    process.exitCode = exitCode;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[codex-runner] ' + (err?.message || err));
  process.exitCode = 1;
});
