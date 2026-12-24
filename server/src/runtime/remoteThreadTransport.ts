import {parseRemoteThreadFrame,type RemoteThreadFrame,type ThreadLaunch} from "../host/remoteThreadWire.js";
import type {RemoteRoleTurnTarget} from "./remoteRoleTurnDispatch.js";
import type {RemoteRoleTurnTicket} from "./remoteRoleTurnLease.js";

type Socket={readyState:number;send(data:string):void};
type Event=Record<string,unknown>;
type Relay={request(source:object,frame:unknown,send:(event:Event)=>void):Promise<{state:"complete"|"invalid"|"stopped"|"budget"|"provider_failed"}>;close():void};
type Payload=Omit<ThreadLaunch,"ticket">;
type Pending={ticket:RemoteRoleTurnTicket;socket:Socket;accept:()=>boolean;relay:Relay;
 state:"preparing"|"running";eventSeq:number;modelSeq:number;modelBusy:boolean;toolSeq:number;toolBusy:boolean;allowedTools:Set<string>;
 executeTool?:(name:string,args:Event,signal:AbortSignal)=>Promise<Event>;signal:AbortSignal;
 timer:ReturnType<typeof setTimeout>;stop:(error:Error,sendCancel?:boolean)=>void;finish:(value:{text:string;sessionId:string|null})=>void;
 onEvent:(event:Event)=>void;active:()=>boolean};

