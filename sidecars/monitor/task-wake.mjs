import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { readQuotaGate } from '../../scripts/quota-guard.mjs';
import { checkDirectory, THREAD_ID } from '../../scripts/session-activity.mjs';
import { readTask, TASK_ID, taskHome, updateTask } from '../../scripts/task-store.mjs';

const exec = promisify(execFile);
const TASK_REVISION = /^([a-f0-9]{32})(?:[\\/]revision-[0-9]{6}\.json)?$/;

function hostCommand(env) {
  if (!env.ANTIGRAVITY_LS_ADDRESS || !env.ANTIGRAVITY_CSRF_TOKEN) return null;
  if (process.platform !== 'win32') return { executable: 'agentapi', prefix: [] };
  const executable = env.ANTIGRAVITY_AGENTAPI_EXE;
  if (!executable || !path.isAbsolute(executable) || !/\.exe$/i.test(executable)) return null;
  // The Windows host supplies the native language server used by its agentapi.bat launcher.
  return { executable, prefix: ['agentapi'] };
}

function pendingCompletion(task) {
  if (task?.status !== 'awaiting_review' || task.cancelAt || task.quotaPaused ||
      !THREAD_ID.test(task.wakeConversationId || '') || !task.dispatch?.settledAt ||
      task.receipt?.dispatchId !== task.dispatch.id || task.receipt.cliExitCode !== 0 ||
      !task.receipt.turnCompleted) return null;
  return task.events.findLast((entry) => entry.type === 'task_completed' &&
    entry.dispatchId === task.dispatch.id && entry.deliveryStatus === 'pending');
}

async function wakeTask(id, command, signal) {
  const initial = await readTask(id);
  if (!pendingCompletion(initial) || initial.completionWake || signal.aborted) return;
  if ((await readQuotaGate({ includeWaiters: false })).paused || signal.aborted) return;

  const attemptId = randomUUID();
  const claimed = await updateTask(id, (task) => {
    const event = pendingCompletion(task);
    if (!event || task.completionWake || signal.aborted) return null;
    task.completionWake = { attemptId, eventId: event.id, dispatchId: event.dispatchId, status: 'attempted' };
    return task;
  });
  const attempt = claimed.completionWake;
  if (attempt?.attemptId !== attemptId) return;

  // Reserve before launching. A timeout or crash leaves the event for manual handling.
  const latest = await readTask(id);
  let outcome = { status: 'skipped', reason: signal.aborted ? 'sidecar_stopped' : 'event_no_longer_pending' };
  if (!signal.aborted && pendingCompletion(latest)?.id === attempt.eventId) {
    const prompt = 'Codex MCP 完成通知。任务 ' + id + '，事件 ' + attempt.eventId +
      '，派发 ' + attempt.dispatchId + '。请用本对话原有的任务凭据读取该事件和回执，' +
      '按原任务要求独立核对证据。只有确认通过才记录 accept，失败时说明原因并按原授权处理。' +
      '处理完成后确认该事件。';
    try {
      await exec(command.executable, [...command.prefix, 'send-message', latest.wakeConversationId, prompt], {
        windowsHide: true, timeout: 10_000, maxBuffer: 32_768, signal,
      });
      outcome = { status: 'sent', exitCode: 0 };
    } catch (error) {
      outcome = {
        status: 'failed', exitCode: Number.isInteger(error.code) ? error.code : null,
        reason: error.code === 'ENOENT' ? 'agentapi_not_found' : error.killed || signal.aborted
          ? 'delivery_unconfirmed' : 'agentapi_failed',
      };
    }
  }

  await updateTask(id, (task) => {
    if (task.completionWake?.attemptId !== attemptId) return null;
    Object.assign(task.completionWake, outcome);
    return task;
  });
}

export async function startTaskWake(signal) {
  const command = hostCommand(process.env);
  if (!command || signal.aborted) return;
  const root = path.join(taskHome(), 'tasks');
  await checkDirectory(path.dirname(root), true);
  await checkDirectory(root, true);
  if (signal.aborted) return;

  // A scan on startup also handles completions produced while the sidecar was closed.
  const pending = new Set([null]);
  let draining = false;
  function schedule() {
    if (draining || !pending.size || signal.aborted) return;
    draining = true;
    void drain().finally(() => {
      draining = false;
      schedule();
    });
  }

  async function drain() {
    while (pending.size && !signal.aborted) {
      const id = pending.values().next().value;
      pending.delete(id);
      try {
        if (id === null) {
          for (const entry of await fs.readdir(root, { withFileTypes: true })) {
            if (entry.isDirectory() && TASK_ID.test(entry.name)) pending.add(entry.name);
          }
        } else {
          await wakeTask(id, command, signal);
        }
      } catch (error) {
        console.error('[codex-live] 无法处理任务唤醒 ' + (id || '扫描') + '：' + error.message);
      }
    }
  }

  const watcher = watch(root, { persistent: false, recursive: true, signal }, (_event, file) => {
    const id = file?.match(TASK_REVISION)?.[1];
    if (id || !file) {
      pending.add(id || null);
      schedule();
    }
  });
  watcher.on('error', (error) => {
    watcher.close();
    console.error('[codex-live] 任务唤醒监听已停止：' + error.message);
  });
  schedule();
}
