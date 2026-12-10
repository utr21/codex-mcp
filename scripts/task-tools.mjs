import { EFFORTS, SANDBOXES } from './codex-exec.mjs';
import { originParameter } from './conversation-origin.mjs';
import { cancelTask, coordinator, newTask, reconcileTask, reviewTask, taskSummary } from './task-lifecycle.mjs';
import { acknowledge, appendMessage, authorize, feed } from './task-messages.mjs';
import { DECISION_TYPES, requestDecision, resolveDecision, taskGates } from './task-gates.mjs';
import { scheduleTask } from './task-runtime.mjs';
import { listTaskRecords, readTask, REQUEST_ID, TASK_ID, TaskError } from './task-store.mjs';

const text = (description, values) => ({ type: 'string', description, ...(values && { enum: values }) });
const int = (description, minimum, maximum) => ({ type: 'integer', description, minimum, maximum });
const flag = (description) => ({ type: 'boolean', description });
const ids = { type: 'array', maxItems: 50, items: text('A message or event UUID.') };
const uuidText = text('A lowercase random UUID v4. Reuse it for transport retries.');
const scope = { task_id: text('Persistent task ID.'), request_key: text('Private coordinator key from creation.') };
const scoped = Object.keys(scope);
const cwd = text('Absolute project directory.');

function tool(name, description, properties, required = []) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

const inbox = {
  ack_ids: { ...ids, description: 'Acknowledge these delivered items before reading.' },
  include_handled: flag('Include acknowledged and expired items.'), limit: int('Maximum returned entries.', 1, 50),
};
const mail = {
  message_id: uuidText, body: text('Message body, at most 4096 bytes.'),
  expires_in_sec: int('Lifetime in seconds, defaults to seven days.', 1, 604_800),
};

export const coordinatorTools = [
  tool('codex_task_create', 'Persist an orchestration task. Use task_control start to dispatch it.', {
    cwd, request_key: uuidText, prompt: text('Task brief for Codex.'),
    backend: text('执行后端（默认 exec）。',['exec','app-server']),
    sandbox: text('Fixed sandbox for this task.', SANDBOXES), model: text('Codex model.'),
    reasoning_effort: text('Codex reasoning effort.', EFFORTS), timeout_sec: int('Active execution limit.', 30, 86_400),
    acceptance: { type: 'object', description: 'Verification commands and artifacts.' },
    independent_review: flag('要求独立验收；必须提供 acceptance_v2，不能关闭全局或项目的独立验收要求。'),
    acceptance_v2:{type:'object',description:'冻结的独立验收计划；缺少可信宿主或必需项未通过则不得接受。'},
    run_id: uuidText, parent_task_id: scope.task_id, parent_request_key: scope.request_key,
    origin_conversation_id: originParameter,
    wake_conversation_id: text('Opt in to one completion notification for this task. Supply only the UUID of the original Antigravity chat authorized by the user.'),
  }, ['cwd', 'prompt', 'request_key']),
  tool('codex_task_status', 'Read task state, check for an orphaned runner and retrieve its receipt.', scope, scoped),
  tool('codex_task_list', 'List recent task summaries scoped to one project directory.', {
    cwd, limit: int('Maximum returned tasks.', 1, 50),
  }, ['cwd']),
  tool('codex_task_control', 'Start, resume, cancel or record independent review of a task.', {
    ...scope, operation: text('Action to perform.', ['start', 'resume', 'cancel', 'accept', 'reject']),
    operation_id: uuidText, evidence: text('Observed evidence for recovery or review.'),
    brief: text('Concise rework or recovery brief.'), dispatch_id: text('Receipt dispatch ID for review.'),
  }, [...scoped, 'operation']),
  tool('codex_task_send', 'Reply to a Codex question or send verification feedback.', {
    ...scope, ...mail, type: text('Message type.', ['answer', 'review_feedback']),
    correlation_id: text('The original question message UUID.'),
  }, [...scoped, 'message_id', 'type', 'body']),
  tool('codex_task_inbox', 'Read and acknowledge persistent task messages or notification events.', {
    ...scope, ...inbox, channel: text('Mailbox to read.', ['messages', 'events']),
  }, scoped),
  tool('codex_task_gate', 'List decisions or resolve a decision within AGY authority.', {
    ...scope, gate_id: text('Decision UUID.'), decision: text('Decision result.', ['approve', 'reject']),
    option: text('Selected option from the original decision.'), note: text('Decision rationale.'),
  }, scoped),
];