export function createRemoteThreadTransport(){
 const pending=new Map<string,Pending>();
 const send=(socket:Socket,frame:RemoteThreadFrame)=>{
  if(socket.readyState!==1||!parseRemoteThreadFrame(frame))throw Error("Удалённый канал недоступен или кадр недопустим.");
  socket.send(JSON.stringify(frame));
 };
 // Socket selection must consult the exact currently authenticated capability,
 // not just machine.online. A reconnected socket is never an implicit retry.
 function target(input:{machineId:string;socket:Socket;isStillReady:()=>boolean;
   makeRelay:(ticket:RemoteRoleTurnTicket,socket:Socket,active:()=>boolean,signal:AbortSignal)=>Relay;
   onEvent:(event:Event)=>void;executeTool?:(name:string,args:Event,signal:AbortSignal)=>Promise<Event>}):RemoteRoleTurnTarget<Payload>{
  return {machineId:input.machineId,hasCapability:()=>input.socket.readyState===1&&input.isStillReady(),
   start:({ticket,payload,signal,accept})=>new Promise((resolve,reject)=>{
    if(signal?.aborted||ticket.machineId!==input.machineId||pending.has(ticket.attemptId)||input.socket.readyState!==1||!input.isStillReady()){
     reject(Error("Удалённая попытка больше не доступна."));return;
    }
    const controller=new AbortController();
    const active=()=>p!==undefined&&pending.get(ticket.attemptId)===p&&input.socket.readyState===1&&input.isStillReady()&&!controller.signal.aborted;
    let p:Pending;
    let relay:Relay;
    try{relay=input.makeRelay(ticket,input.socket,active,controller.signal);}catch(e){reject(e);return;}
    const clean=()=>{
     if(pending.get(ticket.attemptId)===p)pending.delete(ticket.attemptId);
     clearTimeout(p.timer);signal?.removeEventListener("abort",onAbort);controller.abort();relay.close();
    };
    const stop=(error:Error,sendCancel=false)=>{
     if(pending.get(ticket.attemptId)!==p)return;
     if(sendCancel)try{send(input.socket,{type:"thread_cancel",attemptId:ticket.attemptId});}catch{/* connection already gone */}
     clean();reject(error);
    };
    const onAbort=()=>stop(Error("Удалённый ход остановлен."),true);
    p={ticket,socket:input.socket,accept,relay,state:"preparing",eventSeq:0,modelSeq:0,modelBusy:false,toolSeq:0,toolBusy:false,allowedTools:new Set(payload.services?.map(s=>s.name)??[]),executeTool:input.executeTool,signal:controller.signal,
     timer:setTimeout(()=>stop(Error("Исполнитель не подтвердил подготовку."),true),15_000),
     active,stop,finish:value=>{if(pending.get(ticket.attemptId)!==p)return;clean();resolve(value);},onEvent:input.onEvent};
    p.timer.unref?.();
    pending.set(ticket.attemptId,p);
    signal?.addEventListener("abort",onAbort,{once:true});
    if(signal?.aborted){onAbort();return;}
    try{send(input.socket,{type:"thread_start",attemptId:ticket.attemptId,launch:{...payload,ticket}});}
    catch(e){stop(e instanceof Error?e:Error(String(e)));}
   })};
 }
 function receive(socket:Socket,raw:unknown):boolean{
  const frame=parseRemoteThreadFrame(raw);
  if(!frame)return false;
  const p=pending.get(frame.attemptId);
  // A stale/foreign connection is not allowed to poison or finish another attempt.
  if(!p||p.socket!==socket)return true;
  if(!p.active()){p.stop(Error("Полномочия среды или связь изменились."),true);return true;}
  switch(frame.type){
   case "thread_prepared":
    if(p.state!=="preparing")return true;
    try{
     if(!p.accept()){p.stop(Error("Попытка не подтверждена сервером."),true);break;}
     clearTimeout(p.timer);p.state="running";
     send(socket,{type:"thread_run",attemptId:frame.attemptId});
    }catch(e){p.stop(e instanceof Error?e:Error(String(e)),true);}
    break;
   case "thread_event":
    if(p.state!=="running"||frame.sequence!==p.eventSeq+1){p.stop(Error("Нарушена последовательность событий."),true);break;}
    p.eventSeq=frame.sequence;
    try{p.onEvent(frame.event);}catch(e){p.stop(e instanceof Error?e:Error(String(e)),true);}
    break;
   case "thread_model_request":
    if(p.state!=="running"||p.modelBusy||p.toolBusy||frame.sequence!==p.modelSeq+1){p.stop(Error("Нарушена последовательность запросов модели."),true);break;}
    p.modelBusy=true;p.modelSeq=frame.sequence;
    void p.relay.request(socket,{attemptId:frame.attemptId,sequence:frame.sequence,messages:frame.messages},event=>{
     if(pending.get(frame.attemptId)===p)send(socket,{type:"thread_model_event",attemptId:frame.attemptId,sequence:frame.sequence,event});
    }).then(result=>{
     if(pending.get(frame.attemptId)!==p)return;
     p.modelBusy=false;
     send(socket,{type:"thread_model_end",attemptId:frame.attemptId,sequence:frame.sequence,state:result.state});
    }).catch(e=>p.stop(e instanceof Error?e:Error(String(e)),true));
    break;
   case "thread_tool_request":{
    if(p.state!=="running"||p.toolBusy||p.modelBusy||frame.sequence!==p.toolSeq+1){p.stop(Error("Нарушена последовательность серверных инструментов."),true);break;}
    p.toolSeq=frame.sequence;
    if(!p.executeTool||!p.allowedTools.has(frame.name)){
      try{send(socket,{type:"thread_tool_error",attemptId:frame.attemptId,sequence:frame.sequence,reason:"Инструмент не назначен этому ходу."});}catch(e){p.stop(e instanceof Error?e:Error(String(e)));}break;
    }
    p.toolBusy=true;
    void Promise.resolve().then(()=>p.executeTool!(frame.name,frame.args,p.signal)).then(result=>{
     if(pending.get(frame.attemptId)!==p)return;
     p.toolBusy=false;
     send(socket,{type:"thread_tool_result",attemptId:frame.attemptId,sequence:frame.sequence,result});
    }).catch(error=>{
     if(pending.get(frame.attemptId)!==p)return;
     p.toolBusy=false;
     try{send(socket,{type:"thread_tool_error",attemptId:frame.attemptId,sequence:frame.sequence,reason:(error instanceof Error?error.message:String(error)).slice(0,1000)});}
     catch(e){p.stop(e instanceof Error?e:Error(String(e)),true);}
    });
    break;
   }
   case "thread_final":
    if(p.state!=="running"||p.modelBusy||p.toolBusy){p.stop(Error("Итог пришёл до завершения хода."),true);break;}
    p.finish({text:frame.text,sessionId:frame.sessionId});
    break;
   case "thread_failed":p.stop(Error(frame.reason||"Исполнитель сообщил об ошибке."));break;
   default:p.stop(Error("Кадр отправлен не с той стороны."),true);
  }
  return true;
 }
 function disconnect(socket:Socket){for(const p of [...pending.values()])if(p.socket===socket)p.stop(Error("Связь с исполнителем потеряна."));}
 return {target,receive,disconnect};
}

/** Singleton wired to the authenticated host gateway. No turn is started until the runtime explicitly selects a ready environment. */
export const remoteThreadTransport=createRemoteThreadTransport();
