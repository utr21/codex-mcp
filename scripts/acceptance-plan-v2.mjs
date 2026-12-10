// 声明式验收 v2。可信宿主必须由控制层注入，不得反序列化任务输入充当宿主。
import path from 'node:path';
import fs from 'node:fs/promises';
import { constants as fc } from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const independentHosts = new WeakSet();
const own = (x,k) => Object.hasOwn(x,k);
const plain = x => x !== null && typeof x === 'object' && [Object.prototype,null].includes(Object.getPrototypeOf(x));
const MAX_TEXT = 2 * 1024 * 1024, MAX_HASH = 128 * 1024 * 1024;
const TYPES = {
  file:['path','minBytes','maxBytes','minMtimeMs','maxMtimeMs'], sha256:['path','expected'],
  json:['path','pointer','expected','valueType','requiredKeys'], number:['path','pointer','expected','absTol','relTol'],
  csv:['path','headers','minRows','maxRows','rows','cell'],
  git_scope:['allow','forbid','baseRef'], command:['ref','exitCode','timeoutMs','maxOutputBytes']
};
function req(v,msg) { if(!v) throw new TypeError(msg); }
function shape(x, keys) { req(plain(x) && Object.keys(x).every(k=>keys.includes(k)), '字段不存在或结构不符合验收协议'); }
function line(x,max=256) { return typeof x==='string' && x.trim().length>0 && x.length<=max && !/[\x00-\x1f\x7f]/.test(x); }
const integer=(n,min=0,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
function uniqueStrings(a,max=32){return Array.isArray(a)&&a.length<=max&&a.every(s=>line(s))&&new Set(a).size===a.length;}
const tag=s=>line(s,128)&&/^[a-zA-Z0-9_.:-]+$/.test(s);
function rel(s,dir=false){
  req(line(s,768)&&!s.includes('\\')&&!s.includes(':')&&!path.posix.isAbsolute(s)&&!path.win32.isAbsolute(s),'仅允许工作区内的相对路径，分隔符为 /');
  const parts=(dir&&s.endsWith('/')?s.slice(0,-1):s).split('/');
  req(parts.every(p=>p&&p!=='.'&&p!=='..'&&p.toLowerCase()!=='.git'&&!/[. ]$|[<>"|?*]/.test(p)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)),'路径无效或超出授权工作区');
  return s;
}
function enc(v,depth=0,budget={n:0}){
  req(++budget.n<=15000&&depth<=18,'验收对象过大或过深');
  if(Array.isArray(v)) return '['+v.map(x=>enc(x,depth+1,budget)).join(',')+']';
  if(plain(v)) return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+enc(v[k],depth+1,budget)).join(',')+'}';
  req(v===null||typeof v==='boolean'||typeof v==='string'&&v.length<=16384||Number.isFinite(v),'仅允许有限的 JSON 值');
  return JSON.stringify(v);
}
function freezeTree(v) { if(v&&typeof v==='object') { for(const x of Object.values(v)) freezeTree(x); Object.freeze(v); } return v; }
function hash(x){return createHash('sha256').update(x).digest('hex');}
function validateCheck(c){
  req(plain(c)&&own(TYPES,c.type)&&tag(c.id),'检查项类型或 ID 无效'); shape(c,['type','id','required',...TYPES[c.type]]);
  req(!own(c,'required')||typeof c.required==='boolean','required 应为布尔值');
  if(['file','sha256','csv','json','number'].includes(c.type)) rel(c.path);
  const range=(lo,hi)=>req((!own(c,lo)||integer(c[lo]))&&(!own(c,hi)||integer(c[hi]))&&(!(own(c,lo)&&own(c,hi))||c[lo]<=c[hi]),'范围无效');
  if(c.type==='file'){range('minBytes','maxBytes');range('minMtimeMs','maxMtimeMs');}
  if(c.type==='sha256') req(typeof c.expected==='string'&&/^[0-9a-f]{64}$/.test(c.expected),'SHA-256 应为小写十六进制');
  if(['json','number'].includes(c.type)) req(!own(c,'pointer')||typeof c.pointer==='string'&&c.pointer.length<=1024&&(!c.pointer||c.pointer.startsWith('/'))&&!/~(?:[^01]|$)/.test(c.pointer),'JSON Pointer 无效');
  if(c.type==='json'){
    req(own(c,'expected')||own(c,'requiredKeys')||own(c,'valueType'),'必须提供 JSON 检查条件');
    if(own(c,'valueType')) req(['array','object','string','boolean','number','null'].includes(c.valueType),'JSON 类型无效');
    if(own(c,'requiredKeys')) req(uniqueStrings(c.requiredKeys)&&c.requiredKeys.length,'JSON 字段约束无效');
  }
  if(c.type==='number'){
    req(Number.isFinite(c.expected)&&['absTol','relTol'].every(k=>!own(c,k)||Number.isFinite(c[k])&&c[k]>=0),'数值及容差须为有限数');
  }
  if(c.type==='csv'){
    req(['headers','minRows','maxRows','rows','cell'].some(k=>own(c,k)),'CSV 检查条件缺失'); range('minRows','maxRows');
    if(own(c,'headers')) req(uniqueStrings(c.headers,256)&&c.headers.length,'CSV 列名无效');
    if(own(c,'rows')) req(integer(c.rows),'行数无效');
    if(own(c,'cell')) {shape(c.cell,['row','column','expected']);req(integer(c.cell.row)&&line(c.cell.column)&&typeof c.cell.expected==='string','CSV 单元格无效');}
  }
  if(c.type==='git_scope'){
    req(typeof c.baseRef==='string'&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(c.baseRef),'必须冻结完整的 Git 基线提交');
    req(['allow','forbid'].some(k=>own(c,k)&&c[k]?.length),'Git 范围不能为空');
    for(const k of ['allow','forbid']) if(own(c,k)){req(uniqueStrings(c[k],128),'Git 路径清单无效');c[k].forEach(s=>rel(s,true));}
  }
  if(c.type==='command'){
    req(tag(c.ref),'命令仅允许预先注册的引用 ID');
    req(!own(c,'exitCode')||integer(c.exitCode,0,255),'退出码无效');
    req(!own(c,'timeoutMs')||integer(c.timeoutMs,1,120000),'超时无效');
    req(!own(c,'maxOutputBytes')||integer(c.maxOutputBytes,0,32768),'输出上限无效');
  }
}
export function freezeAcceptancePlanV2(plan,{taskId,threadId=null}={}){
  shape(plan,['version','checks','maxRework']);req(plan.version===2&&tag(taskId)&&(threadId===null||tag(threadId)),'版本或任务归属无效');
  req(Array.isArray(plan.checks)&&plan.checks.length>0&&plan.checks.length<=64,'需要 1 至 64 个检查项');
  req(!own(plan,'maxRework')||integer(plan.maxRework,0,3),'返工上限为 0 至 3');
  const raw=enc(plan);req(Buffer.byteLength(raw)<=131072,'计划超过长度上限');
  const checks=JSON.parse(raw).checks;checks.forEach(validateCheck);
  req(new Set(checks.map(c=>c.id)).size===checks.length&&checks.some(c=>c.required!==false),'需要唯一 ID 和至少一个必需项');
  const body={version:2,taskId,threadId,maxRework:plan.maxRework??0,checks};
  return freezeTree({...body,planHash:hash(enc(body))});
}
function bound(f,ctx){
  shape(f,['version','taskId','threadId','maxRework','checks','planHash']);
  req(ctx.taskId===f.taskId&&ctx.expectedPlanHash===f.planHash,'冻结计划的任务或独立哈希不匹配');
  if(ctx.executionBinding||ctx.dispatchId!==undefined&&ctx.dispatchId!==null){
    const v=ctx.executionBinding;
    req(plain(v)&&v.version===1&&tag(v.dispatchId)&&tag(v.threadId)&&v.taskId===f.taskId&&v.planHash===f.planHash&&v.threadId===ctx.threadId&&v.dispatchId===ctx.dispatchId&&(!f.threadId||f.threadId===v.threadId),'执行归属必须和可信任务状态中的首次绑定完全一致');
  }else req((ctx.threadId??null)===f.threadId,'原线程未显式绑定或与冻结计划不符');
  const plan=freezeAcceptancePlanV2({version:f.version,checks:f.checks,maxRework:f.maxRework},{taskId:ctx.taskId,threadId:f.threadId});
  req(plan.planHash===ctx.expectedPlanHash,'验收计划摘要不匹配');return plan;
}
// 首个真实线程事件到达后由可信控制层调用，并在同任务锁内以 compare-and-set 存储一次。
export function bindAcceptanceExecutionV2(frozen,{taskId,threadId,dispatchId,expectedPlanHash,previousBinding=null}={}){
  const f=bound(frozen,{taskId,threadId:frozen.threadId,expectedPlanHash});
  req(tag(threadId)&&tag(dispatchId)&&(!f.threadId||f.threadId===threadId),'真实线程和派发 ID 不可缺失或漂移');
  const b={version:1,taskId,threadId,dispatchId,planHash:f.planHash};
  if(previousBinding!==null)req(isDeepStrictEqual(previousBinding,b),'既有执行绑定不可覆盖');
  return Object.freeze(b);
}
const result=(status,reason,extra={})=>({status,reason,...extra});
const score=(ok,reason,extra)=>result(ok?'PASS':'FAIL',reason,extra);
const E=(why,code)=>Object.assign(new Error(why),{code});
function within(root,target){const r=path.relative(root,target);return r===''||(!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep));}
async function openFile(root,relative){
  let target=root;const parts=relative.split('/');
  for(const part of parts){
    target=path.join(target,part);const s=await fs.lstat(target);
    if(s.isSymbolicLink()) throw E('拒绝通过符号链接或目录连接读取','BOUNDARY');
  }
  const actual=await fs.realpath(target);if(!within(root,actual)) throw E('路径不在工作区内','BOUNDARY');
  const pre=await fs.lstat(actual,{bigint:true});if(!pre.isFile()||pre.nlink!==1n) throw E('拒绝非普通文件或多重硬链接','BOUNDARY');
  const h=await fs.open(actual,fc.O_RDONLY|(fc.O_NOFOLLOW??0)|(fc.O_NONBLOCK??0));
  try {
    const s=await h.stat({bigint:true}),again=await fs.realpath(target);
    if(s.dev!==pre.dev||s.ino!==pre.ino||s.nlink!==1n||!s.isFile()||!within(root,again)||again!==actual)throw E('文件身份已改变','BOUNDARY');
    return {h,s};
  }catch(e){await h.close();throw e;}
}
async function inspectFile(root,c,signal){
  const {h,s}=await openFile(root,c.path);try{
    if(c.type==='file'){
      const bytes=Number(s.size),mtimeMs=Number(s.mtimeMs);
      return score(bytes>=(c.minBytes??0)&&bytes<=(c.maxBytes??Infinity)&&mtimeMs>=(c.minMtimeMs??0)&&mtimeMs<=(c.maxMtimeMs??Infinity),'文件元数据',{bytes,mtimeMs});
    }
    const cap=c.type==='sha256'?MAX_HASH:MAX_TEXT;if(s.size>BigInt(cap)) return result('UNKNOWN','文件超过安全读取上限');
    const digest=createHash('sha256'),chunks=[];let bytes=0;const buf=Buffer.alloc(64*1024);
    for(;;){
      if(signal?.aborted) return result('UNKNOWN','验收已取消');
      const {bytesRead:n}=await h.read(buf,0,buf.length,null);if(!n)break;
      if((bytes+=n)>cap)return result('UNKNOWN','文件超过安全读取上限');
      digest.update(buf.subarray(0,n));if(c.type!=='sha256')chunks.push(Buffer.from(buf.subarray(0,n)));
    }
    const after=await h.stat({bigint:true});if(s.size!==after.size||s.mtimeNs!==after.mtimeNs||s.ctimeNs!==after.ctimeNs)return result('UNKNOWN','读取过程中产物发生变化');
    const sha256=digest.digest('hex');if(c.type==='sha256')return score(sha256===c.expected,'文件 SHA-256',{sha256,bytes});
    let str;try{str=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));}catch{return result('FAIL','产物不是有效 UTF-8',{sha256});}
    if(c.type==='csv')return checkCsv(str,c,sha256);
    let doc;try{doc=JSON.parse(str);}catch{return result('FAIL','JSON 解析失败',{sha256});}
    for(const t of (c.pointer||'').split('/').slice(1)){
      const key=t.replace(/~1/g,'/').replace(/~0/g,'~');
      if(doc===null||typeof doc!=='object'||!own(doc,key)||Array.isArray(doc)&&(!/^(0|[1-9]\d*)$/.test(key)))return result('FAIL','JSON 路径不存在',{sha256});doc=doc[key];
    }
    if(c.type==='number') { const abs=c.absTol??0,rel=c.relTol??0;
      // 用比例比较同符号和极值，以避免减法或容差乘法溢出。
      let ok=false;if(Number.isFinite(doc)){
        if(doc===c.expected||Math.abs(doc-c.expected)<=abs)ok=true;
        else if(c.expected!==0&&rel>0){const scale=Math.max(Math.abs(doc),Math.abs(c.expected));ok=Math.abs(doc/scale-c.expected/scale)<=rel*(Math.abs(c.expected)/scale);}
      }return score(ok,'数值及容差',{sha256});
    }
    const kind=doc===null?'null':Array.isArray(doc)?'array':typeof doc;
    return score((!own(c,'valueType')||kind===c.valueType)&&(!own(c,'expected')||isDeepStrictEqual(doc,c.expected))&&(!own(c,'requiredKeys')||kind==='object'&&c.requiredKeys.every(k=>own(doc,k))),'JSON 声明式检查',{sha256});
  }finally{await h.close();}
}

