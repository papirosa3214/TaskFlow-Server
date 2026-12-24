import {createHash} from "node:crypto";
import {promises as fs} from "node:fs";
import path from "node:path";
import {parseRemoteThreadFrame,type RemoteThreadFrame,type ThreadLaunch} from "./remoteThreadWire.js";

type Event=Record<string,unknown>;
type RunContext={
 launch:ThreadLaunch;signal:AbortSignal;emit(event:Event):void;
 requestModel(messages:Event[],onEvent:(event:Event)=>void):Promise<void>;
 requestTool(name:string,args:Event):Promise<Event>;
};
type Result={text:string;sessionId:string|null};
export type ThreadRunner=(context:RunContext)=>Promise<Result>;
type Active={launch:ThreadLaunch;controller:AbortController;state:"preparing"|"prepared"|"running";eventSeq:number;modelSeq:number;toolSeq:number;
 tool?:{sequence:number;resolve:(result:Event)=>void;reject:(error:Error)=>void};
 model?:{sequence:number;onEvent:(event:Event)=>void;resolve:()=>void;reject:(error:Error)=>void};
};

/** Journal only contains delivery identity, not user prompts or keys.
 * A previous attempt (even after process restart) is never re-executed. */
async function claim(directory:string,launch:ThreadLaunch){
 await fs.mkdir(directory,{recursive:true,mode:0o700});
 const parent=await fs.lstat(directory);
 if(!parent.isDirectory()||parent.isSymbolicLink()||(parent.mode&0o077)!==0||parent.uid!==process.getuid?.())
  throw Error("Журнал исполнителя не является закрытым каталогом.");
 const name=createHash("sha256").update(launch.ticket.deliveryId).digest("hex")+".json";
 const handle=await fs.open(path.join(directory,name),"wx",0o600);
 try{await handle.writeFile(JSON.stringify({ticket:launch.ticket,claimedAt:new Date().toISOString()}));await handle.sync();}
 finally{await handle.close();}
 const dir=await fs.open(directory,"r");
 try{await dir.sync();}finally{await dir.close();}
}

/** Read-only pilot. The host can advertise readiness only when the supplied
 * runner is actually available; protected mutations remain disabled until
 * the real approval/staged-diff enforcement is attached here. */
