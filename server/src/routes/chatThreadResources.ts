import {remoteWorkspaceOf,remoteWorkspaceListing,isRemoteThreadOwner} from "../runtime/remoteThreadAccess.js";
import { activeSessionIdOf, sessionWorkspaceKey } from "../lib/chatSessionModel.js";
import type {FastifyInstance} from "fastify";
import {mkdir,readdir,realpath,stat} from "node:fs/promises";
import {createHash} from "node:crypto";
import path from "node:path";
import db from "../db.js";
import {authOrApiToken,authMiddleware} from "../auth.js";
import {listChatReviewAttempts} from "../runtime/chatReviewDiagnostics.js";
import {recentChatModelUsage} from "../runtime/chatModelRequests.js";
import {readChatContext} from "../runtime/chatContextUsage.js";
import {loadChatContextAssembly} from "../runtime/chatContextAssembly.js";
import {readChatWorkspaceDir} from "../lib/chatWorkspace.js";
import {ordinaryRoleThread} from "../lib/threadRoleAccess.js";
import {cleanThreadHistoryStart} from "../lib/cleanThreads.js";
import {sourcedChatBlocks} from "../lib/chatBlocks.js";
import {parseRoleContractV1} from "../lib/roleContractV1.js";
import {sessionFilesPath} from "../runtime/roleHome.js";

type Chat={id:string;workspace:string|null;created_by:string|null;room_kind?:string|null};
const chatOf=(id:string)=>db.prepare("SELECT id,workspace,created_by,room_kind FROM chats WHERE id=?").get(id) as Chat|undefined;
function canRead(user:string,chat:Chat):boolean {
 const role=db.prepare("SELECT role FROM users WHERE id=?").get(user) as {role:string}|undefined;
 return role?.role==="owner" || !!db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id=?").get(chat.id,user);
}
const visiblePeer=(chat:string,user:string)=>{const c=chatOf(chat);return c&&canRead(user,c)?chat:null;};
function colleagues(chat:string,user:string){
 const messages=db.prepare("SELECT id,from_user_id,steps FROM chat_messages WHERE chat_id=? AND json_valid(steps) ORDER BY rowid").all(chat) as {id:string;from_user_id:string;steps:string}[];
 const result=new Map<string,{roleID:string;title:string;direction:string;count:number;chatID:string|null;messageID:string}>();
 const seen=new Set<string>();
 function add(role:string,direction:string,target:string,message:string,event:string){
  const peer=db.prepare("SELECT name,role_key,type FROM users WHERE id=?").get(role) as {name:string;role_key:string|null;type:string}|undefined;
  if(!peer || (peer.type!=="ai" && !peer.role_key) || seen.has(direction+":"+role+":"+event))return;
  seen.add(direction+":"+role+":"+event);
  const key=role+":"+direction,old=result.get(key);
  if(old){old.count++;return;}
  result.set(key,{roleID:role,title:peer.name,direction,count:1,chatID:visiblePeer(target,user),messageID:message});
 }
 for(const row of messages){
  const value=JSON.parse(row.steps), c=value.coordination, origin=value.coordination_origin;
  if(c && typeof c.recipient_id==="string" && c.recipient_id!==row.from_user_id)
   add(c.recipient_id,"outgoing",String(c.child_chat_id??chat),row.id,String(c.question_id??row.id));
  if(origin && typeof origin.requester_id==="string" && origin.chat_id!==chat)
   add(origin.requester_id,"incoming",String(origin.chat_id),String(origin.message_id??row.id),row.id);
 }
 return [...result.values()];
}
type ArtifactRow={id:string;text:string};
const artifactRows=(chat:string)=>db.prepare("SELECT id,text FROM chat_messages WHERE chat_id=? AND text<>'' ORDER BY rowid DESC").all(chat) as ArtifactRow[];
function inlineHtmlArtifacts(chat:string,row:ArtifactRow,parsed=parseRoleContractV1(row.text)){
 if(!/```(?:html|artifact)\b/i.test(parsed.text))return [];
 return sourcedChatBlocks(parsed.text).flatMap((block,index)=>{
  // Real content, not synthesized command-panel / tf-command diagnostics.
  if(block.type!=="html" || !/^\s*```(?:html|artifact)\s*\n/i.test(block.source) || !block.html.trim())return [];
  const title=/<title[^>]*>([\s\S]*?)<\/title>/i.exec(block.html)?.[1]?.replace(/\s+/g," ").trim().slice(0,120) || "HTML-артефакт";
  const id="chat-html-"+createHash("sha256").update(chat+":"+row.id+":"+index).digest("hex");
  return [{id,kind:"html_artifact",title,path:id,url:"",content:block.html}];
 });
}
function artifacts(chat:string){
 const found=new Map<string,{id:string;kind:string;title:string;path:string;url:string}>();
 for(const row of artifactRows(chat)){
  const parsed=parseRoleContractV1(row.text);
  for(const {content:_,...item} of inlineHtmlArtifacts(chat,row,parsed))found.set(item.id,item);
  const envelope=parsed.structuredEnvelope;
  const materials=[...(envelope?.artifacts??[])];
  for(const block of envelope?.output??[]){
   if(block.type==="report"){const sections=block.sections as {materials?:typeof materials};if(Array.isArray(sections.materials))materials.push(...sections.materials);}
  }
  // Existing plain note links are the delivery format for saved research documents.
  // Task references alone are not attached documents. Technical tool logs stay in message steps.
  for(const ref of row.text.match(/note:\/\/[a-fA-F0-9-]{36}/g)??[])materials.push({kind:"document",title:"Документ",ref} as any);
  for(const material of materials){
   if(typeof material?.ref!=="string" || !/^(?:note:|task:|filepath:|https?:)/.test(material.ref) || found.has(material.ref))continue;
   if(material.kind==="tool_output")continue;
   const id="chat-material-"+createHash("sha256").update(chat+material.ref).digest("hex");
   found.set(material.ref,{id,kind:String(material.kind??"artifact"),title:String(material.title??"Документ"),path:material.ref,url:material.ref});
  }
 }
 return [...found.values()];
}
function roleContext(chat:string,requested:unknown){
 const roles=db.prepare("SELECT u.id FROM users u JOIN chat_members m ON m.member_id=u.id WHERE m.chat_id=? AND (u.role_key IS NOT NULL OR u.id='u-secretary') ORDER BY m.rowid").all(chat) as {id:string}[];
 const role=typeof requested==="string" && roles.some(r=>r.id===requested)?requested:roles.length===1?roles[0].id:null;
 if(requested!==undefined && !roles.some(r=>r.id===requested))throw new Error("role_not_in_chat");
 if(!role)return {status:roles.length?"select_role":"unavailable",tokens:null,contextWindow:null,measuredAt:null,compaction:{status:"unknown",highTokens:null,lowTokens:null,safeInputTokens:null,fits:false}};
 const snapshot=readChatContext(chat,role);
 return {...snapshot,compaction:snapshot.compaction??{status:"unknown",highTokens:null,lowTokens:null,safeInputTokens:null,fits:false}};
}
/** Роль чата для папки сессии: первая AI-роль среди участников. */
function chatRole(chatId:string):{id:string;role_key:string}|null {
 const row=db.prepare("SELECT u.id,u.role_key FROM chat_members m JOIN users u ON u.id=m.member_id WHERE m.chat_id=? AND u.role_key IS NOT NULL ORDER BY m.rowid LIMIT 1").get(chatId) as {id:string;role_key:string}|undefined;
 return row??null;
}

