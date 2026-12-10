import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { openConversationRun } from '../../scripts/conversation-runs.mjs';

const [scenario = 'mixed', amount = '12'] = process.argv.slice(2);
const home = process.env.CODEX_HOME;
const state = process.env.CODEX_MCP_STATE_DIR;
if (process.env.CODEX_LIVE_FIXTURE !== '1' || !home || !state) throw new Error('Isolated fixture directory is required');
const steps = Number(amount);
const now = Date.now();
const iso = new Date(now - 12_000).toISOString();
const thread = '01969d35-2a00-7123-abcd-000000000001';
const cwd = path.join(home, '中文 测试项目');
const conversationIds = ['aabbccdd-0000-4000-8000-000000000001', 'bbcceedd-0000-4000-8000-000000000002'];
const total = { total_tokens: 24800, input_tokens: 22314, cached_input_tokens: 17910, output_tokens: 2486,
  reasoning_output_tokens: 150, cache_write_input_tokens: 0 };
const scopedMetrics = [];
const line = (type, payload, timestamp = iso) => JSON.stringify({ timestamp, type, payload });
const request = (number) => '9600d5e0-0123-4567-89ab-' + String(number).padStart(12, '0');
const states = scenario === 'conversations' ? ['waiting_decision', 'waiting_decision', 'accepted'] :
  scenario === 'mixed' ? ['running', 'waiting_input', 'waiting_decision', 'quota_paused', 'awaiting_review',
  'accepted', 'waiting_retry', 'rejected', 'cancelled'] : scenario === 'many'
  ? Array.from({ length: 45 }, (_, index) => index % 4 ? 'accepted' : 'running') : [scenario];
