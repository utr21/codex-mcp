import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {readTask, updateTask} from '../scripts/task-store.mjs';
import {buildTaskHandoff,recordTaskHandoff,readTaskHandoff,summarizeHandoff} from '../scripts/task-handoff.mjs';

const id='ab'.repeat(16), orig='aaaabbbb-0000-4000-8000-000000000001', thread='aaaabbbb-0000-4000-8000-000000000002', dispatch='aaaabbbb-0000-4000-8000-000000000003';
const key='aaaabbbb-0000-4000-8000-000000000004';
const task=(overrides={})=>({schemaVersion:1,id,revision:1,runId:orig,originConversationId:orig,threadId:thread,
  options:{prompt:'修订文档，记录运行证据。',sandbox:'read-only',executionPolicy:{entry:'task',values:{sandbox:'read-only',backend:'exec',handoff:true}}},
  status:'awaiting_review',attempt:1,reworks:0,dispatch:{id:dispatch,workerKey:key},keyHash:'hash-private',
  receipt:{dispatchId:dispatch,originConversationId:orig,cliExitCode:0,turnCompleted:true,text:'模型自述全部测试通过，不应导出。'},
  acceptanceEvidence:'passed',gates:[],...overrides});
const scope={taskId:id,originConversationId:orig,threadId:thread};
test('模型报告不转为事实，本轮回执不等同于独立验收',()=>{
  const h=buildTaskHandoff(task(),{reason:'review',notes:{completed:['模型称通过'],acceptanceEvidence:['PASS'],verified:true}});
  assert.equal(h.observed.currentReceipt.cliExitCode,0);assert.equal(h.observed.recordedReview,null);
  assert.deepEqual(h.reported.completed,['模型称通过']);assert.deepEqual(h.reported.acceptanceEvidence,['PASS']);
  assert.equal(h.pending.length,2);assert.equal(h.verified,undefined);
  assert.ok(!JSON.stringify(h).includes('全部测试通过'));assert.equal(h.constraints.sandbox,'read-only');
  assert.match(summarizeHandoff(h),/未经独立核实/);
});
test('回执与协调者验收必须同源、同次派发，旧证据不能串进新轮次',()=>{
  const t=task();t.review={dispatchId:dispatch,accepted:true,at:111};
  assert.equal(buildTaskHandoff(t).observed.recordedReview.accepted,true);
  t.review.dispatchId=key;assert.equal(buildTaskHandoff(t).observed.recordedReview,null);
  t.receipt.dispatchId=key;assert.equal(buildTaskHandoff(t).observed.currentReceipt,null);
  t.receipt.dispatchId=dispatch;t.receipt.originConversationId=thread;
  assert.equal(buildTaskHandoff(t).observed.receiptAcceptanceState,null);
});
test('相同内容去重，封顶存储，提供不会回写快照的只读副本',()=>{
  const t=task();const a=recordTaskHandoff(t,{reason:'created'});
  const before=JSON.stringify(t.handoffs);t.revision++;
  assert.strictEqual(recordTaskHandoff(t,{reason:'created'}),a);assert.equal(JSON.stringify(t.handoffs),before);
  for(let i=0;i<8;i++) recordTaskHandoff(t,{reason:'checkpoint',notes:{completed:['阶段 '+i]}});
  assert.equal(t.handoffs.length,4);const h=readTaskHandoff(t,scope);assert.equal(h.reported.completed[0],'阶段 7');
  h.reported.completed[0]='overwrite';assert.equal(readTaskHandoff(t,scope).reported.completed[0],'阶段 7');
});
test('拒绝其他会话/任务，旧无属主记录必须显式绑定空来源',()=>{
  const t=task();recordTaskHandoff(t);
  for(const s of [{...scope,taskId:'a'.repeat(32)},{...scope,originConversationId:thread},
    {...scope,threadId:key},{taskId:id},{...scope,originConversationId:'not-uuid'}]) assert.throws(()=>readTaskHandoff(t,s));
  t.handoffs[0].threadId=key;assert.throws(()=>readTaskHandoff(t,scope));
  const legacy=task({originConversationId:null,threadId:null,dispatch:null}), h=recordTaskHandoff(legacy);
  assert.equal(h.originConversationId,null);assert.equal(readTaskHandoff(legacy,{taskId:id,originConversationId:null}).digest,h.digest);
  assert.throws(()=>readTaskHandoff(legacy,{taskId:id}));
});
test('默认不触发动作，不导出凭据、日志或可执行字段，拒绝或阻塞必须可见',()=>{
  const t=task({status:'failed',lastError:'模型拒绝执行；需要人工复核。'});t.options.prompt='示例 request_key='+key;
  t.gates=[{id:dispatch,status:'rejected',blocking:true,secret:key}];
  const h=recordTaskHandoff(t,{reason:'failure',notes:{changedFiles:['src/a.mjs'],testResults:['password=不要保存'],blockers:['拒绝继续'],
    nextActions:['检查文件\n然后等待'],artifacts:['a.log'],knownIssues:['x'.repeat(4000)], 'shellCommand':'do-not-export'}});
  const json=JSON.stringify(h);
  for(const secret of [key,'不要保存','do-not-export','hash-private','workerKey']) assert.ok(!json.includes(secret));
  assert.ok(h.reported.knownIssues[0].length<=220);assert.ok(!h.reported.nextActions[0].includes('\n'));
  assert.equal(h.stage,'failed');assert.match(summarizeHandoff(h),/模型拒绝/);
  assert.ok(h.pending.some(x=>x.includes('不自动恢复')));assert.ok(!Object.hasOwn(h,'command'));
});
test('禁用交接没有持久化副作用，历史状态不伪造恢复',()=>{
  const t=task();t.options.executionPolicy.values.handoff=false;assert.equal(recordTaskHandoff(t),null);assert.ok(!t.handoffs);assert.equal(readTaskHandoff(t,scope),null);
  const h=buildTaskHandoff(task({status:'newer-unknown-state',threadId:'',receipt:null}));
  assert.equal(h.stage,'unknown');assert.ok(h.pending.some(x=>x.includes('缺少原 Codex')));
});
test('通过现有 CAS 事务写入、重新加载并按范围取回记录', async()=>{
  const tmp=await mkdtemp(path.join(path.dirname(fileURLToPath(import.meta.url)),'.handoff-state-'));
  const prior=process.env.CODEX_MCP_STATE_DIR;process.env.CODEX_MCP_STATE_DIR=tmp;
  try{
    const t=task();delete t.revision;
    await updateTask(id,()=>{recordTaskHandoff(t,{reason:'phase_change'});return t;},{create:true});
    const loaded=await readTask(id);const got=readTaskHandoff(loaded,scope);
    const {recordedAt,sourceRevision,digest,...payload}=got;assert.ok(recordedAt>0);
    assert.equal(digest,createHash('sha256').update(JSON.stringify(payload)).digest('hex'));
    assert.equal(got.trigger,'phase_change');assert.match(summarizeHandoff(got),/匹配回执/);
  }finally{
    if(prior===undefined)delete process.env.CODEX_MCP_STATE_DIR;else process.env.CODEX_MCP_STATE_DIR=prior;
    await rm(tmp,{recursive:true,force:true});
  }
});
