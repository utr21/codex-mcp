import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { bindAcceptanceExecutionV2 as bindExec, createIndependentAcceptanceHostV2 as createHost, freezeAcceptancePlanV2 as freeze, evaluateAcceptancePlanV2 as evaluate, decideAcceptanceReworkV2 as decide } from '../scripts/acceptance-plan-v2.mjs';

const scope={taskId:'task-a',threadId:'thread-a'}, base='a'.repeat(40);
const check=(id,type,args)=>({id,type,...args});
const frozen=(checks,more={})=>freeze({version:2,checks,...more},scope);
const digest=x=>createHash('sha256').update(x).digest('hex');
async function fixture(t){
  const dir=await fs.mkdtemp(path.join(path.dirname(fileURLToPath(import.meta.url)),'.acceptance-v2-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const cwd=path.join(dir,'project');await fs.mkdir(cwd);
  const evalFor=(f,host={},extra={})=>evaluate(f,{...scope,cwd,expectedPlanHash:f.planHash,trustedHost:createHost({id:'independent-harness',workspaceRoot:cwd,approvedPlanHash:f.planHash,...host}),...extra});
  return {cwd,dir,evalFor};
}
test('冻结：克隆、深度冻结、JSON 往返和稳定摘要',()=>{
  const c=check('f','file',{path:'out.txt',minBytes:0});
  const f=frozen([c]);c.path='other.txt';assert.equal(f.checks[0].path,'out.txt');
  assert.ok(Object.isFrozen(f.checks[0]));assert.throws(()=>{f.checks[0].path='other.txt';});
  assert.equal(f.planHash,frozen([{minBytes:0,path:'out.txt',type:'file',id:'f'}]).planHash);
  assert.deepEqual(JSON.parse(JSON.stringify(f)),f);
});
test('拒绝格式错误、所有项非必需、重复 ID、非有限数及未声明字段',()=>{
  for(const xs of [[],[check('a','file',{path:'f',required:false})],[check('a','file',{path:'f'}),check('a','file',{path:'g'})],[check('x','command',{ref:'runner',shell:'arbitrary'})],[check('a','number',{path:'f',expected:Infinity})],[check('a','git_scope',{allow:['src/'],baseRef:'HEAD'})],[check('a','number',{path:'f',pointer:'/a~2',expected:3})]]){
    assert.throws(()=>frozen(xs));
  }assert.throws(()=>frozen([check('a','file',{path:'f'})],{maxRework:4}));
});
test('拒绝 POSIX/Windows 绝对路径、越界及 NTFS 特殊名字',()=>{
  for(const p of ['../x','a/../b','/x','C:/x','C:\\x','/../x','//server/x','out:meta','data./x','a/.GiT/b','NUL.txt','foo\\bar'])assert.throws(()=>frozen([check('a','file',{path:p})]));
});
test('归属、冻结摘要和计划正文不得漂移',async t=>{
  const {evalFor}=await fixture(t);const f=frozen([check('f','file',{path:'a'})]);
  for(const extra of [{taskId:'x'},{threadId:'other'},{expectedPlanHash:'fake'}])await assert.rejects(()=>evalFor(f,{},extra));
  const tampered=JSON.parse(JSON.stringify(f));tampered.checks[0].path='b';await assert.rejects(()=>evalFor(tampered));
});
test('没有可信宿主、错根、错授权摘要时默认 NOT_RUN',async t=>{
  const {dir,evalFor}=await fixture(t);const f=frozen([check('f','file',{path:'a'})]);
  for(const r of [await evalFor(f,{workspaceRoot:dir}),await evalFor(f,{approvedPlanHash:'0'.repeat(64)}),await evalFor(f,{}, {trustedHost:null})]){
    assert.equal(r.status,'NOT_RUN');assert.equal(r.accepted,false);assert.equal(r.hostId,null);
  }
});
test('实际文件、大小、时间、哈希与 JSON/数值检查；可选失败不阻断',async t=>{
  const {cwd,evalFor}=await fixture(t);const data=JSON.stringify({'a/b':{'~val':[3.01,null]},x:true});await fs.writeFile(path.join(cwd,'d.json'),data);
  const f=frozen([
    check('file','file',{path:'d.json',minBytes:1,maxBytes:1000,minMtimeMs:1}),
    check('hash','sha256',{path:'d.json',expected:digest(data)}),
    check('shape','json',{path:'d.json',requiredKeys:['a/b','x'],valueType:'object'}),
    check('null','json',{path:'d.json',pointer:'/a~1b/~0val/1',expected:null}),
    check('value','number',{path:'d.json',pointer:'/a~1b/~0val/0',expected:3,absTol:0.02}),
    check('optional','file',{required:false,path:'missing'}),
  ]);
  const r=await evalFor(f);assert.equal(r.accepted,true);assert.equal(r.status,'PASS');assert.equal(r.checks.at(-1).status,'FAIL');assert.equal(r.checks[1].sha256,digest(data));assert.ok(Object.isFrozen(r));
});
test('缺失、越限元数据和非对象 JSON 均不通过，不读取继承字段',async t=>{
  const {cwd,evalFor}=await fixture(t);await fs.writeFile(path.join(cwd,'d'),'{}');
  const r=await evalFor(frozen([check('a','file',{path:'missing'}),check('size','file',{path:'d',minBytes:3}),check('h','sha256',{path:'d',expected:digest('bad')}),check('j','json',{path:'d',pointer:'/toString',valueType:'string'})]));
  assert.equal(r.status,'FAIL');assert.ok(r.checks.every(c=>c.status==='FAIL'));
});
test('CSV：引号逗号、引号转义、多行值和 CRLF；严格校验错误行和列',async t=>{
  const {cwd,evalFor}=await fixture(t);
  await fs.writeFile(path.join(cwd,'a.csv'),'x,y\r\n"a,b","a""b"\r\n"multi\nline",z\r\n');
  const f=frozen([check('a','csv',{path:'a.csv',headers:['x','y'],minRows:2,maxRows:2,cell:{row:1,column:'x',expected:'multi\nline'}})]);
  assert.equal((await evalFor(f)).status,'PASS');
  for(const content of ['x,x\nz,q','x,y\nz','x,y\n"unclosed','x,y\n"z"invalid,q','x,y\nz,q,s']){
    await fs.writeFile(path.join(cwd,'a.csv'),content);assert.equal((await evalFor(f)).status,'FAIL');
  }
});
test('实际文件格式无效与超限分别 FAIL / UNKNOWN',async t=>{
  const {cwd,evalFor}=await fixture(t), p=path.join(cwd,'bad');
  const f=frozen([check('j','json',{path:'bad',valueType:'object'})]);
  await fs.writeFile(p,Buffer.from([255,255]));assert.equal((await evalFor(f)).status,'FAIL');
  await fs.writeFile(p,'not JSON');assert.equal((await evalFor(f)).status,'FAIL');
  await fs.writeFile(p,Buffer.alloc(2*1024*1024+1));assert.equal((await evalFor(f)).status,'UNKNOWN');
});
test('拒绝连接目录及硬链接，不泄漏目标内容',async t=>{
  const {cwd,dir,evalFor}=await fixture(t);const outside=path.join(dir,'outside');
  await fs.mkdir(outside);await fs.writeFile(path.join(outside,'private'),'private');
  await fs.symlink(outside,path.join(cwd,'linked'),process.platform==='win32'?'junction':'dir');
  await fs.link(path.join(outside,'private'),path.join(cwd,'alias'));
  const r=await evalFor(frozen([check('j','sha256',{path:'linked/private',expected:digest('private')}),check('h','sha256',{path:'alias',expected:digest('private')})]));
  assert.ok(r.checks.every(c=>c.status==='UNKNOWN'&&!own(c,'sha256')));
});
const own=(o,k)=>Object.hasOwn(o,k);
test('数值相对容差、类型错误及异号极值不误判',async t=>{
  const {cwd,evalFor}=await fixture(t);await fs.writeFile(path.join(cwd,'d'),'{"n":1.02,"h":-1e308,"s":"1.0"}');
  const r=await evalFor(frozen([check('ok','number',{path:'d',pointer:'/n',expected:1,relTol:0.03}),check('overflow','number',{path:'d',pointer:'/h',expected:1e308,relTol:0.9}),check('str','number',{path:'d',pointer:'/s',expected:1})]));
  assert.deepEqual(r.checks.map(c=>c.status),['PASS','FAIL','FAIL']);
});
test('命令未注册、非 Map、授权摘要不符不会运行',async t=>{
  const {evalFor}=await fixture(t),f=frozen([check('c','command',{ref:'test'})]);let calls=0;
  const fake={approvedPlanHash:'oops',run:()=>{calls++;return {exitCode:0};}};
  for(const commands of [undefined,new Map([['test',fake]])])assert.equal((await evalFor(f,{commands})).status,'NOT_RUN');
  await assert.rejects(async()=>runInvalidHost());function runInvalidHost(){return evalFor(f,{commands:{test:fake}});}assert.equal(calls,0);
});
test('只接受可信宿主实测退出码；日志截断、超时与取消不伪造 PASS',async t=>{
  const {evalFor}=await fixture(t),f=frozen([check('c','command',{ref:'test',maxOutputBytes:4,timeoutMs:40})]);
  const go=run=>evalFor(f,{commands:new Map([['test',{approvedPlanHash:f.planHash,run}]])});
  assert.equal((await go(()=>({passed:true}))).status,'UNKNOWN');
  assert.equal((await go(()=>({exitCode:1}))).status,'FAIL');
  assert.equal((await go(()=>({exitCode:0,canceled:true}))).status,'UNKNOWN');
  const rr=await go(({taskId,threadId,signal})=>{assert.equal(taskId,scope.taskId);assert.equal(threadId,scope.threadId);assert.equal(signal.aborted,false);return {exitCode:0,log:'contents'};});
  assert.equal(rr.status,'PASS');assert.equal(rr.checks[0].log,'cont');assert.equal(rr.checks[0].truncated,true);
  let aborted=false;const rt=await go(({signal})=>new Promise(resolve=>signal.addEventListener('abort',()=>{aborted=true;resolve({canceled:true});})));
  assert.equal(rt.status,'UNKNOWN');assert.equal(aborted,true);
});
test('Git 范围必须以完整冻结基线和可信清单为依据，包含未跟踪/重命名两端由宿主采集',async t=>{
  const {evalFor}=await fixture(t);
  const f=frozen([check('g','git_scope',{baseRef:base,allow:['src/','version'],forbid:['src/frozen/']})]);
  const run=(extra,paths=['src/x'])=>evalFor(f,{collectChanges:()=>({complete:true,baseRef:base,paths,...extra})});
  assert.equal((await evalFor(f)).status,'NOT_RUN');
  assert.equal((await run({complete:false})).status,'UNKNOWN');assert.equal((await run({baseRef:'wrong'})).status,'UNKNOWN');
  assert.equal((await run({},['../outside'])).status,'UNKNOWN');
  assert.equal((await run({},['src/x','version'])).status,'PASS');assert.equal((await run({},['src/x','version2','src/frozen/a'])).status,'FAIL');
});
test('同任务、同线程、同计划的独立失败允许有限返工；未知或伪造通过不得接收',async t=>{
  const {evalFor}=await fixture(t);const f=frozen([check('a','file',{path:'absent'})],{maxRework:1}),r=await evalFor(f);
  const go=(receipt,attempt,extra={})=>decide(f,receipt,{...scope,attempt,expectedPlanHash:f.planHash,...extra});
  assert.equal(go(r,0).action,'rework');assert.equal(go(r,1).action,'hold');assert.equal(go(r,-1).action,'hold');
  assert.equal(go({...r,source:'model'},0).action,'hold');assert.equal(go({...r,status:'PASS',accepted:true},0).action,'hold');
  assert.throws(()=>go(r,0,{threadId:'wrong-thread'}));
  assert.equal(go(await evalFor(f,{}, {trustedHost:null}),0).action,'hold');assert.equal(r.checks[0].status,'FAIL');
});
test('已取消的检查不执行命令',async t=>{
  const {evalFor}=await fixture(t);const f=frozen([check('a','command',{ref:'x'})]);let calls=0;
  const c=new AbortController();c.abort();
  const r=await evalFor(f,{commands:new Map([['x',{approvedPlanHash:f.planHash,run(){calls++;}}]])},{signal:c.signal});
  assert.equal(r.status,'NOT_RUN');assert.equal(calls,0);
});

test('JSON 序列化的宿主/可伪造属性不会授权独立验证',async t=>{
  const {cwd,evalFor}=await fixture(t),f=frozen([check('a','file',{path:'a'})]);await fs.writeFile(path.join(cwd,'a'),'ok');
  const host=createHost({id:'trusted',workspaceRoot:cwd,approvedPlanHash:f.planHash});
  for(const fake of [{...host},JSON.parse(JSON.stringify(host))])assert.equal((await evalFor(f,{}, {trustedHost:fake})).status,'NOT_RUN');
});
test('固定命令注册表的真实子进程返回码和日志进入回执',async t=>{
  const {evalFor}=await fixture(t),f=frozen([check('cmd','command',{ref:'fixture-node',maxOutputBytes:128})]);
  const run=async({cwd,signal,maxOutputBytes})=>{
    const {stdout}=await promisify(execFile)(process.execPath,['-e','process.stdout.write("verified-fixture")'],{cwd,signal,maxBuffer:maxOutputBytes,windowsHide:true});
    return {exitCode:0,log:stdout};
  };
  const r=await evalFor(f,{commands:new Map([['fixture-node',{approvedPlanHash:f.planHash,run}]])});
  assert.equal(r.status,'PASS');assert.equal(r.checks[0].log,'verified-fixture');assert.equal(r.checks[0].exitCode,0);
});

test('可信命令或 Git 证据采集器自身缺失不是任务产物失败',async t=>{
  const {evalFor}=await fixture(t);
  const f=frozen([check('cmd','command',{ref:'missing'}),check('git','git_scope',{baseRef:base,forbid:['locked/']})]);
  const unavailable=()=>{ throw Object.assign(new Error('fixture missing'),{code:'ENOENT'}); };
  const r=await evalFor(f,{commands:new Map([['missing',{approvedPlanHash:f.planHash,run:unavailable}]]),collectChanges:unavailable});
  assert.equal(r.status,'UNKNOWN');assert.ok(r.checks.every(x=>x.status==='UNKNOWN'));
});

test('创建时线程未知：计划哈希不变，仅可信任务首次绑定的真实线程及派发可验收/返工',async t=>{
  const {cwd}=await fixture(t);
  const f=freeze({version:2,maxRework:1,checks:[check('f','file',{path:'missing'})]},{taskId:'task-a'});
  const ctx={...scope,dispatchId:'dispatch-a',expectedPlanHash:f.planHash};
  const executionBinding=bindExec(f,ctx);
  assert.equal(executionBinding.planHash,f.planHash);
  assert.deepEqual(bindExec(f,{...ctx,previousBinding:executionBinding}),executionBinding);
  assert.throws(()=>bindExec(f,{...ctx,threadId:'different',previousBinding:executionBinding}));
  const host=createHost({id:'test',workspaceRoot:cwd,approvedPlanHash:f.planHash});
  const r=await evaluate(f,{...ctx,cwd,executionBinding,trustedHost:host});
  assert.equal(r.status,'FAIL');assert.equal(r.dispatchId,'dispatch-a');assert.equal(r.threadId,'thread-a');
  assert.equal(decide(f,r,{...ctx,executionBinding,attempt:0}).action,'rework');
  await assert.rejects(()=>evaluate(f,{...ctx,cwd,trustedHost:host}));
  await assert.rejects(()=>evaluate(f,{...ctx,dispatchId:'wrong',cwd,executionBinding,trustedHost:host}));
});
