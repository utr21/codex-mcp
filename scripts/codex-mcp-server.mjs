#!/usr/bin/env node
import fs from 'node:fs';
import { cachedModels, refreshModels } from './model-catalog.mjs';
import { rememberThreadPolicy, resumePolicy } from './thread-policy.mjs';
import { effectivePolicy } from './execution-policy.mjs';
import readline from 'node:readline';
import { announceMcpInitialization } from './mcp-presence.mjs';
import { executionOrigin, originParameter } from './conversation-origin.mjs';
import {
  ArgumentError, DEFAULT_SANDBOX, EFFORTS, MAX_MCP_TIMEOUT_SEC, SANDBOXES, executeCodex,
  formatReceipt, loginStatus, normalizeThreadId, prepareTask, resolveCodexBinary, validateCwd,
} from './codex-exec.mjs';
import {
  MAX_ACCEPTANCE_ITEM_LENGTH, MAX_ACCEPTANCE_ITEMS, unobservedAcceptance,
} from './acceptance-receipt.mjs';
import {
  confirmQuotaExhausted, formatQuotaPausedMessage, readQuotaAuth, readQuotaGate, readQuotaStatus,
} from './quota-guard.mjs';
import { coordinatorTools, performTaskTool, verifyWorker, workerTools } from './task-tools.mjs';

