import { T3Error } from "./transport.js";
import { actionableApprovals, approvalFingerprint, record, records, type T3Approval } from "./approvals.js";
import { getSetting } from "../../lib/serverSettings.js";
import type { T3Adapter } from "./adapter.js";

export type DelegationLink = {
  /** Explicit TaskFlow parent and remote child; optional only for legacy records. */
  parentChatId?: string; childThreadId?: string; rootDelegationId?: string;
  delegationId: string; hostId: string; hostLabel: string; threadId: string;
  userMessageId: string; providerInstanceId: string; model: string; title: string;
};
type Projection = Record<string, unknown>;
const terminal = new Set(["completed","interrupted","failed","cancelled","rolled_back"]);
const active = new Set(["preparing","queued","starting","running","waiting"]);
const fields:Record<string,string> = {
  "run.created":"runs","run.updated":"runs","message.updated":"messages",
  "runtime-request.updated":"runtimeRequests","turn-item.updated":"turnItems",
};
export function applyDelegationEvent(projection:Projection,event:unknown):Projection {
  const update=record(event);
  const field=typeof update.type==="string"?fields[update.type]:undefined;
  const value=record(update.payload);
  if(!field||typeof value.id!=="string")return projection;
  return {...projection,[field]:[...records(projection[field]).filter(r=>r.id!==value.id),value]};
}
export function linkedRun(link:DelegationLink,projection:Projection) {
  // Native first-message identity is derived by T3Adapter, never "latest run"
  // in a thread the owner may continue from the direct T3 interface.
  return records(projection.runs).find(run=>run.threadId===link.threadId&&run.userMessageId===link.userMessageId);
}
export function delegationView(link:DelegationLink,projection:Projection,offset=0) {
  const run=linkedRun(link,projection);
  const runId=typeof run?.id==="string"?run.id:undefined;
  const messages=runId?records(projection.messages).filter(m=>m.threadId===link.threadId&&m.runId===runId&&
    m.role==="assistant"&&m.streaming===false&&typeof m.text==="string").sort((a,b)=>
    String(a.updatedAt??a.createdAt??"").localeCompare(String(b.updatedAt??b.createdAt??""))):[];
  const items=records(projection.turnItems).filter(item=>item.runId===runId&&item.type==="assistant_message"&&
    item.streaming===false);
  const finalIds=new Set(items.filter(item=>item.phase==="final_answer"&&item.delivery!=="async").map(item=>item.messageId));
  const nonAnswers=new Set(items.filter(item=>item.phase==="commentary"||item.delivery==="async").map(item=>item.messageId));
  const result=(finalIds.size?messages.filter(message=>finalIds.has(message.id)):
    messages.filter(message=>!nonAnswers.has(message.id)).slice(-1)).map(message=>String(message.text)).join("\n\n");
  const status=typeof run?.status==="string"?run.status:"unknown";
  const page=result.slice(offset,offset+2400);
  return {...link,runId,status, ...(status==="completed"?{
    result:page, resultChars:result.length,offset,nextOffset:offset+page.length<result.length?offset+page.length:null,
    ...(result.length===0?{notice:"T3 сообщает о завершении, но не предоставил текст ответа."}:{}),
  }:{})};
}
type View=ReturnType<typeof delegationView>;
export async function stopLinkedRun(api:Pick<T3Adapter,"snapshot"|"stop">,link:DelegationLink):Promise<boolean>{
 try{
  const fresh=await api.snapshot(link.threadId,AbortSignal.timeout(4000));
  const run=linkedRun(link,record(fresh.projection));
  if(typeof run?.id!=="string"||!active.has(String(run.status)))return false;
  await api.stop(link.threadId,run.id,AbortSignal.timeout(4000));
  return true;
 }catch{return false;}
}
type WaitOptions={
 signal:AbortSignal;
 present:(approval:T3Approval,onTimeout:()=>void)=>(()=>void)|null;
 onUpdate?:(view:View)=>void;
};

/** Серверная политика подтверждений: off — вопрос владельцу (прежнее
 *  поведение), accept — сервер сам отвечает «accept» на запрос разрешения
 *  T3, не прерывая ход. Вопрос владельцу не задаётся. */
function autoApproveMode(): "off" | "accept" {
 try {
  const value = getSetting("t3_auto_approve");
  return value === "accept" ? "accept" : "off";
 } catch { return "off"; }
}

/** Watch one T3-owned run. The event stream is authoritative; one bounded
 * snapshot is used for reconnect and terminal reconciliation, no poll loop. */
