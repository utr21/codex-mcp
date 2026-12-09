import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { processIdentity } from '../../scripts/process-identity.mjs';

const args = process.argv.slice(2);
const out = (row) => console.log(JSON.stringify(row));
async function trace(row) {
  await fs.appendFile(process.env.TEST_CODEX_TRACE, JSON.stringify(row) + '\n');
}

async function trackFixtureProcess(pid) {
  const identity = await processIdentity(pid);
  if (!identity) throw Error('Could not identify fixture process ' + pid);
  await trace({ kind: 'fixture_process', identity });
}

if (args.includes('--version')) console.log('codex-cli 9.9.9');
else if (args[0] === 'login') console.log('Logged in using ChatGPT (fixture)');
else if (args.includes('app-server')) {
  await trackFixtureProcess(process.pid);
  for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const req = JSON.parse(line);
    if (req.method === 'initialize') out({ id: req.id, result: {} });
    if (req.method === 'account/rateLimits/read') {
      const used = Number(await fs.readFile(process.env.TEST_CODEX_QUOTA, 'utf8'));
      await trace({ kind: 'quota', used });
      out({ id: req.id, result: { rateLimits: { primary: {
        usedPercent: used, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 1800,
      } } } });
    }
  }
} else {
  await trackFixtureProcess(process.pid);
  let prompt = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) prompt += chunk;
  const worker = process.env.CODEX_MCP_WORKER_TASK;
  const resuming = args.includes('resume');
  const thread = resuming ? args.at(-2) : '01999999-1654-7abc-8def-' + (worker?.slice(0, 12) || '0123456789ab');
  await trace({ kind: 'turn', task: worker || null, thread, resuming, sandbox: args[args.indexOf('-s') + 1], review: args.includes('review') });
  out({ type: 'thread.started', thread_id: thread });
  out({ type: 'turn.started' });
  let bridge;
  try {
    if (worker && (resuming || /\b(?:QUESTION|TECH_GATE|USER_GATE|EXPIRING_GATE|DRAIN_GATE)\b/.test(prompt))) {
      bridge = spawn(process.execPath, [process.env.TEST_CODEX_SERVER, '--task-worker'], { windowsHide: true });
      bridge.stderr.resume();
      bridge.stdin.on('error', () => {});
      await once(bridge, 'spawn');
      await trackFixtureProcess(bridge.pid);
      let seq = 0;
      const requests = new Map();
      const lines = readline.createInterface({ input: bridge.stdout });
      lines.on('line', (line) => {
        const row = JSON.parse(line);
        requests.get(row.id)?.(row);
      });
      const rpc = (method, params) => new Promise((resolve, reject) => {
        const id = ++seq;
        requests.set(id, (res) => {
          requests.delete(id);
          if (res.error || res.result?.isError) reject(Error(res.error?.message || res.result.content[0].text));
          else resolve(res.result);
        });
        bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
      const tool = async (name, params) => JSON.parse((await rpc('tools/call', { name, arguments: params })).content[0].text);
      await rpc('initialize', { protocolVersion: '2025-11-25' });
      if (resuming) {
        const history = (await fs.readFile(process.env.TEST_CODEX_TRACE, 'utf8')).trim().split('\n').map(JSON.parse);
        const earlier = history.find((row) => row.kind === 'request_question' && row.task === worker);
        if (earlier) {
          const repeated = await tool('codex_worker_send', { message_id: earlier.id, type: 'question', body: '请选择导出格式。' });
          if (repeated.id !== earlier.id || !repeated.answeredBy) throw Error('Question replay lost its original reply.');
        }
        const messages = await tool('codex_worker_inbox', {});
        if (messages.length) {
          await tool('codex_worker_inbox', { ack_ids: messages.map((item) => item.id) });
          await trace({ kind: 'read_inbox', task: worker, thread, messages: messages.map((item) => ({
            id: item.id, type: item.type, payload: item.payload,
          })) });
        }
      } else if (prompt.includes('QUESTION')) {
        const id = randomUUID();
        await trace({ kind: 'request_question', id, task: worker });
        await tool('codex_worker_send', { message_id: id, type: 'question', body: '请选择导出格式。' });
        throw Error('Blocking message returned while the original turn was running.');
      } else {
        const id = randomUUID();
        await trace({ kind: 'request_gate', id, task: worker });
        const draining = prompt.includes('DRAIN_GATE');
        if (draining) out({ type: 'item.started', item: { id: 'active-command', type: 'command_execution', command: 'fixture checks' } });
        const drainMs = prompt.includes('HANG_BEFORE_CHECKPOINT') ? 60_000 : 1250;
        const completion = draining ? delay(drainMs).then(async () => {
          await trace({ kind: 'command_closed', task: worker });
          out({ type: 'item.completed', item: {
            id: 'active-command', type: 'command_execution', command: 'fixture checks', status: 'completed', exit_code: 0,
          } });
        }) : Promise.resolve();
        await Promise.all([tool('codex_worker_gate', {
          gate_id: id, decision_type: prompt.includes('USER_GATE') ? 'permissions' : 'technical',
          question: '<img src=x onerror=alert(1)> 选择验收方案', options: ['A', 'B'], recommended_option: 'A',
          ...(prompt.includes('EXPIRING_GATE') && { expires_in_sec: 3 }),
        }), completion]);
        throw Error('Blocking gate returned while the original turn was running.');
      }
    }

    if (!resuming && prompt.includes('HANG')) {
      await trace({ kind: 'hanging', task: worker });
      await delay(60_000);
    }
    if (prompt.includes('SLOW')) await delay(850);
    if (prompt.includes('WRITE_ARTIFACT')) {
      await fs.writeFile('验收产物.txt', 'result\n');
      out({ type: 'item.started', item: { type: 'command_execution', id: 'check-1', command: 'fixture checks' } });
      out({ type: 'item.completed', item: { type: 'command_execution', id: 'check-1', command: 'fixture checks',
        status: 'completed', exit_code: prompt.includes('BAD_CHECK') ? 9 : 0 } });
    }
    if (!resuming && prompt.includes('QUOTA_DURING_TURN')) {
      if (prompt.includes('AFTER_EXTERNAL_ACTION')) {
        const item = { type: 'command_execution', id: 'external-1', command: 'fixture external action' };
        out({ type: 'item.started', item });
        await trace({ kind: 'external_action', task: worker });
        out({ type: 'item.completed', item: { ...item, status: 'completed', exit_code: 0 } });
      }
      await fs.writeFile(process.env.TEST_CODEX_QUOTA, '100');
      out({ type: 'turn.failed', error: { message: 'usage_limit_reached' } });
      process.exitCode = 75;
    } else {
      const marker = /SCOPE_[A-Z]+/.exec(prompt)?.[0];
      out({ type: 'item.completed', item: { type: 'agent_message', text: marker || 'Fixture task completed.' } });
      const input = marker === 'SCOPE_RUNNER' ? 111 : marker === 'SCOPE_MCP' ? 222 : 1;
      if (!prompt.includes('NO_TURN_EVENT')) out({ type: 'turn.completed', usage: { input_tokens: input, output_tokens: 1 } });
    }
  } finally { bridge?.stdin.end(); }
}