export const workerTools = [
  tool('codex_worker_send', 'Send an important progress update, warning or question. A blocking question ends this turn at its safe stop point.', {
    ...mail, type: text('Message type.', ['question', 'task_progress', 'warning']),
    blocking: flag('For questions, wait outside this turn for a reply. Defaults to true.'),
  }, ['message_id', 'type', 'body']),
  tool('codex_worker_inbox', 'Read and acknowledge replies or feedback for this task.', inbox),
  tool('codex_worker_gate', 'Request a decision. A blocking decision stops this turn at its safe boundary.', {
    gate_id: uuidText, decision_type: text('Required decision category.', DECISION_TYPES), question: text('Decision question.'),
    context: text('Relevant context.'), options: { type: 'array', maxItems: 6, items: text('An option.') },
    recommended_option: text('Recommended option from options.'), evidence: text('Observed evidence.'),
    impact: text('Potential effects.'), blocking: flag('Defaults to true. User decisions always block.'),
    expires_in_sec: int('Lifetime in seconds.', 1, 604_800),
  }, ['gate_id', 'decision_type', 'question']),
].map((definition) => ({
  ...definition,
  // These tools only append or acknowledge records inside the authorized task.
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
}));

export function workerContext(env = process.env) {
  const id = env.CODEX_MCP_WORKER_TASK;
  const dispatchId = env.CODEX_MCP_WORKER_DISPATCH;
  const key = env.CODEX_MCP_WORKER_TOKEN;
  if (!TASK_ID.test(id || '') || !REQUEST_ID.test(dispatchId || '') || !REQUEST_ID.test(key || '')) {
    throw new TaskError('缺少本轮任务的执行授权。');
  }
  return { id, actor: { role: 'codex', key, dispatchId } };
}

export async function verifyWorker() {
  const { id, actor } = workerContext();
  authorize(await readTask(id), actor);
}

function untilCancelled(signal) {
  if (signal.aborted) return;
  return new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
}

async function readInbox(id, actor, args) {
  const channel = args.channel || 'messages';
  if (args.ack_ids?.length) await acknowledge(id, actor, channel, args.ack_ids);
  return feed(id, actor, { channel, includeHandled: args.include_handled, limit: args.limit });
}

export async function performTaskTool(name, args, signal) {
  signal.throwIfAborted();
  if (name === 'codex_task_create') return taskSummary(await newTask(args));
  if (name === 'codex_task_list') return (await listTaskRecords({ cwd: args.cwd, limit: args.limit })).map((task) => taskSummary(task));
  if (name.startsWith('codex_worker_')) {
    const { id, actor } = workerContext();
    if (name === 'codex_worker_inbox') return readInbox(id, actor, args);
    if (name === 'codex_worker_gate') {
      const gate = await requestDecision(id, actor, args);
      if (gate.blocking) await untilCancelled(signal);
      return gate;
    }
    const message = await appendMessage(id, actor, args);
    if (message.blocking && message.dispatchId === actor.dispatchId) await untilCancelled(signal);
    return message;
  }

  const { task_id: id, request_key: key } = args;
  const actor = { role: 'agy', key };
  if (name === 'codex_task_status') {
    const gates = await taskGates(id, actor);
    const task = await reconcileTask(id, key);
    coordinator(task, key);
    return { ...taskSummary(task), receipt: task.receipt, verification: task.review || null,
      acceptance: task.options.acceptance || null, gates };
  }
  if (name === 'codex_task_send') return appendMessage(id, actor, args);
  if (name === 'codex_task_inbox') return readInbox(id, actor, args);
  if (name === 'codex_task_gate') return args.gate_id || args.decision
    ? resolveDecision(id, actor, args) : taskGates(id, actor);
  switch (args.operation) {
    case 'start':
    case 'resume':
      return taskSummary(await scheduleTask(id, key, args.operation_id, {
        resume: args.operation === 'resume', evidence: args.evidence, brief: args.brief,
      }));
    case 'cancel':
      return taskSummary(await cancelTask(id, key));
    case 'accept':
    case 'reject':
      return taskSummary(await reviewTask(id, key, args.operation === 'accept', args.evidence, args.dispatch_id));
    default:
      throw new TaskError('未知任务操作。');
  }
}
