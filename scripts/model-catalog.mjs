import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { taskHome } from './task-store.mjs';
import { checkDirectory } from './session-activity.mjs';

const TTL=6*3600_000;
const file=()=>path.join(taskHome(),'model-catalog.json');
export function normalizeCatalog(input) {
  const rows=[];
  if (!Array.isArray(input) || input.length>512) throw new Error('模型目录不符合协议。');
  for (const x of input) {
    const model=x?.model || x?.id;
    if(typeof model!=='string'||!/^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(model))continue;
    rows.push({model, efforts:[...new Set((x.supportedReasoningEfforts||[]).map(e=>e.reasoningEffort).filter(v=>['none','minimal','low','medium','high','xhigh','max','ultra'].includes(v)))],
      defaultEffort:typeof x.defaultReasoningEffort==='string'?x.defaultReasoningEffort:null});
  }
  return rows;
}
export async function cachedModels() {
  try {
    await checkDirectory(taskHome(),false); const f=file(), stat=await fs.lstat(f);
    if(!stat.isFile()||stat.size>128*1024) return null;
    const cached=JSON.parse(await fs.readFile(f,'utf8'));
    if(!Number.isFinite(cached.at)||cached.at>Date.now()+60_000||Date.now()-cached.at>TTL||!Array.isArray(cached.rows))return null;
    return cached;
  } catch(e){if(e.code==='ENOENT'||e instanceof SyntaxError)return null;throw e;}
}
export function validateCatalogChoice(model, effort, catalog) {
  if(!model||!catalog)return {state:'not_verified',reason:model?'未查询或缓存已过期':'跟随 CLI 默认值'};
  const row=catalog.rows.find(x=>x.model===model);
  if(!row)return {state:'not_listed',reason:'当前目录未列出该模型，自定义提供方由 CLI 在执行时确认'};
  if(effort && (!Array.isArray(row.efforts)||!row.efforts.includes(effort)))throw new Error('当前 CLI 模型目录未声明该模型支持档位 '+effort);
  return {state:'listed',reason:'CLI model/list 声明；不是模型轮次执行证据',checkedAt:catalog.at};
}
// 仅由显式刷新触发。只支持 initialize 和 model/list，不提交 thread/start 或 turn/start。
export async function refreshModels(binary) {
  const child=spawn(binary.path,['app-server','--stdio'],{windowsHide:true,stdio:['pipe','pipe','ignore'],shell:false});
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity}),pending=new Map();let id=0,seen=0,stopped=false;
  function fail(e){stopped=true;for(const item of pending.values())item.reject(e);pending.clear();}
  child.once('error',fail);child.once('exit',()=>fail(new Error('CLI 模型目录进程已停止。')));
  child.stdin.on('error',fail);
  const timer=setTimeout(()=>{fail(new Error('模型目录查询超时。'));child.kill();},7000);
  lines.on('line',s=>{seen+=Buffer.byteLength(s);if(seen>1024*1024){fail(new Error('模型目录响应过大。'));child.kill();return;}
    let m;try{m=JSON.parse(s);}catch{return;}
    const item=pending.get(m.id);if(!item||m.method)return;pending.delete(m.id);
    if(m.error)item.reject(new Error('CLI 拒绝模型目录请求（'+String(m.error.code)+'）'));else item.resolve(m.result);
  });
  const send=(method,params)=>new Promise((resolve,reject)=>{if(stopped){reject(new Error('CLI 连接已结束。'));return;}
    const i=++id;pending.set(i,{resolve,reject});child.stdin.write(JSON.stringify({id:i,method,params})+'\n');});
  try {
    await send('initialize',{clientInfo:{name:'codex-mcp-catalog',version:'1.12.0'}});
    child.stdin.write(JSON.stringify({method:'initialized'})+'\n');
    let cursor=null;const raw=[],used=new Set();
    do {const page=await send('model/list',{limit:128,...(cursor?{cursor}:{})});
      if(!page||!Array.isArray(page.data))throw new Error('模型目录应为分页数组。');
      raw.push(...page.data);cursor=page.nextCursor;
      if(raw.length>512||(cursor&&(used.has(cursor)||used.size>=8)))throw new Error('模型目录分页越界。');
      if(cursor)used.add(cursor);
    }while(cursor);
    const cache={at:Date.now(),cliVersion:binary.versionText,rows:normalizeCatalog(raw)};
    await checkDirectory(taskHome(),true);
    const tmp=path.join(taskHome(),'.catalog-'+randomUUID()+'.tmp');
    try {await fs.writeFile(tmp,JSON.stringify(cache),{flag:'wx',mode:0o600});await fs.rename(tmp,file());}
    finally{await fs.unlink(tmp).catch(()=>{});}
    return cache;
  } finally {clearTimeout(timer);lines.close();child.stdin.end();child.kill();}
}