/** Папка файлов чата: выбранная папка проекта или папка сессии роли. */
function filesRoot(chat:Chat):{root:string;label:string}|null {
 try{const workspace=readChatWorkspaceDir(chat.id);if(workspace)return {root:workspace.cwd,label:workspace.name};}catch{}
 // Папка сессии — только для постоянных комнат (владелец 05.12.2026): у
 // разовой переписки своей папки нет, и ответ «нет рабочей папки» честен.
 if(chat.workspace)return null; // selected folder is unavailable, do not mislabel a different folder.
 const role=chatRole(chat.id);if(!role)return null;
 if(!chat.room_kind && !ordinaryRoleThread(chat.id,role.id))return null;
 const active=activeSessionIdOf(chat.id);
 const historyStart=cleanThreadHistoryStart(chat.id);
 const key=historyStart>0? "fresh-"+historyStart : active?sessionWorkspaceKey(chat.id,active):chat.id;
 return {root:sessionFilesPath(role.role_key,key,chat.id),label:"файлы чата"};
}

const inside=(root:string,target:string)=>{const rel=path.relative(root,target);return rel==="" || (!rel.startsWith(".."+path.sep) && rel!==".." && !path.isAbsolute(rel));};
const forbidden=(relative:string)=>relative.split(path.sep).some(p=>p.startsWith(".") || p==="node_modules");

