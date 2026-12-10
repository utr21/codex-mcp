#!/usr/bin/env node
import fs from 'node:fs';
import { queuedReplyAtSafeBoundary } from './queue-boundary.mjs';
import { rememberThreadPolicy, resumePolicy } from './thread-policy.mjs';
import { effectivePolicy } from './execution-policy.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { executionOrigin } from './conversation-origin.mjs';
import { executionTitle } from './execution-title.mjs';
import {
  ArgumentError, DEFAULT_SANDBOX, EFFORTS, decodePrompt, executeCodex, formatReceipt,
  normalizeSandbox, normalizeThreadId, prepareTask, resolveCodexBinary, validateCwd,
} from './codex-exec.mjs';
import { unobservedAcceptance } from './acceptance-receipt.mjs';
import { attachTaskRunner } from './task-runtime.mjs';
import {
  confirmQuotaExhausted, formatQuotaPausedMessage,
  formatQuotaWindowsSummary, formatWaitDuration, readQuotaAuth, readQuotaGate, waitForQuotaRecovery,
} from './quota-guard.mjs';

const MAX_QUOTA_PAUSES = 10;
const RESUME_AFTER_QUOTA_PROMPT =
  '上一轮因 Codex 额度耗尽被迫暂停，现额度已恢复。请先检查当前工作区已有的改动和进度，不要推倒重来，直接继续完成原任务的剩余部分并执行全部原定验收检查，最后输出精简回执。';

function parseArgs(argv) {
  const opts = {
    mode: 'run', cwd: process.cwd(), sandbox: DEFAULT_SANDBOX,
    model: 'gpt-6.2-sol', effort: 'max', timeoutSec: 1800,
    waitQuota: true, source: 'runner', policyOverrides: {},
  };
  const fields = {
    '--backend':'backend', '--mode': 'mode', '--cwd': 'cwd', '-C': 'cwd', '--sandbox': 'sandbox', '-s': 'sandbox',
    '--model': 'model', '-m': 'model', '--effort': 'effort', '-e': 'effort',
    '--thread-id': 'threadId', '--thread': 'threadId', '--prompt': 'prompt', '-p': 'prompt',
    '--prompt-file': 'promptFile', '-f': 'promptFile', '--timeout': 'timeoutSec',
    '--base': 'base', '--commit': 'commit',
    '--origin-conversation-id': 'originConversationId',
  };
  const switches = {
    '--uncommitted': 'uncommitted',
    '--ephemeral': 'ephemeral',
    '--no-wait-quota': 'noWaitQuota',
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (Object.hasOwn(switches, flag)) {
      opts[switches[flag]] = true;
      continue;
    }
    if (!Object.hasOwn(fields, flag)) throw new ArgumentError('未知参数 ' + flag);
    const value = argv[++i];
    if (!value || (value.startsWith('--') && fields[flag] !== 'prompt')) {
      throw new ArgumentError('参数 ' + flag + ' 缺少值');
    }
    opts[fields[flag]] = value;
    if (['model','effort','timeoutSec','sandbox','backend'].includes(fields[flag])) opts.policyOverrides[fields[flag]] = fields[flag] === 'timeoutSec' ? Number(value) : value;
  }
  if (opts.noWaitQuota) opts.waitQuota = false;
  if (!['run', 'reply', 'review'].includes(opts.mode)) {
    throw new ArgumentError('未知模式 ' + opts.mode);
  }
  opts.sandbox = normalizeSandbox(opts.sandbox);
  if (!EFFORTS.includes(opts.effort)) throw new ArgumentError('未知思考档位 ' + opts.effort);
  opts.timeoutSec = Number(opts.timeoutSec);
  if (!Number.isInteger(opts.timeoutSec) || opts.timeoutSec < 30 || opts.timeoutSec > 2_147_483) {
    throw new ArgumentError('--timeout 必须为 30 至 2147483 秒之间的整数');
  }
  if (opts.mode === 'reply') opts.threadId = normalizeThreadId(opts.threadId);
  opts.originConversationId = executionOrigin(opts.originConversationId);
  if (opts.ephemeral && opts.mode !== 'run') throw new ArgumentError('--ephemeral 仅支持 run');
  if ((opts.base || opts.commit || opts.uncommitted) && opts.mode !== 'review') {
    throw new ArgumentError('--base、--commit 和 --uncommitted 仅支持 review');
  }
  return opts;
}

