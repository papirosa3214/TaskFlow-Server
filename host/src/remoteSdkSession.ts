import {Agent,type AgentMessage,type AgentTool} from "@earendil-works/pi-agent-core";
import {createAssistantMessageEventStream,type Api,type AssistantMessage,type AssistantMessageEvent,type Model} from "@earendil-works/pi-ai";
import {Type} from "typebox";
import {createEditTool,createWriteTool,createBashTool,estimateTokens} from "@earendil-works/pi-coding-agent";
import {createRemoteScopedFiles} from "./remoteScopedFiles.js";
import {remoteDiagnostic} from "./remoteShell.js";
import {promises as fs,constants as fsConstants} from "node:fs";
import {createHash,randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import path from "node:path";
import os from "node:os";
import type {ThreadRunner} from "./remoteThreadWorker.js";

const exec=promisify(execFile);
const utf8Cap=(s:string)=>s.length>4000?s.slice(0,3950)+"\n[Вывод ограничен 4000 символами]":s;
const protectedPath=(p:string)=>p.split(path.sep).some(part=>/^\.env(?:\.|$)|^\.ssh$|^\.gnupg$|^\.git$|^credentials(?:\.|$)|\.(?:pem|p12|pfx|key|age)$/i.test(part));
const result=(text:string)=>({content:[{type:"text" as const,text:utf8Cap(text)}],details:{}});

async function safePath(root:string,input:string){
 if(typeof input!=="string"||input.includes("\0"))throw Error("Некорректный путь.");
 const absolute=path.resolve(root,input);
 const rel=path.relative(root,absolute);
 if(rel===".."||rel.startsWith(".."+path.sep)||path.isAbsolute(rel)||protectedPath(rel))throw Error("Путь вне разрешённой папки или защищён.");
 if(await fs.realpath(absolute)!==absolute||await fs.realpath(root)!==root)throw Error("Символьная ссылка не допускается.");
 return absolute;
}

function readTools(root:string,overlayRead?:(input:string)=>Promise<Buffer|undefined>,overlays?:()=>Array<{relative:string;text:string|null}>,attachmentRead?:(args:Record<string,unknown>)=>Promise<Record<string,unknown>>):AgentTool[]{
 const seen=new Set<string>();
 const read:AgentTool<any>={
  name:"read",label:"Чтение файла",description:"Читай только нужный диапазон. offset с 1, limit по умолчанию 30, максимум 80; если место неизвестно — grep. Не перечитывай неизменённый диапазон, уже видимый в контексте.",
  parameters:Type.Object({path:Type.String(),offset:Type.Optional(Type.Integer({minimum:1})),limit:Type.Optional(Type.Integer({minimum:1,maximum:80}))},{additionalProperties:false}),
  async execute(_id,args,signal){
   signal?.throwIfAborted();const offset=args.offset??1,limit=args.limit??30;
   if(!Number.isSafeInteger(offset)||offset<1||!Number.isSafeInteger(limit)||limit<1||limit>80)throw Error("read: offset от 1, limit 1–80.");
   if(typeof args.path==="string"&&path.isAbsolute(args.path)&&args.path!==root&&!args.path.startsWith(root+path.sep)&&attachmentRead)
    return await attachmentRead({path:args.path,offset,limit}) as any;
   const overlay=await overlayRead?.(args.path);
   if(overlay){
    const all=new TextDecoder("utf-8",{fatal:true}).decode(overlay).split(/\r?\n/);
    const lines=all.slice(offset-1,offset-1+limit);
    return result(lines.map((line,i)=>String(offset+i)+": "+line).join("\n"));
   }
   const target=await safePath(root,args.path);
   const handle=await fs.open(target,fsConstants.O_RDONLY|fsConstants.O_NOFOLLOW|fsConstants.O_NONBLOCK);
   try{
    const stat=await handle.stat();
    if(!stat.isFile()||stat.size>16*1024*1024)throw Error("read: нужен обычный текстовый файл не более 16 МиБ.");
    const key=JSON.stringify([target,stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs,offset,limit]);
    if(seen.has(key))return result("Диапазон уже получен в этом ходе. Используй прежний вывод.");
    const buffer=Buffer.alloc(stat.size+1);
    let bytesRead=0;
    while(bytesRead<buffer.length){
     signal?.throwIfAborted();
     const page=await handle.read(buffer,bytesRead,buffer.length-bytesRead,bytesRead);
     if(!page.bytesRead)break;
     bytesRead+=page.bytesRead;
    }
    if(bytesRead!==stat.size)throw Error("Файл изменился во время чтения.");
    const after=await handle.stat();
    if(after.size!==stat.size||after.mtimeMs!==stat.mtimeMs||after.ctimeMs!==stat.ctimeMs||await fs.realpath(target)!==target)throw Error("Файл изменился во время чтения.");
    const text=new TextDecoder("utf-8",{fatal:true}).decode(buffer.subarray(0,bytesRead));
    if(text.includes("\0"))throw Error("read: двоичный файл.");
    const all=text.split(/\r?\n/);const lines=all.slice(offset-1,offset-1+limit);
    const output=lines.map((l,i)=>String(offset+i)+": "+l).join("\n")+
      (offset+lines.length<=all.length?"\nСледующий offset: "+(offset+lines.length)+" (всего "+all.length+" строк)":"");
    if(output.length<=4000&&seen.size<200)seen.add(key);
    return result(output||"Нет строк в этом диапазоне.");
   }finally{await handle.close();}
  }
 };
 const grep:AgentTool<any>={
  name:"grep",label:"Поиск по файлам",description:"Ищи в выбранной папке. По умолчанию 8 совпадений, максимум 50. Контекст по умолчанию 3 строки, максимум 5. Если вывода хватает, read не нужен.",
  parameters:Type.Object({pattern:Type.String({minLength:1,maxLength:2000}),path:Type.Optional(Type.String()),glob:Type.Optional(Type.String({maxLength:500})),ignoreCase:Type.Optional(Type.Boolean()),literal:Type.Optional(Type.Boolean()),limit:Type.Optional(Type.Integer({minimum:1,maximum:50})),context:Type.Optional(Type.Integer({minimum:0,maximum:5}))},{additionalProperties:false}),
  async execute(_id,args,signal){
   const requested=path.resolve(root,args.path??".");
   const relTarget=path.relative(root,requested);
   if(relTarget===".."||relTarget.startsWith(".."+path.sep)||path.isAbsolute(relTarget)||protectedPath(relTarget))throw Error("Путь вне разрешённой папки или защищён.");
   const changed=overlays?.()??[];
   const exact=changed.some(entry=>entry.relative===relTarget);
   const target=exact?requested:await safePath(root,args.path??".");
   const limit=args.limit??8,context=args.context??3;
   if(!Number.isSafeInteger(limit)||limit<1||limit>50||!Number.isSafeInteger(context)||context<0||context>5)throw Error("grep: limit 1–50, context 0–5.");
   if(typeof args.pattern!=="string"||!args.pattern||args.pattern.length>2000)throw Error("grep: укажи шаблон.");
   const candidates=["/opt/homebrew/bin/rg","/usr/local/bin/rg","/usr/bin/rg"];
   let rg:string|undefined;
   for(const candidate of candidates)try{await fs.access(candidate,fsConstants.X_OK);rg=candidate;break;}catch{/* next */}
   if(!rg)throw Error("На машине отсутствует ripgrep.");
   const flags=["--no-config","--json","--color=never","--line-number","--max-filesize","16M","--max-count",String(limit),
    ...(args.ignoreCase?["--ignore-case"]:[]),...(args.literal?["--fixed-strings"]:[]),
    ...(typeof args.glob==="string"?["--glob",args.glob]:[]),
    ...["!.git","!.git/**","!node_modules","!node_modules/**","!.env*","!.ssh","!.ssh/**","!.gnupg","!.gnupg/**","!credentials*","!*.pem","!*.p12","!*.pfx","!*.key","!*.age"].flatMap(g=>["--iglob",g]),
    "--context",String(context),"--",args.pattern];
   const changedPaths=new Set(changed.map(e=>e.relative));
   const lines:string[]=[];let matches=0;
   async function search(searchRoot:string,searchPath:string,live:boolean){
    let stdout="";
    try{stdout=(await exec(rg!,[...flags,searchPath],{cwd:searchRoot,env:{PATH:"/usr/bin:/bin",LC_ALL:"C",HOME:"/tmp"},encoding:"utf8",signal,timeout:15_000,maxBuffer:128*1024})).stdout;}
    catch(e:any){signal?.throwIfAborted();if(e?.code===1)return;throw Error("grep: сузь область или шаблон, поиск не завершён.");}
    for(const line of stdout.split("\n")){
     let ev:any;try{ev=JSON.parse(line);}catch{continue;}
     if(ev.type!=="match"&&ev.type!=="context")continue;
     const rel=path.relative(searchRoot,path.resolve(searchRoot,String(ev.data?.path?.text??"")));
     if(!rel||rel.startsWith("..")||protectedPath(rel)||live&&changedPaths.has(rel))continue;
     if(ev.type==="match"&&matches++>=limit)break;
     lines.push(rel+":"+ev.data.line_number+": "+String(ev.data.lines?.text??"").trimEnd().slice(0,500));
    }
   }
   const staged=changed.filter(e=>e.text!==null&&(relTarget===""||e.relative===relTarget||e.relative.startsWith(relTarget+path.sep)));
   if(staged.length){
    const temp=await fs.mkdtemp(path.join(os.tmpdir(),"tf-remote-grep-"));
    try{
     for(const entry of staged){
      const file=path.join(temp,entry.relative);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,entry.text!,{mode:0o600});
     }
     await search(temp,path.join(temp,relTarget),false);
    }finally{await fs.rm(temp,{recursive:true,force:true});}
   }
   if(!exact&&matches<limit)await search(root,target,true);
   return result(lines.join("\n")||"Совпадений нет.");
  }
 };
 return [read,grep];
}

