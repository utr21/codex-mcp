import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindAcceptanceExecutionV2, freezeAcceptancePlanV2 } from '../scripts/acceptance-plan-v2.mjs';
import { createIndependentAcceptanceRunnerV2, independentApprovalBytesV2 } from '../scripts/independent-acceptance-host.mjs';

// 临时进程内测试密钥，不读写真实凭据文件。
const signer=generateKeyPairSync('ed25519'), other=generateKeyPairSync('ed25519');
const fixed=['-e','process.stdout.write("independent-fixture")'];
const definitionHash=createHash('sha256').update(JSON.stringify(fixed)).digest('hex');
const hostId='windows-test-host',workspaceId='fixture-workspace',keyId='fixture-operator';
const clockStart=1700000000000;
function signed(a,k=signer.privateKey){return {approval:a,signature:sign(null,independentApprovalBytesV2(a),k).toString('base64url')};}
async function setup(t,{command=true,adapter=null}={}){
  const cwd=await fs.mkdtemp(path.join(path.dirname(fileURLToPath(import.meta.url)),'.acceptance-host-'));
  t.after(()=>fs.rm(cwd,{recursive:true,force:true}));
  await fs.writeFile(path.join(cwd,'artifact.txt'),'fixture');
  const scope={taskId:'task-fixture',threadId:'thread-fixture',dispatchId:'dispatch-fixture'};
  const plan=freezeAcceptancePlanV2({version:2,checks:[
    {id:'file',type:'file',path:'artifact.txt'},
    ...(command?[{id:'fixed',type:'command',ref:'fixture.node',maxOutputBytes:128}]:[]),
  ]},{taskId:scope.taskId});
  const expectedPlanHash=plan.planHash, executionBinding=bindAcceptanceExecutionV2(plan,{...scope,expectedPlanHash});
  const s={now:clockStart,calls:0,claimCalls:0,writeCalls:0,seen:new Map(),byDispatch:new Set(),proofs:new Map(),
    current:{...scope,workspaceId,expectedPlanHash,frozenPlan:JSON.parse(JSON.stringify(plan)),executionBinding},};
  const scopeOK=c=>['taskId','threadId','dispatchId','workspaceId'].every(k=>s.current[k]===c[k])&&s.current.expectedPlanHash===c.planHash;
  const config={hostId,workspaceId,workspaceRoot:cwd,now:()=>s.now,publicKeys:new Map([[keyId,signer.publicKey]]),
    commandRegistry:new Map([['fixture.node',{definitionHash,run:async ({cwd,signal,maxOutputBytes},...extra)=>{
      ++s.calls;assert.equal(extra.length,0);assert.ok(signal);if(adapter)return adapter({s,signal});
      const {stdout}=await promisify(execFile)(process.execPath,fixed,{cwd,signal,maxBuffer:maxOutputBytes,windowsHide:true});
      return {exitCode:0,log:stdout};
    }}]]),
    // 测试适配器模拟单事务检查/认领；真实持久化适配器并未部署。
    claimCurrentApproval:async c=>{
      ++s.claimCalls;
      const dk=c.taskId+'|'+c.dispatchId;
      if(!scopeOK(c)||s.seen.has(c.approvalId)||s.byDispatch.has(dk)||s.now>=c.expiresAtMs)return {claimed:false};
      s.seen.set(c.approvalId,c.claimId);s.byDispatch.add(dk);
      return {claimed:true,claimId:c.claimId,current:structuredClone(s.current)};
    },
    recordReceipt:async w=>{
      ++s.writeCalls;
      if(!scopeOK(w)||s.seen.get(w.approvalId)!==w.claimId||s.proofs.has(w.approvalId))return {stored:false};
      s.proofs.set(w.approvalId,structuredClone(w));
      return {stored:true,receiptHash:w.receiptHash,claimId:w.claimId};
    },
  };
  const approval={version:2,approvalId:'approval-fixture',keyId,hostId,workspaceId,...scope,
    planHash:expectedPlanHash,issuedAtMs:clockStart,expiresAtMs:clockStart+300000,
    commandRefs:command?[{ref:'fixture.node',definitionHash}]:[]};
  return {approval,config,s,runner:createIndependentAcceptanceRunnerV2(config)};
}

