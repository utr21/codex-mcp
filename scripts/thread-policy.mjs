import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { checkDirectory, THREAD_ID } from './session-activity.mjs';
import { taskHome } from './task-store.mjs';

const sandboxes=['read-only','workspace-write','danger-full-access'];
const dir=()=>path.join(taskHome(),'session-policies');
async function checkedDir(create) {
  await checkDirectory(taskHome(),create); await checkDirectory(dir(),create); return dir();
}
async function snapshot(id) {
  if(!THREAD_ID.test(id)) throw new Error('无效会话 ID');
  try {
    const root=await checkedDir(false); const file=path.join(root,id.toLowerCase()+'.json');
    const st=await fs.lstat(file);
    if(!st.isFile() || st.size>4096) throw new Error('会话配置记录无效');
    const r=JSON.parse(await fs.readFile(file,'utf8'));
    if(r.id!==id.toLowerCase() || !sandboxes.includes(r.sandbox) || !['exec','app-server'].includes(r.backend)) throw new Error('冻结的会话配置无效');
    for(const s of sandboxes.slice(0,2)){
      try {const st=await fs.lstat(path.join(root,id.toLowerCase()+'.'+s)); if(!st.isFile()) throw new Error('会话权限记录无效');
        if(sandboxes.indexOf(s)<sandboxes.indexOf(r.sandbox))r.sandbox=s; }
      catch(e){if(e.code!=='ENOENT') throw e;}
    }
    return r;
  } catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export async function rememberThreadPolicy(id,cwd,policy) {
  if(!id||!THREAD_ID.test(id)) throw new Error('无法冻结：无效会话 ID');
  const val=policy.values;
  if(!sandboxes.includes(val.sandbox))throw new Error('无法冻结：无效沙箱');
  const root=await checkedDir(true), key=id.toLowerCase(), file=path.join(root,key+'.json');
  const rec={id:key,cwd:await fs.realpath(cwd),sandbox:val.sandbox,model:val.model??null,effort:val.effort??null,backend:val.backend??'exec'};
  const tmp=path.join(root,'.'+randomUUID()+'.tmp');
  await fs.writeFile(tmp,JSON.stringify(rec),{flag:'wx',mode:0o600});
  try { await fs.link(tmp,file); } catch(e){if(e.code!=='EEXIST')throw e;} finally {await fs.unlink(tmp);}
  if(val.sandbox!=='danger-full-access'){
    try { await fs.writeFile(path.join(root,key+'.'+val.sandbox),'cap',{flag:'wx',mode:0o600}); }
    catch(e){if(e.code!=='EEXIST') throw e;}
  }
}
export async function resumePolicy(id,cwd,policy,explicit={}) {
  const old=await snapshot(id), values={...policy.values}, sources={...policy.sources};
  if(old && path.relative(old.cwd,await fs.realpath(cwd))!=='') throw new Error('会话绑定的工作目录不匹配。');
  // 续跑权限只来自已经冻结的本机记录。缺失记录时按只读处理；
  // sandbox 字段只是执行请求，不是可信宿主批准，更不能成为可重放的授权。
  const cap=old?.sandbox??'read-only';
  if(!sandboxes.includes(values.sandbox) || (explicit.sandbox!==undefined&&!sandboxes.includes(explicit.sandbox))) {
    throw new Error('无效的续跑沙箱；未继续运行。');
  }
  if(explicit.sandbox!==undefined && sandboxes.indexOf(explicit.sandbox)>sandboxes.indexOf(cap)) {
    const reason=old?'超过原会话已冻结的权限 ':'缺少可信原会话权限记录，安全上限为 ';
    throw new Error('请求的沙箱 ' + explicit.sandbox + ' ' + reason + cap + '；缺少可验证的重新授权，未继续运行。');
  }
  if(sandboxes.indexOf(cap)<sandboxes.indexOf(values.sandbox)){values.sandbox=cap;sources.sandbox=old?'frozen-thread':'legacy-unverified';}
  if(explicit.sandbox!==undefined && sandboxes.indexOf(explicit.sandbox)<sandboxes.indexOf(values.sandbox)){
    values.sandbox=explicit.sandbox;sources.sandbox='explicit';
  }
  if(old){
    if(explicit.backend && explicit.backend!==old.backend)throw new Error('原会话后端已冻结，不允许普通续跑切换后端。');
    for(const k of ['backend','model','effort']){
      if(k==='backend'||explicit[k]===undefined){values[k]=old[k];sources[k]='frozen-thread';}
    }
    // 运行前固定收紧的权限，失败后也不会意外恢复更宽授权。
    if(sandboxes.indexOf(values.sandbox)<sandboxes.indexOf(old.sandbox)) await rememberThreadPolicy(id,cwd,{values});
  }
  return Object.freeze({...policy,values:Object.freeze(values),sources:Object.freeze(sources)});
}
