import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { activityDir } from '../scripts/session-activity.mjs';
import { closeSessionWatcher } from '../sidecars/monitor/session-parser.mjs';
import { agyRunnerDetail, agyRunnerHistory, agyRunnerLogs } from '../sidecars/monitor/agy-runner-log.mjs';

test('按 AGY 后台日志恢复正在运行和已结束的 Runner，复用会话时隔离内容', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-agy-log-test-'));
  process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
  process.env.CODEX_HOME = path.join(dir, 'codex-home');
  process.env.TMP = process.env.TEMP = process.env.TMPDIR = dir;
  t.after(async () => {
    closeSessionWatcher();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const originA = randomUUID();
  const originB = randomUUID();
  const thread = randomUUID();
  const sessions = path.join(process.env.CODEX_HOME, 'sessions');
  const sameThread = path.join(sessions, 'rollout-' + thread + '.jsonl');
  const event = (type, payload) => JSON.stringify({ type, payload }) + '\n';
  await fs.mkdir(sessions, { recursive: true });
  await fs.writeFile(sameThread, event('session_meta', { id: thread }));
  const structuredId = randomUUID();
  const now = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const launch = `[${now}] 🚀 启动 Codex (codex-cli 0.174.0) | 模式=run | 模型=gpt-test | 沙箱=read-only\n`;
  const started = `[${now}] 🧵 会话已建立 thread_id=${thread}\n`;
  const command = (text) => `[${now}] 💻 步骤 #1 执行命令: ${text}\n`;
  const outcome = `[${now}] ✅ 结束 (exit=0)\n\n=== CODEX FINAL RESULT ===\n本次执行已完成\n`;
  const logDir = (origin) => path.join(dir, 'brain', origin, '.system_generated', 'tasks');
  const folderA = logDir(originA);
  const folderB = logDir(originB);
  await Promise.all([fs.mkdir(folderA, { recursive: true }), fs.mkdir(folderB, { recursive: true })]);
  await fs.mkdir(activityDir(), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(activityDir(), randomUUID() + '.json'),
    JSON.stringify({ threadId: thread, pid: process.pid, startedAt: Date.now(), status: 'running' }));
  const logA = path.join(folderA, 'task-701.log');
  const launchWithEffort = launch.replace(' | 沙箱=', ' | 档位=max | 沙箱=');
  await Promise.all([
    fs.writeFile(logA, launchWithEffort + started + command('MARK-A')),
    fs.writeFile(path.join(folderB, 'task-701.log'), launch + started + command('MARK-B') + outcome),
    fs.writeFile(path.join(folderA, 'task-702.log'), started + command('UNRECOGNIZED')),
    fs.writeFile(path.join(folderA, 'task-703.log'), launch +
      `[${now}] 📌 Codex Live execution_id=${structuredId}\n` + started + command('DUPLICATE')),
  ]);
  const [a, b] = await Promise.all([agyRunnerLogs(originA), agyRunnerLogs(originB)]);
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
  assert.notEqual(a[0].id, b[0].id);
  assert.equal(a[0].status, 'running');
  assert.equal(b[0].status, 'completed');
  assert.equal(a[0].promptPreview, 'AGY 后台任务 701');
  assert.equal(a[0].effort, 'max');
  assert.equal(b[0].effort, '');
  assert.equal(await agyRunnerLogs(originB, a[0].id), null);
  assert.equal(await agyRunnerLogs('../private', a[0].id), null);
  const current = await agyRunnerLogs(originA, a[0].id);
  const firstId = current.steps[0].idx;
  assert.equal(current.steps[0].stepNumber, 1);
  assert.notEqual(firstId, current.steps[0].stepNumber);
  assert.deepEqual((await agyRunnerDetail(current)).steps.map(({ command }) => command), ['MARK-A']);
  const { receipt } = (await agyRunnerLogs(originB, b[0].id));
  assert.equal(receipt, '本次执行已完成');
  await fs.appendFile(logA, command('MARK-A-NEW'));
  const updated = await agyRunnerLogs(originA, a[0].id);
  assert.equal(updated.steps[0].idx, firstId);
  const history = agyRunnerHistory(updated, { before: Number.MAX_SAFE_INTEGER, kind: 'command_tools', q: 'mark-a' });
  assert.deepEqual(history.steps.map(({ command }) => command), ['MARK-A', 'MARK-A-NEW']);
  assert.deepEqual(history.steps.map(({ stepNumber }) => stepNumber), [1, 2]);
  assert.equal(agyRunnerHistory(updated, { step: firstId }).command, 'MARK-A');

  const launchReply = launch.replace('模式=run', '模式=reply');
  const logB = path.join(folderB, 'task-701.log');
  const fullPrompt = '工作目录：样例目录\n目标：核对原始报表。请仅检查输出。\n\n' +
    '保留原样的长正文。'.repeat(1000) + '\n最后一行。';
  await Promise.all([
    fs.appendFile(sameThread, event('turn_context', { instructions: 'x'.repeat(130000) }) + event('event_msg', {
      type: 'item_completed', item: { type: 'UserMessage', content: [fullPrompt] },
    })),
    fs.writeFile(logB, launchReply + started + `[${now}] 💬 步骤 #1 阶段播报: 我会验证新的导出格式。\n` + outcome),
  ]);
  let titledA;
  for (let attempt = 0; attempt < 20; attempt++) {
    titledA = await agyRunnerLogs(originA, a[0].id);
    if (titledA.promptPreview !== a[0].promptPreview) break;
    await delay(50);
  }
  const titledB = await agyRunnerLogs(originB, b[0].id);
  assert.equal(titledA.promptPreview, '核对原始报表');
  assert.equal((await agyRunnerDetail(titledA)).meta.effort, 'max');
  assert.equal(titledA.promptFull, '');
  const withPrompt = await agyRunnerLogs(originA, a[0].id, { includePrompt: true });
  assert.equal((await agyRunnerDetail(withPrompt)).meta.promptFull, fullPrompt);
  assert.equal(titledB.promptPreview, '我会验证新的导出格式。');
  assert.equal((await agyRunnerLogs(originB, b[0].id, { includePrompt: true })).promptFull, '');
  assert.equal(titledA.taskNumber, '701');
  assert.notEqual(titledA.revision, updated.revision);
  await fs.writeFile(logB, launchReply + `[${now}] 🏷️ 本次任务：复核第二批样本\n` + started + outcome);
  assert.equal((await agyRunnerLogs(originB, b[0].id)).promptPreview, '复核第二批样本');
  await fs.writeFile(logA, launchWithEffort + `[${now}] 🏷️ 本次任务：核对原始报表…\n` + started + outcome);
  const titledRun = await agyRunnerLogs(originA, a[0].id, { includePrompt: true });
  assert.equal(titledRun.promptPreview, '核对原始报表…');
  assert.equal(titledRun.promptFull, fullPrompt);
});
