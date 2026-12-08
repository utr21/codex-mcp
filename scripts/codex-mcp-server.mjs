#!/usr/bin/env node
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SERVER_INFO = {
  name: 'codex-mcp',
  version: '1.0.0',
};

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
  '2025-11-25',
]);

const BINARY_CACHE_TTL_MS = 60_000;
let cachedBinary = null;

function logErr(msg) {
  process.stderr.write(`[codex-mcp] ${msg}\n`);
}

function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendMessage({ jsonrpc: '2.0', id, error: err });
}

function buildChildEnv() {
  const env = { ...process.env, NO_COLOR: '1' };
  if (env.TERM === 'dumb') delete env.TERM;
  return env;
}

function parseCodexVersion(raw) {
  const text = String(raw || '').trim();
  const m = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(text);
  if (!m) return null;
  const pre = m[4]
    ? m[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    raw: text,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre,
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

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function collectCandidateBinaries() {
  const seen = new Set();
  const list = [];
  const push = (p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    if (isFile(resolved)) {
      seen.add(key);
      list.push(resolved);
    }
  };

  if (process.env.CODEX_CLI_PATH) {
    push(process.env.CODEX_CLI_PATH);
    if (list.length > 0) return list;
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const codexBinRoot = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
    if (fs.existsSync(codexBinRoot)) {
      push(path.join(codexBinRoot, 'codex.exe'));
      try {
        for (const entry of fs.readdirSync(codexBinRoot, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            push(path.join(codexBinRoot, entry.name, 'codex.exe'));
          }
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

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex'];
  for (const dir of pathDirs) {
    for (const name of names) {
      push(path.join(dir, name));
    }
  }

  return list;
}

async function probeBinary(binaryPath) {
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(binaryPath).mtimeMs;
  } catch {}
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ['--version'], {
      timeout: 3000,
      maxBuffer: 16 * 1024,
      windowsHide: true,
      env: buildChildEnv(),
    });
    const versionText = (stdout || stderr || '').trim().split(/\r?\n/)[0] || '';
    return {
      path: binaryPath,
      versionText,
      parsed: parseCodexVersion(versionText),
      mtimeMs,
    };
  } catch {
    return null;
  }
}

async function resolveCodexBinary(forceRefresh = false) {
  if (!forceRefresh && cachedBinary && Date.now() - cachedBinary.ts < BINARY_CACHE_TTL_MS && isFile(cachedBinary.info.path)) {
    return cachedBinary.info;
  }

  const candidates = collectCandidateBinaries();
  if (candidates.length === 0) {
    throw new Error('Codex CLI binary not found. Install Codex or set CODEX_CLI_PATH.');
  }

  const probed = (await Promise.all(candidates.map(probeBinary))).filter(Boolean);
  if (probed.length === 0) {
    throw new Error(`Found candidate Codex binaries (${candidates.join(', ')}), but none responded to --version.`);
  }

  probed.sort((a, b) => {
    const cmp = compareSemver(a.parsed, b.parsed);
    if (cmp !== 0) return -cmp;
    return b.mtimeMs - a.mtimeMs;
  });

  const selected = probed[0];
  cachedBinary = { info: selected, ts: Date.now(), all: probed };
  return selected;
}

function parseJsonlEvents(stdout) {
  let threadId = null;
  let usage = null;
  const messages = [];
  const errors = [];

  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    let evt;
    try {
      evt = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (evt.type === 'thread.started' && evt.thread_id) {
      threadId = evt.thread_id;
    } else if (evt.type === 'turn.completed' && evt.usage) {
      usage = evt.usage;
    } else if (evt.type === 'item.completed' && evt.item) {
      if (evt.item.type === 'agent_message' && typeof evt.item.text === 'string') {
        messages.push(evt.item.text);
      } else if (evt.item.type === 'error' && evt.item.message) {
        errors.push(String(evt.item.message));
      }
    } else if (evt.type === 'error' && evt.message) {
      errors.push(String(evt.message));
    } else if (evt.type === 'turn.failed' && evt.error?.message) {
      errors.push(String(evt.error.message));
    }
  }

  return { threadId, usage, lastAgentMessage: messages.length ? messages[messages.length - 1] : '', errors };
}

const activeChildren = new Set();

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

function runCodexProcess({ binaryPath, args, cwd, stdinText, timeoutSec }) {
  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildChildEnv(),
    });
    activeChildren.add(child);
    child.stdin.on('error', () => {});

    let threadId = null;
    let usage = null;
    let lastAgentMessage = '';
    const errors = [];
    let rawTail = '';
    let stderr = '';
    let timedOut = false;

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      rawTail = (rawTail + trimmed + '\n').slice(-16 * 1024);
      if (trimmed[0] !== '{') return;
      let evt;
      try { evt = JSON.parse(trimmed); } catch { return; }
      if (evt.type === 'thread.started' && evt.thread_id) {
        threadId = evt.thread_id;
      } else if (evt.type === 'turn.completed' && evt.usage) {
        usage = evt.usage;
      } else if (evt.type === 'item.completed' && evt.item) {
        if (evt.item.type === 'agent_message' && typeof evt.item.text === 'string') {
          lastAgentMessage = evt.item.text;
        } else if (evt.item.type === 'error' && evt.item.message) {
          errors.push(String(evt.item.message));
        }
      } else if (evt.type === 'error' && evt.message) {
        errors.push(String(evt.message));
      } else if (evt.type === 'turn.failed' && evt.error?.message) {
        errors.push(String(evt.error.message));
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-64 * 1024);
    });

    const timeoutMs = Math.max(10, Math.min(1800, Number(timeoutSec) || 300)) * 1000;
    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child);
    }, timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      activeChildren.delete(child);
      rl.close();
    };

    child.on('error', (err) => {
      cleanup();
      reject(err);
    });

    child.on('close', (code, signal) => {
      cleanup();
      resolve({
        code,
        signal,
        stderr,
        timedOut,
        rawTail,
        parsed: { threadId, usage, lastAgentMessage, errors },
      });
    });

    if (typeof stdinText === 'string' && stdinText.length > 0) {
      child.stdin.write(stdinText.replace(/^\uFEFF/, ''), 'utf8');
    }
    child.stdin.end();
  });
}

