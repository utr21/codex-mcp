// Pure dispatch decision. A decision has no authority to launch or retry a process.
const channels = Object.freeze(['mcp', 'runner', 'task']);
const foregroundSeconds = 160;
const stateful = Object.freeze([
  ['gates', '决策审批'], ['multiStage', '多阶段执行'], ['recovery', '恢复原任务'],
  ['independentReview', '独立验收'], ['bidirectional', '持续双向通信'], ['persistent', '保存任务状态'],
]);
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
function decision(channel, reason, conflict = false) { return Object.freeze({channel, reason, conflict}); }

/** existingChannel must come from the stored task, never from model-provided notes.
 * Callers MUST NOT dispatch on conflict. This module makes no model or I/O calls.
 */
export function routeExecution(prefs = {}, facts = {}) {
  if (!record(prefs) || !record(facts)) throw new TypeError('路由配置和任务特征必须是对象');
  const channel = prefs.channel ?? 'auto';
  if (channel !== 'auto' && !channels.includes(channel)) throw new TypeError('不支持的执行通道');
  const pinned = facts.existingChannel;
  if (pinned != null && !channels.includes(pinned)) throw new TypeError('无效的原任务通道');
  // Never reroute an existing task, even when the heuristics or policy have changed.
  if (pinned != null) {
    const conflict = channel !== 'auto' && channel !== pinned;
    return decision(pinned, conflict ? '已保存的通道与新请求冲突，不迁移或另行派发' : '沿用已保存的执行通道，不重新派发', conflict);
  }
  if (prefs.independentReview != null && typeof prefs.independentReview !== 'boolean') throw new TypeError('独立验收标志必须是布尔值');
  for (const key of [...stateful.map(row => row[0]), 'longRunning']) {
    if (facts[key] != null && typeof facts[key] !== 'boolean') throw new TypeError('任务特征必须为布尔值：' + key);
  }
  const seconds = facts.estimatedSeconds;
  if (seconds != null && (!Number.isFinite(seconds) || seconds < 0)) throw new TypeError('预计时长必须是非负有限秒数');
  const complexity = facts.complexity;
  if (complexity != null && !['low', 'medium', 'high', 'unknown'].includes(complexity)) throw new TypeError('无法识别任务复杂度');
  const needs = stateful.filter(([key]) => facts[key] === true || (key === 'independentReview' && prefs.independentReview === true)).map(([,label]) => label);
  const long = facts.longRunning === true || (seconds != null && seconds > foregroundSeconds);
  if (channel !== 'auto') {
    if (channel !== 'task' && needs.length) return decision(channel, '手动指定通道不能满足' + needs.join('、') + '，停止派发', true);
    if (channel === 'mcp' && long) return decision(channel, '前台通道与预计运行时长冲突，停止派发', true);
    return decision(channel, '采用显式指定的执行通道');
  }
  if (needs.length) return decision('task', '需要持久协作：' + needs.join('、'));
  if (complexity === 'high') return decision('task', '高复杂度任务优先使用持久协同');
  if (long) return decision('runner', '预计长时间运行，但不需要持久协作');
  if (seconds == null && facts.longRunning !== false && (!complexity || complexity === 'unknown'))
    return decision('mcp', '缺少持续协作或长时任务证据，保守使用前台通道');
  return decision('mcp', '前台可完成，无持久状态要求');
}

