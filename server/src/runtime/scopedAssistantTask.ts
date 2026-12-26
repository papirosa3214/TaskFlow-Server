// Toolset factory for a controlled task. This is the single extra control
// operation; ordinary work uses the five native SDK tools. A runtime must
// expose only this toolset during the controlled task, never an unrestricted
// alternate write/host/bash/gateway or executable extension.
import {Type} from "typebox";
import db from "../db.js";
import {operationConfirmation} from "./operationConfirmation.js";
import {ScopedGitStage,machineShellOptions,selectedScopeRevision} from "./scopedGitStage.js";
import {createBashTool} from "@earendil-works/pi-coding-agent";
import {randomUUID} from "node:crypto";
import {realpath} from "node:fs/promises";
import {posix} from "node:path";
import {homedir} from "node:os";
import {runOperation} from "../host/gateway.js";
import {resolveWorkspaceMachine,acquireProjectWorkspace,settleProjectWorkspace,type WorkspaceLease} from "./workspaceDispatcher.js";
import {ScopeVerifier,protectedScopePath,extensionSupported,type ScopeContext,type FileRule,type ExtensionJudge} from "./changeScopePolicy.js";
import {judgeChangeScope} from "./changeScopeArbiter.js";
import {approvedScopeFor,requestScopeApproval,revokeScope,assertScopeOwnerRequest,revokeOtherScopes} from "./changeScopeApprovalStore.js";
import {questionById,payloadOf,createQuestionRow,cancelQuestionRowIfOpen,type QuestionPayload} from "../lib/chatQuestions.js";
import {broadcastToUsers} from "../ws.js";
import {roomAudience} from "../lib/chatAudience.js";
import {waitForAnswer,deliverAnswer,liveInterruptEvent,liveResumeEvent} from "../lib/questionWait.js";
import {currentToolIntent} from "./toolIntent.js";
import {hostReadCommand,executeHostRead,safeHostReadPath} from "./scopedLiveRead.js";
import type {Tool} from "./universalTaskflow.js";

const response=(value:unknown)=>({content:[{type:"text",text:JSON.stringify(value)}]});
const name="taskflow_change_scope";
const rule=Type.Object({path:Type.String({minLength:1,maxLength:500}),type:Type.Union([Type.Literal("modify"),Type.Literal("create"),Type.Literal("delete")]),
 ranges:Type.Optional(Type.Array(Type.Object({start:Type.Integer({minimum:1}),end:Type.Integer({minimum:1})},{additionalProperties:false}),{maxItems:100}))},{additionalProperties:false});