function validateCwd(cwd) {
  if (!cwd) return process.cwd();
  const resolved = path.resolve(String(cwd));
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Working directory does not exist or is not a directory: ${resolved}`);
  }
  return resolved;
}

function formatToolOutput({ reply, threadId, binary, exitCode, usage, warnings }) {
  const parts = [];
  if (reply) parts.push(reply.trim());
  const meta = [];
  if (threadId) meta.push(`thread_id: ${threadId}`);
  if (binary?.versionText) meta.push(`codex: ${binary.versionText}`);
  if (usage) {
    const u = [];
    if (Number.isFinite(usage.input_tokens)) u.push(`in=${usage.input_tokens}`);
    if (Number.isFinite(usage.cached_input_tokens)) u.push(`cached=${usage.cached_input_tokens}`);
    if (Number.isFinite(usage.output_tokens)) u.push(`out=${usage.output_tokens}`);
    if (u.length) meta.push(`tokens(${u.join(', ')})`);
  }
  if (warnings && warnings.length) meta.push(`notes: ${warnings.join('; ')}`);
  if (exitCode !== 0 && exitCode !== null) meta.push(`exit_code: ${exitCode}`);
  if (meta.length) {
    parts.push('---\n' + meta.join(' | '));
  }
  return parts.join('\n\n') || '(No output returned by Codex)';
}

async function handleCodexStatus() {
  const binary = await resolveCodexBinary(true);
  let loginStatus = '';
  let loggedIn = false;
  try {
    const { stdout, stderr } = await execFileAsync(binary.path, ['login', 'status'], {
      timeout: 5000,
      maxBuffer: 16 * 1024,
      windowsHide: true,
      env: buildChildEnv(),
    });
    loginStatus = (stdout || stderr || '').trim();
    loggedIn = true;
  } catch (err) {
    loginStatus = String(err.stderr || err.stdout || err.message || '').trim();
    loggedIn = false;
  }

  const payload = {
    selectedBinary: binary.path,
    version: binary.versionText,
    loggedIn,
    loginStatus,
    discoveredBinaries: (cachedBinary?.all || [binary]).map((b) => ({
      path: b.path,
      version: b.versionText,
    })),
  };

  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

async function handleCodexRun(params) {
  const prompt = typeof params?.prompt === 'string' ? params.prompt.trim() : '';
  if (!prompt) {
    return { isError: true, content: [{ type: 'text', text: 'Missing required parameter: prompt' }] };
  }

  const binary = await resolveCodexBinary(false);
  const cwd = validateCwd(params.cwd);
  const sandbox = ['read-only', 'workspace-write', 'danger-full-access'].includes(params.sandbox)
    ? params.sandbox
    : 'danger-full-access';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-'));
  const outFile = path.join(tmpDir, 'last-message.txt');

  const args = ['exec', '--json', '--color', 'never', '--skip-git-repo-check', '-C', cwd, '-s', sandbox, '-o', outFile];
  if (params.model) args.push('-m', String(params.model));
  if (params.reasoning_effort) args.push('-c', `model_reasoning_effort="${String(params.reasoning_effort).replace(/"/g, '')}"`);
  if (params.ephemeral === true) args.push('--ephemeral');
  if (Array.isArray(params.images)) {
    for (const img of params.images) {
      if (typeof img === 'string' && img.trim()) args.push('-i', img.trim());
    }
  }
  args.push('-');

  try {
    const res = await runCodexProcess({
      binaryPath: binary.path,
      args,
      cwd,
      stdinText: prompt,
      timeoutSec: params.timeout_sec,
    });
    const parsed = res.parsed;
    let reply = '';
    if (fs.existsSync(outFile)) {
      reply = fs.readFileSync(outFile, 'utf8').trim();
    }
    if (!reply) reply = parsed.lastAgentMessage;

    if (res.timedOut) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Codex timed out after ${params.timeout_sec || 300}s.\n${reply || res.stderr.trim()}`.trim() }],
      };
    }

    if (res.code !== 0 && !reply) {
      const errText = parsed.errors.join('\n') || res.stderr.trim() || res.rawTail.trim() || `Codex exited with code ${res.code}`;
      return { isError: true, content: [{ type: 'text', text: errText }] };
    }

    return {
      isError: res.code !== 0,
      content: [{
        type: 'text',
        text: formatToolOutput({
          reply,
          threadId: parsed.threadId,
          binary,
          exitCode: res.code,
          usage: parsed.usage,
          warnings: parsed.errors,
        }),
      }],
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function handleCodexReply(params) {
  const prompt = typeof params?.prompt === 'string' ? params.prompt.trim() : '';
  const threadId = typeof params?.thread_id === 'string' ? params.thread_id.trim() : '';
  if (!prompt) {
    return { isError: true, content: [{ type: 'text', text: 'Missing required parameter: prompt' }] };
  }
  if (!threadId) {
    return { isError: true, content: [{ type: 'text', text: 'Missing required parameter: thread_id' }] };
  }

  const binary = await resolveCodexBinary(false);
  const cwd = validateCwd(params.cwd);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-'));
  const outFile = path.join(tmpDir, 'last-message.txt');

  const sandbox = ['read-only', 'workspace-write', 'danger-full-access'].includes(params.sandbox)
    ? params.sandbox
    : 'danger-full-access';

  const args = ['exec', 'resume', '--json', '--skip-git-repo-check', '-c', `sandbox_mode="${sandbox}"`, '-o', outFile];
  if (params.model) args.push('-m', String(params.model));
  if (params.reasoning_effort) args.push('-c', `model_reasoning_effort="${String(params.reasoning_effort).replace(/"/g, '')}"`);
  if (params.all === true) args.push('--all');
  args.push(threadId, '-');

  try {
    const res = await runCodexProcess({
      binaryPath: binary.path,
      args,
      cwd,
      stdinText: prompt,
      timeoutSec: params.timeout_sec,
    });
    const parsed = res.parsed;
    let reply = '';
    if (fs.existsSync(outFile)) {
      reply = fs.readFileSync(outFile, 'utf8').trim();
    }
    if (!reply) reply = parsed.lastAgentMessage;

    if (res.timedOut) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Codex resume timed out after ${params.timeout_sec || 300}s.\n${reply || res.stderr.trim()}`.trim() }],
      };
    }

    if (res.code !== 0 && !reply) {
      const errText = parsed.errors.join('\n') || res.stderr.trim() || res.rawTail.trim() || `Codex exited with code ${res.code}`;
      return { isError: true, content: [{ type: 'text', text: errText }] };
    }

    return {
      isError: res.code !== 0,
      content: [{
        type: 'text',
        text: formatToolOutput({
          reply,
          threadId: parsed.threadId || threadId,
          binary,
          exitCode: res.code,
          usage: parsed.usage,
          warnings: parsed.errors,
        }),
      }],
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function handleCodexReview(params) {
  const binary = await resolveCodexBinary(false);
  const cwd = validateCwd(params?.cwd);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-'));
  const outFile = path.join(tmpDir, 'review.txt');

  const args = ['exec', 'review', '--json', '-o', outFile];
  if (params?.model) args.push('-m', String(params.model));
  if (params?.reasoning_effort) args.push('-c', `model_reasoning_effort="${String(params.reasoning_effort).replace(/"/g, '')}"`);
  if (params?.title) args.push('--title', String(params.title));

  const hasTargetFlag = Boolean(params?.uncommitted || params?.base || params?.commit);
  if (params?.commit) {
    args.push('--commit', String(params.commit));
  } else if (params?.base) {
    args.push('--base', String(params.base));
  } else if (params?.uncommitted || !params?.prompt) {
    args.push('--uncommitted');
  }

  const prompt = typeof params?.prompt === 'string' ? params.prompt.trim() : '';
  let stdinText = '';
  if (prompt && !hasTargetFlag) {
    args.push('-');
    stdinText = prompt;
  }

  try {
    const res = await runCodexProcess({
      binaryPath: binary.path,
      args,
      cwd,
      stdinText,
      timeoutSec: params?.timeout_sec,
    });
    const parsed = res.parsed;
    let reply = '';
    if (fs.existsSync(outFile)) {
      reply = fs.readFileSync(outFile, 'utf8').trim();
    }
    if (!reply) reply = parsed.lastAgentMessage;

    if (res.timedOut) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Codex review timed out after ${params?.timeout_sec || 300}s.\n${reply || res.stderr.trim()}`.trim() }],
      };
    }

    if (res.code !== 0 && !reply) {
      const errText = parsed.errors.join('\n') || res.stderr.trim() || res.rawTail.trim() || `Codex review exited with code ${res.code}`;
      return { isError: true, content: [{ type: 'text', text: errText }] };
    }

    return {
      isError: res.code !== 0,
      content: [{
        type: 'text',
        text: formatToolOutput({
          reply,
          threadId: parsed.threadId,
          binary,
          exitCode: res.code,
          usage: parsed.usage,
          warnings: parsed.errors,
        }),
      }],
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const TOOLS = [
  {
    name: 'codex_status',
    description: 'Check the resolved local OpenAI Codex CLI binary path, version, and authentication status without consuming model quota.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'codex_run',
    description: 'Run a non-interactive OpenAI Codex session (codex exec) to ask for analysis, second opinions, debugging, or coding tasks. Returns the response and thread_id for follow-up via codex_reply.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'The task or question to send to Codex.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute working directory for Codex. Defaults to current directory.',
        },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Sandbox policy for Codex shell commands. Defaults to danger-full-access (matching Codex desktop full access).',
        },
        model: {
          type: 'string',
          description: 'Optional model override (defaults to user config.toml).',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          description: 'Optional reasoning effort override.',
        },
        ephemeral: {
          type: 'boolean',
          description: 'If true, do not persist session files to disk (disables later codex_reply).',
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional local image file paths to attach to the prompt.',
        },
        timeout_sec: {
          type: 'integer',
          description: 'Execution timeout in seconds (10-1200, default 300).',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_reply',
    description: 'Continue an existing Codex conversation by thread_id returned from codex_run (codex exec resume).',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: {
          type: 'string',
          description: 'Session/thread UUID returned by a previous codex_run or codex_reply call.',
        },
        prompt: {
          type: 'string',
          description: 'Follow-up message to send to the Codex session.',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory.',
        },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Sandbox policy for resumed session commands. Defaults to danger-full-access.',
        },
        model: {
          type: 'string',
          description: 'Optional model override.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          description: 'Optional reasoning effort override.',
        },
        all: {
          type: 'boolean',
          description: 'Disable cwd filtering when looking up the session id.',
        },
        timeout_sec: {
          type: 'integer',
          description: 'Execution timeout in seconds (10-1200, default 300).',
        },
      },
      required: ['thread_id', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_review',
    description: 'Run a non-interactive Codex code review (codex exec review) against a Git repository. Defaults to reviewing uncommitted changes.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Absolute path to the Git repository to review.',
        },
        uncommitted: {
          type: 'boolean',
          description: 'Review staged, unstaged, and untracked changes (default when base/commit/prompt are omitted).',
        },
        base: {
          type: 'string',
          description: 'Review changes against the specified base branch (e.g., main).',
        },
        commit: {
          type: 'string',
          description: 'Review changes introduced by a specific commit SHA.',
        },
        title: {
          type: 'string',
          description: 'Optional commit or change title to show in the review summary.',
        },
        prompt: {
          type: 'string',
          description: 'Custom review instructions (used when uncommitted/base/commit are not specified).',
        },
        model: {
          type: 'string',
          description: 'Optional model override.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          description: 'Optional reasoning effort override.',
        },
        timeout_sec: {
          type: 'integer',
          description: 'Execution timeout in seconds (10-1200, default 300).',
        },
      },
      required: ['cwd'],
      additionalProperties: false,
    },
  },
];

async function handleRequest(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : '2025-03-26';
      return sendResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }

    if (method === 'ping') {
      if (!isNotification) sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      if (!isNotification) sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === 'resources/list') {
      if (!isNotification) sendResult(id, { resources: [] });
      return;
    }

    if (method === 'prompts/list') {
      if (!isNotification) sendResult(id, { prompts: [] });
      return;
    }

    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      let result;
      if (name === 'codex_status') {
        result = await handleCodexStatus();
      } else if (name === 'codex_run') {
        result = await handleCodexRun(args);
      } else if (name === 'codex_reply') {
        result = await handleCodexReply(args);
      } else if (name === 'codex_review') {
        result = await handleCodexReview(args);
      } else {
        if (!isNotification) sendError(id, -32602, `Unknown tool: ${name}`);
        return;
      }
      if (!isNotification) sendResult(id, result);
      return;
    }

    if (!isNotification) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    logErr(`Error handling ${method}: ${err?.stack || err}`);
    if (!isNotification) {
      sendError(id, -32603, err?.message || String(err));
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    logErr(`Invalid JSON received: ${err.message}`);
    return;
  }
  void handleRequest(msg);
});

function shutdownServer() {
  for (const child of activeChildren) {
    terminateProcessTree(child);
  }
  activeChildren.clear();
  process.exit(0);
}

rl.on('close', shutdownServer);
process.on('SIGINT', shutdownServer);
process.on('SIGTERM', shutdownServer);

process.on('uncaughtException', (err) => {
  logErr(`Uncaught exception: ${err?.stack || err}`);
});
process.on('unhandledRejection', (err) => {
  logErr(`Unhandled rejection: ${err?.stack || err}`);
});
