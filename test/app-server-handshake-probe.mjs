// 本地人工运行：node test/app-server-handshake-probe.mjs <真实 CLI 导出的 schema 目录>
// 只进行 initialize / initialized：不创建线程、不启动模型、不读取凭证。
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {resolveCodexBinary} from '../scripts/codex-exec.mjs';
import {AppServerClient} from '../scripts/app-server-backend.mjs';

export async function checkHandshake(schemaRoot) {
  if(!schemaRoot)throw new Error('需要当前 CLI 实际导出的 schema 目录');
  const expected={'ThreadStartParams':['cwd','sandbox','approvalPolicy'],'ThreadResumeParams':['threadId'],
    'TurnStartParams':['threadId','input'],'TurnSteerParams':['threadId','expectedTurnId','input'],
    'TurnInterruptParams':['threadId','turnId'],'TurnCompletedNotification':['threadId','turn']};
  const schemas={};for(const [name,fields] of Object.entries(expected)) {
    const raw=await fs.readFile(path.join(schemaRoot,'v2',name+'.json'));
    const s=JSON.parse(raw);if(fields.some(f=>!Object.hasOwn(s.properties??{},f)))throw new Error(name+' 实际字段不匹配。');
    schemas[name]=createHash('sha256').update(raw).digest('hex');
  }
  const {selected}=await resolveCodexBinary();
  const child=spawn(selected.path,['app-server','--listen','stdio://'],{stdio:['pipe','pipe','pipe'],windowsHide:true});
  const exit=once(child,'close').then(([code,signal])=>({code,signal}));exit.catch(()=>{});
  const client=new AppServerClient(child,{timeoutMs:8000});
  let timer;try {
    const response=await client.initialize();
    if(!response||typeof response.userAgent!=='string') throw new Error('实际握手未返回 userAgent');
    client.detach();child.stdin.end();
    const closed=await Promise.race([exit,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),1500);})]);
    return {level:'L1',result:'PASS',binaryVersion:selected.versionText,userAgent:response.userAgent.split(' ').slice(0,2).join(' '),
      methods:['initialize','initialized'],modelTurns:0,serverExitedOnEof:closed?.code===0,schemaSha256:schemas};
  }finally{clearTimeout(timer);client.detach();child.stdin.end();if(child.exitCode===null&&child.signalCode===null&&child.pid)child.kill();}
}
if(process.argv[1] && process.argv[2] && path.basename(process.argv[1])==='app-server-handshake-probe.mjs'){
  try{console.log(JSON.stringify(await checkHandshake(process.argv[2]),null,2));}catch(e){console.error(e.message);process.exitCode=1;}
}
