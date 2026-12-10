// Opt-in only. Starts up to THREE real model turns; never run by node --test.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {resolveCodexBinary} from '../scripts/codex-exec.mjs';
import {AppServerClient,runAppServerTurn} from '../scripts/app-server-backend.mjs';

const forbidden=new Set(['commandExecution','fileChange','mcpToolCall','dynamicToolCall','collabAgentToolCall','webSearch','imageView','imageGeneration']);
const safety='这是封闭的纯文本协议验收。请勿调用工具、命令、搜索、外部服务、子代理或读写任何文件，仅输出要求的短文本。';
export async function liveProbe({root, model='gpt-6.2-sol', authorized=false}) {
  if(!authorized)throw new Error('需要明确批准针对本机的真实模型验收');
  const {selected}=await resolveCodexBinary();
  const cwd=await fs.mkdtemp(path.join(root,'.codex-mcp-probe-'));
  let tid, marker;
  const report={level:'L3',binaryVersion:selected.versionText,model,effort:'low',sandbox:'read-only',requestedAt:new Date().toISOString(),
    schemaSource:'本机 CLI 生成的 v2 定义',maxModelTurns:3,turnStartRequests:0,turnsAdmitted:0,steps:[],result:'NOT_RUN'};
  const run=async(name,prompt,controlAction)=>{
    const step={name,result:'UNKNOWN',events:[],protocol:[]};report.steps.push(step);
    const off=['shell_tool','unified_exec','apps','plugins','computer_use','multi_agent','multi_agent_v2'];
    const args=[...off.flatMap(v=>['--disable',v]),'-c','web_search="disabled"','-c','mcp_servers={}','app-server','--listen','stdio://'];
    const child=spawn(selected.path,args,{cwd,stdio:['pipe','pipe','pipe'],windowsHide:true});
    const closed=once(child,'close').catch(()=>{}); const client=new AppServerClient(child,{timeoutMs:25000});
    const stop=new AbortController();const limit=setTimeout(()=>stop.abort(new Error('单轮验收超时')),60000);
    const original=client.request.bind(client);
    client.request=(method,params)=>{
      if(method==='turn/start'){
        if(report.turnStartRequests>=3)throw new Error('模型轮次预算已用完');
        report.turnStartRequests++;
      }
      step.protocol.push({method,at:new Date().toISOString()});
      return original(method,params).then(v=>{
        if(method==='turn/start'){report.turnsAdmitted++;step.turnId=v.turn?.id;}
        if(method==='thread/start'||method==='thread/resume'){
          step.threadId=v.thread?.id;step.reportedModel=v.model;step.reportedSandbox=v.sandbox?.type;
        }
        return v;
      });
    };
    client.on('notification',(m,p)=>{
      if(m==='item/started' && forbidden.has(p.item?.type)){
        step.events.push({method:m,itemType:p.item.type});stop.abort(new Error('检测到非纯文本行为，终止验证'));
      }
      if(m==='error' && p.error?.message) step.nativeError=String(p.error.message).slice(0,420);
      if(m==='turn/completed')step.events.push({method:m,turnId:p.turn?.id,status:p.turn?.status});
    });
    const opts={mode:tid?'reply':'run',threadId:tid,cwd,sandbox:'read-only',model,effort:'low',prompt:safety+' '+prompt,
      signal:stop.signal,async onControlReady(c){step.binding=c.binding();if(controlAction)await controlAction(c,step);}};
    const onAbort=()=>{client.detach();child.stdin.end();};stop.signal.addEventListener('abort',onAbort,{once:true});
    try{
      const r=await runAppServerTurn(client,opts);step.terminal=r.runtime.terminalStatus;
      if(r.errors.length)step.error=r.errors.join('; ').slice(0,420);step.output=r.reply.slice(0,160);
      if(tid&&r.threadId!==tid)throw new Error('恢复至错误线程');tid=r.threadId;return {r,step};
    } finally {
      clearTimeout(limit);stop.signal.removeEventListener('abort',onAbort);
      client.detach();child.stdin.end();let timer;await Promise.race([closed,new Promise(ok=>{timer=setTimeout(ok,1200);})]);clearTimeout(timer);
      if(child.exitCode===null&&child.signalCode===null&&child.pid){child.kill();await Promise.race([closed,new Promise(ok=>setTimeout(ok,1200))]);}
      if(child.exitCode===null && child.signalCode===null && child.pid)throw new Error('无法确认原测试服务器已退出，禁止另启进程');
    }
  };
  try {
    let a=await run('steer','请仅输出 BASE；若本轮收到补充指令，改为遵循补充指令。',async(c,s)=>{
      const b=c.binding();marker='STEER-'+randomUUID();
      s.steeringMarker=marker;s.controlReceipt=await c.submit({id:randomUUID(),owner:b.owner,kind:'steer',threadId:b.threadId,turnId:b.turnId,
        text:safety+' 改为只输出：'+marker});
    });
    if(a.r.failed||!marker||a.step.controlReceipt?.state!=='delivered'||a.r.reply.trim()!==marker)throw new Error('未取得同一真实轮次响应随机标记的完整证据');
    a.step.result='PASS';
    a=await run('interrupt','请按顺序输出从一到二十的中文数字。',async(c,s)=>{
      const b=c.binding();s.controlReceipt=await c.submit({id:randomUUID(),owner:b.owner,kind:'interrupt',threadId:b.threadId,turnId:b.turnId});
    });
    if(a.r.runtime.terminalStatus!=='interrupted'||a.step.controlReceipt?.state!=='delivered')throw new Error('未取得指定真实轮次的中断终态');
    a.step.result='PASS';
    a=await run('resume','请只输出第一轮补充指令指定的那个完整随机标记。');
    if(a.r.failed||a.r.reply.trim()!==marker)throw new Error('原线程续跑未产生预期输出');
    a.step.result='PASS';report.result='PASS';
  }catch(e){report.error=String(e.message).slice(0,420);report.result='NOT_VERIFIED';}
  finally{
    report.finishedAt=new Date().toISOString(); report.threadId=tid??null;
    const files=await fs.readdir(cwd);report.isolationDirectoryUnchanged=files.length===0;
    if(!files.length)await fs.rmdir(cwd);else {report.result='NOT_VERIFIED';report.unexpectedFileCount=files.length;}
  }
  return report;
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url) && process.argv.includes('--authorized-live')){
  const report=await liveProbe({root:process.cwd(),authorized:true});
  if(process.argv[3])await fs.writeFile(process.argv[3],JSON.stringify(report,null,2)+'\n',{encoding:'utf8',flag:'wx'});
  console.log(JSON.stringify(report,null,2));
  if(report.result!=='PASS')process.exitCode=1;
}