const manifest = JSON.parse(fs.readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
const SERVER_INFO = { name: manifest.name, version: manifest.version };
const LATEST_PROTOCOL = '2025-11-25';
const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', LATEST_PROTOCOL]);
const activeRequests = new Map();
const activeThreads = new Set();
let protocol;
let closing = false;

const field = (type, description, settings = {}) => ({ type, description, ...settings });
const cwd = field('string', 'Absolute working directory. Defaults to the server working directory.');
const sandbox = field('string', 'Codex shell sandbox. Defaults to ' + DEFAULT_SANDBOX + '.',
  { enum: SANDBOXES, default: DEFAULT_SANDBOX });
const model = field('string', 'Optional model override. Otherwise use Codex configuration.');
const effort = field('string', 'Optional reasoning effort override.', { enum: EFFORTS });
const timeoutSec = field('integer', 'Foreground deadline in seconds. Use the background runner for long tasks.',
  { minimum: 10, maximum: MAX_MCP_TIMEOUT_SEC, default: MAX_MCP_TIMEOUT_SEC });
const prompt = field('string', 'Instructions to send to Codex.');
const backend = field('string','执行后端，默认 exec；不在运行中切换。',{enum:['exec','app-server']});
const common = { cwd, sandbox, model, backend, reasoning_effort: effort, timeout_sec: timeoutSec, origin_conversation_id: originParameter };
const acceptanceList = {
  maxItems: MAX_ACCEPTANCE_ITEMS, items: { type: 'string', minLength: 1, maxLength: MAX_ACCEPTANCE_ITEM_LENGTH },
};
const acceptance = field('object', 'Optional verification plan for the completion receipt. Set commands and/or artifacts.', {
  properties: {
    commands: field('array', 'Exact shell commands Codex should run at the end of the task.', acceptanceList),
    artifacts: field('array', 'Files the task should create or update. Relative paths use cwd.', acceptanceList),
  },
  additionalProperties: false,
});

function defineTool(name, description, properties, required = []) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

const workerMode = process.argv[2] === '--task-worker';
const TOOLS = workerMode ? workerTools : [
  defineTool('codex_model_catalog','读取 CLI 模型目录缓存。仅明确请求 refresh 时调用 model/list，不启动模型轮次。',{refresh:field('boolean','刷新本机 CLI 模型目录') }),
  defineTool('codex_dispatch','为单个新任务选择并实际启动一个通道。传入稳定 request_id 保证重试不重复派发；需要持久协作时另需私有 request_key。',{
    request_id:field('string','本次派单稳定的 UUID v4，传输重试不得更换'), request_key:field('string','仅供持久任务的私有协调者密钥，须区别于 request_id'),
    cwd, prompt, sandbox, model, backend, reasoning_effort:effort, origin_conversation_id:originParameter, acceptance,
    acceptance_v2:field('object','需要冻结的独立验收计划，仅持久任务可使用'), channel:field('string','选定通道或自动',{enum:['auto','mcp','runner','task']}),
    timeout_sec:field('integer','执行时限，受真实通道上限约束',{minimum:10,maximum:86400}),
    needs_gates:field('boolean','需要决策'), multi_stage:field('boolean','多阶段'), independent_review:field('boolean','需要独立验收'),
    long_running:field('boolean','长时间运行'), needs_recovery:field('boolean','需要恢复'), bidirectional:field('boolean','持续双向通信'),
    persistent:field('boolean','持久任务'), estimated_seconds:field('integer','估计时长',{minimum:0,maximum:86400}),
    complexity:field('string','任务复杂度',{enum:['low','medium','high','unknown']}),
  },['request_id','cwd','prompt']),
  defineTool('codex_resolve_execution', '查询配置来源及建议执行通道，不启动模型、执行任务或修改配置。', {
    cwd, channel:field('string','用户指定的通道',{enum:['auto','mcp','runner','task']}),
    entry:field('string','需要检查的实际入口',{enum:['mcp','runner','task']}),
    needs_gates:field('boolean','需要审批'), multi_stage:field('boolean','多阶段任务'),
    independent_review:field('boolean','需要独立验收'), long_running:field('boolean','预计长时间运行'),
    needs_recovery:field('boolean','中断恢复'),bidirectional:field('boolean','持续双向通信'),persistent:field('boolean','保留任务状态'),
    estimated_seconds:field('integer','预计时长',{minimum:0,maximum:86400}), complexity:field('string','任务复杂度',{enum:['low','medium','high','unknown']}),
    sandbox, model, backend, reasoning_effort:effort,
  }),
  defineTool('codex_status', 'Check the local Codex CLI path, version, authentication and last manual quota result.', {}),
  defineTool('codex_run', 'Run a short Codex task. Returns its reply, thread_id, Git changes and results for a supplied acceptance plan. Use the runner for long tasks.',
    {
      ...common, prompt, acceptance,
      ephemeral: field('boolean', 'Do not persist the session. This disables later resume and Live monitoring.'),
      images: field('array', 'Local image paths to attach.', { items: { type: 'string' } }),
    }, ['prompt']),
  defineTool('codex_reply', 'Continue a Codex session by its UUID. Returns Git changes and results for a supplied acceptance plan. Use the runner for long tasks.',
    {
      ...common, prompt, acceptance,
      thread_id: field('string', 'The thread_id UUID returned by a prior Codex call.'),
      all: field('boolean', 'Disable cwd filtering when looking up the session.'),
    }, ['thread_id', 'prompt']),
  defineTool('codex_review', 'Review Git changes with Codex and report any working tree changes during the review. Defaults to uncommitted changes.',
    {
      ...common,
      cwd: field('string', 'Absolute path to the Git repository to review.'),
      uncommitted: field('boolean', 'Review staged, unstaged and untracked changes.'),
      base: field('string', 'Review against a base branch.'),
      commit: field('string', 'Review the changes introduced by one commit SHA.'),
      title: field('string', 'Optional commit or change title.'),
      prompt: field('string', 'Custom instructions when uncommitted, base and commit are omitted.'),
    }, ['cwd']),
  ...coordinatorTools,
];
const toolsByName = new Map(TOOLS.map((tool) => [tool.name, tool]));

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateValue(value, schema, name) {
  if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length > (schema.maxItems ?? Infinity)) {
      throw new ArgumentError(name + ' must be an array within its item limit.');
    }
    value.forEach((item, i) => validateValue(item, schema.items, name + '[' + i + ']'));
  } else if (schema.type === 'integer') {
    if (!Number.isSafeInteger(value) || value < schema.minimum || value > schema.maximum) {
      throw new ArgumentError(name + ' must be an integer from ' + schema.minimum + ' to ' + schema.maximum + '.');
    }
  } else if (typeof value !== schema.type || (schema.enum && !schema.enum.includes(value))) {
    throw new ArgumentError(name + ' must be ' + (schema.enum ? 'one of ' + schema.enum.join(', ') : schema.type) + '.');
  }
}

