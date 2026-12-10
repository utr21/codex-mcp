// 独立验收宿主入口：只在受信操作者控制的宿主进程中导入。
import path from 'node:path';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { createIndependentAcceptanceHostV2, evaluateAcceptancePlanV2 } from './acceptance-plan-v2.mjs';

const DURATION=15*60*1000, PREFIX='codex-mcp/independent-acceptance/v2\n';
const APPROVAL_KEYS=['version','approvalId','keyId','hostId','workspaceId','taskId','threadId','dispatchId','planHash','issuedAtMs','expiresAtMs','commandRefs'];
const IDs=['approvalId','keyId','hostId','workspaceId','taskId','threadId','dispatchId'];
const has=(x,k)=>Object.hasOwn(x,k);
const record=x=>x!==null&&typeof x==='object'&&[null,Object.prototype].includes(Object.getPrototypeOf(x));
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(x);
const sha=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const require=(ok,reason)=>{if(!ok)throw new TypeError(reason);};
const exact=(x,keys)=>record(x)&&Object.keys(x).length===keys.length&&keys.every(k=>has(x,k));
const time=n=>Number.isSafeInteger(n)&&n>=0;

function normalizeApproval(x){
  require(exact(x,APPROVAL_KEYS)&&x.version===2&&IDs.every(k=>id(x[k]))&&sha(x.planHash),'独立验收授权格式无效');
  require(time(x.issuedAtMs)&&time(x.expiresAtMs)&&x.expiresAtMs>x.issuedAtMs&&x.expiresAtMs-x.issuedAtMs<=DURATION,'独立验收授权有效期无效');
  require(Array.isArray(x.commandRefs)&&x.commandRefs.length<=64,'命令引用清单无效');
  const refs=x.commandRefs.map(c=>{
    require(exact(c,['ref','definitionHash'])&&id(c.ref)&&sha(c.definitionHash),'命令引用或固定定义摘要无效');
    return Object.freeze({ref:c.ref,definitionHash:c.definitionHash});
  }).sort((a,b)=>a.ref<b.ref?-1:a.ref>b.ref?1:0);
  require(new Set(refs.map(c=>c.ref)).size===refs.length,'命令引用不可重复');
  return Object.freeze({version:2,approvalId:x.approvalId,keyId:x.keyId,hostId:x.hostId,workspaceId:x.workspaceId,
    taskId:x.taskId,threadId:x.threadId,dispatchId:x.dispatchId,planHash:x.planHash,issuedAtMs:x.issuedAtMs,
    expiresAtMs:x.expiresAtMs,commandRefs:Object.freeze(refs)});
}
export function independentApprovalBytesV2(approval){
  return Buffer.from(PREFIX+JSON.stringify(normalizeApproval(approval)),'utf8');
}
function edPublic(k){
  let key;
  if(typeof k==='string'&&/^\s*-----BEGIN PUBLIC KEY-----\r?\n/.test(k))key=createPublicKey(k);
  else if(k?.type==='public')key=k;
  require(key?.type==='public'&&key.asymmetricKeyType==='ed25519','仅接受操作者预配置的 Ed25519 公钥');
  return key;
}
function parseSig(s){
  if(typeof s!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(s))return null;
  const b=Buffer.from(s,'base64url');return b.length===64&&b.toString('base64url')===s?b:null;
}
const blocked=(code,status='NOT_RUN')=>Object.freeze({status,accepted:false,persisted:false,code});
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const asKey=({taskId,threadId,dispatchId,planHash,workspaceId})=>Object.freeze({taskId,threadId,dispatchId,planHash,workspaceId});
function bindingMatches(cur,a){
  return record(cur)&&cur.taskId===a.taskId&&cur.threadId===a.threadId&&cur.dispatchId===a.dispatchId&&
    cur.workspaceId===a.workspaceId&&cur.expectedPlanHash===a.planHash&&cur.frozenPlan?.planHash===a.planHash&&
    cur.executionBinding?.taskId===a.taskId&&cur.executionBinding?.threadId===a.threadId&&
    cur.executionBinding?.dispatchId===a.dispatchId&&cur.executionBinding?.planHash===a.planHash;
}
function resolveApprovedCommands(a,cur,registry){
  if(!Array.isArray(cur.frozenPlan.checks)||cur.frozenPlan.checks.length>64)return null;
  const expected=[...new Set(cur.frozenPlan.checks.filter(c=>c?.type==='command').map(c=>c.ref))].sort();
  if(expected.length!==a.commandRefs.length||expected.some((r,i)=>r!==a.commandRefs[i].ref))return null;
  const entries=new Map();
  for(const {ref,definitionHash} of a.commandRefs){
    const c=registry.get(ref);
    if(!c||c.definitionHash!==definitionHash)return null;
    entries.set(ref,{approvedPlanHash:a.planHash,run:c.run});
  }
  return entries;
}
function timestamps(a,now){return time(now)&&a.issuedAtMs<=now&&now<a.expiresAtMs;}

