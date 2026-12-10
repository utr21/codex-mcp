import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readTask, updateTask } from '../scripts/task-store.mjs';
import { bindLiveControl, claimLiveControl, claimQueuedLiveControl, closeLiveControl,
  finishLiveControl, submitLiveControl } from '../scripts/live-control-store.mjs';

let root;
const old = process.env.CODEX_MCP_STATE_DIR;
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(),'codex-control-v112-'));
  process.env.CODEX_MCP_STATE_DIR = root;
});
after(async () => {
  if (old === undefined) delete process.env.CODEX_MCP_STATE_DIR;
  else process.env.CODEX_MCP_STATE_DIR = old;
  await fs.rm(root,{recursive:true,force:true});
});
async function fixture() {
  const taskId = randomUUID().replaceAll('-','');
  const dispatchId = randomUUID(), threadId = randomUUID(), turnId = randomUUID(), origin = randomUUID();
  await updateTask(taskId,()=>({schemaVersion:1,id:taskId,cwd:root,threadId,originConversationId:origin,
    dispatch:{id:dispatchId,boundary:'executing'}}),{create:true});
  const binding = {threadId,turnId,actions:['queue','steer','interrupt']};
  await bindLiveControl(taskId,dispatchId,binding);
  const request = (action='steer') => ({
    action,request_id:randomUUID(),dispatch_id:dispatchId,thread_id:threadId,turn_id:turnId,
    ...(action !== 'interrupt' && {instruction:'use synthetic report marker'}),
  });
  return {taskId,dispatchId,threadId,origin,binding,request};
}

test('当前轮次和任务归属校验，重复请求不产生第二次领取',async()=>{
  const f=await fixture(), msg=f.request();
  await assert.rejects(submitLiveControl(f.taskId,randomUUID(),msg));
  await assert.rejects(submitLiveControl(f.taskId,f.origin,{...msg,turn_id:randomUUID()}));
  await assert.rejects(submitLiveControl(f.taskId,f.origin,{...msg,instruction:'api_key=private_blob'}));
  const queued=await submitLiveControl(f.taskId,f.origin,msg);
  assert.equal(queued.state,'queued');
  assert.deepEqual(await submitLiveControl(f.taskId,f.origin,msg),queued);
  await assert.rejects(submitLiveControl(f.taskId,f.origin,{...msg,instruction:'changed'}));
  const claims=await Promise.all(Array.from({length:9},()=>claimLiveControl(f.taskId,f.dispatchId,f.binding)));
  assert.equal(claims.filter(Boolean).length,1);
  await finishLiveControl(f.taskId,f.dispatchId,msg.request_id,{state:'delivered'});
  const latest=(await readTask(f.taskId)).v112Control;
  assert.equal(latest.receipts.at(-1).state,'delivered');
  assert.equal(latest.receipts.at(-1).execution,'unverified');
});
test('失去活跃连接时，已领取的干预保持未知，不重复派发',async()=>{
  const f=await fixture(), msg=f.request('interrupt');
  await submitLiveControl(f.taskId,f.origin,msg);
  assert.ok(await claimLiveControl(f.taskId,f.dispatchId,f.binding));
  await closeLiveControl(f.taskId,f.dispatchId);
  assert.equal((await readTask(f.taskId)).v112Control.requests[0].state,'unknown');
  assert.equal(await claimLiveControl(f.taskId,f.dispatchId,f.binding),null);
});
test('Queue 不占用活动轮次，仅能在证实停止后同线程串行领取',async()=>{
  const f=await fixture(), msg=f.request('queue');
  await submitLiveControl(f.taskId,f.origin,msg);
  assert.equal(await claimLiveControl(f.taskId,f.dispatchId,f.binding),null);
  assert.equal(await claimQueuedLiveControl(f.taskId,f.dispatchId,f.threadId,()=>true),null);
  await closeLiveControl(f.taskId,f.dispatchId);
  await updateTask(f.taskId,t=>{t.dispatch.boundary='stopped';return t;});
  assert.equal(await claimQueuedLiveControl(f.taskId,f.dispatchId,f.threadId,()=>false),null);
  const outcome=await Promise.all(Array.from({length:8},()=>claimQueuedLiveControl(f.taskId,f.dispatchId,f.threadId,()=>true)));
  assert.deepEqual(outcome.filter(Boolean),[{id:msg.request_id,threadId:f.threadId,text:msg.instruction}]);
});
