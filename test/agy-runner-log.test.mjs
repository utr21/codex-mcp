import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { activityDir } from '../scripts/session-activity.mjs';
import { agyRunnerDetail, agyRunnerHistory, agyRunnerLogs } from '../sidecars/monitor/agy-runner-log.mjs';

test('按 AGY 后台日志恢复正在运行和已结束的 Runner，复用会话时隔离内容', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-agy-log-test-'));
  process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
  process.env.CODEX_HOME = path.join(dir, 'codex-home');
  process.env.TMP = process.env.TEMP = process.env.TMPDIR = dir;
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const originA = randomUUID();
  const originB = randomUUID();
  const thread = randomUUID();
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
  await Promise.all([
    fs.writeFile(logA, launch + started + command('MARK-A')),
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
  assert.equal(await agyRunnerLogs(originB, a[0].id), null);
  assert.equal(await agyRunnerLogs('../private', a[0].id), null);
  const current = await agyRunnerLogs(originA, a[0].id);
  const firstId = current.steps[0].idx;
  assert.deepEqual(agyRunnerDetail(current).steps.map(({ command }) => command), ['MARK-A']);
  const { receipt } = (await agyRunnerLogs(originB, b[0].id));
  assert.equal(receipt, '本次执行已完成');
  await fs.appendFile(logA, command('MARK-A-NEW'));
  const updated = await agyRunnerLogs(originA, a[0].id);
  assert.equal(updated.steps[0].idx, firstId);
  const history = agyRunnerHistory(updated, { before: Number.MAX_SAFE_INTEGER, kind: 'command_tools', q: 'mark-a' });
  assert.deepEqual(history.steps.map(({ command }) => command), ['MARK-A', 'MARK-A-NEW']);
  assert.equal(agyRunnerHistory(updated, { step: firstId }).command, 'MARK-A');
});
