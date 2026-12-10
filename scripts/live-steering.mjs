import { createHash, randomUUID } from 'node:crypto';

const METHODS = Object.freeze({
  exec: Object.freeze({ queue: true, steer: false, interrupt: false, resume: true,
    reason: 'exec 关闭初始标准输入，仅支持在确认停止后沿原线程排队续跑。' }),
  'app-server': Object.freeze({ queue: true, steer: true, interrupt: true, resume: true,
    reason: 'Steer/Interrupt 仅作用于本进程拥有的当前线程和活动轮次。' }),
});
export function backendCapabilities(backend) {
  if (!Object.hasOwn(METHODS, backend)) throw new Error('未知执行后端：' + backend);
  return METHODS[backend];
}
const codeError = (message, code) => Object.assign(new Error(message), { code });
const validId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 180 && !/[\x00-\x1f]/.test(v);
const frozen = (o) => Object.freeze({ ...o });

// Per-run owner only. The task host is responsible for origin ACLs, durable
// replay prevention, and serializing requests across restarts. An uncertain
// delivery must never be resubmitted to a replacement server.
export class SteeringController {
  #backend; #send; #persist; #owner = randomUUID(); #thread = null; #turn = null;
  #phase = 'starting'; #receipts = new Map(); #queue = new Map(); #tail = Promise.resolve();
  constructor({ backend = 'exec', send, onReceipt } = {}) {
    backendCapabilities(backend); this.#backend = backend; this.#send = send; this.#persist = onReceipt;
  }
  binding() { return frozen({backend:this.#backend, owner:this.#owner, threadId:this.#thread, turnId:this.#turn,
    scope:this.#backend === 'exec' ? 'local-run' : 'protocol-turn', phase:this.#phase,
    capabilities:backendCapabilities(this.#backend)}); }
  bindThread(id) {
    if (!validId(id) || this.#thread && this.#thread !== id) throw new Error('线程归属不匹配');
    this.#thread = id; if (this.#phase === 'starting') this.#phase = 'ready';
  }
  bindTurn(thread, turn = this.#backend === 'exec' ? this.#owner : null) {
    if (thread !== this.#thread || !validId(turn) || !['ready','active'].includes(this.#phase) ||
        this.#turn && this.#turn !== turn) throw new Error('轮次归属不匹配');
    this.#turn = turn; this.#phase = 'active';
  }
  finish(thread, turn, outcome) {
    if (thread !== this.#thread || turn !== this.#turn || this.#phase !== 'active') return false;
    this.#phase = ['completed','interrupted'].includes(outcome) ? 'stopped' : 'unknown'; return true;
  }
  disconnected() { if (this.#phase !== 'stopped') this.#phase = 'unknown'; }
  receipt(id) { const e=this.#receipts.get(id); return e ? frozen(e.receipt) : null; }
  #serialize(fn) { const r=this.#tail.then(fn); this.#tail=r.catch(()=>{}); return r; }
  async #record(entry, state, note, extra={}) {
    entry.receipt=frozen({...entry.receipt, state, note, ...extra, updatedAt:new Date().toISOString()});
    if (this.#persist) await this.#persist(entry.receipt);
    return entry.receipt;
  }
  submit(request) { return this.#serialize(()=>this.#submit(request)); }
  async #submit(r) {
    if (!r || !validId(r.id) || !['steer','queue','interrupt'].includes(r.kind) ||
        (r.kind!=='interrupt' && (typeof r.text!=='string' || !r.text.trim() || Buffer.byteLength(r.text)>16384)))
      throw codeError('控制指令不完整或超限','INVALID');
    if (!this.#thread || !this.#turn || r.threadId!==this.#thread || r.turnId!==this.#turn ||
        (r.owner != null && r.owner!==this.#owner)) throw codeError('发起方绑定的线程、轮次或执行实例已不匹配','STALE_BINDING');
    const fp=createHash('sha256').update(JSON.stringify([r.kind,r.threadId,r.turnId,r.text??'',r.allowQueueFallback===true])).digest('hex');
    const prev=this.#receipts.get(r.id);
    if (prev) {
      if (prev.fp!==fp) throw codeError('指令 ID 已用于其他请求','ID_CONFLICT');
      return prev.receipt;
    }
    if (this.#receipts.size>=256) throw codeError('本轮指令上限已达','LIMIT');
    const e={fp,receipt:frozen({id:r.id,kind:r.kind,threadId:this.#thread,turnId:this.#turn,owner:this.#owner,
      backend:this.#backend,execution:'unverified',state:'received'})};
    this.#receipts.set(r.id,e); await this.#record(e,'received','已接收，尚未投递');
    if (this.#phase!=='active') return this.#record(e,'failed','指定轮次不再活动');
    const enqueue=async () => {
      this.#queue.set(r.id,r.text);
      return this.#record(e,'queued','已排队，等待原线程确认停止',{delivery:'queue'});
    };
    if (r.kind==='queue') return enqueue();
    if (!backendCapabilities(this.#backend)[r.kind]) {
      return r.kind==='steer' && r.allowQueueFallback===true ? enqueue() : this.#record(e,'failed','当前后端不支持，未自动降级');
    }
    if (!this.#send) return this.#record(e,'failed','无本轮控制通道');
    await this.#record(e,'pending','已记录发送意图，尚无协议回执');
    if (this.#phase!=='active') return this.#record(e,'failed','发送前目标轮次已结束');
    let result;
    try {
      result=await this.#send(r.kind==='steer'?'turn/steer':'turn/interrupt',r.kind==='steer'?
        {threadId:this.#thread,expectedTurnId:this.#turn,clientUserMessageId:r.id,input:[{type:'text',text:r.text}]}:
        {threadId:this.#thread,turnId:this.#turn});
    } catch(error) {
      // Explicit command rejection is different from a lost post-send acknowledgement.
      return this.#record(e,error?.rpcRejected?'failed':'unknown',error?.rpcRejected?'协议明确拒绝；未重发':'未确认投递结果；未重发',
        {error:String(error.message).slice(0,350)});
    }
    if (r.kind==='steer' && result?.turnId!==this.#turn) return this.#record(e,'unknown','回执轮次不符；未重发');
    return this.#record(e,'delivered','协议已确认接收，实际效果仍待核验',{delivery:r.kind});
  }
  // No implicit RPC or resume. A trusted host must claim a queued instruction
  // at a confirmed stop, persist before submitting it on the original thread,
  // and separately record evidence from that subsequent turn.
  claimQueued(id) { return this.#serialize(async()=>{
    if (this.#phase!=='stopped' || !this.#queue.has(id)) return null;
    const e=this.#receipts.get(id), text=this.#queue.get(id);
    await this.#record(e,'claimed','原线程已确认停止，已领取待续跑指令；尚无投递回执');
    this.#queue.delete(id); return frozen({id,threadId:this.#thread,text,receipt:e.receipt});
  }); }
}
