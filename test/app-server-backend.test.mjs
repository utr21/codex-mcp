import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { AppServerClient,runAppServerTurn } from '../scripts/app-server-backend.mjs';
const thread='c4a44e43-af1a-437d-9324-79aca4248580',turn='turn-1';
const base={cwd:process.cwd(),sandbox:'read-only',mode:'run',prompt:'test',model:'test-model',effort:'high'};
function wire(onMessage){
  const proc=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
  const sent=[];const server=m=>proc.stdout.write(JSON.stringify(m)+'\n');
  proc.stdin.on('data',b=>{for(const l of b.toString().trim().split('\n')){const m=JSON.parse(l);sent.push(m);onMessage?.(m,server);}});
  const client=new AppServerClient(proc,{timeoutMs:150});return {proc,client,server,sent};
}
const threadResult=(x={})=>({thread:{id:thread},model:'test-model',cwd:process.cwd(),sandbox:{type:'readOnly'},approvalPolicy:'untrusted',...x});
function host(override=()=>false){
  return wire((m,out)=>{
    if(override(m,out))return;
    if(m.method==='initialize')out({id:m.id,result:{userAgent:'fixture'}});
    else if(['thread/start','thread/resume'].includes(m.method))out({id:m.id,result:threadResult()});
    else if(m.method==='turn/start'){out({id:m.id,result:{turn:{id:turn,status:'inProgress'}}});out({method:'turn/started',params:{threadId:thread,turn:{id:turn,status:'inProgress'}}});}
    else if(m.method==='turn/steer')out({id:m.id,result:{turnId:turn}});
    else if(m.method==='turn/interrupt')out({id:m.id,result:{}});
  });
}
const notice=(out,method,p)=>out({method,params:{threadId:thread,turnId:turn,...p}});
const completed=(out,status='completed')=>notice(out,'turn/completed',{turn:{id:turn,status}});
test('输入模型/沙箱/恢复线程 ID 正确；只记录本轮，回执不冒充模型执行',async()=>{
  const h=host(),ev=[];const r=await runAppServerTurn(h.client,{...base,mode:'reply',threadId:thread,onEvent:e=>ev.push(e),
    async onControlReady(c){
      const receipt=await c.submit({id:'s-1',kind:'steer',threadId:thread,turnId:turn,text:'new instruction'});
      assert.equal(receipt.state,'delivered');assert.equal(receipt.execution,'unverified');
      notice(h.server,'item/completed',{threadId:'unowned',item:{type:'agentMessage',id:'wrong',text:'other'}});
      notice(h.server,'item/completed',{turnId:'unowned',item:{type:'agentMessage',id:'wrong',text:'other'}});
      notice(h.server,'item/completed',{item:{type:'agentMessage',id:'a',text:'bound'}});
      const tokenUsage={last:{inputTokens:3,outputTokens:2,totalTokens:5},total:{inputTokens:903,outputTokens:52,totalTokens:955}};
      notice(h.server,'thread/tokenUsage/updated',{tokenUsage});notice(h.server,'thread/tokenUsage/updated',{tokenUsage});
      completed(h.server);
    }});
  assert.equal(r.failed,false);assert.equal(r.usage.input_tokens,3);assert.equal(r.usage.output_tokens,2);assert.equal(r.reply,'bound');
  assert.deepEqual(ev.filter(e=>e.type==='item.completed').map(e=>e.item.text),['bound']);
  const t=h.sent.find(m=>m.method==='thread/resume').params;assert.equal(t.threadId,thread);assert.equal(t.sandbox,'read-only');assert.equal(t.approvalPolicy,'untrusted');
  assert.equal(h.sent.find(m=>m.method==='turn/steer').params.expectedTurnId,turn);
});
test('线程恢复、沙箱、审批、模型或 cwd 不符时拒绝发起轮次',async()=>{
  for(const update of [{thread:{id:'wrong'}},{sandbox:{type:'dangerFullAccess'}},{approvalPolicy:'never'},{model:'wrong'},{cwd:'does-not-exist'}]){
    const h=host((m,out)=>{if(m.method==='thread/resume'){out({id:m.id,result:threadResult(update)});return true;}});
    await assert.rejects(runAppServerTurn(h.client,{...base,mode:'reply',threadId:thread}));
    assert.ok(!h.sent.some(m=>m.method==='turn/start'));
  }
});
test('turn/start 回执前到达的事件仅在 ID 匹配后采纳，不给已结束任务暴露控制器',async()=>{
  const h=host((m,out)=>{if(m.method==='turn/start'){notice(out,'item/completed',{item:{type:'agentMessage',id:'x',text:'早到'}});completed(out);
    out({id:m.id,result:{turn:{id:turn}}});return true;}});
  const r=await runAppServerTurn(h.client,{...base,onControlReady:()=>assert.fail('finished turn')});
  assert.equal(r.reply,'早到');assert.equal(r.turnCompleted,true);
});
test('审批/权限申请无可用桥接时明确拒绝；不回复通过',async()=>{
  const h=host();const r=await runAppServerTurn(h.client,{...base,onControlReady:()=>{
    h.server({id:921,method:'item/permissions/requestApproval',params:{}});completed(h.server);
  }});
  assert.equal(r.failed,true);assert.equal(h.sent.find(m=>m.id===921).error.code,-32001);
});
test('中断确认与最终终态分开；丢线为未知，失败不报正常结束',async()=>{
  let ack,phase;
  const h=host();const r=await runAppServerTurn(h.client,{...base,onControlReady:async c=>{
    ack=await c.submit({id:'i',kind:'interrupt',threadId:thread,turnId:turn});phase=c.binding().phase;completed(h.server,'interrupted');
  }});assert.equal(phase,'active');assert.equal(ack.execution,'unverified');assert.equal(r.turnCompleted,false);assert.equal(r.runtime.terminalStatus,'interrupted');
  const h2=host();const r2=await runAppServerTurn(h2.client,{...base,onControlReady:()=>h2.proc.emit('close',1,null)});
  assert.equal(r2.stopConfirmed,false);assert.equal(r2.runtime.terminalStatus,'unknown');assert.equal(r2.failed,true);
});
test('传输拆包与并发乱序、请求拒绝/超时/断连分别报告',async()=>{
  const h=wire();const a=h.client.request('one'),b=h.client.request('two');
  const [x,y]=h.sent;const data=Buffer.from(JSON.stringify({id:y.id,result:'测试'})+'\n'+JSON.stringify({id:x.id,error:{code:9,message:'拒绝'}})+'\n');
  h.proc.stdout.write(data.subarray(0,20));h.proc.stdout.write(data.subarray(20));
  assert.equal(await b,'测试');await assert.rejects(a,e=>e.rpcRejected&&e.code===9);
  await assert.rejects(h.client.request('timeout'),/超时/);const p=h.client.request('close');h.proc.emit('close',0,null);await assert.rejects(p,/关闭/);
});

