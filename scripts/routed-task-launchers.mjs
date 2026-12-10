import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseAcceptanceTask } from './acceptance-receipt.mjs';
import { freezeAcceptancePlanV2 } from './acceptance-plan-v2.mjs';
import { conversationId } from './conversation-origin.mjs';
import { dispatchRoutedOnce } from './dispatch-router.mjs';
import { effectivePolicy } from './execution-policy.mjs';
import { performTaskTool } from './task-tools.mjs';
import { canonicalDirectory, REQUEST_ID, TASK_ID, safeText, redact, digest } from './task-store.mjs';

const runner = fileURLToPath(new URL('./codex-runner.mjs', import.meta.url));
const keys = new Set(['request_id','cwd','prompt','channel','sandbox','model','reasoning_effort','timeout_sec','backend',
  'origin_conversation_id','acceptance','acceptance_v2','request_key','needs_gates','multi_stage','independent_review',
  'long_running','needs_recovery','bidirectional','persistent','estimated_seconds','complexity']);
const common = ['sandbox','model','reasoning_effort','timeout_sec','backend','acceptance'];
const flag = {needs_gates:'gates',multi_stage:'multiStage',independent_review:'independentReview',
  long_running:'longRunning',needs_recovery:'recovery',bidirectional:'bidirectional',persistent:'persistent'};
const timeout = n => Number.isInteger(n) && n >= 10 && n <= 86400;
const object = x => x !== null && typeof x === 'object' && [Object.prototype,null].includes(Object.getPrototypeOf(x));
const chosen = (args, subset) => Object.fromEntries(subset.filter(x=>args[x]!==undefined).map(x=>[x,args[x]]));

function normalizedArgs(raw) {
  if (!object(raw)) throw new TypeError('派发参数必须是 JSON 对象');
  for (const k of Object.keys(raw)) if (!keys.has(k)) throw new TypeError('不支持的派发参数：'+k);
  if (typeof raw.request_id !== 'string' || !REQUEST_ID.test(raw.request_id)) throw new TypeError('request_id 必须为随机小写 UUID v4');
  if (raw.request_key !== undefined && (typeof raw.request_key !== 'string' || !REQUEST_ID.test(raw.request_key) || raw.request_key===raw.request_id))
    throw new TypeError('request_key 必须为与 request_id 不同的私有 UUID v4；只由协调者保管');
  if (raw.origin_conversation_id!==undefined&&!conversationId(raw.origin_conversation_id)) throw new TypeError('无效发起对话 ID');
  if (raw.timeout_sec!==undefined&&!timeout(raw.timeout_sec)) throw new TypeError('无效任务时限');
  if (raw.model!==undefined&&(typeof raw.model!=='string'||!/^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(raw.model))) throw new TypeError('无效模型标识');
  for (const [key, vals] of Object.entries({
    sandbox:['read-only','workspace-write','danger-full-access'],backend:['exec','app-server'],
    reasoning_effort:['low','medium','high','xhigh','max','ultra'],
    channel:['auto','mcp','runner','task'],complexity:['low','medium','high','unknown']
  })) if (raw[key]!==undefined&&!vals.includes(raw[key])) throw new TypeError('无效派发字段：'+key);
  for(const k of Object.keys(flag)) if(raw[k]!==undefined&&typeof raw[k]!=='boolean') throw new TypeError('任务特征必须是布尔值：'+k);
  if(raw.estimated_seconds!==undefined&&(!Number.isFinite(raw.estimated_seconds)||raw.estimated_seconds<0)) throw new TypeError('无效预计任务时长');
  if(raw.acceptance_v2!==undefined&&!object(raw.acceptance_v2)) throw new TypeError('新版验收计划必须是对象');
  const prompt=safeText(raw.prompt,'prompt',32768,{secrets:raw.request_key?[raw.request_key]:[]});
  // Validate against the legacy parser before reserving. Never execute acceptance commands here.
  parseAcceptanceTask(prompt,'run',raw.acceptance);
  return {...chosen(raw,keysToPersist),prompt};
}
const keysToPersist=[...keys].filter(x=>!['cwd','request_id','origin_conversation_id','prompt'].includes(x));