function validateArgs(args, schema) {
  if (!object(args)) throw new ArgumentError('Tool arguments must be an object.');
  for (const key of schema.required) {
    if (!Object.hasOwn(args, key)) throw new ArgumentError('Missing required parameter: ' + key);
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw new ArgumentError('Unknown parameter: ' + key);
    validateValue(value, schema.properties[key], key);
  }
}

function textResult(text, failed = false) {
  return { ...(failed ? { isError: true } : {}), content: [{ type: 'text', text }] };
}

function logErr(message) {
  process.stderr.write('[codex-mcp] ' + message + '\n');
}

function makeError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function makeResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

async function performTool(name, args, context) {
  if (name.startsWith('codex_task_') || name.startsWith('codex_worker_')) {
    try {
      return textResult(JSON.stringify(await performTaskTool(name, args, context.controller.signal), null, 2));
    } catch (error) {
      return textResult(error.message, true);
    }
  }
  let selected;
  let threadId = '';
  let reserved = false;
  let acceptancePlan;
  let seconds = Math.min(args.timeout_sec ?? MAX_MCP_TIMEOUT_SEC, MAX_MCP_TIMEOUT_SEC);
  const signal = context.controller.signal;
  let timer = setTimeout(() => context.controller.abort(new Error('Codex timed out after ' + seconds + 's.')),
    Math.max(0, context.receivedAt + seconds * 1000 - Date.now()));
  try {
    if(name==='codex_dispatch'){
      try {
        const {dispatchNewCodexTask}=await import('./routed-task-launchers.mjs');
        const routed=await dispatchNewCodexTask(args,{signal,invokeMcpRun:forwarded=>performTool('codex_run',forwarded,context)});
        const failed=['unknown','not_started','conflict'].includes(routed?.state) || ['admission_failed','not_started','mcp_reported_error'].includes(routed?.value?.status) || routed?.value?.isError===true;
        return textResult(JSON.stringify(routed,null,2),failed);
      } catch(error){return textResult(error.message,true);}
    }
    if (name === 'codex_model_catalog') {
      const catalog = args.refresh ? await refreshModels((await resolveCodexBinary()).selected) : await cachedModels();
      return textResult(JSON.stringify({catalog,modelTurnStarted:false},null,2));
    }
    if (name === 'codex_resolve_execution') {
      const policy = await effectivePolicy(args.entry || 'mcp', validateCwd(args.cwd), {
        channel:args.channel, sandbox:args.sandbox, model:args.model, backend:args.backend, effort:args.reasoning_effort,
      }, {}, {gates:args.needs_gates, multiStage:args.multi_stage, independentReview:args.independent_review, longRunning:args.long_running,recovery:args.needs_recovery,bidirectional:args.bidirectional,persistent:args.persistent,estimatedSeconds:args.estimated_seconds,complexity:args.complexity});
      return textResult(JSON.stringify(policy, null, 2));
    }
    if (name === 'codex_status') {
      const discovery = await resolveCodexBinary(true);
      signal.throwIfAborted();
      const [status, { gate: quotaGate, ...quota }] = await Promise.all([
        loginStatus(discovery.selected, signal),
        readQuotaStatus(),
      ]);
      return textResult(JSON.stringify({
        selectedBinary: discovery.selected.path, version: discovery.selected.versionText, ...status,
        quota, quotaGate,
        discoveredBinaries: discovery.all.map((b) => ({ path: b.path, version: b.versionText })),
      }, null, 2));
    }

    const mode = name.slice('codex_'.length);
    const originConversationId = executionOrigin(args.origin_conversation_id);
    const task = args.prompt?.trim() || '';
    if (mode !== 'review' && !task) throw new ArgumentError('Missing required parameter: prompt');
    const prepared = prepareTask(task, mode, args.acceptance);
    acceptancePlan = prepared.acceptance;
    if (mode === 'reply') {
      threadId = normalizeThreadId(args.thread_id);
      if (activeThreads.has(threadId)) throw new ArgumentError('Codex is already resuming thread ' + threadId);
      activeThreads.add(threadId);
      reserved = true;
    }

    const workingDir = validateCwd(args.cwd);
    let policy = await effectivePolicy('mcp', workingDir, {model:args.model, effort:args.reasoning_effort, sandbox:args.sandbox, timeoutSec:args.timeout_sec, backend:args.backend});
    if (threadId) policy = await resumePolicy(threadId, workingDir, policy, {model:args.model,effort:args.reasoning_effort,sandbox:args.sandbox,backend:args.backend});
    if (policy.values.independentReview) throw new ArgumentError('本任务要求独立验收，请使用持久任务通道。');
    seconds = policy.values.timeoutSec;
    clearTimeout(timer);
    timer = setTimeout(() => context.controller.abort(new Error('Codex timed out after ' + seconds + 's.')), Math.max(0, context.receivedAt + seconds * 1000 - Date.now()));
    ({ selected } = await resolveCodexBinary());
    signal.throwIfAborted();

    const quotaGate = await readQuotaGate({ includeWaiters: false });
    if (quotaGate.paused) {
      return textResult(formatQuotaPausedMessage(quotaGate, { includeRunnerHint: true }), true);
    }

    const auth = await readQuotaAuth();
    let result = await executeCodex(selected, {
      ...prepared, mode, cwd: workingDir, threadId, model: policy.values.model,
      sandbox: policy.values.sandbox, effort: policy.values.effort, executionPolicy:policy, all: args.all,
      ephemeral: args.ephemeral, images: args.images?.map((image) => image.trim()).filter(Boolean),
      uncommitted: args.uncommitted, base: args.base, commit: args.commit, title: args.title,
      signal, onDiagnostic: logErr,
      originConversationId, source: 'mcp',
    });
    if (result.threadId && !args.ephemeral && mode !== 'review') await rememberThreadPolicy(result.threadId,workingDir,policy);
    if (result.failed && !signal.aborted) {
      const quotaCheck = await confirmQuotaExhausted(result, { signal, auth });
      if (quotaCheck.exhausted) {
        result = {
          ...result,
          errors: [formatQuotaPausedMessage(quotaCheck.gate, { includeRunnerHint: true }), ...(result.errors || [])],
        };
      }
    }
    if (signal.aborted && !result.failed) {
      result = { ...result, failed: true, code: null, errors: [signal.reason.message, ...result.errors] };
    }
    return textResult(formatReceipt(result, selected), result.failed);
  } catch (e) {
    return textResult(formatReceipt({
      failed: true, code: null, threadId, errors: [signal.aborted ? signal.reason.message : e.message],
      acceptance: unobservedAcceptance(acceptancePlan),
    }, selected), true);
  } finally {
    clearTimeout(timer);
    if (reserved) activeThreads.delete(threadId);
  }
}