test('真实生产 executeCodex 入口选择 app-server 并与独立协议模拟子进程通信',async()=>{
  const {mkdtemp,writeFile,rm}=await import('node:fs/promises');
  const path=await import('node:path'),os=await import('node:os');
  const {executeCodex}=await import('../scripts/codex-exec.mjs');
  const dir=await mkdtemp(path.join(os.tmpdir(),'codex-mcp-wire-'));
  try {
    // Node as fixture launcher: argv[1] is the fixture script named app-server.
    await writeFile(path.join(dir,'app-server'),[
      "const rl=require('node:readline').createInterface({input:process.stdin});",
      "const out=o=>process.stdout.write(JSON.stringify(o)+'\\n');",
      "rl.on('line',s=>{const m=JSON.parse(s),p=m.params||{};",
      "if(m.method==='initialize')out({id:m.id,result:{userAgent:'simulation'}});",
      "if(m.method==='thread/start')out({id:m.id,result:{approvalPolicy:'untrusted',sandbox:{type:'readOnly'},cwd:p.cwd,thread:{id:'"+thread+"'}}});",
      "if(m.method==='turn/start'){out({id:m.id,result:{turn:{id:'t'}}});out({method:'item/completed',params:{threadId:'"+thread+"',turnId:'t',item:{id:'a',type:'agentMessage',text:'wire-test'}}});out({method:'turn/completed',params:{threadId:'"+thread+"',turn:{id:'t',status:'completed'}}});}});"
    ].join('\n'));
    const r=await executeCodex({path:process.execPath,versionText:'fixture'},{cwd:dir,mode:'run',ephemeral:true,sandbox:'read-only',prompt:'测试',
      executionPolicy:{values:{backend:'app-server'}},signal:AbortSignal.timeout(10000)});
    assert.equal(r.failed,false);assert.equal(r.backend,'app-server');assert.equal(r.reply,'wire-test');assert.equal(r.threadId,thread);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('turn/start 回执及异轮次 started 不开放控制，直到服务端确认本轮活动',async()=>{
  let ready=0;
  const h=host((m,out)=>{
    if(m.method!=='turn/start')return false;
    out({id:m.id,result:{turn:{id:turn,status:'inProgress'}}});
    out({method:'turn/started',params:{threadId:thread,turn:{id:'old',status:'inProgress'}}});
    setTimeout(()=>{assert.equal(ready,0);out({method:'turn/started',params:{threadId:thread,turn:{id:turn,status:'inProgress'}}});},10);return true;
  });
  const r=await runAppServerTurn(h.client,{...base,onControlReady:c=>{ready++;assert.equal(c.binding().phase,'active');completed(h.server);}});
  assert.equal(r.failed,false);assert.equal(ready,1);
});