export function registerChatThreadResourcesRoutes(app:FastifyInstance){
 app.get("/api/threads/:id/model-requests",{preHandler:authMiddleware},async(req:any,reply)=>{
  const user=db.prepare("SELECT 1 FROM users WHERE id=? AND role='owner' AND type='human'").get(req.userId);
  if(!user)return reply.code(403).send({error:"forbidden"});
  const chat=chatOf(req.params.id);
  if(!chat || !canRead(req.userId,chat))return reply.code(404).send({error:"not_found"});
  return {turns:recentChatModelUsage(chat.id)};
 });
 app.get("/api/threads/:id/review-attempts",{preHandler:authMiddleware},async(req:any,reply)=>{
  const user=db.prepare("SELECT 1 FROM users WHERE id=? AND role='owner' AND type='human'").get(req.userId);
  if(!user)return reply.code(403).send({error:"forbidden"});
  const chat=chatOf(req.params.id);
  if(!chat || !canRead(req.userId,chat))return reply.code(404).send({error:"not_found"});
  return {attempts:listChatReviewAttempts(chat.id)};
 });
 app.get("/api/threads/:id/thread-resources",{preHandler:authOrApiToken},async(req:any,reply)=>{
  const chat=chatOf(req.params.id);if(!chat)return reply.code(404).send({error:"Чат не найден"});
  if(!canRead(req.userId,chat))return reply.code(403).send({error:"Нет доступа к чату"});
  let context;try{context=roleContext(chat.id,req.query?.role_id);}catch{return reply.code(404).send({error:"Роль не участвует в этом чате"});}
  // Completed role calls remain in history even after automatic archival; ordinary archived forks remain hidden.
  const children=db.prepare("SELECT id,title,call_role_id,call_state FROM chats WHERE (parent_chat_id=? OR branch_of_chat_id=?) AND (archived_at IS NULL OR call_role_id IS NOT NULL) ORDER BY updated_at DESC").all(chat.id,chat.id) as any[];
  return {chat_id:chat.id,context,
   subagents:children.filter(c=>{const target=chatOf(c.id);return target&&canRead(req.userId,target);}).map(c=>({chatID:c.id,title:c.title,kind:c.call_role_id?"background":"branch",state:c.call_state})),
   colleagues:colleagues(chat.id,req.userId),
   attachments:db.prepare("SELECT a.id,a.file_name AS name,a.mime,a.size FROM attachments a JOIN chat_messages m ON m.id=a.chat_message_id WHERE m.chat_id=? ORDER BY a.created_at DESC").all(chat.id),
   artifacts:artifacts(chat.id)};
 });
 app.get("/api/threads/:id/artifacts/:artifactId/content",{preHandler:authOrApiToken},async(req:any,reply)=>{
  const chat=chatOf(req.params.id);if(!chat)return reply.code(404).send({error:"Чат не найден"});
  if(!canRead(req.userId,chat))return reply.code(403).send({error:"Нет доступа к чату"});
  const id=String(req.params.artifactId??"");
  if(!/^chat-html-[a-f0-9]{64}$/.test(id))return reply.code(404).send({error:"Артефакт не найден"});
  for(const row of artifactRows(chat.id)){
   const artifact=inlineHtmlArtifacts(chat.id,row).find(a=>a.id===id);
   if(artifact)return {content:artifact.content};
  }
  return reply.code(404).send({error:"Артефакт не найден"});
 });
 app.get("/api/threads/:id/files",{preHandler:authOrApiToken},async(req:any,reply)=>{
  const chat=chatOf(req.params.id);if(!chat)return reply.code(404).send({error:"Чат не найден"});
  if(!canRead(req.userId,chat))return reply.code(403).send({error:"Нет доступа"});
  try{
   const remote=remoteWorkspaceOf(chat.id);
   if(remote){
    if(!isRemoteThreadOwner(chat.id,req.userId))return reply.code(403).send({error:"Нет доступа"});
    const requested=typeof req.query?.path==="string"&&req.query.path?req.query.path:remote.workspaceRoot;
    try{return await remoteWorkspaceListing(remote.environmentId,requested,true,remote.workspaceRoot);}
    catch{return reply.code(409).send({error:"Рабочая папка Mac недоступна."});}
   }
   const files=filesRoot(chat);
   if(!files)return reply.code(409).send({error:"Рабочая папка чата ещё не создана или недоступна"});
   await mkdir(files.root,{recursive:true});
   const root=await realpath(files.root);
   const requested=typeof req.query?.path==="string"?req.query.path:"";
   if(requested.includes("\0") || requested.split(/[\\/]/).includes(".."))return reply.code(400).send({error:"Путь за пределами рабочей папки"});
   const target=path.resolve(root,requested);
   if(!inside(root,target) || forbidden(path.relative(root,target)))return reply.code(400).send({error:"Путь за пределами рабочей папки"});
   const actual=await realpath(target);
   if(!inside(root,actual) || forbidden(path.relative(root,actual)))return reply.code(400).send({error:"Путь за пределами рабочей папки"});
   if(!(await stat(actual)).isDirectory())return reply.code(400).send({error:"Это не папка"});
   const entries=[];
   for(const entry of await readdir(actual,{withFileTypes:true})){
    if(forbidden(entry.name))continue;
    const child=path.join(actual,entry.name);
    try{
     const resolved=await realpath(child);if(!inside(root,resolved) || forbidden(path.relative(root,resolved)))continue;
     const info=await stat(resolved);
     entries.push({name:entry.name,path:child,kind:info.isDirectory()?"directory":"file",size:info.size});
    }catch{/* Deleted or inaccessible entry. */}
   }
   entries.sort((a,b)=>a.kind.localeCompare(b.kind)||a.name.localeCompare(b.name));
   return {path:actual,root,parent:actual===root?null:path.dirname(actual),kind:"directory",entries};
  }catch{return reply.code(404).send({error:"Папка недоступна"});}
 });
}
