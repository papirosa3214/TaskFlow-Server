import crypto from "node:crypto";
import { acknowledgeBackgroundOutput } from "./backgroundOutputAck.js";
import { Type } from "typebox";
import { createCodingTools } from "@earendil-works/pi-coding-agent";
import type { BackgroundRunnerInput, createBackgroundJobs } from "./backgroundJobs.js";
import { roleBashKillError } from "./roleBashGuard.js";

type Jobs = ReturnType<typeof createBackgroundJobs>;
type Context = {role:string;chatId:string;cwd:string};
const textOf=(result:any):string=>(result?.content??[]).filter((part:any)=>part.type==="text").map((part:any)=>part.text).join("\n");
const output=(data:unknown,jobId?:string)=>({content:[{type:"text" as const,text:JSON.stringify(data)}],details:jobId?{job_id:jobId}:{}});

/** Same ordinary bash, with tracked completion instead of detached shell processes. */
export function withOrdinaryBackgroundBash<T extends {name:string;description:string;parameters:any;execute:(...args:any[])=>any}>(tool:T,context:Context,jobs:Jobs):T {
 if(tool.name!=="bash")return tool;
 return {...tool,
  description:tool.description+" Долгая команда: background=true, timeout в секундах (до 2400). Вернётся job_id; результат придёт автоматически и продолжит эту переписку. Проверка/остановка: job_id + action=status/output/stop; action=list — фон этой переписки. Не отделяй shell-процесс через nohup или &.",
  parameters:{...tool.parameters,required:(tool.parameters.required??[]).filter((name:string)=>name!=="command"),properties:{...tool.parameters.properties,
   background:Type.Optional(Type.Boolean()),job_id:Type.Optional(Type.String()),
   action:Type.Optional(Type.Union([Type.Literal("status"),Type.Literal("output"),Type.Literal("stop"),Type.Literal("list")])),
  }},
  execute:async(id:string,args:any,signal?:AbortSignal,onUpdate?:any)=>{
   if(args?.action==="list")return output(jobs.listOngoing({role:context.role,chatId:context.chatId}));
   if(args?.job_id){
    const job=jobs.status(String(args.job_id));
    if(job.role!==context.role || job.chatId!==context.chatId)throw new Error("Фоновая команда относится к другой переписке");
    const action=args.action??"status";
    if(action==="status")return output(job,job.id);
    if(action==="output"){
     const page=jobs.output(job.id);
     if(!["queued","running"].includes(job.state) && page.nextOffset >= job.bytes && !page.truncated) acknowledgeBackgroundOutput(job.id,context.chatId);
     return output(page,job.id);
    }
    if(action==="stop")return output(jobs.stop(job.id),job.id);
    throw new Error("Неизвестное действие фона");
   }
   if(typeof args?.command!=="string" || !args.command.trim())throw new Error("Для запуска bash нужен command; для фоновой команды — job_id и action");
   const {background:_background,job_id:_job,action:_action,...own}=args;
   if(!args.background)return tool.execute(id,own,signal,onUpdate);
   const denied=roleBashKillError(args.command);if(denied)throw new Error(denied);
   const timeout=typeof args.timeout==="number"?args.timeout:2400;
   if(!Number.isFinite(timeout)||timeout<=0||timeout>2400)throw new Error("timeout фоновой команды должен быть от 1 до 2400 секунд");
   const job=jobs.start({role:context.role,chatId:context.chatId,worktreeKey:context.role+":"+context.chatId,machineId:"server-110",cwd:context.cwd,command:args.command,timeoutMs:Math.ceil(timeout*1000)});
   return output({job_id:job.id,state:job.state,note:"Команда под наблюдением. После завершения результат автоматически вернётся в эту переписку: разбери его и продолжи исходную работу. Пока она идёт, не запускай копию команды."},job.id);
  },
 } as T;
}

/** Local SDK execution also covers an ordinary SSH command to another machine. */
export async function runLocalBackgroundBash(input:BackgroundRunnerInput){
 const denied=roleBashKillError(input.command);if(denied)throw new Error(denied);
 const bash=createCodingTools(input.cwd).find(tool=>tool.name==="bash")!;
 let streamed="";
 const emit=(text:string)=>{const delta=text.startsWith(streamed)?text.slice(streamed.length):text;if(delta)input.onChunk({stream:"stdout",data:delta});streamed=text;};
 try{
  const result=await bash.execute(crypto.randomUUID(),{command:input.command,timeout:input.timeoutMs/1000},input.signal,partial=>emit(textOf(partial)));
  const text=textOf(result);
  emit(text);
  if(result.isError && /Command timed out after/i.test(text))throw new Error("исполнитель команды не ответил за отведённое время: "+text);
  const structured=(result as any).structuredContent;
  const exitCode=typeof structured?.exit_code==="number"?structured.exit_code:result.isError?null:0;
  return {ok:!result.isError && exitCode===0,exitCode};
 }catch(error){
  const message=error instanceof Error?error.message:String(error);
  emit(message);
  const code=/Command exited with code (\d+)/.exec(message);
  if(code)return {ok:true,exitCode:Number(code[1])};
  if(/Command timed out after/i.test(message))throw new Error("исполнитель команды не ответил за отведённое время: "+message);
  throw error;
 }
}
