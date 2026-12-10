import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import fs from 'node:fs';
import path from 'node:path';
import { SteeringController } from './live-steering.mjs';

const MAX_LINE = 8*1024*1024;
const sandboxTypes = Object.freeze({'read-only':'readOnly','workspace-write':'workspaceWrite','danger-full-access':'dangerFullAccess'});
const bounded = (s,n=1024)=>String(s??'').slice(0,n);
const abortError = (signal)=>signal?.reason instanceof Error?signal.reason:new Error('执行已取消');
const real = p=>fs.realpathSync.native(path.resolve(p));
const pathsEqual=(a,b)=>path.relative(real(a),real(b))==='';
function inside(root,target) { const rel=path.relative(real(root),real(target));return !path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep); }
const permissions=new Set(['item/commandExecution/requestApproval','item/fileChange/requestApproval',
  'item/permissions/requestApproval','execCommandApproval','applyPatchApproval']);
export class AppServerClient extends EventEmitter {
  #child; #id=0; #pending=new Map(); #decoder=new StringDecoder('utf8'); #partial=''; #bytes=0; #dead=null; #timeout; #initialized=false;
  constructor(child,{timeoutMs=15000}={}) {
    super();this.#child=child;this.#timeout=timeoutMs;
    child.stdout.on('data',chunk=>this.#data(Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk)));
    child.on('error',err=>this.#end(err)); child.on('close',(code,signal)=>this.#end(new Error('App Server 已关闭：'+(signal??code))));
    child.stdin.on('error',err=>this.#end(err)); child.stdout.on('error',err=>this.#end(err));
    // Drain but do not persist diagnostic output: it may contain private fields.
    child.stderr?.on('data',()=>{});
  }
  get closed(){return !!this.#dead}
  #end(err) {
    if(this.#dead)return;this.#dead=err;
    for(const p of this.#pending.values()){clearTimeout(p.timer);p.reject(err);}
    this.#pending.clear(); this.emit('disconnected',err);
  }
  #data(chunk) {
    if(this.#dead)return;
    for(let start=0;start<chunk.length;){
      const end=chunk.indexOf(10,start), cut=end<0?chunk.length:end;
      this.#bytes+=cut-start;
      if(this.#bytes>MAX_LINE){this.#end(new Error('App Server 响应行超过限制'));return;}
      this.#partial+=this.#decoder.write(chunk.subarray(start,cut));
      if(end<0)return;
      const line=(this.#partial+this.#decoder.end()).trim();
      this.#partial='';this.#bytes=0;this.#decoder=new StringDecoder('utf8'); start=end+1;
      if(!line)continue;
      let m;try{m=JSON.parse(line);}catch{this.#end(new Error('App Server 返回无效 JSON'));return;}
      if(!m||typeof m!=='object'||Array.isArray(m)){this.#end(new Error('App Server 消息格式错误'));return;}
      if('id' in m && typeof m.method==='string'){
        // No native user-consent bridge in this adapter. Fail closed rather
        // than acknowledging model-generated permission or credential requests.
        const denied=permissions.has(m.method);
        try{this.#write({id:m.id,error:{code:denied?-32001:-32601,message:denied?'用户审批入口不可用，未授权':'此客户端未提供该服务器请求'}});}
        catch(e){this.#end(e);return;}
        this.emit('approvalUnavailable',{method:m.method}); continue;
      }
      if('id' in m){
        const p=this.#pending.get(m.id);if(!p)continue;
        this.#pending.delete(m.id);clearTimeout(p.timer);
        if(m.error) p.reject(Object.assign(new Error(bounded(m.error.message,350)||'App Server 拒绝请求'),{rpcRejected:true,code:m.error.code}));
        else if(Object.hasOwn(m,'result')) p.resolve(m.result);
        else p.reject(new Error('响应缺少 result/error'));
      } else if(typeof m.method==='string') this.emit('notification',m.method,m.params??{});
    }
  }
  #write(m) { if(this.#dead)throw this.#dead;this.#child.stdin.write(JSON.stringify(m)+'\n'); }
  request(method,params={}) {
    if(this.#dead)return Promise.reject(this.#dead);
    if(this.#pending.size>=64)return Promise.reject(new Error('App Server 待确认请求已达上限'));
    const id=++this.#id;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{if(this.#pending.delete(id))reject(new Error('请求超时，投递情况未确认：'+method));},this.#timeout);
      this.#pending.set(id,{resolve,reject,timer});
      try{this.#write({id,method,params});}catch(e){this.#pending.delete(id);clearTimeout(timer);reject(e);}
    });
  }
  async initialize() {
    if(this.#initialized)throw new Error('同一传输不可重复初始化');this.#initialized=true;
    const result=await this.request('initialize',{clientInfo:{name:'antigravity_codex_mcp',title:'Antigravity Codex MCP',version:'1.12.0'}});
    this.#write({method:'initialized'});return result;
  }
  detach(){this.#end(new Error('本次执行控制连接已结束'));}
}

function legacyItem(item) {
  if(!item?.id)return null;
  const t={agentMessage:'agent_message',commandExecution:'command_execution',fileChange:'file_change',mcpToolCall:'mcp_tool_call',webSearch:'web_search',reasoning:'reasoning'}[item.type];
  if(!t)return null;
  return {id:item.id,type:t,status:item.status,
    ...(t==='agent_message'?{text:bounded(item.text,32768)}:{}),
    ...(t==='command_execution'?{command:bounded(item.command,32768),exit_code:item.exitCode,duration_ms:item.durationMs,aggregated_output:bounded(item.aggregatedOutput,8192)}:{}),
    ...(t==='file_change'?{changes:(item.changes??[]).map(({path,kind})=>({path,kind:typeof kind==='object'?kind.type:kind}))}:{}),
    ...(t==='mcp_tool_call'?{server:item.server,tool:item.tool,arguments:item.arguments,duration_ms:item.durationMs}:{}),
    ...(t==='web_search'?{query:item.query}:{}),
    ...(t==='reasoning'?{text:bounded((item.summary??[]).join('\n'),4096)}:{})};
}
function verifyThread(r,opts,wanted) {
  if(!r?.thread?.id || wanted && r.thread.id!==wanted) throw new Error('原会话恢复 ID 不匹配');
  if(!r.cwd || !pathsEqual(opts.cwd,r.cwd))throw new Error('实际工作目录不匹配');
  if(!Object.hasOwn(sandboxTypes,opts.sandbox)||r.sandbox?.type!==sandboxTypes[opts.sandbox])throw new Error('实际沙箱与冻结配置不匹配');
  if(r.sandbox.type!=='dangerFullAccess' && (r.sandbox.networkAccess===true || (r.sandbox.writableRoots??[]).some(root=>!inside(opts.cwd,root))))
    throw new Error('实际网络或目录权限超出冻结范围');
  if(r.approvalPolicy!=='untrusted')throw new Error('App Server 未保留严格审批策略');
  if(opts.model && r.model!==opts.model)throw new Error('实际模型与冻结模型不匹配');
  return r.thread.id;
}
export async function runAppServerTurn(client,opts,{activity}={}) {
  if(!['run','reply'].includes(opts.mode))throw new Error('该任务类型尚不支持 App Server；未自动切换后端');
  if(!Object.hasOwn(sandboxTypes,opts.sandbox))throw new Error('App Server 需要已冻结的有效沙箱');
  let tid,turn,buffer=[],overflow=false,bufferBytes=0,announced=false,readyChain,confirmed=false,reply='',failure='',tokenKey=null,usage,terminal,closed=false;
  let settle;const ended=new Promise(resolve=>{settle=resolve;});
  const control=new SteeringController({backend:'app-server',send:(m,p)=>client.request(m,p),onReceipt:opts.onControlReceipt});
  const event=e=>opts.onEvent?.(e);
  function done(value){if(closed)return;closed=true;settle(value);}
  const disconnected=e=>{control.disconnected();done({unknown:true,error:e.message});};
  const unavailable=({method})=>{failure='执行需要未获授权的交互：'+method;};
  const aborted=()=>{control.disconnected();done({unknown:true,error:abortError(opts.signal).message});};
  function consume(m,p) {
    if(closed || p.threadId!==tid || (p.turnId??p.turn?.id)!==turn)return;
    if(m==='turn/started' && p.turn?.status==='inProgress') {
      if(confirmed)return;confirmed=true;control.bindTurn(tid,turn);event({type:'turn.started',turn_id:turn});
      readyChain=Promise.resolve().then(()=>{if(!closed && !announced){announced=true;return opts.onControlReady?.(control);}})
        .catch(e=>done({unknown:true,error:'控制接线失败：'+bounded(e.message)}));
    } else if(m==='item/completed'||m==='item/started') {
      const item=legacyItem(p.item);
      if(item){event({type:m==='item/completed'?'item.completed':'item.started',item});if(m==='item/completed'&&item.type==='agent_message')reply=bounded(item.text,8192);}
    } else if(m==='thread/tokenUsage/updated' && p.tokenUsage?.last && p.tokenUsage?.total) {
      const u=p.tokenUsage.last,t=p.tokenUsage.total;
      const key=[t.inputTokens,t.cachedInputTokens,t.outputTokens,t.reasoningOutputTokens,t.totalTokens].join(':');
      if(key!==tokenKey) {
        tokenKey=key;usage??={};
        for(const [k,v] of Object.entries({input_tokens:u.inputTokens,cached_input_tokens:u.cachedInputTokens,output_tokens:u.outputTokens,reasoning_output_tokens:u.reasoningOutputTokens,total_tokens:u.totalTokens}))
          if(Number.isSafeInteger(v)&&v>=0)usage[k]=(usage[k]??0)+v;
      }
    } else if(m==='turn/completed') {
      terminal=p.turn?.status;control.finish(tid,turn,terminal);
      if(terminal==='completed'&&!failure)event({type:'turn.completed',usage:usage??null});
      else {failure ||= bounded(p.turn?.error?.message)||'轮次未正常完成：'+terminal;event({type:'turn.failed',message:failure});}
      done({status:terminal});
    }
  }
  function notify(m,p) {
    if(!tid||p.threadId!==tid || !['turn/started','item/completed','item/started','thread/tokenUsage/updated','turn/completed'].includes(m))return;
    try{
      if(!turn){
        const n=Buffer.byteLength(JSON.stringify(p));
        if(buffer.length>=128||bufferBytes+n>2*1024*1024){overflow=true;done({unknown:true,error:'响应前事件过多，无法确认轮次'});}
        else{buffer.push([m,p]);bufferBytes+=n;}
      } else consume(m,p);
    }catch(e){done({unknown:true,error:'事件处理失败：'+bounded(e.message)});}
  }
  client.on('disconnected',disconnected);client.on('approvalUnavailable',unavailable);client.on('notification',notify);
  opts.signal?.addEventListener('abort',aborted,{once:true});
  try {
    opts.signal?.throwIfAborted();await client.initialize();opts.signal?.throwIfAborted();
    const resume=opts.mode==='reply',threadParams={cwd:opts.cwd,sandbox:opts.sandbox,approvalPolicy:'untrusted',...(opts.model&&{model:opts.model})};
    if(resume)threadParams.threadId=opts.threadId;else if(opts.ephemeral)threadParams.ephemeral=true;
    const r=await client.request(resume?'thread/resume':'thread/start',threadParams);tid=verifyThread(r,opts,resume&&opts.threadId);
    control.bindThread(tid);if(activity && !resume)await activity.start(tid);event({type:'thread.started',thread_id:tid});
    opts.signal?.throwIfAborted();
    const input=[{type:'text',text:opts.prompt??''},...(opts.images??[]).map(p=>({type:'localImage',path:path.resolve(opts.cwd,p)}))];
    const start=await client.request('turn/start',{threadId:tid,input,...(opts.effort&&{effort:opts.effort})});
    if(!start?.turn?.id)throw new Error('turn/start 缺少活动轮次 ID');turn=start.turn.id;
    // turn/start assigns an ID. It is not evidence that the turn is active.
    // Only a bound turn/started(inProgress) opens the control window.
    if(!overflow)for(const [m,p] of buffer)consume(m,p);
    buffer=[];const out=await ended;await readyChain; if(out.unknown){failure=out.error;control.disconnected();event({type:'turn.failed',message:failure});}
    return {threadId:tid,turnId:turn,turnCompleted:out.status==='completed',reply,usage:usage??null,errors:failure?[failure]:[],
      code:failure?1:0,failed:!!failure,stopConfirmed:!!terminal,activityUpdate:Promise.resolve(),backend:'app-server',
      runtime:{model:r.model,reportedThreadEffort:r.reasoningEffort??null,requestedTurnEffort:opts.effort??null,sandbox:r.sandbox.type,terminalStatus:terminal??'unknown'}};
  } finally {
    if(announced)await opts.onControlClosed?.(control);control.disconnected();
    opts.signal?.removeEventListener('abort',aborted);client.off('disconnected',disconnected);client.off('approvalUnavailable',unavailable);client.off('notification',notify);
  }
}
export async function runAppServerChild(binary,opts,activity,{env,stopProcessTree}={}) {
  opts.signal?.throwIfAborted();
  const args=[...(opts.workerSettings?['-c',opts.workerSettings.config]:[]),'app-server','--listen','stdio://'];
  const child=spawn(binary.path,args,{cwd:opts.cwd,stdio:['pipe','pipe','pipe'],windowsHide:true,detached:process.platform!=='win32',env});
  const client=new AppServerClient(child);
  const stop=()=>{client.detach();};
  opts.signal?.addEventListener('abort',stop,{once:true});
  try {
    if(opts.onChild)await new Promise((resolve,reject)=>{
      child.once('spawn',()=>Promise.resolve(opts.onChild(child.pid)).then(resolve,reject)); child.once('error',reject);
    });
    return await runAppServerTurn(client,opts,{activity});
  } finally {
    opts.signal?.removeEventListener('abort',stop);client.detach();child.stdin.end();
    if(child.exitCode===null && child.signalCode===null && child.pid){
      let timer;await Promise.race([new Promise(done=>child.once('close',done)),new Promise(done=>{timer=setTimeout(done,600)})]);clearTimeout(timer);
      if(child.exitCode===null && child.signalCode===null) {
        const warning=await stopProcessTree(child);if(warning)opts.onDiagnostic?.(warning);
      }
    }
  }
}
