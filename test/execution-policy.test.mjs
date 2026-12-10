import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolvePolicy, readLayers, routeExecution } from '../scripts/execution-policy.mjs';
test('三个入口保留 v1.11.1 默认模型，前台不强加模型',() => {
  assert.equal(resolvePolicy('mcp').values.model,null);
  for (const entry of ['runner','task']) assert.equal(resolvePolicy(entry).values.model,'gpt-6.2-sol');
});
test('层级优先级、来源及冻结快照',() => {
  const global={model:'global-model', effort:'max', sandbox:'workspace-write'};
  const s = resolvePolicy('task',{global, project:{model:'project-model'}, confirmed:{model:'confirmed-model'}, explicit:{model:'gpt-6.2-astra', effort:'ultra'}});
  assert.equal(s.values.model,'gpt-6.2-astra'); assert.equal(s.sources.model,'explicit');
  assert.equal(s.values.effort,'ultra'); global.model='changed'; assert.equal(s.values.model,'gpt-6.2-astra');
  assert.throws(()=>{s.values.model='changed';},TypeError);
});
test('会话权限、默认返工上限及受限配置字段',() => {
  for(const layer of ['global','project','confirmed','explicit']){
    const layers=Object.fromEntries(['global','project','confirmed','explicit'].map(k=>[k,{sandbox:k===layer?'read-only':'danger-full-access'}]));
    assert.equal(resolvePolicy('task',layers).values.sandbox,'read-only');
  }
  assert.throws(()=>resolvePolicy('task',{project:{wake_conversation_id:'unexpected'}}));
  assert.throws(()=>resolvePolicy('task',{explicit:{maxReworks:4}}));
  assert.equal(resolvePolicy('mcp',{global:{timeoutSec:600}}).values.timeoutSec,160);
});
test('路由优先协作能力，不启动模型，不静默降级',() => {
  assert.equal(routeExecution({channel:'auto'},{multiStage:true,longRunning:true}).channel,'task');
  assert.equal(routeExecution({channel:'auto'},{estimatedSeconds:170}).channel,'runner');
  assert.equal(routeExecution({channel:'auto'},{estimatedSeconds:1}).channel,'mcp');
  assert.equal(routeExecution({channel:'runner',independentReview:true}).conflict,true);
});
test('读取有效项目配置，拒绝非对象、超大配置与未知授权字段',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'codex-policy-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'.codex-mcp.json');
  await fs.writeFile(file,JSON.stringify({sandbox:'read-only',model:null}));
  assert.deepEqual((await readLayers(dir)).project,{sandbox:'read-only',model:null});
  for(const s of ['[]',' '.repeat(16385),'{"approvals":"never"}']){
    await fs.writeFile(file,s);await assert.rejects(()=>readLayers(dir));
  }
});
