import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { mkdtemp,readdir,readFile,rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {parseAcceptanceTask} from '../scripts/acceptance-receipt.mjs';
import {createFileRouteStore} from '../scripts/dispatch-router.mjs';
import {dispatchNewCodexTask,spawnBundledRunner} from '../scripts/routed-task-launchers.mjs';

const orig='11112222-aaaa-4000-8000-000000000001', thread='11112222-aaaa-4000-8000-000000000002';
const dispatchId='11112222-aaaa-4000-8000-000000000003', taskId='ab'.repeat(16);
const mcpReply=(text,isError=false)=>({content:[{type:'text',text}],isError});
async function setup(f){
  const dir=await mkdtemp(path.join(path.dirname(fileURLToPath(import.meta.url)),'.routed-launchers-'));
  const args={cwd:dir,prompt:'只检查普通示例文档',request_id:randomUUID(),origin_conversation_id:orig};
  const options={store:createFileRouteStore(dir),resolvePolicy:async(_entry,_cwd,explicit)=>({values:explicit})};
  try{return await f(args,options);}finally{await rm(dir,{recursive:true,force:true});}
}
const unexpected=(which)=>()=>{assert.fail('不应该调用 '+which);};

test('前台调用现有 codex_run 适配点，仅转发既有合法字段并保留错误',()=>setup(async(args,opts)=>{
  args={...args,model:'gpt-6.2-astra',reasoning_effort:'ultra',sandbox:'read-only',timeout_sec:40,
    request_key:randomUUID(),acceptance:{artifacts:['result.txt']}};
  let calls=0;const o={...opts,spawnRunner:unexpected('Runner'),invokeTaskTool:unexpected('持久任务'),
    invokeMcpRun:async payload=>{
      calls++;
      assert.deepEqual({...payload,cwd:args.cwd},{cwd:args.cwd,prompt:args.prompt,model:args.model,
        reasoning_effort:'ultra',sandbox:'read-only',timeout_sec:40,origin_conversation_id:orig,acceptance:args.acceptance});
      return mcpReply('错误证据 '+args.request_key,true);
    }};
  const r=await dispatchNewCodexTask(args,o);
  assert.equal(r.channel,'mcp');assert.equal(r.state,'returned');assert.equal(r.value.isError,true);
  assert.equal(r.value.status,'mcp_reported_error');assert.ok(!JSON.stringify(r).includes(args.request_key));
  const dup=await dispatchNewCodexTask(args,o);assert.equal(dup.duplicate,true);assert.equal(dup.value,undefined);assert.equal(calls,1);
}));
test('长任务调用实际有的 Runner 模式/选项，验收块从 stdin 经旧解析器精确读回',()=>setup(async(args,opts)=>{
  args={...args,long_running:true,sandbox:'workspace-write',timeout_sec:300,prompt:'不要启动测试模型',backend:'exec',
    acceptance:{commands:['fixture check'],artifacts:['result.txt']}};
  let calls=0;const o={...opts,invokeMcpRun:unexpected('MCP'),invokeTaskTool:unexpected('持久任务'),
    spawnRunner:async ({argv,stdin,cwd})=>{
      calls++;
      assert.deepEqual(argv,['--mode','run','--cwd',cwd,'--sandbox','workspace-write','--timeout','300','--backend','exec','--origin-conversation-id',orig]);
      assert.ok(!argv.includes(args.prompt));assert.deepEqual(parseAcceptanceTask(stdin,'run').acceptance,args.acceptance);
      return {status:'process_spawned',pid:1234};
    }};
  const r=await dispatchNewCodexTask(args,o);
  assert.equal(r.channel,'runner');assert.deepEqual(r.value,{status:'process_spawned',pid:1234});assert.equal(calls,1);
}));
test('持久任务只使用真实既有 create/start，operation_id 稳定且私钥不进入回执或账本',()=>setup(async(args,opts)=>{
  const key=randomUUID();const plan={version:2,checks:[{id:'artifact',type:'file',path:'result.txt'}]};args={...args,acceptance_v2:plan,request_key:key,sandbox:'read-only'};
  const calls=[];
  const o={...opts,invokeMcpRun:unexpected('MCP'),spawnRunner:unexpected('Runner'),
    invokeTaskTool:async (name,params,signal)=>{
      calls.push(name);assert.ok(signal instanceof AbortSignal);
      assert.equal(params.request_key,key);
      if(calls.length===1){assert.equal(name,'codex_task_create');assert.equal(params.origin_conversation_id,orig);
        assert.equal(params.sandbox,'read-only');assert.deepEqual(params.acceptance_v2,plan);assert.equal(params.independent_review,true);return {task_id:taskId,request_key:key};}
      assert.equal(name,'codex_task_control');
      assert.deepEqual(params,{task_id:taskId,request_key:key,operation:'start',operation_id:args.request_id});
      return {task_id:taskId,dispatch_id:dispatchId,thread_id:thread,status:'starting',request_key:key};
    }};
  const r=await dispatchNewCodexTask(args,o);assert.equal(r.channel,'task');assert.deepEqual(r.refs,{taskId,threadId:thread});
  assert.equal(r.value.dispatch_id,dispatchId);assert.equal(r.value.status,'starting');
  const later=await dispatchNewCodexTask(args,o);assert.equal(later.duplicate,true);assert.equal(later.refs.taskId,taskId);
  assert.deepEqual(calls,['codex_task_create','codex_task_control']);
  const ledger=path.join(args.cwd,'routed-executions-v1');const data=(await Promise.all((await readdir(ledger)).map(x=>readFile(path.join(ledger,x),'utf8')))).join('');
  for(const value of [key,args.request_id,args.prompt]) assert.ok(!data.includes(value)&&!JSON.stringify(r).includes(value));
  await assert.rejects(dispatchNewCodexTask({...args,request_key:randomUUID()},o),/摘要冲突/);
}));
test('独立要求缺少或提供无效计划时，完全不接触账本或任一启动器',()=>setup(async(args,opts)=>{
  const plan={version:2,checks:[{id:'artifact',type:'file',path:'result.txt'}]}, key=randomUUID();
  const o={...opts,store:{read:unexpected('账本 read'),reserve:unexpected('账本 reserve'),finish:unexpected('账本 finish')},
    invokeMcpRun:unexpected('MCP'),spawnRunner:unexpected('Runner'),invokeTaskTool:unexpected('持久任务')};
  await assert.rejects(dispatchNewCodexTask({...args,request_key:key,independent_review:true},o),/acceptance_v2/);
  const config={...o,resolvePolicy:async()=>({values:{independentReview:true,channel:'runner'}})};
  await assert.rejects(dispatchNewCodexTask({...args,request_key:key,independent_review:false},config),/acceptance_v2/);
  await assert.rejects(dispatchNewCodexTask({...args,request_key:key,acceptance_v2:{version:2,checks:[]}},o));
  assert.ok(!(await readdir(args.cwd)).includes('routed-executions-v1'));
  const compatible={...opts,invokeMcpRun:unexpected('MCP'),spawnRunner:unexpected('Runner'),invokeTaskTool:unexpected('持久任务')};
  const failed=await dispatchNewCodexTask({...args,channel:'runner',request_key:key,acceptance_v2:plan},compatible);
  assert.equal(failed.state,'conflict');assert.equal(failed.launched,false);
}));
test('显式路由冲突或缺少私有协调键均不派发，不允许调用者指定旧任务或 shell',()=>setup(async(args,opts)=>{
  const o={...opts,invokeMcpRun:unexpected('MCP'),spawnRunner:unexpected('Runner'),invokeTaskTool:unexpected('持久任务')};
  const r=await dispatchNewCodexTask({...args,needs_gates:true,channel:'runner'},o);
  assert.equal(r.state,'conflict');assert.equal(r.launched,false);
  assert.equal((await dispatchNewCodexTask({...args,timeout_sec:161,channel:'mcp'},o)).state,'conflict');
  await assert.rejects(dispatchNewCodexTask({...args,channel:'task'},o),/启动器/);
  await assert.rejects(dispatchNewCodexTask({...args,channel:'task',request_key:args.request_id},o),/不同/);
  await assert.rejects(dispatchNewCodexTask({...args,thread_id:thread},o),/不支持/);
  await assert.rejects(dispatchNewCodexTask({...args,command:'forbidden'},o),/不支持/);
}));
test('失败或未知仍不重复派发：有启动失败回执与没有确定回执分开',()=>setup(async(args,opts)=>{
  args={...args,channel:'runner'};let calls=0;
  const o={...opts,spawnRunner:async()=>{calls++;return {status:'admission_failed'};}};
  let r=await dispatchNewCodexTask(args,o);assert.equal(r.state,'returned');assert.equal(r.value.status,'admission_failed');assert.equal(r.value.pid,null);
  r=await dispatchNewCodexTask(args,o);assert.equal(r.duplicate,true);assert.equal(calls,1);
  const fresh={...args,request_id:randomUUID()};
  const unknown={...opts,spawnRunner:async()=>{calls++;throw Error('回执超时');}};
  assert.equal((await dispatchNewCodexTask(fresh,unknown)).state,'unknown');
  assert.equal((await dispatchNewCodexTask(fresh,unknown)).duplicate,true);assert.equal(calls,2);
}));
test('后台启动器只启动安装目录中的真实 Runner 脚本，配置安全且交接到 stdin',async ()=>{
  const input={cwd:'safe fixture workdir',argv:['--mode','run'],stdin:'fixture prompt'};
  let delivered='';let unref=0;
  const stub=new EventEmitter();
  stub.pid=12;stub.unref=()=>unref++;
  stub.stdin=new Writable({write(chunk,encoding,cb){delivered+=chunk.toString('utf8');cb(null);}});
  const result=await spawnBundledRunner(input,(cmd,argv,opts)=>{
    assert.equal(cmd,process.execPath);assert.equal(path.basename(argv[0]),'codex-runner.mjs');
    assert.deepEqual(argv.slice(1),['--mode','run']);assert.equal(opts.cwd,input.cwd);assert.equal(opts.shell,false);
    assert.deepEqual(opts.stdio,['pipe','ignore','ignore']);
    process.nextTick(()=>stub.emit('spawn'));return stub;
  });
  assert.deepEqual(result,{status:'process_spawned',pid:12});assert.equal(unref,1);assert.equal(delivered,input.stdin);
});
test('后台确认的启动失败和启动后的不确定分别返回，不重新调用 spawn',async ()=>{
  let calls=0;const input={cwd:'fixture',argv:[],stdin:'task'};
  const bad=await spawnBundledRunner(input,()=>{
    calls++;const child=new EventEmitter();child.stdin=new Writable({write(c,e,cb){cb();}});
    process.nextTick(()=>child.emit('error',Error('ENOENT')));return child;
  });
  assert.deepEqual(bad,{status:'admission_failed'});
  await assert.rejects(spawnBundledRunner(input,()=>{
    calls++;const child=new EventEmitter();child.stdin=new Writable({write(c,e,cb){ cb(Error('EPIPE'));}});
    child.unref=()=>{};process.nextTick(()=>child.emit('spawn'));return child;
  }),/未确认/);
  assert.equal(calls,2);
});
