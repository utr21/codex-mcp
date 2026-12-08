#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  ArgumentError, DEFAULT_SANDBOX, EFFORTS, decodePrompt, executeCodex, formatReceipt,
  normalizeSandbox, normalizeThreadId, prepareTask, resolveCodexBinary, validateCwd,
} from './codex-exec.mjs';
import { unobservedAcceptance } from './acceptance-receipt.mjs';

function parseArgs(argv) {
  const opts = {
    mode: 'run', cwd: process.cwd(), sandbox: DEFAULT_SANDBOX,
    model: 'gpt-6.2-sol', effort: 'max', timeoutSec: 1800,
  };
  const fields = {
    '--mode': 'mode', '--cwd': 'cwd', '-C': 'cwd', '--sandbox': 'sandbox', '-s': 'sandbox',
    '--model': 'model', '-m': 'model', '--effort': 'effort', '-e': 'effort',
    '--thread-id': 'threadId', '--thread': 'threadId', '--prompt': 'prompt', '-p': 'prompt',
    '--prompt-file': 'promptFile', '-f': 'promptFile', '--timeout': 'timeoutSec',
    '--base': 'base', '--commit': 'commit',
  };
  const switches = { '--uncommitted': 'uncommitted', '--ephemeral': 'ephemeral' };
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
  }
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

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) {
    console.log('node codex-runner.mjs --mode run|reply|review --cwd <dir> --sandbox <policy> --model <model> --effort <effort> --timeout <seconds> --prompt-file <file>\nreply requires --thread-id. review accepts --uncommitted, --base or --commit.\nFor run or reply, end the prompt file with a codex-acceptance JSON fenced block to attach verification results.');
    return;
  }
  const opts = parseArgs(argv);
  opts.cwd = validateCwd(opts.cwd);
  Object.assign(opts, prepareTask(readPrompt(opts), opts.mode));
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
  const timer = setTimeout(() => stop(124, '执行超时 (' + opts.timeoutSec + 's)'), opts.timeoutSec * 1000);
  const onInterrupt = () => stop(130, '收到 SIGINT');
  const onTerminate = () => stop(143, '收到 SIGTERM');
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  let binary;
  let result;
  try {
    ({ selected: binary } = await resolveCodexBinary());
    controller.signal.throwIfAborted();
    logStep('🚀', '启动 Codex (' + binary.versionText + ') | 模式=' + opts.mode + ' | 模型=' +
      opts.model + ' | 档位=' + opts.effort + ' | 沙箱=' + opts.sandbox);
    logStep('📁', '工作目录: ' + opts.cwd);
    result = await executeCodex(binary, {
      ...opts,
      signal: controller.signal,
      onEvent: createProgress(opts.cwd),
      onStop: (reason) => logStep('⏰', reason.message + '，正在终止 Codex 进程树'),
      onDiagnostic: (message) => console.error('[codex-runner] ' + message),
    });
  } catch (e) {
    result = {
      failed: true, code: null, threadId: opts.threadId, errors: [e.message],
      acceptance: unobservedAcceptance(opts.acceptance),
    };
  } finally {
    clearTimeout(timer);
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
  process.exitCode = result.failed ? (result.code || 1) : 0;
  logStep(result.failed ? '❌' : '✅', '结束 (exit=' + process.exitCode +
    ', 用时=' + Math.round((Date.now() - started) / 1000) + 's)');
  process.stdout.write('\n=== CODEX FINAL RESULT ===\n' + formatReceipt(result, binary) + '\n');
}

main().catch((e) => {
  console.error('[codex-runner] ' + e.message);
  process.exitCode = e instanceof ArgumentError ? 2 : 1;
});
