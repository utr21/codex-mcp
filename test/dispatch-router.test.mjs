import test from 'node:test';
import assert from 'node:assert/strict';
import { routeExecution } from '../scripts/dispatch-router.mjs';

test('短时、长时和协作条件分别选择三条现有通道', () => {
  for (const [facts, channel] of [[{estimatedSeconds:160},'mcp'],[{estimatedSeconds:161},'runner'],
    [{complexity:'high'},'task'],[{longRunning:true},'runner'],[{},'mcp']]) {
    const result=routeExecution({},facts); assert.equal(result.channel,channel); assert.equal(result.conflict,false); assert.ok(result.reason);
  }
});
test('持续状态需要优先于耗时，独立验收不使用后台通道', () => {
  for(const key of ['gates','multiStage','recovery','independentReview','bidirectional','persistent']) {
    assert.equal(routeExecution({channel:'auto'},{longRunning:true,[key]:true}).channel,'task');
  }
  assert.equal(routeExecution({independentReview:true},{estimatedSeconds:1}).channel,'task');
});
test('手动优先；不可满足时保持请求并明确禁止派发', () => {
  for(const chan of ['mcp','runner','task']) assert.deepEqual(routeExecution({channel:chan},{complexity:'high'}).channel,chan);
  for(const chan of ['mcp','runner']) { const r=routeExecution({channel:chan,independentReview:true}); assert.equal(r.channel,chan);assert.equal(r.conflict,true); }
  assert.equal(routeExecution({channel:'mcp'},{longRunning:true}).conflict,true);
});
test('历史任务路由保持不变，不按新偏好或新特征重派', () => {
  const f={existingChannel:'runner',multiStage:true};
  assert.equal(routeExecution({},f).channel,'runner'); assert.equal(routeExecution({channel:'mcp'},f).conflict,true);
  assert.equal(routeExecution({channel:'task'},f).channel,'runner');
});
test('拒绝会造成误判的布尔、数值或通道类型，纯函数没有副作用', () => {
  for(const f of [{longRunning:'false'}, {estimatedSeconds:'10'}, {estimatedSeconds:-1}, {estimatedSeconds:Infinity}, {complexity:'arbitrary'}, {existingChannel:'bad'}]) assert.throws(()=>routeExecution({},f));
  assert.throws(()=>routeExecution({channel:'bad'})); assert.throws(()=>routeExecution({independentReview:'false'}));
  const p=Object.freeze({channel:'auto'}),f=Object.freeze({estimatedSeconds:17});assert.deepEqual(routeExecution(p,f),routeExecution(p,f));assert.ok(Object.isFrozen(routeExecution(p,f)));
});