const zeroCost={input:0,output:0,cacheRead:0,cacheWrite:0,total:0};
function modelOf(launchModel:Record<string,unknown>):Model<Api>{
 if(!["id","provider","api"].every(k=>typeof launchModel[k]==="string"&&String(launchModel[k]).length>0))
  throw Error("Нет модели, назначенной сервером.");
 // No provider URL or headers cross this boundary, and streamFn is always
 // the authenticated VM relay, never a provider client on the remote host.
 return {id:String(launchModel.id),name:String(launchModel.name??launchModel.id),provider:String(launchModel.provider),api:String(launchModel.api) as Api,
  baseUrl:"https://invalid.invalid",input:launchModel.imageInput===true?["text","image"]:["text"],reasoning:launchModel.reasoning===true,
  contextWindow:Math.max(8000,Math.min(1_000_000,Number(launchModel.contextWindow)||128000)),maxTokens:Math.max(256,Math.min(100000,Number(launchModel.maxTokens)||8192)),
  cost:zeroCost} as Model<Api>;
}
function failure(model:Model<Api>,error:unknown):AssistantMessage{
 return {role:"assistant",content:[],provider:model.provider,model:model.id,api:model.api,
  usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:zeroCost},
  stopReason:"error",errorMessage:error instanceof Error?error.message:String(error),timestamp:Date.now()};
}
type Stored={sessionId:string;chatId:string;machineId:string;generation:number;root:string;messages:AgentMessage[]};
async function privateDir(dir:string){
 await fs.mkdir(dir,{recursive:true,mode:0o700});
 const stat=await fs.lstat(dir);
 if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o077)!==0||stat.uid!==process.getuid?.())throw Error("Недоступен закрытый каталог сессий.");
}
async function load(file:string):Promise<Stored|null>{
 const stat=await fs.lstat(file).catch((e:NodeJS.ErrnoException)=>e.code==="ENOENT"?null:Promise.reject(e));
 if(!stat)return null;
 if(!stat.isFile()||stat.isSymbolicLink()||(stat.mode&0o077)!==0||stat.size>16*1024*1024)throw Error("Файл сессии недоступен.");
 return JSON.parse(await fs.readFile(file,"utf8")) as Stored;
}
async function save(file:string,value:Stored){
 const temp=file+"."+randomUUID()+".tmp";
 const content=JSON.stringify(value);
 if(Buffer.byteLength(content)>16*1024*1024)throw Error("Сессия превышает предел, требуется серверная компакция.");
 try{
  const handle=await fs.open(temp,"wx",0o600);
  try{await handle.writeFile(content);await handle.sync();}finally{await handle.close();}
  await fs.rename(temp,file);
  const directory=await fs.open(path.dirname(file),"r");
  try{await directory.sync();}finally{await directory.close();}
 }finally{await fs.rm(temp,{force:true});}
}

