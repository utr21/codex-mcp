import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {spawn,execFile} from 'node:child_process';
import {createInterface} from 'node:readline';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {rememberThreadPolicy} from '../scripts/thread-policy.mjs';
import {resolvePolicy} from '../scripts/execution-policy.mjs';

const exec=promisify(execFile);
const fixturePath=name=>fileURLToPath(new URL('./fixtures/'+name,import.meta.url));
const server=fileURLToPath(new URL('../scripts/codex-mcp-server.mjs',import.meta.url));

test('Windows/MCP 续跑权限：保留、收窄、未知只读、拒绝提升，伪造或重复授权都零派发', {timeout:25_000}, async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'codex-resume-policy-'));
  const home=path.join(root,'home'), state=path.join(root,'state'), cwd=path.join(root,'repo');
  const trace=path.join(root,'trace.jsonl'), quota=path.join(root,'quota.txt');
  const cli=path.join(root,process.platform==='win32'?'codex.exe':'codex');
  const previous={CODEX_HOME:process.env.CODEX_HOME,CODEX_MCP_STATE_DIR:process.env.CODEX_MCP_STATE_DIR};
  let child, closed;
  t.after(async()=>{
    if(child){child.stdin.end();const timer=setTimeout(()=>child.kill(),1500);try{await closed;}finally{clearTimeout(timer);}}
    for(const [key,value] of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    await fs.rm(root,{recursive:true,force:true,maxRetries:3});
  });
  await Promise.all([fs.mkdir(home,{mode:0o700}),fs.mkdir(state,{mode:0o700}),fs.mkdir(cwd,{mode:0o700}),fs.writeFile(quota,'10')]);
  const source=fixturePath('mock-codex.mjs');
  if(process.platform==='win32'){
    const csc=path.join(process.env.SystemRoot||'C:\\Windows','Microsoft.NET','Framework64','v4.0.30319','csc.exe');
    await exec(csc,['/nologo','/target:exe','/out:'+cli,fixturePath('CodexLauncher.cs')],{windowsHide:true,timeout:6000});
  }else{
    const quote=s=>"'"+s.replaceAll("'","'\"'\"'")+"'";
    await fs.writeFile(cli,'#!/bin/sh\nexec '+quote(process.execPath)+' '+quote(source)+' "$@"\n',{mode:0o700});
  }
  process.env.CODEX_HOME=home;process.env.CODEX_MCP_STATE_DIR=state;
  const ro=randomUUID(), ws=randomUUID(), unknown=randomUUID(), corrupt=randomUUID();
  for(const [id,sandbox] of [[ro,'read-only'],[ws,'workspace-write']]){
    await rememberThreadPolicy(id,cwd,resolvePolicy('mcp',{explicit:{sandbox}}));
  }
  await fs.writeFile(path.join(state,'session-policies',corrupt+'.json'),'{"invalid":true}',{flag:'wx',mode:0o600});
  const env={...process.env,CODEX_CLI_PATH:cli,TEST_CODEX_NODE:process.execPath,TEST_CODEX_SCRIPT:source,TEST_CODEX_SERVER:server,
    TEST_CODEX_TRACE:trace,TEST_CODEX_QUOTA:quota};
  child=spawn(process.execPath,[server],{env,windowsHide:true,stdio:['pipe','pipe','pipe']});
  closed=once(child,'close');child.stdin.on('error',()=>{});
  child.stderr.resume();
  const lines=createInterface({input:child.stdout}), reader=lines[Symbol.asyncIterator]();
  let rid=0;
  async function reply(thread_id,more={}){
    const id=++rid;
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'tools/call',id,params:{name:'codex_reply',
      arguments:{thread_id,cwd,prompt:'只验证会话权限，不执行命令',...more}}})+'\n');
    const line=await reader.next();assert.equal(line.done,false);
    const payload=JSON.parse(line.value);assert.equal(payload.id,id);assert.equal(payload.error,undefined);return payload.result;
  }
  const rawTrace=()=>fs.readFile(trace,'utf8').catch(e=>e.code==='ENOENT'?'':Promise.reject(e));
  async function denied(id,extra,reason){
    const r=await reply(id,extra);assert.equal(r.isError,true,r.content[0].text);assert.match(r.content[0].text,reason);
  }
  await denied(ro,{sandbox:'workspace-write'},/超过原会话已冻结的权限 read-only/);
  await denied(unknown,{sandbox:'workspace-write'},/缺少可信原会话权限记录/);
  await denied(corrupt,{},/冻结的会话配置无效/);
  const fakeApproval={id:randomUUID(),thread_id:ro,cwd,sandbox:'workspace-write',once:true};
  for(let repeat=0;repeat<2;repeat++){
    await denied(ro,{sandbox:'workspace-write',permission_approval:fakeApproval},/Unknown parameter: permission_approval/);
    await denied(ro,{sandbox:'workspace-write'},/缺少可验证的重新授权/);
  }
  assert.equal(await rawTrace(),'','任何失败，包括重放伪造授权，不得启动额度探测或模型 CLI');
  for(const [id,override] of [[ro,{}],[ws,{}],[unknown,{}],[ws,{sandbox:'read-only'}]]){
    const r=await reply(id,override);assert.equal(r.isError,undefined,r.content[0].text);
  }
  const before=await rawTrace();
  const turns=before.trim().split('\n').map(x=>JSON.parse(x)).filter(x=>x.kind==='turn');
  assert.deepEqual(turns.map(x=>[x.thread,x.sandbox,x.resuming]),[
    [ro,'read-only',true],[ws,'workspace-write',true],[unknown,'read-only',true],[ws,'read-only',true],
  ]);
  await denied(ws,{sandbox:'workspace-write'},/超过原会话已冻结的权限 read-only/);
  assert.equal(await rawTrace(),before,'收窄后恢复旧权限也不得启动额外进程');
});
