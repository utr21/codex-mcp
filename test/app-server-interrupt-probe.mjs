// 单次真机复验：继承已有隔离探针线程；必须明确开启，既不新建线程也不重试。
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {resolveCodexBinary} from '../scripts/codex-exec.mjs';
import {AppServerClient,runAppServerTurn} from '../scripts/app-server-backend.mjs';

export async function interruptProbe({root,threadId,authorized=false,reportFile}) {
  if(!authorized || !/^[0-9a-f-]{36}$/i.test(threadId??''))throw new Error('需要已授权的指定隔离线程');
  const {selected}=await resolveCodexBinary(), off=['shell_tool','unified_exec','apps','plugins','computer_use','multi_agent','multi_agent_v2'];
  const args=[...off.flatMap(v=>['--disable',v]),'-c','web_search="disabled"','-c','mcp_servers={}','app-server','--listen','stdio://'];
  const spawnServer=cwd=>spawn(selected.path,args,{cwd,stdio:['pipe','pipe','pipe'],windowsHide:true});
  const safeClose=async(child,client,exit)=>{
    client.detach();child.stdin.end();let tm;await Promise.race([exit,new Promise(ok=>tm=setTimeout(ok,1200))]);clearTimeout(tm);
    if(child.exitCode===null&&child.signalCode===null&&child.pid){child.kill();await Promise.race([exit,new Promise(ok=>setTimeout(ok,1200))]);}
    if(child.exitCode===null && child.signalCode===null && child.pid)throw new Error('无法确认服务器退出');
  };
  const report={level:'L3',case:'new-turn-interrupt-after-real-output',threadId,start:new Date().toISOString(),model:'gpt-6.2-sol',effort:'low',sandbox:'read-only',
    binaryVersion:selected.versionText,turnStartRequests:0,admitted:0,interruptRequests:0,toolItems:0,events:[],result:'NOT_VERIFIED'};
  let cwd,created=false,c,m,exit,open=false;
  try{
    c=spawnServer(root);exit=once(c,'close').catch(()=>{});m=new AppServerClient(c,{timeoutMs:15000});open=true;
    await m.initialize();const info=await m.request('thread/read',{threadId,includeTurns:false});
    cwd=path.resolve(info.thread.cwd);if(info.thread.id!==threadId || path.relative(await fs.realpath(root),path.dirname(cwd))!=='' ||
      !/^\.codex-mcp-probe-[a-zA-Z0-9]{6}$/.test(path.basename(cwd))) throw new Error('不能证明该线程工作目录为当前仓库的一次性专属探针目录');
    await safeClose(c,m,exit);open=false;
    try{await fs.mkdir(cwd);created=true;}catch(e){if(e.code!=='EEXIST')throw e;}
    if((await fs.readdir(cwd)).length)throw new Error('原隔离目录非空，拒绝继续');
    c=spawnServer(cwd);exit=once(c,'close').catch(()=>{});m=new AppServerClient(c,{timeoutMs:20000});open=true;
    const stop=new AbortController(),limit=setTimeout(()=>stop.abort(new Error('单轮超时')),60000);
    const orig=m.request.bind(m);m.request=async(method,params)=>{
      if(method==='turn/start' && ++report.turnStartRequests!==1)throw new Error('禁止重复派发');
      if(method==='turn/interrupt' && ++report.interruptRequests!==1)throw new Error('禁止重复中断');
      if(method==='thread/start')throw new Error('禁止新建线程');
      const out=await orig(method,params);
      if(method==='turn/start'){report.admitted++;report.turnId=out.turn?.id;}
      if(method==='thread/resume'){report.resumedThread=out.thread?.id;report.actualSandbox=out.sandbox?.type;report.actualModel=out.model;}
      return out;
    };
    let controller,started,delta,sending;
    const maybe=()=>{
      const b=controller?.binding();
      if(sending || !b || b.phase!=='active' || started!==b.turnId || delta!==b.turnId)return;
      sending=controller.submit({id:randomUUID(),kind:'interrupt',owner:b.owner,threadId,turnId:b.turnId})
        .then(result=>{report.receipt=result;},err=>{report.deliveryError=String(err.message).slice(0,300);});
    };
    const onAbort=()=>{m.detach();c.stdin.end();};stop.signal.addEventListener('abort',onAbort,{once:true});
    m.on('notification',(method,p)=>{
      if(p.threadId!==threadId)return;
      if(method==='turn/started' && p.turn?.status==='inProgress'){
        started=p.turn.id;report.events.push({method,turnId:started,at:new Date().toISOString()});maybe();
      } else if(method==='item/agentMessage/delta' && typeof p.delta==='string' && p.delta.length>0){
        if(delta!==p.turnId)report.events.push({method,turnId:p.turnId,characters:p.delta.length,at:new Date().toISOString()});
        delta=p.turnId;maybe();
      } else if(method==='turn/completed')report.events.push({method,turnId:p.turn?.id,status:p.turn?.status,at:new Date().toISOString()});
      else if(method==='item/started' && ['commandExecution','fileChange','mcpToolCall','dynamicToolCall','collabAgentToolCall','imageView','webSearch','imageGeneration'].includes(p.item?.type)){
        report.toolItems++;stop.abort(new Error('检测到非纯文本行为，立即终止'));
      }
    });
    try{
      const r=await runAppServerTurn(m,{mode:'reply',threadId,cwd,model:report.model,effort:'low',sandbox:'read-only',signal:stop.signal,
        prompt:'这是封闭的纯文本流式验证。不要使用任何工具、命令、外部服务或文件。直接逐行列 001 至 080，每行写编号和一个不同的日常双字词，不解释。',
        onControlReady:ctl=>{controller=ctl;maybe();}});
      await sending;report.terminal=r.runtime.terminalStatus;report.result=report.resumedThread===threadId && report.admitted===1 && report.interruptRequests===1 &&
        report.receipt?.state==='delivered' && report.receipt.turnId===r.turnId && r.runtime.terminalStatus==='interrupted' && !report.toolItems ? 'PASS':'NOT_VERIFIED';
    }finally{clearTimeout(limit);stop.signal.removeEventListener('abort',onAbort);}
  }catch(e){report.error=String(e.message).slice(0,420);}
  finally {
    if(open)await safeClose(c,m,exit);
    if(created){const files=await fs.readdir(cwd);report.isolationDirectoryUnchanged=!files.length;if(!files.length)await fs.rmdir(cwd);else report.result='NOT_VERIFIED';}
    report.finishedAt=new Date().toISOString();
    if(reportFile) await fs.writeFile(reportFile,JSON.stringify(report,null,2)+'\n',{encoding:'utf8',flag:'wx'});
  }
  return report;
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url) && process.argv[2]==='--authorized-single'){
  const r=await interruptProbe({root:process.cwd(),threadId:process.argv[3],authorized:true,reportFile:process.argv[4]});
  console.log(JSON.stringify({result:r.result,requests:r.turnStartRequests,admitted:r.admitted,interrupts:r.interruptRequests,reportedError:r.error??r.receipt?.error??null}));
  if(r.result!=='PASS')process.exitCode=1;
}