/** Real Pi Agent SDK session, owned by this host. Read-only until the full
 * protected mutation protocol is attached. No provider credentials or local
 * provider client; all model events arrive over the VM relay. */
export function createRemoteSdkRunner(sessionDir:string):ThreadRunner{
 // The same closure lives across HostClient reconnects. A canceled SDK run
 // must finish saving before a new attempt can open this thread's journal.
 const queues=new Map<string,Promise<void>>();
 async function run(ctx:Parameters<ThreadRunner>[0]){
  const l=ctx.launch,t=l.ticket;
  if(!l.readOnly&&!l.services?.some(service=>service.name==="taskflow_remote_scope_internal"&&service.internal))
   throw Error("Нет серверного проверяющего для защищённых изменений.");
  const files=l.readOnly?null:await createRemoteScopedFiles({root:l.workspaceRoot,confirmation:l.confirmOperations!==false,signal:ctx.signal,
   request:args=>ctx.requestTool("taskflow_remote_scope_internal",args)});
  await privateDir(sessionDir);
  const file=path.join(sessionDir,createHash("sha256").update(t.machineId+"|"+t.chatId).digest("hex")+".json");
  const existing=await load(file);
  if(existing&&(existing.machineId!==t.machineId||existing.chatId!==t.chatId||existing.root!==l.workspaceRoot||
     !Number.isSafeInteger(existing.generation)||existing.generation>t.generation))
   throw Error("Сессия принадлежит другому треду, машине, папке или более новому поколению.");
  if(l.sessionId&&(!existing||existing.sessionId!==l.sessionId))throw Error("Сохранённая удалённая сессия отсутствует; не начинаю заново.");
  if(!l.sessionId&&existing&&existing.generation===t.generation)throw Error("Сессия этого поколения уже существует; требуется её точный ID.");
  let stored:Stored;
  if(l.sessionId&&existing){
   // Ordinary Stop adopts the new delivery generation in TaskFlow but
   // intentionally keeps the same SDK session and its history.
   stored={...existing,generation:t.generation};
  }else{
   if(existing){
    // Explicit fresh generation: preserve the old journal physically but
    // do not feed a prior session to the new agent.
    const archive=path.join(sessionDir,"archive");await privateDir(archive);
    const old=path.join(archive,createHash("sha256").update(existing.sessionId).digest("hex")+".json");
    await save(old,existing);
   }
   stored={sessionId:randomUUID(),machineId:t.machineId,chatId:t.chatId,generation:t.generation,root:l.workspaceRoot,messages:[]};
  }
  await save(file,stored);
  ctx.signal.throwIfAborted();
  ctx.emit({type:"session_ready",sessionId:stored.sessionId});
  const compactService=l.services?.some(service=>service.name==="taskflow_remote_compaction_internal"&&service.internal);
  const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value));
  const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
  let deferred=false;
  async function compactHistory(messages:AgentMessage[],phase:"before"|"after"|"manual"){
   if(!compactService||!l.compaction){
    if(phase==="manual")throw Error("Сжатие удалённой сессии не подключено.");
    return messages;
   }
   const policy=l.compaction;
   let measured=0;
   const last=messages.findLast(m=>m.role==="assistant") as AssistantMessage|undefined;
   if(last?.usage)measured=last.usage.input+last.usage.cacheRead+last.usage.cacheWrite;
   const estimated=messages.reduce((n,m)=>n+estimateTokens(m),0)+Math.ceil(l.systemPrompt.length/4);
   const potential=Math.max(measured,estimated);
   const transportPressure=bytes(messages)+(phase==="before"?Buffer.byteLength(l.prompt):0)>600*1024;
   if(phase!=="manual"&&!transportPressure&&!deferred&&messages.length<=policy.messageLimit&&(!policy.tokenMode||potential<policy.highTokens))return messages;
   if(!messages.length){if(phase==="manual")throw Error("Сжимать нечего.");return messages;}
   const source=digest(messages);
   const result=await ctx.requestTool("taskflow_remote_compaction_internal",{phase,messages,transportPressure});
   ctx.signal.throwIfAborted();
   if(result.status==="deferred"){deferred=true;return messages;}
   if(result.status!=="verified"){
    if(phase==="manual")throw Error(typeof result.reason==="string"?result.reason:"Сжатие не применено; история сохранена.");
    if(transportPressure)throw Error("Длинный контекст не удалось сжать. Исходная история сохранена; повтори после сокращения контекста.");
    return messages;
   }
   if(result.source!==source||typeof result.id!=="string"||!Array.isArray(result.messages)||result.candidate!==digest(result.messages)||
     result.messages.length>=2048||bytes(result.messages)>=bytes(messages)||
     !result.messages.every(m=>m&&["user","assistant","toolResult"].includes(String(m.role))))throw Error("Сервер подтвердил другую проекцию сжатия.");
   const archive=path.join(sessionDir,"archive");await privateDir(archive);
   const old=path.join(archive,createHash("sha256").update(stored.sessionId+"|"+source).digest("hex")+".json");
   await save(old,{...stored,messages});
   ctx.signal.throwIfAborted();
   const projection=result.messages as AgentMessage[];
   await save(file,{...stored,messages:projection});
   stored={...stored,messages:projection};
   // The server does not publish a compaction as applied before this ack.
   await ctx.requestTool("taskflow_remote_compaction_internal",{phase:"ack",id:result.id,source,candidate:result.candidate});
   deferred=false;
   return projection;
  }
  stored.messages=await compactHistory(stored.messages,l.compactOnly?"manual":"before");
  if(l.compactOnly)return {sessionId:stored.sessionId,text:""};
  const model=modelOf(l.model);
  const serviceTools:AgentTool<any>[]=(l.services??[]).filter(s=>!s.internal).map(service=>({
   name:service.name,label:service.name,description:service.description,
   // The server provided the original schema, and validates the arguments
   // against that same definition before running any operation.
   parameters:service.parameters as any,
   async execute(_id,args,signal){
    signal?.throwIfAborted();
    const response=await ctx.requestTool(service.name,args);
    if(!Array.isArray(response.content)||!response.content.every((c:any)=>c&&
       (c.type==="text"&&typeof c.text==="string"||c.type==="image"&&typeof c.data==="string"&&typeof c.mimeType==="string")))
     throw Error("Серверный инструмент вернул неверный результат.");
    return response as any;
   }
  }));
  const changes:AgentTool<any>[]=[];
  if(files){
   changes.push(createWriteTool(l.workspaceRoot,{operations:{mkdir:async()=>{},writeFile:(p,content)=>files.write(p,content)}}),
     createEditTool(l.workspaceRoot,{operations:{access:p=>files.canWrite(p),readFile:p=>files.read(p),writeFile:(p,content)=>files.write(p,content)}}));
   changes.push({name:"taskflow_change_scope",label:"Согласование пакета",description:"Один пакет для защищённых файлов выбранной машины: propose с точными исходными диапазонами, затем штатные write/edit в изолированном пакете; apply проверит фактический diff и только после этого изменит оригиналы. По умолчанию существующие связанные текстовые файлы проверяет локальная модель, без повторного вопроса. Обычные документы — без вопроса. При выключенных подтверждениях propose не нужен. cancel отменяет пакет.",
    parameters:Type.Object({action:Type.Union([Type.Literal("propose"),Type.Literal("apply"),Type.Literal("cancel")]),
     goal:Type.Optional(Type.String()),related:Type.Optional(Type.Boolean()),reason:Type.Optional(Type.String()),
     files:Type.Optional(Type.Array(Type.Object({path:Type.String(),type:Type.Union([Type.Literal("modify"),Type.Literal("create"),Type.Literal("delete")]),
      ranges:Type.Optional(Type.Array(Type.Object({start:Type.Integer({minimum:1}),end:Type.Integer({minimum:1})})))}),{maxItems:50}))},{additionalProperties:false}),
    async execute(_id,args){
     if(args.action==="propose")return result(JSON.stringify(await files.propose(args.goal??"",args.files??[],args.related!==false)));
     if(args.action==="apply")return result(JSON.stringify(await files.apply(args.reason??"")));
     if(args.action==="cancel"){await files.cancel();return result("Пакет отменён.");}
     throw Error("Некорректное действие.");
    }
   });
  }
  // Standard SDK Bash: known diagnostics on the real host, arbitrary
  // commands on a lazy private copy only when mutation isolation is enabled.
  if(l.allowBash!==false)changes.push(createBashTool(l.workspaceRoot,{exposeSessionEnvironment:false,operations:{async exec(command,cwd,opts){
   if(cwd!==l.workspaceRoot)throw Error("Bash вне выбранной папки.");
   if(files)return files.runBash(command,opts);
   const diagnostic=await remoteDiagnostic(command,l.workspaceRoot,opts);
   if(!diagnostic)throw Error("В режиме только для чтения доступны диагностика, read и grep.");
   return diagnostic;
  }}}));
  let toolCalls=0;
  const localTools=[...readTools(l.workspaceRoot,files?.overlayRead,files?.overlays,l.services?.some(service=>service.name==="taskflow_remote_attachment_internal"&&service.internal)?args=>ctx.requestTool("taskflow_remote_attachment_internal",args):undefined),...changes];
  const localNames=new Set(localTools.map(tool=>tool.name));
  const tools=[...localTools,...serviceTools].map(tool=>({...tool,async execute(id:string,args:any,signal?:AbortSignal,onUpdate?:any){
   if(l.maxToolCalls!==undefined&&++toolCalls>l.maxToolCalls)throw Error("Исчерпан бюджет инструментов текущего хода. Дай итог и остановись.");
   const output=await tool.execute(id,args,signal,onUpdate);
   if(!localNames.has(tool.name))return output;
   // Read/grep already bound exact output. Native Bash/edit/write may
   // return more; preserve the complete bounded SDK result on the VM.
   if(output.content.some((c:any)=>c.type==="text"&&c.text.length>4000)&&l.services?.some(service=>service.name==="taskflow_remote_tool_result_internal"&&service.internal))
    return await ctx.requestTool("taskflow_remote_tool_result_internal",{name:tool.name,output}) as any;
   return {...output,content:output.content.map((c:any)=>c.type==="text"?{...c,text:utf8Cap(c.text)}:c)};
  }}));
  const agent=new Agent({sessionId:stored.sessionId,initialState:{model,systemPrompt:l.systemPrompt,tools,messages:stored.messages},
   toolExecution:"sequential",streamFn:(_model,context)=>{
    const stream=createAssistantMessageEventStream();
    const messages=context.messages.filter(m=>["user","assistant","toolResult"].includes(m.role)) as unknown as Record<string,unknown>[];
    let terminal:AssistantMessageEvent|undefined;
    void ctx.requestModel(messages,event=>{
     if(terminal)throw Error("Модель прислала событие после завершения.");
     const typed=event as unknown as AssistantMessageEvent;
     if(typed.type==="done"||typed.type==="error")terminal=typed;
     else stream.push(typed);
    }).then(()=>{
     // Do not settle the SDK before the authenticated relay confirms the
     // end of this exact request. No incomplete success or automatic retry.
     if(!terminal)throw Error("Модельный поток завершился без итогового события.");
     stream.push(terminal);stream.end();
    }).catch(error=>{
     stream.push({type:"error",reason:"error",error:failure(model,error)});
     stream.end();
    });
    return stream;
   }});
  let persistence=Promise.resolve();
  const checkpoint=()=>{
   const snapshot={...stored,messages:agent.state.messages.filter(m=>["user","assistant","toolResult"].includes(m.role))};
   persistence=persistence.then(()=>save(file,snapshot));
   return persistence;
  };
  const cancel=()=>agent.abort();
  ctx.signal.addEventListener("abort",cancel,{once:true});
  const unsubscribe=agent.subscribe(async event=>{
   if(ctx.signal.aborted)return;
   if(event.type==="message_update"){
    const e=event.assistantMessageEvent;
    if(e.type==="text_delta"||e.type==="thinking_delta")ctx.emit({type:e.type,delta:e.delta});
   }else if(event.type==="tool_execution_start")ctx.emit({type:event.type,toolName:event.toolName,toolCallId:event.toolCallId,args:event.args});
   else if(event.type==="tool_execution_end")ctx.emit({type:event.type,toolName:event.toolName,toolCallId:event.toolCallId,isError:event.isError,durationMs:event.durationMs??0,result:event.result});
   else if(event.type==="turn_end")await checkpoint();
  });
  try{
   ctx.signal.throwIfAborted();
   let prompt=l.prompt;
   for(;;){
    await agent.prompt(prompt);
    ctx.signal.throwIfAborted();
    const last=agent.state.messages.findLast(m=>m.role==="assistant") as AssistantMessage|undefined;
    if(agent.state.errorMessage||!last||last.stopReason!=="stop")throw Error(agent.state.errorMessage??"Модель не завершила ответ.");
    const text=last.content.filter(b=>b.type==="text").map(b=>b.text).join("");
    await checkpoint();
    if(l.services?.some(service=>service.name==="taskflow_remote_goal_internal"&&service.internal)){
     const decision=await ctx.requestTool("taskflow_remote_goal_internal",{text});
     if(typeof decision.nextPrompt==="string"&&decision.nextPrompt){prompt=decision.nextPrompt;continue;}
    }
    if(l.compaction?.tokenMode)await compactHistory(agent.state.messages.filter(m=>["user","assistant","toolResult"].includes(m.role)),"after");
    return {sessionId:stored.sessionId,text};
   }
  }finally{unsubscribe();ctx.signal.removeEventListener("abort",cancel);await persistence.catch(()=>{});}
 }
 return async ctx=>{
  const key=ctx.launch.ticket.machineId+"|"+ctx.launch.ticket.chatId;
  const prior=queues.get(key)??Promise.resolve();
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const chain=prior.then(()=>gate);
  queues.set(key,chain);
  let onAbort:(()=>void)|undefined;
  try{
   ctx.signal.throwIfAborted();
   await Promise.race([prior,new Promise<never>((_resolve,reject)=>{
    onAbort=()=>reject(ctx.signal.reason??Error("Ход отменён."));
    ctx.signal.addEventListener("abort",onAbort,{once:true});
    if(ctx.signal.aborted)onAbort();
   })]);
   ctx.signal.throwIfAborted();
   return await run(ctx);
  }finally{
   if(onAbort)ctx.signal.removeEventListener("abort",onAbort);
   release();
   void chain.then(()=>{if(queues.get(key)===chain)queues.delete(key);});
  }
 };
}