test('宿主与批准绑定，固定真实子进程返回证据，持久化确认后才报告 PASS',async t=>{
  const {approval,s,runner}=await setup(t);
  const r=await runner.run(signed(approval));
  assert.equal(r.status,'PASS');assert.equal(r.accepted,true);assert.equal(r.persisted,true);
  assert.match(r.receiptHash,/^[a-f0-9]{64}$/);
  assert.equal(r.receipt.dispatchId,approval.dispatchId);assert.equal(r.receipt.threadId,approval.threadId);
  assert.equal(r.receipt.planHash,approval.planHash);assert.equal(r.receipt.authorization.keyId,keyId);
  assert.equal(r.receipt.source,'independent');assert.equal(r.receipt.checks[1].log,'independent-fixture');
  assert.equal(s.calls,1);assert.deepEqual(s.proofs.get(approval.approvalId).receipt,r.receipt);
});
test('篡改摘要、任务、线程、派发或命令引用，以及替换签名密钥时均未调用可信存储',async t=>{
  const {approval,s,runner}=await setup(t);const good=signed(approval);
  for(const tweak of [{planHash:'0'.repeat(64)},{taskId:'another-task'},{threadId:'another-thread'},
    {dispatchId:'another-dispatch'},{commandRefs:[]},{keyId:'not-trusted'}]){
    const r=await runner.run({approval:{...approval,...tweak},signature:good.signature});
    assert.equal(r.code,'INVALID_SIGNATURE');
  }
  assert.equal((await runner.run(signed(approval,other.privateKey))).code,'INVALID_SIGNATURE');
  assert.equal((await runner.run({...good,signature:good.signature+'='})).code,'INVALID_SIGNATURE');
  assert.equal(s.claimCalls,0);assert.equal(s.calls,0);
});
test('请求不得自报宿主、提供命令 shell 文本或注入计划',async t=>{
  const {approval,s,runner}=await setup(t);const good=signed(approval);
  for(const extra of [{trustedHost:true},{command:'echo not allowed'},{plan:{maxRework:3}}]){
    assert.equal((await runner.run({...good,...extra})).code,'INVALID_ENVELOPE');
  }
  const envelope={approval:{...approval,commandRefs:[{...approval.commandRefs[0],shell:'arbitrary'}]},signature:good.signature};
  assert.equal((await runner.run(envelope)).code,'INVALID_ENVELOPE');
  assert.equal(s.calls,0);assert.equal(s.claimCalls,0);
});
test('签名正确也不能跨宿主或跨工作区',async t=>{
  const {approval,s,runner}=await setup(t);
  for(const bad of [{hostId:'other'},{workspaceId:'other'}])assert.equal((await runner.run(signed({...approval,...bad}))).code,'SCOPE_MISMATCH');
  assert.equal(s.claimCalls,0);
});
test('未来、过期和过长审批不会触发执行',async t=>{
  const {approval,s,runner}=await setup(t);
  const future={...approval,issuedAtMs:approval.issuedAtMs+1};
  assert.equal((await runner.run(signed(future))).code,'APPROVAL_NOT_CURRENT');
  s.now=approval.expiresAtMs;assert.equal((await runner.run(signed(approval))).code,'APPROVAL_NOT_CURRENT');
  assert.throws(()=>independentApprovalBytesV2({...approval,expiresAtMs:clockStart+15*60*1000+1}));
  assert.equal(s.claimCalls,0);
});
test('命令未完整获批或已注册的定义摘要变化时失败关闭',async t=>{
  for(const unsignedRefs of [true,false]){
    const {approval,s,runner}=await setup(t);
    const a={...approval,commandRefs:unsignedRefs?[]:[{ref:'fixture.node',definitionHash:'a'.repeat(64)}]};
    assert.equal((await runner.run(signed(a))).code,'COMMAND_SCOPE_MISMATCH');assert.equal(s.calls,0);
  }
});
test('旧派发的正确签名不可重放，错误绑定的可信返回也被二次拦截',async t=>{
  const {approval,s,runner,config}=await setup(t);
  const original=structuredClone(s.current);s.current.dispatchId='next-dispatch';
  assert.equal((await runner.run(signed(approval))).code,'CLAIM_REJECTED');
  const wrongRunner=createIndependentAcceptanceRunnerV2({...config,claimCurrentApproval:async c=>({claimed:true,claimId:c.claimId,
    current:{...original,executionBinding:{...original.executionBinding,dispatchId:'older'}}})});
  assert.equal((await wrongRunner.run(signed(approval))).code,'STALE_OR_UNBOUND_DISPATCH');
  assert.equal(s.calls,0);
});
test('重跑、同派发新批准 ID 及重建宿主后仍由共享可信账本拦截',async t=>{
  const {approval,s,runner,config}=await setup(t);
  assert.equal((await runner.run(signed(approval))).status,'PASS');
  assert.equal((await runner.run(signed(approval))).code,'CLAIM_REJECTED');
  const restarted=createIndependentAcceptanceRunnerV2(config);
  assert.equal((await restarted.run(signed(approval))).code,'CLAIM_REJECTED');
  assert.equal((await restarted.run(signed({...approval,approvalId:'second'}))).code,'CLAIM_REJECTED');
  assert.equal(s.calls,1);assert.equal(s.writeCalls,1);
});
test('并发领取最多一次，不把证据写错派发',async t=>{
  let unblock;let entered;
  const ready=new Promise(r=>{entered=r;});
  const {approval,s,runner}=await setup(t,{adapter:async()=>{entered();await new Promise(r=>{unblock=r;});return {exitCode:0};}});
  const first=runner.run(signed(approval));await ready;
  assert.equal((await runner.run(signed(approval))).code,'CLAIM_REJECTED');
  s.current.dispatchId='new-dispatch';unblock();
  const r=await first;assert.equal(r.code,'PERSIST_UNCONFIRMED');assert.equal(r.accepted,false);assert.equal(r.status,'UNKNOWN');
  assert.equal(s.proofs.size,0);assert.equal(s.calls,1);
});
test('写入失败或确认摘要不一致时绝不向调用方发可采信 PASS',async t=>{
  for(const fail of [()=>{throw Error('offline');},async x=>({stored:true,claimId:x.claimId,receiptHash:'bad'})]){
    const {approval,config}=await setup(t,{command:false});
    const r=await createIndependentAcceptanceRunnerV2({...config,recordReceipt:fail}).run(signed(approval));
    assert.equal(r.accepted,false);assert.equal(r.persisted,false);assert.equal(r.status,'UNKNOWN');assert.equal(r.receipt,undefined);
  }
});
test('合法签名不能覆盖已冻结正文，存储故障为未知',async t=>{
  const {approval,runner,s,config}=await setup(t);s.current.frozenPlan.checks[0].path='changed';
  assert.equal((await runner.run(signed(approval))).code,'VERIFY_UNAVAILABLE');
  const unavailable=createIndependentAcceptanceRunnerV2({...config,claimCurrentApproval:async()=>{throw Error('offline');}});
  assert.equal((await unavailable.run(signed(approval))).code,'CLAIM_UNAVAILABLE');assert.equal(s.calls,0);
});
test('取消和执行中授权到期不会持久化通过',async t=>{
  const {approval,s,runner}=await setup(t,{adapter:async ({s})=>{s.now+=300001;return {exitCode:0};}});
  const c=new AbortController();c.abort();
  assert.equal((await runner.run(signed(approval),{signal:c.signal})).code,'CANCELED_BEFORE_CLAIM');
  assert.equal((await runner.run(signed(approval))).code,'CANCELED_OR_EXPIRED');
  assert.equal(s.writeCalls,0);
});
test('主机无预配置公钥，或误供私钥，不能构造执行入口',async t=>{
  const {config}=await setup(t);
  assert.throws(()=>createIndependentAcceptanceRunnerV2({...config,publicKeys:new Map()}));
  assert.throws(()=>createIndependentAcceptanceRunnerV2({...config,publicKeys:new Map([[keyId,signer.privateKey]])}));
  assert.throws(()=>createIndependentAcceptanceRunnerV2({...config,recordReceipt:null}));
});
