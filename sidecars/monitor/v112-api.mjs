import { createHash } from 'node:crypto';
import { readLayers, effectivePolicy, savePolicyLayer } from '../../scripts/execution-policy.mjs';
import { TASK_ID, TaskError, canonicalDirectory, readTask } from '../../scripts/task-store.mjs';
import { isInScope } from './conversation-scope.mjs';
import { submitLiveControl } from '../../scripts/live-control-store.mjs';

const revisionOf = (layers) => createHash('sha256').update(JSON.stringify(layers)).digest('hex');
const validMethod = (req) => req.headers['sec-fetch-site'] !== 'cross-site' &&
  /^application\/json(?:;|$)/i.test(req.headers['content-type'] || '');
const recordObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
let configWrites = Promise.resolve();

async function taskFor(id, scope) {
  if (scope.value !== 'conversation' || typeof id !== 'string' || !TASK_ID.test(id)) return null;
  const task = await readTask(id);
  return task && isInScope(task.originConversationId, scope) ? task : null;
}

export async function readV112Body(req, res, json) {
  if (!validMethod(req)) {
    json(res, 403, {error:'仅允许已认证的同源侧栏 JSON 请求。'});
    return null;
  }
  let bytes = 0;
  const parts = [];
  for await (const value of req) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    bytes += chunk.length;
    if (bytes > 16384) {
      json(res, 413, {error:'请求体超过限制。'});
      return null;
    }
    parts.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (recordObject(parsed)) return parsed;
  } catch {}
  json(res, 400, {error:'无效 JSON 对象。'});
  return null;
}

async function responseFor(task, cwd, layers) {
  return {
    layers,
    effective: task.options?.executionPolicy || await effectivePolicy('task', cwd),
    canWrite: true,
    version: 1,
    revision: revisionOf(layers),
  };
}

export async function v112Config(req, res, url, scope, json) {
  if (req.method !== 'GET' && req.method !== 'POST') return json(res, 405,{error:'不支持的请求方法。'},{Allow:'GET, POST'});
  const body = req.method === 'POST' ? await readV112Body(req, res, json) : null;
  if (req.method === 'POST' && !body) return;
  const id = body ? body.task_id : url.searchParams.get('task_id');
  const task = await taskFor(id, scope);
  if (!task) return json(res, 404,{error:'当前对话没有匹配的任务。'});
  if (body && (Object.keys(body).some((key) => !['task_id','scope','values','revision'].includes(key)) ||
      !['global','project'].includes(body.scope) || !recordObject(body.values) ||
      typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision))) {
    return json(res, 400,{error:'配置保存参数无效。'});
  }
  try {
    const cwd = await canonicalDirectory(task.cwd);
    if (!body) return json(res, 200,await responseFor(task,cwd,await readLayers(cwd)));
    // 排队只约束本宿主；底层保存另有文件锁，并拒绝链接及异常文件。
    const prior = configWrites;
    let done;
    configWrites = new Promise((resolve) => { done = resolve; });
    await prior;
    try {
      const layers = await readLayers(cwd);
      if (revisionOf(layers) !== body.revision) return json(res, 409,{error:'读到的配置已经过期，请刷新后再保存。'});
      const permission = ['read-only','workspace-write','danger-full-access'];
      const before = layers[body.scope]?.sandbox;
      const after = body.values.sandbox;
      const inherited = body.scope === 'project' ? layers.global?.sandbox : undefined;
      const baseline = before || inherited || 'danger-full-access';
      if ((before && after === undefined) ||
          (after !== undefined && (!permission.includes(after) || permission.indexOf(after) > permission.indexOf(baseline)))) {
        return json(res,403,{error:'这里不能扩大已有沙箱权限或移除权限限制；配置未保存。'});
      }
      await savePolicyLayer(cwd, body.scope, body.values);
      return json(res, 200,await responseFor(task,cwd,await readLayers(cwd)));
    } finally { done(); }
  } catch {
    return json(res, 409,{error:'配置无法读取或保存；原任务已冻结的执行配置不会改变。'});
  }
}

export async function v112Control(req, res, scope, json) {
  if (req.method !== 'POST') return json(res,405,{error:'不支持的请求方法。'},{Allow:'POST'});
  const body = await readV112Body(req,res,json);
  if (!body) return;
  if (Object.keys(body).some(key=>!['task_id','action','request_id','thread_id','turn_id','dispatch_id','instruction'].includes(key))) {
    return json(res,400,{error:'动态干预参数无效。'});
  }
  const task = await taskFor(body.task_id,scope);
  if (!task) return json(res,404,{error:'当前对话没有匹配的任务。'});
  try {
    return json(res,202,await submitLiveControl(task.id,scope.origin,body));
  } catch (error) {
    return json(res,409,{error: error instanceof TaskError ? error.message : '动态干预未确认登记。请刷新状态，不要重复提交。'});
  }
}