export function createRemoteThreadWorker(options:{
 machineId:()=>string|null;roots:()=>readonly string[];journalDir:string;
 send:(frame:RemoteThreadFrame)=>void;run:ThreadRunner;allowChanges?:boolean;
}){
 const active=new Map<string,Active>();
 const emit=(frame:RemoteThreadFrame)=>{
  if(!parseRemoteThreadFrame(frame))throw Error("Некорректный кадр исполнителя.");
  options.send(frame);
 };
 const cleanup=(state:Active,error:Error)=>{
  if(active.get(state.launch.ticket.attemptId)===state)active.delete(state.launch.ticket.attemptId);
  state.controller.abort(error);
  if(state.model){const request=state.model;state.model=undefined;request.reject(error);}
  if(state.tool){const request=state.tool;state.tool=undefined;request.reject(error);}
 };
 const fail=(state:Active,message:string,notify=true)=>{
  const wasActive=active.get(state.launch.ticket.attemptId)===state;
  cleanup(state,Error(message));
  if(wasActive&&notify)try{emit({type:"thread_failed",attemptId:state.launch.ticket.attemptId,reason:message.slice(0,1000)});}catch{/* disconnected */}
 };
 const isLive=(state:Active)=>active.get(state.launch.ticket.attemptId)===state&&!state.controller.signal.aborted;
 const allowedRoot=async(root:string)=>{
  if(path.resolve(root)!==root||root==="/")return false;
  const stat=await fs.lstat(root);
  // lstat plus canonical path check prevents a different directory being
  // selected through a symlink. OS access rules remain in force.
  const actual=await fs.realpath(root);
  if(actual!==root||!stat.isDirectory()||stat.isSymbolicLink())return false;
  for(const candidate of options.roots()){
   if(candidate==="/"||path.resolve(candidate)!==candidate)continue;
   if(root!==candidate&&!root.startsWith(candidate+path.sep))continue;
   if(await fs.realpath(candidate)===candidate)return true;
  }
  return false;
 };
 async function prepare(state:Active){
  try{
   if(state.launch.ticket.machineId!==options.machineId()||(!state.launch.readOnly&&!options.allowChanges))
    throw Error("Полноценные защищённые правки на этой среде ещё не подключены.");
   if(!await allowedRoot(state.launch.workspaceRoot))throw Error("Выбранная папка недоступна на этой машине.");
   if(!isLive(state))return;
   await claim(options.journalDir,state.launch);
   if(!isLive(state))return;
   state.state="prepared";
   emit({type:"thread_prepared",attemptId:state.launch.ticket.attemptId});
  }catch(e){fail(state,(e as NodeJS.ErrnoException)?.code==="EEXIST"?"Попытка уже была принята ранее; повторный запуск запрещён.":(e instanceof Error?e.message:"Не удалось подготовить исполнение."));}
 }
 async function run(state:Active){
  const attemptId=state.launch.ticket.attemptId;
  try{
   if(!await allowedRoot(state.launch.workspaceRoot)||!isLive(state))throw Error("Рабочая папка изменилась после подготовки.");
   const result=await options.run({launch:state.launch,signal:state.controller.signal,
    emit:event=>{if(isLive(state))emit({type:"thread_event",attemptId,sequence:++state.eventSeq,event});},
    requestModel:(messages,onEvent)=>new Promise<void>((resolve,reject)=>{
     if(!isLive(state)||state.model||state.tool){reject(Error("Нет готового канала модели или запрос уже выполняется."));return;}
     const sequence=++state.modelSeq;
     state.model={sequence,onEvent,resolve,reject};
     try{emit({type:"thread_model_request",attemptId,sequence,messages});}
     catch(e){state.model=undefined;reject(e);}
    }),
    requestTool:(name,args)=>new Promise<Event>((resolve,reject)=>{
     if(!isLive(state)||state.model||state.tool||!state.launch.services?.some(s=>s.name===name)){reject(Error("Серверный инструмент не назначен или канал занят."));return;}
     const sequence=++state.toolSeq;
     state.tool={sequence,resolve,reject};
     try{emit({type:"thread_tool_request",attemptId,sequence,name,args});}
     catch(e){state.tool=undefined;reject(e);}
    })
   });
   if(!isLive(state))return;
   if(state.model||state.tool)throw Error("Ход завершился раньше запроса к модели или инструменту.");
   emit({type:"thread_final",attemptId,text:result.text,sessionId:result.sessionId});
   active.delete(attemptId);
  }catch(e){fail(state,e instanceof Error?e.message:"Ошибка удалённого выполнения.");}
 }
 function receive(raw:unknown):boolean{
  const frame=parseRemoteThreadFrame(raw);if(!frame)return false;
  if(frame.type==="thread_start"){
   if(active.has(frame.attemptId))return true;
   if([...active.values()].some(s=>s.launch.ticket.chatId===frame.launch.ticket.chatId)){
    try{emit({type:"thread_failed",attemptId:frame.attemptId,reason:"Тред уже выполняется на этой машине."});}catch{/* disconnected */}
    return true;
   }
   const state:Active={launch:frame.launch,controller:new AbortController(),state:"preparing",eventSeq:0,modelSeq:0,toolSeq:0};
   active.set(frame.attemptId,state);void prepare(state);return true;
  }
  const state=active.get(frame.attemptId);if(!state)return true;
  switch(frame.type){
   case "thread_run":
    if(state.state==="prepared"){state.state="running";void run(state);}
    else if(state.state!=="running")fail(state,"Запуск получен до подтверждения подготовки.");
    break;
   case "thread_cancel":fail(state,"Ход остановлен.",false);break;
   case "thread_model_event":
    if(state.state!=="running"||state.model?.sequence!==frame.sequence){fail(state,"Получен чужой результат модели.");break;}
    try{state.model.onEvent(frame.event);}catch(e){fail(state,e instanceof Error?e.message:"Ошибка потока модели.");}
    break;
   case "thread_model_end":{
    const request=state.model;
    if(state.state!=="running"||request?.sequence!==frame.sequence){fail(state,"Получено чужое завершение модели.");break;}
    state.model=undefined;
    if(frame.state==="complete")request.resolve();
    else request.reject(Error("Модельный relay: "+frame.state));
    break;
   }
   case "thread_tool_result":case "thread_tool_error":{
    const tool=state.tool;
    if(state.state!=="running"||tool?.sequence!==frame.sequence){fail(state,"Получен чужой результат инструмента.");break;}
    state.tool=undefined;
    if(frame.type==="thread_tool_result")tool.resolve(frame.result);
    else tool.reject(Error(frame.reason));
    break;
   }
   default:fail(state,"Кадр отправлен не с той стороны.");
  }
  return true;
 }
 function disconnect(){for(const state of [...active.values()])fail(state,"Связь с сервером потеряна.",false);}
 return {receive,disconnect};
}