function readPrompt(opts) {
  if (opts.promptFile) return decodePrompt(fs.readFileSync(opts.promptFile));
  if (opts.prompt !== undefined) return opts.prompt.trim();
  if (opts.mode === 'review' && (opts.commit || opts.base || opts.uncommitted)) return '';
  return process.stdin.isTTY ? '' : decodePrompt(fs.readFileSync(0));
}

function logStep(icon, text) {
  const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  process.stdout.write('[' + time + '] ' + icon + ' ' + text + '\n');
}

function compact(text, max = 160) {
  const one = String(text || '').replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 1) + '…' : one;
}

function commandText(command) {
  if (!Array.isArray(command)) return String(command || '');
  const i = command.findIndex((part) => /^-c$|-command$/i.test(String(part)));
  return i >= 0 && command[i + 1] ? String(command[i + 1]) : command.join(' ');
}

function changesText(changes, cwd) {
  const entries = Array.isArray(changes)
    ? changes.map((c) => [c.path, c.kind || c.type])
    : Object.entries(changes || {}).map(([file, info]) => [file, info?.type]);
  return entries.map(([file, kind]) =>
    (kind || 'update') + ':' + (file ? path.relative(cwd, file) || file : '')).join(', ');
}

function createProgress(cwd) {
  let step = 0;
  let reasoning = 0;
  return (event) => {
    if (event.type === 'thread.started' && event.thread_id) {
      logStep('🧵', '会话已建立 thread_id=' + event.thread_id);
    } else if (event.type === 'item.started') {
      const item = event.item || {};
      if (item.type === 'command_execution') {
        logStep('💻', '步骤 #' + ++step + ' 执行命令: ' + compact(commandText(item.command), 140));
      } else if (item.type === 'mcp_tool_call') {
        logStep('🔧', '步骤 #' + ++step + ' 调用工具: ' + compact([item.server, item.tool].filter(Boolean).join('.')));
      } else if (item.type === 'web_search') {
        logStep('🔎', '步骤 #' + ++step + ' 网页搜索: ' + compact(item.query, 130));
      }
    } else if (event.type === 'item.completed') {
      const item = event.item || {};
      if (item.type === 'reasoning') {
        reasoning++;
        if (item.text) logStep('💭', '思考 #' + reasoning + ': ' + compact(item.text, 150));
        else if (reasoning === 1 || reasoning % 5 === 0) {
          logStep('💭', '深度思考进行中（累计 ' + reasoning + ' 步）');
        }
      } else if (item.type === 'agent_message' && item.text) {
        logStep('💬', '步骤 #' + ++step + ' 阶段播报: ' + compact(item.text, 200));
      } else if (item.type === 'command_execution' && (item.exit_code ?? item.exitCode)) {
        logStep('⚠️', '命令退出码=' + (item.exit_code ?? item.exitCode) + ': ' + compact(commandText(item.command), 110));
      } else if (item.type === 'file_change') {
        logStep('📝', '步骤 #' + ++step + ' 文件变更: ' + compact(changesText(item.changes, cwd)));
      } else if (item.type === 'todo_list' && Array.isArray(item.items)) {
        logStep('📋', '任务清单进度: ' + item.items.filter((t) => t.completed).length + '/' + item.items.length);
      } else if (item.type === 'error' && item.message) {
        logStep('❌', '错误: ' + compact(item.message, 180));
      }
    } else if (event.type === 'error' || event.type === 'turn.failed') {
      logStep('❌', '错误: ' + compact(event.message || event.error?.message, 180));
    }
  };
}

