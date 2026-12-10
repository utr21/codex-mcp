import { THREAD_ID } from './session-activity.mjs';
export async function queuedReplyAtSafeBoundary(opts,result,managed,{interrupted,signal,readQuotaGate}) {
  if (!managed?.takeQueued || interrupted || signal.aborted || result?.failed || result?.code!==0 ||
      result?.stopConfirmed!==true || result?.turnCompleted!==true || !THREAD_ID.test(result.threadId || '') ||
      (opts.threadId && opts.threadId.toLowerCase()!==result.threadId.toLowerCase())) return null;
  if ((await readQuotaGate({includeWaiters:false})).paused || signal.aborted) return null;
  const next=await managed.takeQueued(result);
  if(!next)return null;
  if(typeof next.id!=='string' || !next.id || next.threadId!==result.threadId ||
      typeof next.text!=='string' || !next.text.trim() || next.text.length>8192 || next.text.includes('\0')) {
    throw new Error('领取的排队指令归属或内容不匹配；保留投递状态，未重发。');
  }
  signal.throwIfAborted();
  return {...opts,mode:'reply',threadId:next.threadId,prompt:next.text,queuedControlId:next.id};
}