// An at-most-once dispatch gate; the pure router above is also usable without this
// gate by callers that only need a preview. Never use a preview as proof of delivery.
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {canonicalDirectory,taskHome,REQUEST_ID} from './task-store.mjs';
import {checkDirectory,THREAD_ID} from './session-activity.mjs';
const sha = s=>createHash('sha256').update(s).digest('hex');
const hashRE=/^[0-9a-f]{64}$/;
function stableJSON(value) {
  // Bounded strict JSON; ignore neither functions nor NaN, and distinguish array order.
  let count=0, chars=0;
  function go(x,depth) {
    if(depth>24 || ++count>20000) throw new Error('请求过大或嵌套过深');
    if(x===null||typeof x==='boolean'||Number.isFinite(x)) return x;
    if(typeof x==='string'){ chars+=x.length; if(chars>1024*1024) throw new Error('请求过大'); return x; }
    if(Array.isArray(x)) return Array.from(x,z=>go(z,depth+1));
    if(typeof x!=='object' || ![Object.prototype,null].includes(Object.getPrototypeOf(x))) throw new TypeError('请求必须是有限 JSON 值');
    const out=Object.create(null);
    for(const key of Object.keys(x).sort()){
      chars+=key.length;if(chars>1024*1024) throw new Error('请求过大');
      Object.defineProperty(out,key,{value:go(x[key],depth+1),enumerable:true});
    }
    return out;
  }
  return JSON.stringify(go(value,0));
}
// The user-defined request is hashed, never written to the ledger. Neither keys nor
// model responses nor arbitrary free-form errors are persisted in this directory.
function cleanRefs(refs={}) {
  const out={};
  if(refs && typeof refs==='object'){
    if(typeof refs.taskId==='string' && /^[a-f0-9]{32}$/.test(refs.taskId)) out.taskId=refs.taskId;
    for(const k of ['threadId','executionId']) if(typeof refs[k]==='string' && THREAD_ID.test(refs[k])) out[k]=refs[k].toLowerCase();
  }
  return out;
}
async function syncDir(root) {
  if(process.platform==='win32') return; // directory fsync is unsupported there.
  const h=await fs.open(root,'r');
  try{await h.sync();}finally{await h.close();}
}
async function install(file,obj) {
  const dir=path.dirname(file), tmp=path.join(dir,'.pending-'+randomUUID()), h=await fs.open(tmp,'wx',0o600);
  try{
    try{await h.writeFile(JSON.stringify(obj));await h.sync();}finally{await h.close();}
    try{await fs.link(tmp,file);}catch(e){if(e.code==='EEXIST')return false;throw e;}
    await syncDir(dir);return true;
  }finally{await fs.unlink(tmp).catch(()=>{});}
}
async function readJSON(file) {
  let stat;
  try{stat=await fs.lstat(file);}catch(e){if(e.code==='ENOENT')return null;throw e;}
  if(!stat.isFile() || stat.isSymbolicLink() || stat.size<2 || stat.size>4096) throw new Error('路由账本记录无效；拒绝重新派发');
  const h=await fs.open(file,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
  try{
    const now=await h.stat();
    if(now.ino!==stat.ino || now.dev!==stat.dev || !now.isFile() || now.size>4096) throw new Error('路由记录已改变');
    const buf=Buffer.alloc(4097);let n=0;
    while(n<buf.length){const part=await h.read(buf,n,buf.length-n,n);if(!part.bytesRead)break;n+=part.bytesRead;}
    if(n<2 || n>4096)throw new Error('无效路由记录长度');
    return JSON.parse(buf.toString('utf8',0,n));
  }finally{await h.close();}
}
/** root is an INTERNAL host override for tests, never a client-supplied MCP argument. */
export function createFileRouteStore(root=taskHome()) {
  const dir=path.join(root,'routed-executions-v1');
  async function slot(key,suffix) {
    if(typeof key!=='string'||!hashRE.test(key)) throw new TypeError('无效路由标识');
    await checkDirectory(root,true);await checkDirectory(dir,true);return path.join(dir,key+'.'+suffix+'.json');
  }
  return Object.freeze({
    async read(key) {
      const claim=await readJSON(await slot(key,'claim'));
      if(!claim)return null;
      if(claim.version!==1 || claim.key!==key || !hashRE.test(claim.fingerprint) || !channels.includes(claim.channel)) throw new Error('路由占用记录无效；拒绝重新派发');
      const outcome=await readJSON(await slot(key,'outcome'));
      if(outcome && (outcome.key!==key || outcome.fingerprint!==claim.fingerprint || outcome.version!==1 ||
        !['returned','unknown','not_started'].includes(outcome.state))) throw new Error('路由完成记录无效；拒绝重新派发');
      return {claim,outcome};
    },
    async reserve(key,claim){return install(await slot(key,'claim'),claim);},
    async finish(key,outcome){if(!(await install(await slot(key,'outcome'),outcome)))throw new Error('路由结果已记录，不得覆盖');}
  });
}

/** Client authorization must be checked upstream. requestId is an idempotency key,
 * not an access token; origin is taken from trusted host context. request must
 * contain ALL explicit business arguments; don't include mutable resolved defaults.
 * A launcher returns {value,refs?}. "returned" means its call returned, NOT that
 * a model ran, a requested action occurred, or acceptance passed. No blind retry.
 */
export async function dispatchRoutedOnce({requestId,cwd,originConversationId=null,request,prefs={},facts={},launchers,store=createFileRouteStore(),signal}={}) {
  if(typeof requestId!=='string'||!REQUEST_ID.test(requestId)) throw new TypeError('需要稳定的小写 UUID v4 派发标识');
  if(originConversationId!==null && (typeof originConversationId!=='string'||!THREAD_ID.test(originConversationId))) throw new TypeError('无效任务来源');
  if(!record(request))throw new TypeError('需要完整的原始请求对象');
  const origin=originConversationId?.toLowerCase()??null, canonical=await canonicalDirectory(cwd);
  const key=sha(stableJSON([canonical,origin,requestId])),fingerprint=sha(stableJSON(request));
  const replay = saved=>{
    if(!saved || saved.claim.fingerprint!==fingerprint) throw new Error('相同请求键的输入摘要冲突或占用记录丢失，停止派发');
    return {state:saved.outcome?.state??'unknown',launched:false,duplicate:true,channel:saved.claim.channel,
      reason:saved.claim.reason,refs:cleanRefs(saved.outcome?.refs),receiptAvailable:!!saved.outcome};
  };
  const prior=await store.read(key);if(prior)return replay(prior);
  const route=routeExecution(prefs,facts);
  if(route.conflict || facts.existingChannel!=null) return {state:route.conflict?'conflict':'existing',launched:false,duplicate:false,...route};
  if(!launchers || !Object.hasOwn(launchers,route.channel) || typeof launchers[route.channel]!=='function') throw new Error('所选执行通道没有已授权的启动器');
  if(signal?.aborted)return {state:'not_started',launched:false,duplicate:false,...route};
  const claim={version:1,key,fingerprint,channel:route.channel,reason:route.reason,at:Date.now()};
  if(!await store.reserve(key,claim)) return replay(await store.read(key));
  // From this point onward NO path launches twice or falls back to another channel.
  if(signal?.aborted){
    await store.finish(key,{version:1,key,fingerprint,state:'not_started',at:Date.now()});
    return {state:'not_started',launched:false,duplicate:false,...route};
  }
  let result;
  try{result=await launchers[route.channel]({request,requestId,cwd:canonical,originConversationId:origin,route,signal});}
  catch{
    try{await store.finish(key,{version:1,key,fingerprint,state:'unknown',at:Date.now()});}catch{}
    return {state:'unknown',launched:true,duplicate:false,...route,detail:'通道未给出可核实的结果；先核查原任务，不得重派'};
  }
  let refs;
  try{
    refs=cleanRefs(result?.refs);
    await store.finish(key,{version:1,key,fingerprint,state:'returned',refs,at:Date.now()});
  }catch{
    return {state:'unknown',launched:true,duplicate:false,...route,detail:'通道已返回，但无法确认落盘；不得重派'};
  }
  return {state:'returned',launched:true,duplicate:false,...route,refs,value:result?.value};
}