// Production starts only the bundled Runner. No caller-provided shell command, executable
// or cwd override. Admission below says only that the OS spawned it and input was handed off.
export function spawnBundledRunner({cwd,argv,stdin,signal},spawnProcess=spawn) {
  if(signal?.aborted) return Promise.resolve({status:'not_started'});
  return new Promise((resolve,reject)=>{
    let child,started=false,settled=false,watch;
    const finish=(err,value)=>{
      if(settled)return;settled=true;clearTimeout(watch);signal?.removeEventListener('abort',abort);
      if(started)child.unref();
      if(err)reject(err);else resolve(value);
    };
    const unknown=()=>finish(new Error('Runner 已可能启动，stdin 或回执未确认'));
    const abort=()=>unknown();
    try{child=spawnProcess(process.execPath,[runner,...argv],{cwd,shell:false,windowsHide:true,detached:true,stdio:['pipe','ignore','ignore']});}
    catch{return finish(null,{status:'admission_failed'});}
    child.once('error',()=>started?unknown():finish(null,{status:'admission_failed'}));
    child.once('exit',()=>{if(!settled)unknown();});
    if(!child.stdin) return unknown();
    child.stdin.on('error',unknown);
    child.once('spawn',()=>{
      started=true;
      if(settled){
        // If the caller left before admission, do not send the task body.
        child.stdin.destroy();
        child.unref();
        return;
      }
      if(signal?.aborted){child.stdin.destroy();return unknown();}
      child.stdin.end(stdin,'utf8',error=>{
        if(error)return unknown();
        finish(null,{status:'process_spawned',pid:Number.isSafeInteger(child.pid)?child.pid:null});
      });
    });
    watch=setTimeout(unknown,10_000);watch.unref?.();
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)abort();
  });
}

const fence=String.fromCharCode(96).repeat(3);
const runnerPrompt=(prompt,acceptance)=>acceptance===undefined?prompt:
  [prompt,'',fence+'codex-acceptance',JSON.stringify(acceptance),fence,''].join('\n');
function runnerInput(request,cwd,origin,signal){
  const argv=['--mode','run','--cwd',cwd];
  for(const [key,arg] of Object.entries({sandbox:'--sandbox',model:'--model',reasoning_effort:'--effort',timeout_sec:'--timeout',backend:'--backend'}))
    if(request[key]!==undefined)argv.push(arg,String(request[key]));
  if(origin)argv.push('--origin-conversation-id',origin);
  return {cwd,argv,stdin:runnerPrompt(request.prompt,request.acceptance),signal};
}