function createPausableTimer(timeoutSec, onTimeout) {
  let remainingMs = timeoutSec * 1000;
  let startedAt = 0;
  let handle = null;
  let active = false;

  function start() {
    if (active) return;
    active = true;
    startedAt = Date.now();
    handle = setTimeout(() => {
      active = false;
      handle = null;
      remainingMs = 0;
      onTimeout();
    }, Math.max(1000, remainingMs));
  }

  function pause() {
    if (!active) return;
    active = false;
    if (handle) {
      clearTimeout(handle);
      handle = null;
    }
    remainingMs = Math.max(0, remainingMs - (Date.now() - startedAt));
  }

  function clear() {
    active = false;
    if (handle) {
      clearTimeout(handle);
      handle = null;
    }
  }

  return { start, pause, resume: start, clear };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) {
    console.log('node codex-runner.mjs --mode run|reply|review --cwd <dir> --sandbox <policy> --model <model> --effort <effort> --timeout <seconds> [--no-wait-quota] [--origin-conversation-id <uuid>] --prompt-file <file>\nreply requires --thread-id. review accepts --uncommitted, --base or --commit.\nWhen quota is exhausted, the runner waits for available quota under the current Codex login.');
    return;
  }
  const managed = argv[0] === '--managed-task' && argv.length === 3
    ? await attachTaskRunner(argv[1], argv[2]) : null;
  const opts = managed?.options || parseArgs(argv);
  opts.cwd = validateCwd(opts.cwd);
  if (!managed) {
    let policy = await effectivePolicy('runner', opts.cwd, opts.policyOverrides);
    if (opts.mode === 'reply') policy = await resumePolicy(opts.threadId,opts.cwd,policy,opts.policyOverrides);
    if (policy.values.independentReview) throw new ArgumentError('本任务要求独立验收，请使用持久任务通道。');
    const {model, effort, sandbox, timeoutSec} = policy.values;
    Object.assign(opts, {model, effort, sandbox, timeoutSec, executionPolicy:policy}, prepareTask(readPrompt(opts), opts.mode), {runId:randomUUID()});
  }
  if (opts.mode !== 'review' && !opts.prompt) {
    throw new ArgumentError('缺少提示词，请传 --prompt-file、--prompt 或 stdin');
  }

  const started = Date.now();
  const controller = new AbortController();
  let interruption = 0;
  function stop(code, message) {
    if (controller.signal.aborted) return;
    interruption = code;
    controller.abort(new Error(message));
  }
  const timer = createPausableTimer(opts.timeoutSec, () => stop(124, '执行超时 (' + opts.timeoutSec + 's)'));
  const onInterrupt = () => stop(130, '收到 SIGINT');
  const onTerminate = () => stop(143, '收到 SIGTERM');
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  managed?.startWatching(controller);

  let binary;
  let result;
  let pauseCount = 0;
  let totalWaitedMs = 0;
  let effectsNeedCheck = false;

  try {
    ({ selected: binary } = await resolveCodexBinary());
    controller.signal.throwIfAborted();

    let currentOpts = { ...opts };
    const waitForRecovery = async (initialGate) => {
      timer.pause();
      pauseCount++;
      await managed?.quotaPause(initialGate);
      const waited = await waitForQuotaRecovery({
        signal: controller.signal,
        pausedGate: initialGate,
        waiterMeta: { mode: currentOpts.mode, cwd: currentOpts.cwd, threadId: currentOpts.threadId || '' },
        onPauseStart: (gate) => {
          logStep('⏸️', (gate.reason || 'Codex 额度已耗尽') + '，请在 Codex Live 点击「查询额度」' +
            '（等待任务数 ' + gate.waitingCount + '）');
        },
        onRecovered: ({ quota, waitedMs }) => {
          logStep('▶️', 'Codex 额度已恢复（' + formatQuotaWindowsSummary(quota?.windows) +
            '，共等待 ' + formatWaitDuration(waitedMs) + '），自动恢复执行');
        },
      });
      totalWaitedMs += waited.waitedMs;
      timer.resume();
    };

    const quotaGate = await readQuotaGate({ includeWaiters: false });
    if (quotaGate.paused) {
      if (!opts.waitQuota) {
        result = {
          failed: true, code: 75, threadId: opts.threadId,
          errors: [formatQuotaPausedMessage(quotaGate)],
          acceptance: unobservedAcceptance(opts.acceptance),
        };
      } else {
        await waitForRecovery(quotaGate);
      }
    }

    if (!result) {
      timer.start();
      const progress = createProgress(opts.cwd);
      while (true) {
        controller.signal.throwIfAborted();
        logStep('🚀', (pauseCount > 0 ? '恢复执行 Codex (' : '启动 Codex (') + binary.versionText + ') | 模式=' +
          currentOpts.mode + ' | 模型=' + currentOpts.model + ' | 档位=' + currentOpts.effort +
          ' | 沙箱=' + currentOpts.sandbox + (currentOpts.threadId ? ' | thread_id=' + currentOpts.threadId : ''));
        if (pauseCount === 0) {
          logStep('📁', '工作目录: ' + currentOpts.cwd);
          const title = executionTitle(currentOpts.prompt);
          if (!managed && title) logStep('🏷️', '本次任务：' + title);
        }

        const auth = await readQuotaAuth();
        await managed?.beforeTurn({queuedControlId:currentOpts.queuedControlId || null});
        result = await executeCodex(binary, {
          ...currentOpts,
          signal: controller.signal,
          onEvent(event) {
            managed?.onEvent(event);
            progress(event);
          },
          onConversationExecution: (id) => logStep('📌', 'Codex Live execution_id=' + id),
          onChild: managed?.onChild,
          onControlReady:managed?.onControlReady, onControlClosed:managed?.onControlClosed, onControlReceipt:managed?.onControlReceipt,
          onStop: (reason) => logStep('⏰', reason.message + '，正在终止 Codex 进程树'),
          onDiagnostic: (message) => console.error('[codex-runner] ' + message),
        });

        if (!managed && result.threadId && !opts.ephemeral && opts.mode!=='review') await rememberThreadPolicy(result.threadId,opts.cwd,opts.executionPolicy);
        if (managed && !await managed.afterTurn(result)) break;
        const nextQueued = await queuedReplyAtSafeBoundary(currentOpts,result,managed,{interrupted:interruption,signal:controller.signal,readQuotaGate});
        if (nextQueued) { currentOpts = nextQueued; continue; }
        if (!result.failed || interruption || controller.signal.aborted) break;

        const quotaCheck = await confirmQuotaExhausted(result, { signal: controller.signal, auth });
        if (!quotaCheck.exhausted) break;

        if (managed && (!result.threadId || managed.hasExternalActions())) {
          effectsNeedCheck = true;
          await managed.quotaPause(quotaCheck.gate);
        }
        if (!opts.waitQuota || pauseCount >= MAX_QUOTA_PAUSES || effectsNeedCheck) {
          result.errors = [formatQuotaPausedMessage(quotaCheck.gate), ...(result.errors || [])];
          result.code = 75;
          break;
        }

        await waitForRecovery(quotaCheck.gate);

        if (result.threadId && !opts.ephemeral && opts.mode !== 'review') {
          currentOpts = {
            ...currentOpts,
            mode: 'reply',
            threadId: result.threadId,
            prompt: managed ? prepareTask(RESUME_AFTER_QUOTA_PROMPT, 'reply', opts.acceptance).prompt
              : RESUME_AFTER_QUOTA_PROMPT,
            acceptance: opts.acceptance,
          };
        }
      }
    }
  } catch (e) {
    result = {
      failed: true, code: null, threadId: opts.threadId, errors: [e.message],
      acceptance: unobservedAcceptance(opts.acceptance),
    };
  } finally {
    timer.clear();
    managed?.stopWatching();
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
  }
  if (interruption) {
    result.failed = true;
    result.code = interruption;
    if (!result.errors.some((e) => e === controller.signal.reason.message)) {
      result.errors.unshift(controller.signal.reason.message);
    }
  }
  const receipt = formatReceipt(result, binary);
  if (managed) await managed.finish(result, receipt, { effectsNeedCheck });
  process.exitCode = result.failed ? (result.code || 1) : 0;
  const waitNote = totalWaitedMs > 0 ? ', 含等待额度=' + formatWaitDuration(totalWaitedMs) : '';
  logStep(result.failed ? '❌' : '✅', '结束 (exit=' + process.exitCode +
    ', 用时=' + Math.round((Date.now() - started) / 1000) + 's' + waitNote + ')');
  process.stdout.write('\n=== CODEX FINAL RESULT ===\n' + receipt + '\n');
}

main().catch((e) => {
  console.error('[codex-runner] ' + e.message);
  process.exitCode = e instanceof ArgumentError ? 2 : 1;
});