function checkCsv(str,c,sha256){
  // RFC 4180 子集：UTF-8、逗号、双引号转义及换行；以有界状态机解析，不执行单元格。
  let i=0, headers=null, rows=0, cellOk=false;
  function invalid(){throw E('CSV 结构无效','CSV');}
  try {
    while(i<str.length){
      const fields=[];let more=true;
      while(more){
        let field='';
        if(str[i]==='"'){
          i++;let end=false;while(i<str.length){const ch=str[i++];
            if(ch!=='"'){field+=ch;continue;}if(str[i]==='"'){field+='"';i++;continue;}end=true;break;
          }if(!end)invalid();
        }else{
          const start=i;while(i<str.length&&!['\r','\n',','].includes(str[i])){if(str[i]==='"')invalid();i++;}field=str.slice(start,i);
        }
        if(fields.length>=256)invalid();fields.push(field);
        if(str[i]===','){i++;continue;}more=false;
        if(i<str.length){if(str[i]==='\r'){i++;if(str[i]==='\n')i++;}else if(str[i]==='\n')i++;else invalid();}
      }
      if(!headers){headers=fields;if(new Set(headers).size!==headers.length||headers.some(s=>!s))invalid();}
      else{
        if(fields.length!==headers.length||rows>=100000)invalid();
        if(c.cell&&c.cell.row===rows){const col=headers.indexOf(c.cell.column);cellOk=col>=0&&fields[col]===c.cell.expected;}rows++;
      }
    }
    const ok=headers&&(!c.headers||isDeepStrictEqual(headers,c.headers))&&(c.rows===undefined||rows===c.rows)&&rows>=(c.minRows??0)&&rows<=(c.maxRows??Infinity)&&(!c.cell||cellOk);
    return score(Boolean(ok),'CSV 表头、行数和单元格',{sha256,rows});
  }catch(e){if(e.code==='CSV')return result('FAIL',e.message,{sha256});throw e;}
}
async function limited(fn,ms,parent){
  const controller=new AbortController();let reject, timer;const stop=new Promise((_,rej)=>{reject=rej;});
  const abort=()=>{controller.abort();reject(E('已取消或超时，执行结果未知','STOP'));};
  if(parent?.aborted)throw E('验收已取消','STOP');
  parent?.addEventListener('abort',abort,{once:true});
  timer=setTimeout(abort,ms);
  try{return await Promise.race([Promise.resolve().then(()=>fn(controller.signal)),stop]);}
  finally{clearTimeout(timer);parent?.removeEventListener('abort',abort);}
}
function matchPath(rule,p){
  if(process.platform==='win32'){rule=rule.toLowerCase();p=p.toLowerCase();}
  return rule.endsWith('/')?p.startsWith(rule):p===rule;
}
async function checkIndependent(c,f,host,ctx,root){
  const signal=ctx.signal;
  if(signal?.aborted)return result('NOT_RUN','验收开始前已取消');
  try{
    if(c.type==='command'){
      // 来自受信控制层的 Map，不能由 JSON 任务字段创建；每条授权绑定计划摘要。
      const cmd=host.lookupCommand(c.ref);
      if(!cmd||cmd.approvedPlanHash!==f.planHash||typeof cmd.run!=='function')return result('NOT_RUN','未注册此冻结计划授权的可信命令');
      const maxOutputBytes=c.maxOutputBytes??4096;
      const response=await limited(s=>cmd.run({cwd:root,taskId:f.taskId,threadId:ctx.threadId??null,dispatchId:ctx.dispatchId??null,planHash:f.planHash,ref:c.ref,signal:s,maxOutputBytes}),c.timeoutMs??30000,signal);
      if(!plain(response)||response.canceled===true||response.timedOut===true||!integer(response.exitCode,0,255))return result('UNKNOWN','可信执行器未返回正常退出证据');
      const out=Buffer.from(typeof response.log==='string'?response.log:'');
      // 流式限额与终止子进程的责任在可信宿主；本层仅保留有界日志。
      const log=out.subarray(0,maxOutputBytes).toString('utf8');
      return score(response.exitCode===(c.exitCode??0),'可信宿主实际退出码',{exitCode:response.exitCode,log,truncated:out.length>maxOutputBytes||response.truncated===true});
    }
    if(c.type==='git_scope'){
      if(typeof host.collectChanges!=='function')return result('NOT_RUN','缺少可信 Git 范围采集器');
      const e=await limited(s=>host.collectChanges({cwd:root,taskId:f.taskId,threadId:ctx.threadId??null,dispatchId:ctx.dispatchId??null,baseRef:c.baseRef,signal:s}),10000,signal);
      if(!plain(e)||e.complete!==true||e.baseRef!==c.baseRef||!Array.isArray(e.paths)||e.paths.length>20000)return result('UNKNOWN','Git 变更范围证据不完整');
      let bad=[];for(const p of e.paths){try{rel(p);}catch{return result('UNKNOWN','Git 路径证据无效');}
        if(c.forbid?.some(v=>matchPath(v,p))||c.allow?.length&&!c.allow.some(v=>matchPath(v,p)))bad.push(p);
      }return score(!bad.length,'可信 Git 变更范围',{changedCount:e.paths.length,outside:bad.slice(0,32)});
    }
    return await inspectFile(root,c,signal);
  }catch(e){
    if(c.type!=='command'&&c.type!=='git_scope'&&(e.code==='ENOENT'||e.code==='ENOTDIR'))return result('FAIL','必需的产物或父目录不存在');
    if(e.code==='STOP'||e.code==='BOUNDARY')return result('UNKNOWN',e.message);
    return result('UNKNOWN','采集证据失败',{errorCode:/^[A-Z0-9_]{1,32}$/.test(String(e.code??''))?e.code:'UNAVAILABLE'});
  }
}
function aggregate(items){
  const statuses=items.filter(c=>c.required).map(c=>c.status);
  if(!statuses.length)return 'UNKNOWN';
  return ['FAIL','UNKNOWN','NOT_RUN'].find(s=>statuses.includes(s))??(statuses.every(s=>s==='PASS')?'PASS':'UNKNOWN');
}
// 进程内能力对象，不能通过 JSON 收据或任务输入复制。仅由经授权控制层调用。
export function createIndependentAcceptanceHostV2({id,workspaceRoot,approvedPlanHash,commands,collectChanges}={}){
  req(line(id,128)&&typeof workspaceRoot==='string'&&path.isAbsolute(workspaceRoot)&&typeof approvedPlanHash==='string'&&/^[a-f0-9]{64}$/.test(approvedPlanHash),'独立宿主授权无效');
  req(commands===undefined||commands instanceof Map,'仅支持由可信宿主注册的命令 Map');
  req(collectChanges===undefined||typeof collectChanges==='function','Git 采集器类型不符');
  const registry=new Map();for(const [key,entry] of commands??[]){
    req(tag(key)&&entry&&typeof entry.run==='function','命令注册无效');
    registry.set(key,Object.freeze({approvedPlanHash:entry.approvedPlanHash,run:entry.run}));
  }
  const host=Object.freeze({id,workspaceRoot,approvedPlanHash,lookupCommand:key=>registry.get(key),collectChanges});
  independentHosts.add(host);return host;
}
// expectedPlanHash 必须来自宿主保存的已冻结任务状态，不能信任模型报告。
// trustedHost={id,approvedPlanHash,workspaceRoot,commands?:Map,collectChanges?:Function} 由授权控制器注入；
// workspaceRoot 已绑定到该任务，commands 仅引用预授权的命令，不接受 shell 字符串。
export async function evaluateAcceptancePlanV2(frozen,ctx={}){
  const f=bound(frozen,ctx),host=ctx.trustedHost,startedAt=new Date().toISOString();
  let root=null,reason='缺少与冻结计划绑定的独立可信宿主';
  if(host&&independentHosts.has(host)&&line(host.id,128)&&host.approvedPlanHash===f.planHash&&typeof ctx.cwd==='string'&&path.isAbsolute(ctx.cwd)&&typeof host.workspaceRoot==='string'&&path.isAbsolute(host.workspaceRoot)){
    try{const a=await fs.realpath(ctx.cwd),b=await fs.realpath(host.workspaceRoot);
      if(path.relative(a,b)===''&&(await fs.stat(a)).isDirectory())root=a;else reason='工作区与宿主授权范围不一致';
    }catch{reason='无法验证已授权的工作区';}
  }
  const checks=[];for(const c of f.checks){const r=root?await checkIndependent(c,f,host,ctx,root):result('NOT_RUN',reason);
    checks.push({id:c.id,type:c.type,required:c.required!==false,...r});
  }
  const status=aggregate(checks);
  return freezeTree({version:2,source:'independent',taskId:f.taskId,threadId:ctx.threadId??null,dispatchId:ctx.dispatchId??null,planHash:f.planHash,
    hostId:root?host.id:null,startedAt,finishedAt:new Date().toISOString(),status,accepted:status==='PASS',checks});
}
// receipt 必须从受信独立证据存储中取回，attempt 是已消耗返工次数（宿主原子递增和去重）。
export function decideAcceptanceReworkV2(frozen,receipt,{attempt,taskId,threadId,dispatchId=null,executionBinding=null,expectedPlanHash}={}){
  const f=bound(frozen,{taskId,threadId,dispatchId,executionBinding,expectedPlanHash});
  if(!integer(attempt)||!threadId||!plain(receipt)||receipt.planHash!==f.planHash||receipt.taskId!==taskId||
      receipt.threadId!==threadId||(receipt.dispatchId??null)!==dispatchId||receipt.source!=='independent'||!line(receipt.hostId,128)||!Array.isArray(receipt.checks)||receipt.checks.length!==f.checks.length||
      !receipt.checks.every((c,i)=>plain(c)&&c.id===f.checks[i].id&&c.type===f.checks[i].type&&c.required===(f.checks[i].required!==false)&&['PASS','FAIL','UNKNOWN','NOT_RUN'].includes(c.status))||
      aggregate(receipt.checks)!==receipt.status||receipt.accepted!==(receipt.status==='PASS'))return {action:'hold',reason:'缺少同任务同会话的有效独立验收证据'};
  if(receipt.status==='PASS')return {action:'accept',taskId,threadId};
  if(receipt.status!=='FAIL')return {action:'hold',reason:'未确认失败，不得自动派发'};
  if(attempt>=f.maxRework)return {action:'hold',reason:'已达冻结的返工上限'};
  return {action:'rework',taskId,threadId,nextAttempt:attempt+1,planHash:f.planHash,failedIds:receipt.checks.filter(c=>c.required&&c.status==='FAIL').map(c=>c.id)};
}