function validId(id) {
  return typeof id === 'string' || Number.isSafeInteger(id);
}

function notify(msg) {
  if (msg.method !== 'notifications/cancelled' || !validId(msg.params?.requestId)) return;
  const request = activeRequests.get(msg.params.requestId);
  if (request) {
    request.cancelled = true;
    request.controller.abort(new Error('MCP request cancelled.'));
  }
}

async function dispatch(msg, receivedAt) {
  if (!object(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return makeError(null, -32600, 'Invalid Request');
  }
  if (!Object.hasOwn(msg, 'id')) {
    notify(msg);
    return null;
  }
  const { id, method, params } = msg;
  if (!validId(id)) return makeError(null, -32600, 'Invalid request ID');
  if (params !== undefined && !object(params)) return makeError(id, -32602, 'Invalid params');
  switch (method) {
    case 'initialize':
      if (workerMode) {
        try { await verifyWorker(); }
        catch (error) { return makeError(id, -32602, error.message); }
      }
      protocol = SUPPORTED_PROTOCOLS.has(params?.protocolVersion) ? params.protocolVersion : LATEST_PROTOCOL;
      if (!workerMode) announceMcpInitialization(SERVER_INFO.version);
      return makeResult(id, { protocolVersion: protocol, capabilities: { tools: {} }, serverInfo: SERVER_INFO });
    case 'ping':
      return makeResult(id, {});
    case 'tools/list':
      return makeResult(id, { tools: TOOLS });
    case 'resources/list':
      return makeResult(id, { resources: [] });
    case 'prompts/list':
      return makeResult(id, { prompts: [] });
    case 'tools/call': {
      const tool = toolsByName.get(params?.name);
      if (!tool) return makeError(id, -32602, 'Unknown tool');
      if (activeRequests.has(id)) return makeError(id, -32600, 'Request ID is already in use');
      const args = params.arguments === undefined ? {} : params.arguments;
      try {
        validateArgs(args, tool.inputSchema);
      } catch (e) {
        return makeResult(id, textResult(e.message, true));
      }
      const context = { controller: new AbortController(), cancelled: false, receivedAt };
      context.done = performTool(tool.name, args, context);
      activeRequests.set(id, context);
      try {
        const result = await context.done;
        return context.cancelled ? null : makeResult(id, result);
      } finally {
        activeRequests.delete(id);
      }
    }
    default:
      return makeError(id, -32601, 'Method not found: ' + method);
  }
}

function write(message) {
  if (!closing && message) process.stdout.write(JSON.stringify(message) + '\n');
}

async function receive(line) {
  const receivedAt = Date.now();
  if (Buffer.byteLength(line) > 1024 * 1024) {
    write(makeError(null, -32600, 'Request exceeds 1 MiB.'));
    return;
  }
  let msg;
  try { msg = JSON.parse(line); } catch {
    write(makeError(null, -32700, 'Parse error'));
    return;
  }
  if (!Array.isArray(msg)) {
    write(await dispatch(msg, receivedAt));
    return;
  }
  if (!msg.length || !['2024-11-05', '2025-03-26'].includes(protocol)) {
    write(makeError(null, -32600, 'Batch unsupported by the negotiated protocol'));
    return;
  }
  const responses = (await Promise.all(msg.map((item) => dispatch(item, receivedAt)))).filter(Boolean);
  if (responses.length) write(responses);
}

const stdio = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
stdio.on('line', (line) => {
  if (!closing && line.trim()) {
    void receive(line).catch((e) => {
      logErr(e.stack || e.message);
      write(makeError(null, -32603, 'Internal error'));
    });
  }
});

function shutdown() {
  if (closing) return;
  closing = true;
  for (const request of activeRequests.values()) {
    request.cancelled = true;
    request.controller.abort(new Error('MCP connection closed.'));
  }
  stdio.close();
  process.stdin.pause();
  // In-flight activity, process handles and timers keep Node alive through
  // cleanup. Do not use process.exit() here, since it bypasses finally.
}

stdio.on('close', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.stdout.on('error', (e) => {
  if (e.code !== 'EPIPE') logErr(e.message);
  shutdown();
});
process.stderr.on('error', () => {});
process.stdin.on('error', (e) => {
  logErr(e.message);
  shutdown();
});