// Orchestrator tests inject ordinary local functions; none starts a model.
import {dispatchRoutedOnce,createFileRouteStore} from '../scripts/dispatch-router.mjs';
import {mkdtemp,rm,readdir,readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run=promisify(execFile);
const testDir=path.dirname(fileURLToPath(import.meta.url));
async function workspace(f) {const dir=await mkdtemp(path.join(testDir,'.routing-state-'));try{return await f(dir);}finally{await rm(dir,{recursive:true,force:true});}}
const origin='12345678-abcd-4000-8000-000000000001', thread='12345678-abcd-4000-8000-000000000002';
function opts(cwd,extra={}){return {requestId:randomUUID(),cwd,originConversationId:origin,request:{prompt:'敏感任务内容，不得落入路由账本'},
  prefs:{channel:'auto'},facts:{estimatedSeconds:15},store:createFileRouteStore(cwd),...extra};}
test('按选择的三个通道分别只调一个宿主入口，重试只返回允许公开的标识',()=>workspace(async cwd=>{
  const calls=[];const launchers=Object.fromEntries(['mcp','runner','task'].map(c=>[c,async a=>{
    calls.push([c,a.requestId]);return {value:'secret-output',refs:{threadId:thread,taskId:'not-a-task',raw:'never-store'}};
  }]));
  for(const [facts,channel] of [[{},'mcp'],[{longRunning:true},'runner'],[{gates:true},'task']]){
    const a=opts(cwd,{facts,launchers});let started=await dispatchRoutedOnce(a);assert.equal(started.channel,channel);assert.equal(started.value,'secret-output');
    let replay=await dispatchRoutedOnce({...a,store:createFileRouteStore(cwd)});assert.equal(replay.state,'returned');
    assert.equal(replay.duplicate,true);assert.equal(replay.value,undefined);assert.deepEqual(replay.refs,{threadId:thread});
  }
  assert.deepEqual(calls.map(x=>x[0]),['mcp','runner','task']);
  const ledger=path.join(cwd,'routed-executions-v1');const json=(await Promise.all((await readdir(ledger)).map(f=>readFile(path.join(ledger,f),'utf8')))).join('');
  for(const token of ['敏感任务内容','secret-output','never-store',...calls.map(x=>x[1])])assert.ok(!json.includes(token));
}));
test('并发输单竞争：原子占用前不调用、不跨通道重发',()=>workspace(async cwd=>{
  const a=opts(cwd);let n=0;const launchers={mcp:async()=>{n++;await new Promise(r=>setTimeout(r,35));return {value:1};}};
  const all=await Promise.all(Array.from({length:12},()=>dispatchRoutedOnce({...a,launchers,store:createFileRouteStore(cwd)})));
  assert.equal(n,1);assert.equal(all.filter(x=>x.launched).length,1);assert.equal(all.filter(x=>x.duplicate).length,11);
  const later=await dispatchRoutedOnce({...a,launchers});assert.equal(later.state,'returned');
}));
test('同一原始请求变换 JSON 对象键序仍幂等，改变业务输入/显式通道必须拒绝',()=>workspace(async cwd=>{
  const a=opts(cwd,{request:{b:2,a:1,channel:'mcp'},launchers:{mcp:async()=>({value:null})}});
  assert.equal((await dispatchRoutedOnce(a)).launched,true);
  assert.equal((await dispatchRoutedOnce({...a,request:{channel:'mcp',a:1,b:2}})).duplicate,true);
  for (const req of [{a:1,b:3,channel:'mcp'},{b:2,a:1,channel:'runner'}])
    await assert.rejects(dispatchRoutedOnce({...a,request:req}),/摘要冲突/);
  await assert.rejects(dispatchRoutedOnce({...a,request:{num:NaN}}),/JSON/);
}));
test('冲突、历史任务、预取消、未绑定启动器均不调用宿主',()=>workspace(async cwd=>{
 const a=opts(cwd);const expected=[
  [{prefs:{channel:'runner',independentReview:true}},'conflict'],
  [{facts:{existingChannel:'mcp'}},'existing'],[{signal:AbortSignal.abort()},'not_started']];
 let n=0;const launchers={mcp:()=>{n++;return {};}};
 for(const [extra,state] of expected) assert.equal((await dispatchRoutedOnce({...a,launchers,...extra})).state,state);
 await assert.rejects(dispatchRoutedOnce({...a,launchers:{}}),/启动器/);assert.equal(n,0);
}));
test('已调用但被拒绝或超时的启动器，交付未知，不得再试或换通道',()=>workspace(async cwd=>{
 let calls=0;const a=opts(cwd,{launchers:{mcp:async()=>{calls++;throw Error('底层连接在回执之前断开');},runner:()=>{throw Error('错误降级');}}});
 assert.equal((await dispatchRoutedOnce(a)).state,'unknown');
 const again=await dispatchRoutedOnce({...a,prefs:{channel:'runner'}});assert.equal(again.state,'unknown');assert.equal(again.channel,'mcp');assert.equal(calls,1);
}));
test('进程在占用后崩溃，另一 Node 进程接手时不重派',()=>workspace(async cwd=>{
 const a=opts(cwd);const mod=new URL('../scripts/dispatch-router.mjs',import.meta.url).href;
 const code='import {dispatchRoutedOnce,createFileRouteStore} from '+JSON.stringify(mod)+';const args='+JSON.stringify({cwd,requestId:a.requestId,request:a.request,originConversationId:origin})+';await dispatchRoutedOnce({...args,store:createFileRouteStore(args.cwd),launchers:{mcp:()=>process.exit(19)}});';
 await assert.rejects(run(process.execPath,['--input-type=module','-e',code],{cwd}),e=>e.code===19);
 let called=false;const res=await dispatchRoutedOnce({...a,launchers:{mcp:()=>{called=true;}}});assert.equal(res.state,'unknown');assert.equal(res.duplicate,true);assert.equal(called,false);
}));