export function createRoutedTaskLaunchers({
  invokeMcpRun, invokeTaskTool=performTaskTool, spawnRunner=spawnBundledRunner, request={}, independentRequired=false
}={}) {
  const launchers={};
  if(typeof invokeMcpRun==='function' && (request.timeout_sec===undefined||request.timeout_sec<=160)){
    launchers.mcp=async ({request,cwd,originConversationId,signal})=>{
      signal?.throwIfAborted();
      const value=await invokeMcpRun({cwd,prompt:request.prompt,...chosen(request,common),
        ...(originConversationId&&{origin_conversation_id:originConversationId})},signal);
      if(!Array.isArray(value?.content))throw Error('MCP 入口未返回可识别的回执');
      const isError=value.isError===true;
      const content=value.content.filter(c=>c?.type==='text'&&typeof c.text==='string').map(c=>({type:'text',
        text:redact(c.text,request.request_key?[request.request_key]:[])}));
      return {value:{status:isError?'mcp_reported_error':'mcp_reply',isError,content}};
      // Free-text legacy receipts are not parsed into authoritative identifiers.
    };
  }
  if(typeof spawnRunner==='function' && (request.timeout_sec===undefined||request.timeout_sec>=30)){
    launchers.runner=async ({request,cwd,originConversationId,signal})=>{
      signal?.throwIfAborted();
      const value=await spawnRunner(runnerInput(request,cwd,originConversationId,signal));
      if(!['process_spawned','admission_failed','not_started'].includes(value?.status)) throw Error('无法核实后台 Runner 的启动状态');
      return {value:{status:value.status,pid:value.status==='process_spawned'&&Number.isSafeInteger(value.pid)?value.pid:null}};
    };
  }
  if(typeof invokeTaskTool==='function' && typeof request.request_key==='string' && REQUEST_ID.test(request.request_key)
    && (request.timeout_sec===undefined||request.timeout_sec>=30)){
    launchers.task=async ({request,cwd,originConversationId,signal,requestId})=>{
      const stepSignal=signal??new AbortController().signal;
      stepSignal.throwIfAborted();
      const coordinatorKey=request.request_key;
      const created=await invokeTaskTool('codex_task_create',{cwd,prompt:request.prompt,request_key:coordinatorKey,
        ...chosen(request,[...common,'acceptance_v2']),...(independentRequired&&{independent_review:true}),
        ...(originConversationId&&{origin_conversation_id:originConversationId})},stepSignal);
      if(typeof created?.task_id!=='string'||!TASK_ID.test(created.task_id))throw Error('持久任务创建记录缺少可验证 ID');
      // Distinct operators still cannot start the same task twice; original task-store
      // dispatch lock verifies both the coordinator key and stable operation_id.
      const started=await invokeTaskTool('codex_task_control',{task_id:created.task_id,request_key:coordinatorKey,
        operation:'start',operation_id:requestId},stepSignal);
      if(started?.task_id!==created.task_id)throw Error('持久任务派发回执不匹配');
      const refs={taskId:created.task_id,...(conversationId(started.thread_id)&&{threadId:conversationId(started.thread_id)})};
      return {refs,value:{task_id:created.task_id,dispatch_id:conversationId(started.dispatch_id),thread_id:refs.threadId??null,
        status:typeof started.status==='string'&&/^[a-z_]{1,40}$/.test(started.status)?started.status:null}};
    };
  }
  return Object.freeze(launchers);
}

/** Host calls this only for a new authorized task. Existing resumes stay on the
 * exact old channel, with their already-bound identifiers and original policy.
 * No entry point or callback can be changed via JSON arguments.
 */
export async function dispatchNewCodexTask(args, {
  invokeMcpRun, invokeTaskTool, spawnRunner, store, resolvePolicy=effectivePolicy, signal
}={}) {
  const request=normalizedArgs(args);
  const cwd=await canonicalDirectory(args.cwd);
  const origin=args.origin_conversation_id===undefined?null:conversationId(args.origin_conversation_id);
  const facts=Object.fromEntries(Object.entries(flag).filter(([k])=>request[k]!==undefined).map(([k,v])=>[v,request[k]]));
  if(request.estimated_seconds!==undefined)facts.estimatedSeconds=request.estimated_seconds;
  if(request.complexity!==undefined)facts.complexity=request.complexity;
  if(request.acceptance_v2!==undefined)facts.independentReview=true;
  if(request.timeout_sec>160)facts.longRunning=true;
  const explicit={channel:request.channel,model:request.model,effort:request.reasoning_effort,
    sandbox:request.sandbox,backend:request.backend};
  const policy=await resolvePolicy('mcp',cwd,explicit,{},facts);
  if(!object(policy?.values))throw Error('无法解析任务执行策略');
  const independentRequired=policy.values.independentReview===true||facts.independentReview===true;
  if(independentRequired){
    if(request.acceptance_v2===undefined)throw new TypeError('任务要求独立验收；派发前必须提供可冻结的 acceptance_v2 计划。');
    // 预留账本前先执行同一纯验证。只有创建任务才持久化冻结结果；这里不执行检查或命令。
    const taskId=digest(cwd+'\0'+(request.request_key??'')).slice(0,32);
    freezeAcceptancePlanV2(request.acceptance_v2,{taskId,threadId:null});
  }
  const launchers=createRoutedTaskLaunchers({invokeMcpRun,invokeTaskTool,spawnRunner,request,independentRequired});
  return dispatchRoutedOnce({requestId:args.request_id,cwd,originConversationId:origin,request,prefs:policy.values,facts,launchers,store,signal});
}