export function isScopedRoleResult(ctx:Pick<ScopeContext,"chatId"|"roleId"|"requestId">):boolean {
 return !!db.prepare(`SELECT 1 FROM chat_messages m JOIN chat_message_queue q ON q.chat_id=m.chat_id AND q.message_id=m.id
  WHERE m.id=? AND m.chat_id=? AND m.from_user_id='taskflow_system' AND m.message_type='system'
   AND q.role_id=? AND (q.delivery_id LIKE 'subagent:%' OR q.delivery_id LIKE 'owner-command:%')`).get(ctx.requestId,ctx.chatId,ctx.roleId);
}
export async function createScopedAssistantTask(ctx:ScopeContext,judge:ExtensionJudge=judgeChangeScope,resume?:{stageDir:string;baselineHash:string;questionId:string},readOnlyContinuation=false){
 if(readOnlyContinuation){
  if(!isScopedRoleResult(ctx)||resume)throw Error("Не подтверждён серверный результат вызванной роли.");
 }else{
  assertScopeOwnerRequest(ctx);
  revokeOtherScopes(ctx);
 }
 let stage=!readOnlyContinuation&&!resume&&!operationConfirmation(ctx.chatId)
  ? await ScopedGitStage.direct(ctx,()=>operationConfirmation(ctx.chatId))
  : resume
  ? await ScopedGitStage.reopen(ctx,resume.stageDir,resume.baselineHash,()=>approvedScopeFor(ctx),()=>operationConfirmation(ctx.chatId))
  : await ScopedGitStage.prepare(ctx,()=>{if(readOnlyContinuation)throw Error("Это результат роли, не новое поручение владельца на изменение файлов.");return approvedScopeFor(ctx);},()=>readOnlyContinuation||operationConfirmation(ctx.chatId),readOnlyContinuation)
    .catch(async error=>{
     // Do not turn a large or non-copyable project into a prison. Native read
     // plus a separately approved real Bash script is still available.
     if(readOnlyContinuation||!(/Слишком много файлов|Проект превышает предел|Специальный файл|Необычный тип файла|Чувствительный путь|EACCES|EPERM/.test(String(error))))throw error;
     return ScopedGitStage.machineFallback(ctx,()=>operationConfirmation(ctx.chatId));
    });
 const verifier=new ScopeVerifier(judge);
 let scopeRequested=!!resume;
 const refusedExtensions=new Set<string>();
 let nativeTools=stage.tools();
 let closed=false;
 let terminal:"cancelled"|"applied"|"closed"="closed";
 let terminalCalls=0;
 let waitingId:string|undefined=resume?.questionId;
 let busy=false;
 const dispose=async()=>{
  if(closed)return;
  if(!readOnlyContinuation)revokeScope(ctx);
  await stage.dispose();
  closed=true;
 };
 // The same server-owned question is used for explicit proposals and protected changes discovered at apply.
 const askScope=async(goal:string,rules:FileRule[],related:boolean,signal?:AbortSignal)=>{
     const {proposal,question}=requestScopeApproval(ctx,goal,rules,stage.baseline,related,stage.dir);
     scopeRequested=true;
     if(!question)throw Error("Вопрос не найден.");
     if(question.status==="open"){
      waitingId=question.id;
      const wait=waitForAnswer(question.id,{signal});
      const latest=questionById(question.id);
      if(latest?.status==="answered"&&latest.answer_json)deliverAnswer(question.id,JSON.parse(latest.answer_json));
      broadcastToUsers(roomAudience(ctx.chatId),liveInterruptEvent({chatId:ctx.chatId,userId:ctx.roleId,questionId:question.id,messageId:question.message_id!,payload:payloadOf(question)}));
      const answer=await wait;
      broadcastToUsers(roomAudience(ctx.chatId),liveResumeEvent({chatId:ctx.chatId,userId:ctx.roleId,questionId:question.id,outcome:answer?"answered":"expired"}));
      if(!operationConfirmation(ctx.chatId)){waitingId=undefined;return {status:"confirmation_disabled"};}
      if(!answer)return {status:"open",question_id:question.id,scope:proposal.id};
      waitingId=undefined; // a resolved question no longer pins the temporary stage
     }
     try{approvedScopeFor(ctx);return {status:"approved",scope:proposal.id,question_id:question.id};}
     catch{return {status:"not_approved",scope:proposal.id,question_id:question.id};}
 };
 const control:Tool={
  name,
  description:"Единое согласование области изменения кода для текущего поручения. Если работа относится к другой реальной папке, укажи её канонический абсолютный root в propose: сервер покажет её владельцу и подготовит проверяемую копию именно этой области. Не спрашивай Bash на чтение и не обходи пакет поскриптовыми согласованиями. Обычные документы вне кода и серверной конфигурации не требуют согласования; сохрани их в копии и вызови apply. Для проекта или защищённых файлов сначала исследуй через read/grep/bash; propose — один список защищённых файлов и диапазонов исходных строк с целью, сервер задаёт владельцу один вопрос. После подтверждения пять штатных инструментов работают в изолированной копии. apply — по завершении проверок проверить полный фактический diff и применить разрешённый патч в выбранной папке; reason — доказательство необходимости дополнительных связанных правок, если такие возникли. Не проси отдельного согласия на каждую команду. cancel — отозвать пакет и закрыть копию. status — проверить сохранённое состояние согласия. Путь files[].path всегда относительный к /workspace, например REPORT.md, а не /home/... или /workspace/REPORT.md. После applied/cancelled пакет завершён; не вызывай его снова.",
  parameters:Type.Object({action:Type.Union([Type.Literal("propose"),Type.Literal("status"),Type.Literal("apply"),Type.Literal("cancel")]),
   root:Type.Optional(Type.String({minLength:1,maxLength:500,description:"Каноническая абсолютная папка связанных изменений; укажи один узкий корень, если он отличается от выбранной папки треда."})),
   goal:Type.Optional(Type.String({minLength:1,maxLength:2000})),files:Type.Optional(Type.Array(rule,{minItems:1,maxItems:50})),
   related:Type.Optional(Type.Boolean({description:"Разрешить необходимые дополнительные зависимые правки в этой же папке с проверкой локальной Qwen."})),
   reason:Type.Optional(Type.String({maxLength:2500}))},{additionalProperties:false}),
  async execute(_id,args,signal){
   if(closed){
    terminalCalls++;
    return response({status:terminal,terminal:true,hint:"Пакет завершён. Больше не вызывай taskflow_change_scope и инструменты этой копии; дай итог или продолжай с доступными инструментами документов/памяти.",repeated:terminalCalls>1});
   }
   if(busy||machineBusy||approvalBusy)throw Error("Дождись завершения текущего действия над пакетом.");
   signal?.throwIfAborted();busy=true;
   try{
    if(stage.directMode){
     if(operationConfirmation(ctx.chatId)&&args.action!=="cancel")throw Error("Владелец включил подтверждения. Следующие изменения требуют нового согласования.");
     if(args.action==="cancel"){terminal="cancelled";await dispose();return response({status:terminal,terminal:true});}
     if(args.action==="apply")return response({status:"applied",hint:"Инструменты уже выполнили изменения на реальной машине, копии для применения нет."});
     return response({status:"confirmation_disabled",hint:"Работай напрямую; согласование и apply не нужны."});
    }
    if(args.action==="propose"){
     if(typeof args.goal!=="string"||!Array.isArray(args.files))throw Error("Передай цель и весь список files с диапазонами.");
     let prior:{context:ScopeContext;stage:ScopedGitStage;tools:typeof nativeTools}|undefined;
     try{
     if(typeof args.root==="string"&&args.root!==ctx.root){
      if(scopeRequested||readOnlyContinuation)throw Error("Область уже зафиксирована согласованием. Для другой области нужно отдельное поручение.");
      if(!posix.isAbsolute(args.root)||posix.normalize(args.root)!==args.root||protectedScopePath(args.root)||["/","/home","/Users","/etc","/var","/usr","/opt","/srv","/root","/tmp",homedir()].includes(args.root))throw Error("Укажи каноническую конкретную папку, не корень системы или секретный путь.");
      if(!stage.machineOnly&&!stage.writeBlockReason){
       const inspected=await stage.inspect(verifier,"");
       if(inspected.result.changes.length)throw Error("В текущей копии есть правки. Сначала заверши их или отмени пакет; область не изменена.");
      }
      safeHostReadPath(args.root);
      const nextContext:ScopeContext={...ctx,workspaceRoot:ctx.workspaceRoot??ctx.root,root:args.root,baseRevision:await selectedScopeRevision(args.root)};
      const next=await ScopedGitStage.prepare(nextContext,()=>approvedScopeFor(nextContext),()=>operationConfirmation(ctx.chatId));
      if(next.writeBlockReason){await next.dispose();throw Error(next.writeBlockReason);}
      prior={context:ctx,stage,tools:nativeTools};ctx=nextContext;stage=next;nativeTools=stage.tools();
     }
     if(stage.writeBlockReason)return response({status:"workspace_read_only",hint:stage.writeBlockReason});
     if(!operationConfirmation(ctx.chatId))return response({status:"confirmation_disabled",hint:"Работай в текущей изолированной копии; Qwen и вопрос владельцу отключены."});
     // Normalize only exact, known workspace prefixes: never accept a guessed host path.
     const requested=(args.files as FileRule[]).map(rule=>{
      if(typeof rule.path!=="string")return rule;
      const prefix=["/workspace/",stage.cwd+"/",ctx.root+"/"].find(p=>rule.path.startsWith(p));
      return prefix?{...rule,path:rule.path.slice(prefix.length)}:rule;
     });
     const rules:FileRule[]=[];
     for(const rule of requested){if(rule.type==="delete"||!await stage.isFreeDocument(rule.path))rules.push(rule);}
     if(!rules.length){if(prior){await prior.stage.dispose();prior=undefined;}return response({status:"approval_not_needed",hint:"Обычные документы не требуют разрешения. Создай или измени их, затем apply."});}
     const decision=await askScope(args.goal,rules,args.related!==false,signal);
     if(decision.status==="approved"||decision.status==="open"||decision.status==="confirmation_disabled"){
      if(prior){await prior.stage.dispose();prior=undefined;}
     }
     return response(decision);
     }finally{
      // A declined or malformed proposal must not publish the model-selected
      // stage to subsequent tools. Preserve the old working area instead.
      if(prior){await stage.dispose();ctx=prior.context;stage=prior.stage;nativeTools=prior.tools;}
     }
    }
    if(args.action==="status"){
     if(stage.writeBlockReason)return response({status:"workspace_read_only",hint:stage.writeBlockReason});
     if(!operationConfirmation(ctx.chatId))return response({status:"confirmation_disabled"});
     try{return response({status:"approved",scope:approvedScopeFor(ctx).proposal.id});}
     catch{return response({status:"not_approved",question_id:waitingId,hint:waitingId?"Дождись решения владельца; не повторяй status в цикле.":"Если надо изменить файлы, вызови propose один раз; иначе завершай чтение."});}
    }
    if(args.action==="apply"){
     if(stage.writeBlockReason)return response({status:"workspace_read_only",hint:stage.writeBlockReason});
     const reason=typeof args.reason==="string"?args.reason:"";
     let result=await stage.apply(verifier,reason);
     let hasGrant=false;try{approvedScopeFor(ctx);hasGrant=true;}catch{/* no grant */}
     if(!result.allowed&&operationConfirmation(ctx.chatId)&&!hasGrant){
      const blocked=result.changes.filter(c=>c.decision==="owner");
      // A Bash edit in a plain directory may change a source/config file in the disposable copy.
      // Derive exact ranges from the server-generated diff, and ask once instead of a dead-end rejection.
      if(blocked.length&&blocked.every(c=>c.kind==="create"||c.kind==="delete"||c.kind==="modify")){
       const map=new Map<string,FileRule>();
       for(const c of blocked){
        if(c.kind==="modify"){
         const start=Math.max(1,c.oldStart),end=c.oldCount?Math.max(start,c.oldStart+c.oldCount-1):start;
         const rule=map.get(c.path)??{path:c.path,type:"modify",ranges:[]};rule.ranges!.push({start,end});map.set(c.path,rule);
        }else map.set(c.path,{path:c.path,type:c.kind as "create"|"delete"});
       }
       if(map.size<=50&&[...map.values()].every(r=>(r.ranges?.length??0)<=100)){
        const decision=await askScope("Применить подготовленные защищённые изменения к текущему поручению",[...map.values()],true,signal);
        if(decision.status!=="approved"&&decision.status!=="confirmation_disabled")return response(decision);
        result=await stage.apply(verifier,reason);
       }
      }
     }
     // Only uncertainty/new exact effects get a separate grouped question.
     // A confidently unrelated change must be removed, not silently allowed.
     if(!result.allowed&&hasGrant&&operationConfirmation(ctx.chatId)){
      const blocked=result.changes.filter(c=>c.decision!=="approved"&&c.decision!=="related");
      if(blocked.length&&blocked.length<=50&&blocked.every(c=>c.decision==="owner"&&extensionSupported(c))){
       const grant=approvedScopeFor(ctx);
       const key=grant.proposal.id+":"+blocked.map(c=>c.id).sort().join(":");
       if(grant.proposal.related&&!refusedExtensions.has(key)){
        const lines=blocked.map(c=>c.path+" — "+(c.kind==="delete"?"УДАЛИТЬ":c.kind==="create"?"создать":`строки ${Math.max(1,c.oldStart)}–${Math.max(1,c.oldStart+c.oldCount-1)}`));
        const allowed=await approveOperation("Область правок","Дополнительные изменения для цели: "+grant.proposal.goal+"\nПапка: "+ctx.root+"\n"+lines.join("\n"),"Разрешить дополнение","Только этот проверенный набор изменений; исходное согласование сохраняется.",signal,true);
        if(allowed&&operationConfirmation(ctx.chatId)){
         const current=approvedScopeFor(ctx);
         if(current.proposal.id!==grant.proposal.id)throw Error("Пакет изменился после согласования.");
         verifier.recordOwnerExtension(current,blocked);
         result=await stage.apply(verifier,reason);
        }else if(!operationConfirmation(ctx.chatId))result=await stage.apply(verifier,reason);
        else refusedExtensions.add(key);
       }
      }
     }
     const summary=result.changes.map(({patch,...change})=>change);
     if(result.allowed){terminal="applied";await dispose();return response({status:"applied",terminal:true,changes:summary,hint:"Изменения применены. Не повторяй apply."});}
     return response({status:"rejected",changes:summary,hint:"Защищённые изменения не применены. Если нет согласованного пакета, вызови propose один раз для файлов с decision=owner и точных исходных диапазонов; иначе убери несогласованные изменения."});
    }
    if(args.action==="cancel"){terminal="cancelled";await dispose();return response({status:"cancelled",terminal:true,hint:"Пакет закрыт, изменения не применены. Не повторяй status/cancel; дай итог."});}
    throw Error("Неизвестное действие.");
   }finally{busy=false;}
  },
 };
 // The existing Bash tool also has a real-machine target. An exact script is
 // presented through the same owner-only question UI; no agent-generated
 // answer, inferred approval or workspace grant can authorize it.

 let machineBusy=false,approvalBusy=false;
 const machineLeases=new Map<string,WorkspaceLease>();
 // Exact, read-only status commands on an attached host need neither a
 // branch nor a permission question. Arbitrary scripts use the owner gate.
 const readOnlyMachineCommand=(command:string)=>/^(?:pwd|whoami|hostname|uname -[a-zA-Z]+|git status(?: --short| --porcelain)?|git rev-parse(?: --short)? HEAD|git branch --show-current)$/.test(command.trim());
 // All owner-approved arbitrary operations use this one question transport.
 // Existing file-range approval remains the verified patch path, while exact
 // machine and external commands share the same owner decision and opt-out.
 const approveOperation=async(header:string,questionText:string,label:string,note:string,signal?:AbortSignal,internalScope=false)=>{
  assertScopeOwnerRequest(ctx);signal?.throwIfAborted();
  if(!operationConfirmation(ctx.chatId))return true;
  if(approvalBusy||(busy&&!internalScope))throw Error("Уже ожидается решение владельца; объединяй связанные действия в одно поручение.");
  approvalBusy=true;
  try{
   const intent=currentToolIntent();
   const payload:QuestionPayload={presentation:"composer",ownerOperation:true,questions:[{
    header,question:(intent?intent+"\n\n":"")+questionText,options:[{label,description:"Выполнить ровно указанное действие."},{label:"Отклонить",description:"Не выполнять."}],multiSelect:false}],note};
   const question=createQuestionRow({chatId:ctx.chatId,roleId:ctx.roleId,messageId:randomUUID(),payload});
   const wait=waitForAnswer(question.id,{signal});
   const latest=questionById(question.id);
   if(latest?.status==="answered"&&latest.answer_json)deliverAnswer(question.id,JSON.parse(latest.answer_json));
   broadcastToUsers(roomAudience(ctx.chatId),liveInterruptEvent({chatId:ctx.chatId,userId:ctx.roleId,questionId:question.id,messageId:question.message_id!,payload}));
   const answer=await wait;
   broadcastToUsers(roomAudience(ctx.chatId),liveResumeEvent({chatId:ctx.chatId,userId:ctx.roleId,questionId:question.id,outcome:answer?"answered":"expired"}));
   if(!answer)cancelQuestionRowIfOpen(question.id);
   assertScopeOwnerRequest(ctx);signal?.throwIfAborted();
   if(!operationConfirmation(ctx.chatId))return true;
   const row=questionById(question.id),selected=answer?.answers?.[0];
   return !!row&&row.status==="answered"&&row.chat_id===ctx.chatId&&row.role_id===ctx.roleId&&
    row.payload_json===JSON.stringify(payload)&&!!row.answer_json&&JSON.stringify(answer)===row.answer_json&&
    answer?.answers?.length===1&&selected?.questionIndex===0&&selected?.selected?.length===1&&selected.selected[0]===label&&!selected.custom&&!answer.note;
  }finally{approvalBusy=false;}
 };
 const authorizeExternalOperation=readOnlyContinuation?undefined:async(service:string,tool:string,args:Record<string,unknown>,signal?:AbortSignal)=>{
  return approveOperation("Команда MCP","Выполнить "+service+" / "+tool+"?\n"+JSON.stringify(args,null,2),
   "Разрешить команду","Точная команда подключённого MCP и её аргументы.",signal);
 };
 const machineTools=nativeTools.map(tool=>{
  const activeTool=()=>nativeTools.find(t=>t.name===tool.name)!;
  if(tool.name!=="bash"||readOnlyContinuation)return {...tool,async execute(id:string,args:any,signal?:AbortSignal,onUpdate?:any){if(busy)throw Error("Дождись завершения согласования области.");return activeTool().execute(id,args,signal,onUpdate);}};
  return {...tool,description:stage.directMode?
   "Bash на реальной Linux-ВМ с обычными правами пользователя. Подтверждения отключены владельцем. Работает сеть, cwd — выбранная реальная папка; команды выполняются сразу. Для Mac укажи machine=mac, сервер назначит каталог и ветку.":
   tool.description+" target=workspace (по умолчанию) — проверяемая рабочая копия для точных правок. target=machine — реальная Linux-ВМ, сеть и файловая система с правами пользователя. Распознанные сервером диагностические команды выполняются сразу. Для изменения кода выбери единый root в taskflow_change_scope; скрипт с непроверяемыми эффектами вне пакета выполняется после отдельного согласования." + " Для подключённого Mac передай machine=mac: сервер сам назначит рабочую ветку и каталог; не создавай worktree вручную.",
   parameters:Type.Object({...((tool.parameters as any).properties),target:Type.Optional(Type.Union([Type.Literal("workspace"),Type.Literal("machine")])),
    machine:Type.Optional(Type.String({description:"Имя или id подключённой машины, например mac. Без него Linux-ВМ."})),
    cwd:Type.Optional(Type.String({description:"Каноническая папка подключённой машины, если корней несколько."}))}),
   async execute(id:string,args:any,signal?:AbortSignal,onUpdate?:any){
    if(busy)throw Error("Дождись завершения согласования области.");
    if(args?.machine&&args.machine!=="server-110"&&args.machine!==".110"){
     if(readOnlyContinuation||machineBusy||busy||(closed&&terminal!=="applied"))throw Error("Дождись завершения текущего действия.");
     if(typeof args.command!=="string"||!args.command.trim())throw Error("Передай точный скрипт Bash.");
     machineBusy=true;
     try{
      assertScopeOwnerRequest(ctx);signal?.throwIfAborted();
      const selected=resolveWorkspaceMachine(args.machine,args.cwd);
      const command=args.command,timeout=args.timeout;
      let path=posix.join(selected.root,selected.relative),lease:WorkspaceLease|undefined;
      const readOnly=readOnlyMachineCommand(command);
      if(!readOnly){
       if(!selected.machine.host_version||selected.machine.host_version==="0.1.0")throw Error("Подключённый хост ещё не обновлён до серверного диспетчера рабочих папок. Обычная диагностика доступна.");
       lease=await acquireProjectWorkspace({machineId:selected.machine.id,repo:selected.root,holder:ctx.chatId},signal);
       machineLeases.set(lease.id,lease);
       if(!lease.path)throw Error("Диспетчер не назначил рабочую папку.");
       path=posix.join(lease.path,selected.relative);
       const allowed=await approveOperation("Команда Mac","Выполнить скрипт на "+selected.machine.name+" в "+path+"?\n"+command,
        "Разрешить команду","Рабочая ветка: "+lease.branch+(timeout===undefined?"":"\nТаймаут: "+timeout+" с."),signal);
       if(!allowed)return response({status:"not_approved",hint:"Команда не выполнена: владелец не подтвердил точный скрипт."});
      }
      assertScopeOwnerRequest(ctx);signal?.throwIfAborted();
      let output="",stderr="";
      const r=await runOperation(selected.machine.id,"bash",{command,cwd:path,shell:"/bin/bash",
       ...(timeout===undefined?{}:{timeoutMs:Math.ceil(timeout*1000)}),
       ...(!readOnly&&lease?{ownerExecution:true,workspaceLease:{id:lease.id,repo:lease.repo,branch:lease.branch,mode:lease.mode}}:{})
      },{signal,timeoutMs:timeout===undefined?600_000:Math.max(5000,Math.ceil(timeout*1000)+5000),onChunk:c=>{
       if(c.stream==="stdout")output+=c.data;else stderr+=c.data;
      }});
      if(!r.ok)throw Error(r.error);
      const data=r.data as {exitCode?:number|null}|undefined;
      return {content:[{type:"text",text:"Машина: "+selected.machine.name+"\nРабочая папка: "+path+(lease?"\nВетка: "+lease.branch:"")+"\n"+output+(stderr?"\n"+stderr:"")+(data?.exitCode!==undefined?"\nКод выхода: "+data.exitCode:"")}],isError:data?.exitCode!==undefined&&data.exitCode!==0};
     }finally{machineBusy=false;}
    }
    if(stage.directMode||(!stage.machineOnly&&args?.target!== "machine")){
     const {target:_,machine:_machine,cwd:_cwd,...native}=args;
     return activeTool().execute(id,native,signal,onUpdate);
    }
    if(machineBusy||busy||(closed&&terminal!=="applied"))throw Error("Дождись завершения текущего действия.");
    if(typeof args.command!=="string"||!args.command.trim())throw Error("Передай command — точный скрипт Bash.");
    machineBusy=true;
    const command=args.command,timeout=args.timeout,executionContext=ctx,executionRoot=ctx.root;
    try{
     assertScopeOwnerRequest(executionContext);
     signal?.throwIfAborted();
     if(await realpath(ctx.root)!==ctx.root)throw Error("Рабочая папка изменилась.");
     const diagnostic=hostReadCommand(command);
     if(diagnostic){
      const answer=await executeHostRead(diagnostic,signal,timeout,ctx.root);
      return {content:[{type:"text",text:answer.output+"\nКод выхода: "+answer.exitCode}],isError:answer.exitCode!==0};
     }
     const revision=await selectedScopeRevision(ctx.root);
     const approved=await approveOperation("Команда Linux","Выполнить скрипт на "+ctx.machineId+" в "+ctx.root+"?\n"+command,
      "Разрешить команду","Точный скрипт; ревизия: "+revision+(timeout===undefined?"":"\nТаймаут: "+timeout+" с."),signal);
     if(!approved)return response({status:"not_approved",hint:"Команда не выполнена: владелец не подтвердил точный скрипт."});
     if(ctx!==executionContext||await selectedScopeRevision(executionRoot)!==revision)throw Error("Рабочая папка или ревизия изменилась после согласования.");
     assertScopeOwnerRequest(ctx);signal?.throwIfAborted();
     if(await realpath(ctx.root)!==ctx.root)throw Error("Рабочая папка изменилась до исполнения.");
     return await createBashTool(executionRoot,machineShellOptions()).execute(id,{command,...(timeout===undefined?{}:{timeout})},signal,onUpdate);
    }finally{machineBusy=false;}
   }};
 });
 return {tools:readOnlyContinuation?stage.tools().filter(t=>["read","grep","bash"].includes(t.name)):[...machineTools,control],get cwd(){return stage.cwd;},dispose,get stage(){return stage;},readOnlyContinuation,authorizeExternalOperation,isClosed:()=>closed,
  finishTurn:async(cancelled:boolean)=>{
   try{if(!closed&&(cancelled||!waitingId))await dispose();}
   finally{for(const lease of machineLeases.values())await settleProjectWorkspace(lease.id).catch(error=>console.warn("[workspace] settlement pending",String(error)));}
  },
 };
}