export async function awaitDelegation(api:Pick<T3Adapter,"snapshot"|"events"|"stop"|"respond">,link:DelegationLink,options:WaitOptions):Promise<View&{notice?:string}> {
  const controller=new AbortController();
  const wallDeadline=AbortSignal.timeout(60*60_000);
  const signal=AbortSignal.any([options.signal,controller.signal,wallDeadline]);
  let projection:Projection={}, cursor:number|undefined, reconnects=0;
  let approval:{id:string;fingerprint:string;close:()=>void}|undefined;
  let timedOut=false,externalOnly=false,lastUpdate="";
  const closeApproval=()=>{approval?.close();approval=undefined;};
  const snapshot=async()=>{
    const s=await api.snapshot(link.threadId,signal);
    projection=record(s.projection);
    const seq=record(s).snapshotSequence;
    cursor=typeof seq==="number"?seq:undefined;
  };
  const evaluate=async()=>{
    const run=linkedRun(link,projection);
    const view=delegationView(link,projection);
    const digest=JSON.stringify(view);
    if(digest!==lastUpdate){lastUpdate=digest;try{options.onUpdate?.(view);}catch{/* presentation never controls native execution */}}
    if(terminal.has(view.status)){closeApproval();return true;}
    if(!run||typeof run.id!=="string")return false;
    const current=actionableApprovals(projection).filter(p=>
      p.item?.runId===run?.id||records(projection.nodes).some(n=>n.id===p.request.nodeId&&n.runId===run?.id));
    if(approval&&!current.some(p=>p.request.id===approval!.id&&approvalFingerprint(p)===approval!.fingerprint))closeApproval();
    const next=current[0];
    if(next?.item&&!approval){
      const fingerprint=approvalFingerprint(next);
      if(autoApproveMode()==="accept"&&next.decisions.includes("accept")){
        // Сервер подтверждает запрос сам: владельца не спрашиваем, ход не прерываем.
        try{
          await api.respond(link.threadId,String(next.request.id),"accept",signal,fingerprint);
          console.warn(`[t3] авто-подтверждение запроса ${String(next.request.id)} (${String(next.request.kind)}) в треде ${link.threadId}`);
          return false;
        }catch(error){
          console.warn(`[t3] авто-подтверждение запроса ${String(next.request.id)} не удалось:`,(error as Error)?.message||error);
        }
      }
      const close=options.present(next,()=>{timedOut=true;controller.abort();});
      if(!close){externalOnly=true;return true;}
      approval={id:String(next.request.id),fingerprint,close};
    }
    // Other native question types (user_input/auth_refresh etc.) cannot be
    // answered by the Assistant nor adapted into a fake permission.
    if(!next&&records(projection.runtimeRequests).some(r=>r.status==="pending"&&
      records(projection.nodes).some(n=>n.id===r.nodeId&&n.runId===run?.id))){
      externalOnly=true;return true;
    }
    return false;
  };
  try {
    await snapshot();
    if(await evaluate())return {...delegationView(link,projection),...(externalOnly?{notice:"Нужно решение в исходном треде T3. Не запускай поручение повторно."}:{})};
    for(;;){
      try{
        for await(const raw of api.events(link.threadId,cursor,signal)){
          signal.throwIfAborted();
          const item=record(raw);
          if(item.kind==="snapshot"){
            projection=record(item.projection);
            cursor=typeof item.snapshotSequence==="number"?item.snapshotSequence:cursor;
          }else if(item.kind==="event"||item.kind==="cursor"){
            if(typeof item.sequence!=="number"||(cursor!==undefined&&item.sequence<=cursor))continue;
            cursor=item.sequence;
            if(item.kind==="event")projection=applyDelegationEvent(projection,item.event);
          }else continue;
          if(await evaluate()){
            if(!externalOnly)await snapshot(); // include all committed final messages
            return {...delegationView(link,projection),...(externalOnly?{notice:"Нужно решение в исходном треде T3. Не запускай поручение повторно."}:{})};
          }
        }
        throw new T3Error(503,"T3 event stream ended");
      }catch(error){
        if(signal.aborted)throw error;
        if(++reconnects>1)throw error;
        await snapshot();
        if(await evaluate())return {...delegationView(link,projection),...(externalOnly?{notice:"Нужно решение в исходном треде T3."}:{})};
      }
    }
  }catch{
    if(options.signal.aborted){
      // Parent stop/ceiling: only the verified linked active run, never the
      // latest run of a thread. Best-effort native stop with independent bound.
      const stopped=await stopLinkedRun(api,link);
      return {...delegationView(link,projection),status:"unknown",notice:stopped?
        "T3 принял запрос остановки исходного хода. Проверь окончательный статус в T3.":
        "Ход Помощника остановлен; остановку внешнего хода подтвердить не удалось. Проверь исходный тред T3."};
    }
    return {...delegationView(link,projection),status:timedOut?"waiting":"unknown",
      notice:timedOut?"Время ожидания решения истекло. Запрос может остаться в T3.":"Связь с T3 прервана, исход неизвестен. Проверь исходный тред; не перезапускай поручение."};
  }finally{controller.abort();closeApproval();}
}
