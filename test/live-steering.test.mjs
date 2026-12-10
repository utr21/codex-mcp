import test from 'node:test';
import assert from 'node:assert/strict';
import {SteeringController,backendCapabilities} from '../scripts/live-steering.mjs';
const setup = (backend='exec',extras={})=>{const c=new SteeringController({backend,...extras});c.bindThread('thread');c.bindTurn('thread','turn');return c;};
const cmd=(kind='steer',x={})=>({kind,id:'op1',threadId:'thread',turnId:'turn',text:'追加说明',...x});
test('exec 不自称支持 Steer，降级须明确同意',async()=>{
  const c=setup();assert.equal(backendCapabilities('exec').steer,false);
  assert.equal((await c.submit(cmd())).state,'failed');
  assert.equal((await c.submit(cmd('steer',{id:'op2',allowQueueFallback:true}))).state,'queued');
  assert.equal(await c.claimQueued('op2'),null);c.finish('thread','turn','completed');
  const q=await c.claimQueued('op2');assert.equal(q.threadId,'thread');assert.equal(q.receipt.state,'claimed');
  assert.equal(await c.claimQueued('op2'),null);
});
test('归属与内容指纹：异线程、旧轮次、跨实例和冲突拒绝，相同并发请求只发一次',async()=>{
  let sent=0;const c=setup('app-server',{send:async(m,p)=>{sent++;assert.equal(m,'turn/steer');assert.equal(p.expectedTurnId,'turn');return {turnId:'turn'};}});
  for(const bad of [{owner:'not-mine'},{threadId:'wrong'},{turnId:'wrong'}])await assert.rejects(c.submit(cmd('steer',bad)),/不匹配/);
  const [a,b]=await Promise.all([c.submit(cmd()),c.submit(cmd())]);assert.equal(sent,1);
  assert.equal(a.state,'delivered');assert.equal(a.execution,'unverified');assert.deepEqual(a,b);
  await assert.rejects(c.submit(cmd('steer',{text:'changed'})),/其他请求/);
});
test('丢失确认不自动重复投递或降级，丢线不允许领取排队指令',async()=>{
  let sent=0;const c=setup('app-server',{send:async()=>{sent++;throw new Error('lost');}});
  assert.equal((await c.submit(cmd('steer',{allowQueueFallback:true}))).state,'unknown');
  assert.equal((await c.submit(cmd('steer',{allowQueueFallback:true}))).state,'unknown');assert.equal(sent,1);
  await c.submit(cmd('queue',{id:'q'}));c.disconnected();assert.equal(await c.claimQueued('q'),null);
});
test('Interrupt 的协议确认不等于已中断；协议拒绝记录失败',async()=>{
  const calls=[];const c=setup('app-server',{send:async(m,p)=>{calls.push([m,p]);if(m==='turn/steer')throw Object.assign(new Error('rejected'),{rpcRejected:true});return {};}});
  const r=await c.submit(cmd('interrupt'));assert.equal(r.state,'delivered');assert.equal(c.binding().phase,'active');
  assert.deepEqual(calls,[['turn/interrupt',{threadId:'thread',turnId:'turn'}]]);
  assert.equal((await c.submit(cmd('steer',{id:'2'}))).state,'failed');c.finish('thread','turn','interrupted');assert.equal(c.binding().phase,'stopped');
});
test('写回执失败时不执行后续发送；停止后拒绝新提交',async()=>{
  let sent=false;const c=setup('app-server',{onReceipt:r=>{if(r.state==='pending')throw new Error('storage');},send:()=>{sent=true;}});
  await assert.rejects(c.submit(cmd()),/storage/);assert.equal(sent,false);c.finish('thread','turn','completed');
  assert.equal((await c.submit(cmd('queue',{id:'after'}))).state,'failed');
});
