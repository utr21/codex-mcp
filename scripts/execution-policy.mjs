import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { routeExecution } from './dispatch-router.mjs';
import { cachedModels, validateCatalogChoice } from './model-catalog.mjs';
import { codexHome } from './session-activity.mjs';

const ranks = ['read-only', 'workspace-write', 'danger-full-access'];
const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const routes = ['auto', 'mcp', 'runner', 'task'];
const boolean = v => typeof v === 'boolean';
const fields = Object.freeze({
  model: v => v === null || (typeof v === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(v)),
  effort: v => v === null || efforts.includes(v), sandbox: v => ranks.includes(v),
  channel: v => routes.includes(v), backend: v => ['exec','app-server'].includes(v), timeoutSec: v => Number.isInteger(v) && v >= 10 && v <= 86400,
  maxReworks: v => Number.isInteger(v) && v >= 0 && v <= 3,
  handoff: boolean, independentReview: boolean
});
function validate(value, layer) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(layer + ' 配置须为对象');
  for (const [key, v] of Object.entries(value)) {
    if (!Object.hasOwn(fields, key) || !fields[key](v)) throw new Error(layer + ' 非法配置字段：' + key);
  }
  return value;
}
export function configFiles(cwd) {
  return { global: path.join(codexHome(), 'codex-mcp-config.json'),
    project: path.join(cwd, '.codex-mcp.json') };
}
async function boundedRead(root, file) {
  let st;
  try { st = await fs.lstat(file); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  if (st.isSymbolicLink() || !st.isFile() || st.size > 16384) throw new Error('配置必须是常规小文件：' + file);
  const realRoot = await fs.realpath(root);
  const real = await fs.realpath(file);
  if (path.dirname(real) !== realRoot) throw new Error('配置路径越界');
  const h = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const actual = await h.stat(); if (!actual.isFile() || actual.dev !== st.dev || actual.ino !== st.ino) throw new Error('读取时配置已改变');
    const buf = Buffer.alloc(16385); let n = 0;
    while (n < buf.length) { const {bytesRead} = await h.read(buf, n, buf.length-n, n); if (!bytesRead) break; n += bytesRead; }
    if (n > 16384) throw new Error('配置过大');
    const config = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(buf.subarray(0,n)));
    return validate(config, '磁盘');
  } finally { await h.close(); }
}
export async function readLayers(cwd) {
  const files = configFiles(cwd);
  const [global, project] = await Promise.all(Object.values(files).map(file => boundedRead(path.dirname(file), file)));
  return {global, project};
}
export { routeExecution } from './dispatch-router.mjs';
export function resolvePolicy(entry, layers = {}, facts = {}) {
  if (!['mcp','runner','task'].includes(entry)) throw new Error('未知执行入口');
  const foreground = entry === 'mcp';
  const values = {model:foreground?null:'gpt-6.2-sol', effort:foreground?null:'max', channel:'auto', backend:'exec',
    sandbox:'danger-full-access', timeoutSec:foreground?160:1800, maxReworks:3, handoff:true, independentReview:false};
  const sources = Object.fromEntries(Object.keys(values).map(k => [k,'default']));
  for (const layer of ['global','project','confirmed','explicit']) {
    const config = validate(layers[layer] ?? {}, layer);
    for (const [k,v] of Object.entries(config)) {
      // 权限只能收紧。项目文件、任务设置或提示词不能覆盖更严格的权限上限。
      if (k === 'sandbox' && ranks.indexOf(v) > ranks.indexOf(values.sandbox)) continue;
      // 项目文件不是对替换执行后端的用户授权；必须由用户全局设置或本次调用显式选择。
      if (k === 'backend' && layer === 'project' && v !== 'exec' && values.backend !== v) continue;
      // 独立验收是约束，不是可被更低信任层或本次请求关闭的偏好。
      if (k === 'independentReview' && values.independentReview && !v) continue;
      values[k] = v; sources[k] = layer;
    }
  }
  if (foreground && values.timeoutSec > 160) { values.timeoutSec = 160; sources.timeoutSec='foreground-limit'; }
  if (!foreground && values.timeoutSec < 30) throw new Error('后台执行时限不能低于 30 秒');
  const route = routeExecution(values, facts);
  return Object.freeze({schemaVersion:1, entry, values:Object.freeze(values), sources:Object.freeze(sources), route:Object.freeze(route),
    executionObserved:false, subagentCountSupported:false});
}
// 仅供受信任的宿主设置界面调用。配置不能启动任务，也不能改变已冻结的任务。
export async function savePolicyLayer(cwd, scope, value) {
  if (!['global','project'].includes(scope)) throw new Error('未知配置层');
  const chosen = validate(value,scope);
  const file = configFiles(cwd)[scope], parent = path.dirname(file);
  const json = JSON.stringify(chosen,null,2)+'\n';
  if (Buffer.byteLength(json) > 16384) throw new Error('配置过大');
  const parentInfo = await fs.lstat(parent);
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) throw new Error('配置目录不受信任');
  const lock = file + '.lock', temp = path.join(parent,'.codex-mcp-config-' + randomUUID() + '.tmp');
  const locker = await fs.open(lock,'wx',0o600);
  let tmp;
  try {
    // 不改写现有的符号链接、大文件或格式不符的文件。
    await boundedRead(parent,file);
    tmp = await fs.open(temp,'wx',0o600);
    await tmp.writeFile(json); await tmp.sync(); await tmp.close(); tmp=null;
    await fs.rename(temp,file);
  } finally {
    if(tmp) await tmp.close().catch(()=>{});
    await fs.unlink(temp).catch(e=>{if(e.code!=='ENOENT') throw e;});
    await locker.close(); await fs.unlink(lock);
  }
  return {scope, saved:true};
}
export function defined(values) { return Object.fromEntries(Object.entries(values).filter(([,v]) => v !== undefined)); }
export async function effectivePolicy(entry, cwd, explicit = {}, confirmed = {}, facts = {}) {
  const policy = resolvePolicy(entry, {...await readLayers(cwd), explicit:defined(explicit), confirmed}, facts);
  const modelEvidence = validateCatalogChoice(policy.values.model,policy.values.effort,await cachedModels());
  return Object.freeze({...policy,modelEvidence:Object.freeze(modelEvidence)});
}
