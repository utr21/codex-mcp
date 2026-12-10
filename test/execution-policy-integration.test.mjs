import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import { savePolicyLayer, effectivePolicy, resolvePolicy } from '../scripts/execution-policy.mjs';
import { rememberThreadPolicy, resumePolicy } from '../scripts/thread-policy.mjs';
import { normalizeCatalog, validateCatalogChoice } from '../scripts/model-catalog.mjs';

async function fixture(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'codex-policy-v1120-'));
  const home=path.join(dir,'home'),project=path.join(dir,'project');
  await Promise.all([fs.mkdir(home,{mode:0o700}),fs.mkdir(project)]);
  const previous={CODEX_HOME:process.env.CODEX_HOME,CODEX_MCP_STATE_DIR:process.env.CODEX_MCP_STATE_DIR};
  process.env.CODEX_HOME=home;process.env.CODEX_MCP_STATE_DIR=path.join(home,'state');
  t.after(async()=>{for(const [k,v] of Object.entries(previous)){if(v===undefined) delete process.env[k];else process.env[k]=v;}await fs.rm(dir,{recursive:true,force:true});});
  return {home,project};
}
test('设置保存与只读配置查询所见相同，项目不能授予不同后端或更宽权限',async t=>{
  const {project}=await fixture(t);
  await savePolicyLayer(project,'global',{sandbox:'read-only',effort:'medium'});
  await savePolicyLayer(project,'project',{sandbox:'danger-full-access',backend:'app-server',model:'example',effort:'high'});
  const {values,sources}=await effectivePolicy('runner',project,{effort:'xhigh'});
  assert.equal(values.backend,'exec');assert.equal(values.sandbox,'read-only');assert.equal(sources.sandbox,'global');
  assert.equal(values.effort,'xhigh');assert.equal(values.model,'example');assert.equal(sources.model,'project');
  assert.equal((await effectivePolicy('runner',project,{backend:'app-server'})).values.backend,'app-server');
  await assert.rejects(()=>savePolicyLayer(project,'global',{wake_conversation_id:'no'}));
  await savePolicyLayer(project,'project',{});assert.equal((await effectivePolicy('runner',project)).values.model,'gpt-6.2-sol');
});
test('原会话恢复不因文件改动扩大权限、不会隐式更换后端',async t=>{
  const {project,home}=await fixture(t),id=randomUUID(),orig=resolvePolicy('runner',{explicit:{model:'gpt-6.2-astra',effort:'ultra',sandbox:'workspace-write',backend:'app-server'}});
  await rememberThreadPolicy(id,project,orig);
  const next=resolvePolicy('mcp',{global:{model:'other',effort:'medium'}});
  const resumed=await resumePolicy(id,project,next);assert.equal(resumed.values.sandbox,'workspace-write');assert.equal(resumed.values.model,'gpt-6.2-astra');assert.equal(resumed.values.effort,'ultra');assert.equal(resumed.values.backend,'app-server');
  await assert.rejects(()=>resumePolicy(id,home,next));
  await assert.rejects(()=>resumePolicy(id,project,next,{backend:'exec'}));
  await resumePolicy(id,project,resolvePolicy('mcp',{explicit:{sandbox:'read-only'}}),{sandbox:'read-only'});
  assert.equal((await resumePolicy(id,project,next)).values.sandbox,'read-only');
});
test('旧会话没有权限证据不隐式继承全权限；长期任务保留明确覆盖',async t=>{
  const {project}=await fixture(t);
  assert.equal((await resumePolicy(randomUUID(),project,resolvePolicy('mcp'))).values.sandbox,'read-only');
  assert.equal((await resumePolicy(randomUUID(),project,resolvePolicy('mcp',{explicit:{sandbox:'workspace-write'}}),{sandbox:'workspace-write'})).values.sandbox,'workspace-write');
});
test('真实目录声明与真实执行值分离；不为模型选择发起新轮次',()=>{
  const rows=normalizeCatalog([{model:'gpt-6.2-astra',supportedReasoningEfforts:[{reasoningEffort:'ultra'}]}]);
  assert.equal(validateCatalogChoice('gpt-6.2-astra','ultra',{rows,at:123}).state,'listed');
  assert.throws(()=>validateCatalogChoice('gpt-6.2-astra','medium',{rows,at:123}));
  assert.equal(validateCatalogChoice('custom-provider','medium',{rows,at:123}).state,'not_listed');
  assert.equal(validateCatalogChoice('custom-provider','medium',null).state,'not_verified');
});
test('MCP tools/call 可读取实际合并配置，绝不启动模型或写入配置',async t=>{
  const {project}=await fixture(t);
  await fs.writeFile(path.join(project,'.codex-mcp.json'),JSON.stringify({sandbox:'read-only',model:'custom-model'}));
  const server=fileURLToPath(new URL('../scripts/codex-mcp-server.mjs',import.meta.url));
  const cp=spawn(process.execPath,[server],{stdio:['pipe','pipe','pipe'],env:process.env});
  t.after(()=>cp.kill());let lines='';cp.stdout.setEncoding('utf8');cp.stdout.on('data',v=>{lines+=v;});
  const exited=new Promise((resolve,reject)=>{cp.once('error',reject);cp.once('exit',resolve);});
  cp.stdout.on('data',()=>{if(lines.includes('\n') && !cp.stdin.writableEnded)cp.stdin.end();});
  const timer=setTimeout(()=>cp.kill(),5000);t.after(()=>clearTimeout(timer));
  cp.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'codex_resolve_execution',arguments:{cwd:project,entry:'runner'}}})+'\n');
  assert.equal(await exited,0);const payload=JSON.parse(lines.trim());const policy=JSON.parse(payload.result.content[0].text);
  assert.equal(policy.values.sandbox,'read-only');assert.equal(policy.values.model,'custom-model');assert.equal(policy.executionObserved,false);
});
test('真实 MCP codex_dispatch 对冲突通道不发起模型，返回工具错误',async t=>{
  const {project}=await fixture(t);const cp=spawn(process.execPath,[fileURLToPath(new URL('../scripts/codex-mcp-server.mjs',import.meta.url))],{stdio:['pipe','pipe','pipe'],env:process.env});
  t.after(()=>cp.kill());const timer=setTimeout(()=>cp.kill(),5000);t.after(()=>clearTimeout(timer));
  const lines=createInterface({input:cp.stdout}), read=lines[Symbol.asyncIterator]();
  cp.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'codex_dispatch',arguments:{
    cwd:project,request_id:randomUUID(),prompt:'仅检查配置信息',channel:'mcp',needs_gates:true,sandbox:'read-only'}}})+'\n');
  const line=await read.next();assert.equal(line.done,false);cp.stdin.end();
  const result=JSON.parse(line.value).result;assert.equal(result.isError,true);
  const routed=JSON.parse(result.content[0].text);assert.equal(routed.launched,false);assert.equal(routed.state,'conflict');
});
test('真实 MCP 对显式、全局与项目独立要求缺少计划均失败且不预留',async t=>{
  const {project,home}=await fixture(t);
  const cp=spawn(process.execPath,[fileURLToPath(new URL('../scripts/codex-mcp-server.mjs',import.meta.url))],{stdio:['pipe','pipe','pipe'],env:process.env});
  t.after(()=>cp.kill());const timer=setTimeout(()=>cp.kill(),5000);t.after(()=>clearTimeout(timer));
  const lines=createInterface({input:cp.stdout}),read=lines[Symbol.asyncIterator]();
  let id=0;
  async function call(name,extra={},wantError=true){
    const args={cwd:project,prompt:'不要启动模型',request_key:randomUUID(),sandbox:'read-only',
      ...(name==='codex_dispatch'&&{request_id:randomUUID()}),...extra};
    cp.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}})+'\n');
    const line=await read.next();assert.equal(line.done,false);
    const result=JSON.parse(line.value).result;
    if(wantError){assert.equal(result.isError,true);assert.match(result.content[0].text,/acceptance_v2/);}
    else{assert.notEqual(result.isError,true);return JSON.parse(result.content[0].text);}
  }
  await call('codex_dispatch',{independent_review:true});
  await call('codex_task_create',{independent_review:true});
  await savePolicyLayer(project,'global',{independentReview:true});
  await savePolicyLayer(project,'project',{independentReview:false});
  await call('codex_dispatch',{independent_review:false});
  await call('codex_task_create',{independent_review:false});
  await savePolicyLayer(project,'global',{independentReview:false});
  await savePolicyLayer(project,'project',{independentReview:true});
  await call('codex_dispatch');
  await call('codex_task_create');
  const state=process.env.CODEX_MCP_STATE_DIR;
  const entries=await fs.readdir(state,{recursive:true}).catch(e=>e.code==='ENOENT'?[]:Promise.reject(e));
  assert.ok(!entries.some(p=>p.includes('routed-executions-v1')||/^[a-f0-9]{32}\.json$/.test(path.basename(p))));
  const created=await call('codex_task_create',{acceptance_v2:{version:2,checks:[{id:'report',type:'file',path:'report.txt'}]}},false);
  assert.match(created.task_id,/^[a-f0-9]{32}$/);assert.equal(created.status,'queued');
  assert.equal(created.attempt,0);assert.equal(created.dispatch_id,null);
  cp.stdin.end();
});
