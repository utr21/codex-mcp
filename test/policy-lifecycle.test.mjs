import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';import path from 'node:path';import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {newTask,reviewTask,reserveDispatch} from '../scripts/task-lifecycle.mjs';
import {readTask,updateTask} from '../scripts/task-store.mjs';
import {queuedReplyAtSafeBoundary} from '../scripts/queue-boundary.mjs';

test('冻结计划、重复创建、Handoff 与独立 accept 门实际接线',async t=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'codex-integration-')), old=process.env.CODEX_MCP_STATE_DIR,oldHome=process.env.CODEX_HOME;
  process.env.CODEX_HOME=tmp;process.env.CODEX_MCP_STATE_DIR=path.join(tmp,'state');
  t.after(async()=>{if(old===undefined)delete process.env.CODEX_MCP_STATE_DIR;else process.env.CODEX_MCP_STATE_DIR=old;
    if(oldHome===undefined) delete process.env.CODEX_HOME;else process.env.CODEX_HOME=oldHome;await fs.rm(tmp,{recursive:true,force:true});});
  const key=randomUUID(),dispatchId=randomUUID(),threadId=randomUUID();
  const args={cwd:tmp,request_key:key,prompt:'验证文件',acceptance_v2:{version:2,maxRework:1,checks:[{id:'artifact',type:'file',path:'out.txt'}]}};
  const task=await newTask(args),pin=task.options.acceptanceV2.planHash;
  assert.equal(task.acceptancePlanV2Hash,pin);assert.equal(task.handoffs.length,1);
  await fs.writeFile(path.join(tmp,'.codex-mcp.json'),'{"effort":"low"}');
  assert.equal((await newTask(args)).options.effort,'max');await assert.rejects(()=>newTask({...args,prompt:'篡改'}));
  await updateTask(task.id,r=>{r.status='awaiting_review';r.threadId=threadId;r.dispatch={id:dispatchId};r.receipt={dispatchId};return r;});
  const approve=()=>reviewTask(task.id,key,true,'固定证据',dispatchId);
  await assert.rejects(approve,/独立 PASS/);
  // 独立模块的工作另测；此处仅用管理侧测试夹具验证最终控制点，不能作为插件生产宿主的证据。
  const pass={version:2,taskId:task.id,planHash:pin,source:'independent',hostId:'fixture',accepted:true,status:'PASS',observedThreadId:threadId,dispatchId,
    checks:[{id:'artifact',type:'file',status:'PASS'}]};
  for(const change of [{source:'self'},{dispatchId:randomUUID()},{observedThreadId:randomUUID()},{threadId:randomUUID()},{planHash:'bad'},{hostId:null},{checks:[]},{checks:[...pass.checks,...pass.checks]}]){
    await updateTask(task.id,r=>{r.independentAcceptance={...pass,...change};return r;});await assert.rejects(approve,/独立 PASS/);
  }
  await updateTask(task.id,r=>{r.independentAcceptance=pass;r.dispatch.id=randomUUID();return r;});
  await assert.rejects(approve,/独立 PASS/);
  await updateTask(task.id,r=>{r.dispatch.id=dispatchId;return r;});await approve();
  assert.equal((await readTask(task.id)).status,'accepted');
});
test('手动任务冻结全局独立约束，缺少或丢失计划拒绝启动及文字验收',async t=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'codex-independent-')),old=process.env.CODEX_MCP_STATE_DIR,oldHome=process.env.CODEX_HOME;
  process.env.CODEX_HOME=tmp;process.env.CODEX_MCP_STATE_DIR=path.join(tmp,'state');
  t.after(async()=>{if(old===undefined)delete process.env.CODEX_MCP_STATE_DIR;else process.env.CODEX_MCP_STATE_DIR=old;
    if(oldHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=oldHome;await fs.rm(tmp,{recursive:true,force:true});});
  const key=randomUUID(),dispatchId=randomUUID();
  const args={cwd:tmp,request_key:key,prompt:'验证文件'};
  await assert.rejects(newTask({...args,independent_review:true}),/acceptance_v2/);
  await fs.writeFile(path.join(tmp,'codex-mcp-config.json'),'{"independentReview":true}');
  await fs.writeFile(path.join(tmp,'.codex-mcp.json'),'{"independentReview":false}');
  await assert.rejects(newTask({...args,independent_review:false}),/acceptance_v2/);
  const task=await newTask({...args,independent_review:false,acceptance_v2:{version:2,checks:[{id:'artifact',type:'file',path:'out.txt'}]}});
  assert.equal(task.options.executionPolicy.values.independentReview,true);
  await updateTask(task.id,r=>{delete r.options.acceptanceV2;return r;});
  await assert.rejects(reserveDispatch(task.id,key,randomUUID(),{checkLaunch:()=>assert.fail('不得进入启动检查')}),/冻结 acceptance_v2/);
  assert.equal((await readTask(task.id)).dispatch,null);
  await updateTask(task.id,r=>{r.status='awaiting_review';r.threadId=randomUUID();r.dispatch={id:dispatchId};r.receipt={dispatchId};return r;});
  await assert.rejects(reviewTask(task.id,key,true,'文字自报不可代替证据',dispatchId),/冻结 acceptance_v2/);
  assert.equal((await readTask(task.id)).status,'awaiting_review');
});
test('仅在已证明退出且任务未阻塞时领取一次原线程排队指令',async()=>{
  const threadId=randomUUID(),opts={cwd:'C:/repo',sandbox:'read-only',executionPolicy:{values:{backend:'exec'}},threadId};
  const ok={threadId,stopConfirmed:true,turnCompleted:true,code:0,failed:false};let calls=0;
  const context={interrupted:0,signal:new AbortController().signal,readQuotaGate:async()=>({paused:false})};
  const managed={takeQueued:async()=>{calls++;return {id:'op1',threadId,text:'补充：只验证目录。'};}};
  for(const altered of [{stopConfirmed:false},{turnCompleted:false},{failed:true},{code:3},{threadId:randomUUID()}])assert.equal(await queuedReplyAtSafeBoundary(opts,{...ok,...altered},managed,context),null);
  assert.equal(await queuedReplyAtSafeBoundary(opts,ok,managed,{...context,readQuotaGate:async()=>({paused:true})}),null);
  assert.equal(calls,0);const next=await queuedReplyAtSafeBoundary(opts,ok,managed,context);
  assert.equal(calls,1);assert.equal(next.mode,'reply');assert.equal(next.threadId,threadId);assert.equal(next.prompt,'补充：只验证目录。');assert.equal(next.executionPolicy,opts.executionPolicy);
  await assert.rejects(()=>queuedReplyAtSafeBoundary(opts,ok,{takeQueued:async()=>({id:'other',threadId:randomUUID(),text:'wrong'})},context));
});