// 仅由可信操作者代码构造；普通 MCP/Worker 请求永远不能传入下列参数。
// publicKeys: Map<keyId, Ed25519 public KeyObject 或公钥 PEM>；信任根不能来自任务。
// commandRegistry: Map<ref,{definitionHash,run}>；run 是固定、预注册实现，不接收 shell 文本。
// claimCurrentApproval：持久化事务，原子检查当前同任务/同线程/同派发/同计划摘要/同工作区，且
//   approvalId 未消费（跨进程重启、同一冻结派发不可重复），成功时消费并返回可信任务快照：
//   {claimed:true,claimId,current:{taskId,threadId,dispatchId,workspaceId,expectedPlanHash,frozenPlan,executionBinding}}。
//   过期、重复、旧派发或状态已变：{claimed:false}。持久化的授权是单次，即使检查失败也不释放。
// recordReceipt：仅写入仍是当前派发且匹配 claim 的回执；在同一受信存储事务核验后返回
//   {stored:true,claimId,receiptHash}，否则返回 {stored:false}。不把该请求暴露给 Worker。
export function createIndependentAcceptanceRunnerV2({hostId,workspaceId,workspaceRoot,publicKeys,commandRegistry=new Map(),
  claimCurrentApproval,recordReceipt,collectChanges,now=Date.now}={}){
  require(id(hostId)&&id(workspaceId)&&typeof workspaceRoot==='string'&&path.isAbsolute(workspaceRoot),'可信独立宿主作用域无效');
  require(publicKeys instanceof Map&&publicKeys.size>0&&publicKeys.size<=64,'需预配置可信公钥');
  require(commandRegistry instanceof Map&&commandRegistry.size<=128,'固定命令注册表无效');
  require(typeof claimCurrentApproval==='function'&&typeof recordReceipt==='function'&&typeof now==='function','需配置可信状态事务与时钟');
  require(collectChanges===undefined||typeof collectChanges==='function','Git 采集器类型无效');
  const keys=new Map(),registry=new Map(),inFlight=new Set();
  for(const [k,v] of publicKeys){require(id(k),'公钥标识无效');keys.set(k,edPublic(v));}
  for(const [ref,c] of commandRegistry){
    require(id(ref)&&record(c)&&sha(c.definitionHash)&&typeof c.run==='function','固定命令定义无效');
    registry.set(ref,Object.freeze({definitionHash:c.definitionHash,run:c.run}));
  }
  return Object.freeze({async run(request,{signal}={}){
    let a,key,sig;
    try{
      if(!exact(request,['approval','signature']))return blocked('INVALID_ENVELOPE');
      a=normalizeApproval(request.approval);key=keys.get(a.keyId);sig=parseSig(request.signature);
      if(!key||!sig||!verify(null,independentApprovalBytesV2(a),key,sig))return blocked('INVALID_SIGNATURE');
    }catch{return blocked('INVALID_ENVELOPE');}
    if(a.hostId!==hostId||a.workspaceId!==workspaceId)return blocked('SCOPE_MISMATCH');
    if(!timestamps(a,now()))return blocked('APPROVAL_NOT_CURRENT');
    if(signal?.aborted)return blocked('CANCELED_BEFORE_CLAIM');
    const fixedKey=asKey(a),claimId=randomUUID();
    if(inFlight.size>=32||inFlight.has(a.approvalId))return blocked('CLAIM_REJECTED');
    inFlight.add(a.approvalId);
    try{
      let claim;
      try{
        claim=await claimCurrentApproval(Object.freeze({...fixedKey,claimId,approvalId:a.approvalId,keyId:a.keyId,hostId,
          issuedAtMs:a.issuedAtMs,expiresAtMs:a.expiresAtMs}));
      }catch{return blocked('CLAIM_UNAVAILABLE','UNKNOWN');}
      if(!record(claim)||claim.claimed!==true)return blocked('CLAIM_REJECTED');
      if(claim.claimId!==claimId||!bindingMatches(claim.current,a))return blocked('STALE_OR_UNBOUND_DISPATCH');
      // 可信存储提供的 JSON 快照在等待执行期间不应可变；仅复制计划及绑定。
      let cur,cmd;
      try{
        cur=structuredClone(claim.current);
        if(!bindingMatches(cur,a))return blocked('STALE_OR_UNBOUND_DISPATCH');
        cmd=resolveApprovedCommands(a,cur,registry);
      }catch{return blocked('INVALID_HOST_SNAPSHOT','UNKNOWN');}
      if(!cmd)return blocked('COMMAND_SCOPE_MISMATCH');
      if(!timestamps(a,now()))return blocked('APPROVAL_EXPIRED_AFTER_CLAIM');
      if(signal?.aborted)return blocked('CANCELED_AFTER_CLAIM');
      let evaluated;
      try{
        const approved=async (run,context)=>{
          // 授权在轮询等待或前面的检查期间到期时，不发起下一条命令。
          if(!timestamps(a,now())||context.signal?.aborted)return {canceled:true};
          return run(context);
        };
        const scopedCommands=new Map([...cmd].map(([ref,c])=>[ref,{approvedPlanHash:c.approvedPlanHash,run:ctx=>approved(c.run,ctx)}]));
        const host=createIndependentAcceptanceHostV2({id:hostId,workspaceRoot,approvedPlanHash:a.planHash,commands:scopedCommands,
          ...(collectChanges?{collectChanges:ctx=>{if(!timestamps(a,now())||ctx.signal?.aborted)return {complete:false};return collectChanges(ctx);}}:{})});
        evaluated=await evaluateAcceptancePlanV2(cur.frozenPlan,{cwd:workspaceRoot,taskId:a.taskId,threadId:a.threadId,dispatchId:a.dispatchId,
          executionBinding:cur.executionBinding,expectedPlanHash:a.planHash,trustedHost:host,signal});
      }catch{return blocked('VERIFY_UNAVAILABLE','UNKNOWN');}
      if(signal?.aborted||!timestamps(a,now()))return blocked('CANCELED_OR_EXPIRED','UNKNOWN');
      const receipt=Object.freeze({...evaluated,workspaceId,authorization:Object.freeze({approvalId:a.approvalId,claimId,keyId:a.keyId,
        issuedAtMs:a.issuedAtMs,expiresAtMs:a.expiresAtMs,commandRefs:a.commandRefs,signature:sig.toString('base64url')})});
      const receiptHash=hash(receipt);let wrote;
      try{
        wrote=await recordReceipt(Object.freeze({...fixedKey,claimId,approvalId:a.approvalId,receiptHash,receipt}));
      }catch{return blocked('PERSIST_UNAVAILABLE','UNKNOWN');}
      if(!record(wrote)||wrote.stored!==true||wrote.claimId!==claimId||wrote.receiptHash!==receiptHash)return blocked('PERSIST_UNCONFIRMED','UNKNOWN');
      return Object.freeze({status:receipt.status,accepted:receipt.accepted,persisted:true,receiptHash,receipt});
    }finally{inFlight.delete(a.approvalId);}
  }});
}