await fs.mkdir(path.join(home, 'sessions'), { recursive: true, mode: 0o700 });
await fs.mkdir(path.join(state, 'tasks'), { recursive: true, mode: 0o700 });
if (scenario !== 'empty') {
  for (const [index, status] of states.entries()) {
    const id = String(index + 1).padStart(32, '0');
    const dispatchId = request(index + 10);
    const idThread = thread.slice(0, -3) + String(index + 1).padStart(3, '0');
    const title = scenario === 'conversations' ? ['甲对话协同任务', '乙对话协同任务', '旧版无归属任务'][index] :
      ['核对 CSV 导出的字段和测试报告', '确认输入样本的时间范围', '选择测试报告的检查方案', '核查额度恢复后的原会话',
      '校验生成的验收报告', '核对编排流程回执', '恢复基线验证', '复核失败的输出', '取消的任务'][index] || '验证任务 ' + index;
    const completed = ['accepted', 'awaiting_review', 'rejected'].includes(status);
    const history = status === 'waiting_retry';
    const receipt = completed ? {
      dispatchId, at: now - 1000, text: '测试结果\n  node --test\n  退出码 0\n\n预期产物\n  results/report.csv\n\nGit 改动\n  src/export.mjs +8 -2',
      cliExitCode: 0, turnCompleted: true,
    } : null;
    const events = [
      { id: request(100 + index * 10), type: 'task_dispatch', sender: 'runner', recipient: 'agy', at: now - 9000,
        dispatchId, deliveryStatus: 'pending', payload: { reason: '已派发后台任务' } },
      ...(history ? [{ id: request(101 + index * 10), type: 'task_recovery_failed', sender: 'runner', recipient: 'agy',
        at: now - 8200, dispatchId: request(999), deliveryStatus: 'acked', payload: { reason: 'ENOENT 工作目录暂不可用' } }] : []),
      ...(completed ? [{ id: request(102 + index * 10), type: 'task_completed', at: now - 1000,
        dispatchId, sender: 'runner', recipient: 'agy', deliveryStatus: status === 'accepted' ? 'acked' : 'pending',
        payload: { reason: '已生成执行回执', exitCode: 0 } }] : []),
    ];
    const messages = status === 'waiting_input' ? [{
      id: request(160), dispatchId, type: 'question', sender: 'codex', recipient: 'agy', at: now - 3000,
      expiresAt: now + 600_000, deliveryStatus: 'pending', blocking: true, payload: { body: '请确认使用上一轮的 CSV 样本范围。' },
    }] : [];
    const gates = status === 'waiting_decision' ? [{
      id: request(scenario === 'conversations' ? 150 + index : 150), taskId: id, dispatchId, type: 'scope_change',
      question: scenario === 'conversations' ? title + '审批' : '是否扩大验证范围？',
      context: '任务当前仅允许读取临时目录。', options: ['保持原有范围', '由用户提供另一批样本'],
      recommendedOption: '保持原有范围', evidence: '原样本已包含所需字段。', impact: '改变本次验证覆盖范围。',
      requiredApprover: 'user', blocking: true, status: 'pending', createdAt: now - 4500, expiresAt: now + 600_000,
      resolvedAt: null, resolution: null,
    }] : [];
    const folder = path.join(state, 'tasks', id);
    await fs.mkdir(folder, { mode: 0o700 });
    await fs.writeFile(path.join(folder, 'revision-000001.json'), JSON.stringify({
      schemaVersion: 1, revision: 1, id, runId: request(77), cwd, status, attempt: 1, reworks: 0, threadId: idThread,
      ...(scenario === 'conversations' && conversationIds[index] && { originConversationId: conversationIds[index] }),
      createdAt: now - 120_000, updatedAt: now - index * 500, options: {
        prompt: title + '\n\n按任务给出的测试条件核对结果，保存回执。', model: 'gpt-6.2-sol', effort: 'low', sandbox: 'read-only',
      },
      keyHash: 'private-test-key-hash', dispatch: { id: dispatchId, boundary: history ? 'check_effects' : 'stopped', settledAt: now - 1000 },
      quotaPaused: status === 'quota_paused', events, messages, gates, receipt, receipts: receipt ? [receipt] : [],
      lastError: history ? '恢复前请核对文件状态。' : '',
      acceptanceEvidence: completed ? 'passed' : null, wakeConversationId: request(66),
      completionWake: completed ? { status: 'sent', eventId: events.at(-1).id, dispatchId, exitCode: 0 } : null,
      review: status === 'accepted' ? { accepted: true, evidence: '独立执行验收命令，退出码为 0。', at: now - 800, dispatchId } : null,
    }));
    if (scenario === 'conversations' && conversationIds[index]) {
      const capture = await openConversationRun({ originConversationId: conversationIds[index], prompt: title, cwd,
        managedTaskId: id, dispatchId, runId: request(77), source: 'task', model: 'fixture' });
      capture.event({ type: 'thread.started', thread_id: thread });
      capture.event({ type: 'turn.started' });
      const at = new Date().toISOString();
      capture.event({ type: 'item.completed', item: { type: 'agent_message', text: title + '专属执行输出' } });
      if (index === 0) {
        const last = { input_tokens: 100, cached_input_tokens: 80, output_tokens: 2, total_tokens: 102,
          reasoning_output_tokens: 0, cache_write_input_tokens: 0 };
        const cumulative = Object.fromEntries(Object.keys(total).map((key) => [key, total[key] + last[key]]));
        scopedMetrics.push(
          line('event_msg', { type: 'turn_started', turn_id: 'native-a', model_context_window: 32000 }, at),
          line('event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [title] } }, at),
          line('event_msg', { type: 'token_count', info: { total_token_usage: cumulative, last_token_usage: last } }, at));
        await capture.finish('aborted', title + '超时回执');
      } else {
        capture.event({ type: 'turn.completed', usage: { input_tokens: 100 + index, output_tokens: 2 } });
        await capture.finish('completed', title + '回执');
      }
    }
  }
  const lines = [
    line('session_meta', { id: thread, cwd, timestamp: iso }),
    line('turn_context', { model: 'gpt-6.2-sol', effort: 'max' }),
    line('event_msg', { type: 'turn_started', turn_id: 'fixture-turn', model_context_window: 32000 }),
    line('event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [
      { text: '核对 CSV 导出的字段和测试报告。\n\n检查样本输出、运行测试并记录结果。' }] } }),
  ];
  for (let n = 0; n < steps; n++) {
    const item = n % 3 === 0 ? { type: 'AgentMessage', content: [{ text: '已检查样本字段与预期输出，当前步骤 ' + n }] } :
      n % 3 === 1 ? { type: 'CommandExecution', command: 'node --test test/export.test.mjs',
        aggregated_output: 'PASS export fixture ' + n + '\n' + (n === 1 ? '历史检索标记 HISTORY-NEEDLE\n' + '长输出 '.repeat(5000) : ''),
        exit_code: n === 4 ? 2 : 0 } :
      { type: 'FileChange', changes: [{ path: 'src/export.mjs', kind: 'update', added: 8, removed: 2 }] };
    lines.push(line('event_msg', { type: 'item_completed', item }));
  }
  lines.push(line('event_msg', { type: 'token_count', info: { total_token_usage: total, last_token_usage: total,
    model_context_window: 32000 } }));
  if (scenario !== 'running' && scenario !== 'mixed') lines.push(line('event_msg', { type: 'turn_complete',
    turn_id: 'fixture-turn', time_to_first_token_ms: 750, duration_ms: 6600 }, new Date(now - 5400).toISOString()));
  lines.push(...scopedMetrics);
  await fs.writeFile(path.join(home, 'sessions', 'rollout-' + thread + '.jsonl'), lines.join('\n') + '\n');
}

const scope = process.platform === 'win32' ? home.toLowerCase() : home;
const shared = path.join(os.tmpdir(), 'antigravity-codex-mcp-' + createHash('sha256').update(scope).digest('hex').slice(0, 24));
const dir = path.join(shared, 'quota-gates');
await fs.mkdir(dir, { recursive: true, mode: 0o700 });
if (scenario !== 'empty') await fs.writeFile(path.join(dir, createHash('sha256').update(scope).digest('hex').slice(0, 24) + '.json'),
  JSON.stringify({
    paused: scenario === 'quota_paused', updatedAt: now - 6000, observedAt: now - 6500, manual: true,
    reason: '5 小时额度已耗尽', resetsAt: Math.floor(now / 1000) + 3600,
    windows: [{ minutes: 300, remainingPercent: scenario === 'quota_paused' ? 0 : 72, resetsAt: Math.floor(now / 1000) + 3600 },
      { minutes: 10080, remainingPercent: 21, resetsAt: Math.floor(now / 1000) + 86400 }],
  }));
