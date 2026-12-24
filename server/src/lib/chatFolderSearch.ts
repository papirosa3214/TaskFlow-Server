import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import db from "../db.js";
import { isMachineOnline, runOperation } from "../host/gateway.js";
import { listMachines } from "../host/machines.js";
import { projectsRoot } from "./chatWorkspace.js";
import { createQuestionRow, payloadOf, questionById, renderQuestionText, validateAnswerPayload, type AnswerPayload, type QuestionPayload, type QuestionRow } from "./chatQuestions.js";

const ORIGIN = "chat-folder-search-v1";
const CANCEL = "Отмена";
const HERE = "Искать здесь";
const MORE = "Ещё папки";
const BACK = "Назад";
const LIMIT = 18;
const exec = promisify(execFile);
const ignored = ["node_modules", "dist", "build", "build_device", "DerivedData", "vendor", "target", "Library", "Pods", "secrets", "credentials", "keys"];
type Folder = { machine: "vm" | "mac"; machineId?: string; root: string; rel: string };
type Intent = { pattern: string; explicit?: { machine: Folder["machine"]; rel: string } };
type Choice = { label: string; folder: Folder; action: "browse" | "search"; page?: number };
type Options = QuestionPayload & {
  serverOrigin: typeof ORIGIN;
  folderSearch: { triggerId: string; ownerId: string; pattern: string; current?: Folder; choices: Choice[] };
};
type Context = { chatId: string; roleId: string; ownerId: string; triggerId: string; pattern: string };
type Match = { path: string; line: number; text: string };
type SearchResult = { matches: Match[]; limited: boolean };

export function parseFolderSearch(text: string): Intent | null {
  const cmd = /^\/поиск[ \t]+([^\r\n]{1,160})$/iu.exec(text.trim());
  const ask = /^найди(?:[ \t]+мне)?[ \t]+в[ \t]+файлах[ \t]+[«"]([^»"\r\n]{1,160})[»"](?:[ \t]+в[ \t]+папке[ \t]+[«"](ВМ|Mac)(?:\/([^»"\r\n]+))?[»"])?[.!]?$/iu.exec(text.trim());
  const pattern = (cmd?.[1] ?? ask?.[1] ?? "").trim();
  if (!pattern || /[\x00-\x1f\x7f]/.test(pattern)) return null;
  if (!ask?.[2]) return {pattern};
  return {pattern, explicit: {machine: ask[2].toLowerCase() === "mac" ? "mac" : "vm", rel: ask[3] ?? ""}};
}

function visible(name: string) {
  return !!name && !/^[._]|[/\\\x00-\x1f\x7f]/.test(name) && !ignored.some(x=>x.toLowerCase() === name.toLowerCase());
}
export function searchFolderPath(root: string, relative: string): string | null {
  if (!relative) return root;
  if (relative.length > 240) return null;
  const parts = relative.split("/");
  return parts.length <= 8 && parts.every(visible) ? path.join(root, ...parts) : null;
}

function roots(): Folder[] {
  const vm: Folder = {machine:"vm",root:projectsRoot(),rel:""};
  const macs = listMachines().filter(m=>m.platform === "darwin" && !m.revoked_at && isMachineOnline(m.id));
  const remote: Folder[] = macs.flatMap(m=>m.allowed_roots.filter(root=>path.isAbsolute(root) && path.basename(root) !== "").map(root=>({machine:"mac",machineId:m.id,root:path.normalize(root),rel:""})));
  return [vm,...remote];
}
const sameRoot = (a: Folder,b: Folder) => a.machine === b.machine && a.machineId === b.machineId && a.root === b.root;
function roomActive(c: Context) {
  return Boolean(db.prepare(`SELECT 1 FROM chats c JOIN chat_messages m ON m.chat_id=c.id AND m.id=?
    JOIN users u ON u.id=m.from_user_id AND u.id=? AND u.role='owner'
    WHERE c.id=? AND (SELECT COUNT(*) FROM chat_members WHERE chat_id=c.id)=2 AND (c.room_kind IS NULL OR c.room_kind IN ('personal','dm'))
      AND c.closed_at IS NULL AND c.archived_at IS NULL
      AND c.created_by=u.id AND ?='u-secretary'
      AND EXISTS(SELECT 1 FROM chat_members WHERE chat_id=c.id AND member_id=u.id)
      AND EXISTS(SELECT 1 FROM chat_members WHERE chat_id=c.id AND member_id='u-secretary')`).get(c.triggerId,c.ownerId,c.chatId,c.roleId));
}
const labelOf = (f: Folder) => (f.machine === "mac" ? "Mac · " : "ВМ · ") + path.basename(f.root) + (f.rel ? "/" + f.rel : "");

async function folderTarget(f: Folder): Promise<string> {
  const target = searchFolderPath(f.root,f.rel);
  if (!target || !roots().some(r=>sameRoot(r,f))) throw Error("Папка недоступна или отключена.");
  if (f.machine === "vm" && await realpath(target) !== path.join(await realpath(f.root),f.rel))
    throw Error("Папка ведёт через ссылку. Выбери обычную папку.");
  return target;
}

async function children(f: Folder): Promise<string[]> {
  const target = await folderTarget(f);
  let entries: Array<{name:string; dir:boolean}>;
  if (f.machine === "vm") {
    entries = (await readdir(target,{withFileTypes:true})).map(e=>({name:e.name,dir:e.isDirectory()}));
  } else {
    const ls = await runOperation(f.machineId!,"ls",{path:target},{timeoutMs:4000});
    if (!ls.ok) throw Error("Mac не смог открыть эту папку.");
    const files = (ls.data as {entries?:Array<{name:string;type:string}>})?.entries;
    if (!Array.isArray(files)) throw Error("Mac не вернул список папок.");
    entries = files.map(e=>({name:e.name,dir:e.type === "dir"}));
  }
  return entries.filter(e=>e.dir && visible(e.name)).map(e=>e.name).sort((a,b)=>a.localeCompare(b,"ru"));
}

async function search(f: Folder, pattern: string): Promise<SearchResult> {
  const target = await folderTarget(f);
  if (f.machine === "vm" && !f.rel) throw Error("Сначала выбери один проект на ВМ.");
  if (f.machine === "mac") {
    const result = await runOperation(f.machineId!,"grep",{
      path:target, pattern:pattern.replace(/[.*+?^${}()|[\]\\]/g,"\\$&"),
      ignoreCase:true, glob:"**/*.swift", maxMatches:LIMIT,
      skipDirs:[...ignored,".git",".build",".cache",".next",".swiftpm","TestsFixtures"],
    },{timeoutMs:6500});
    if (!result.ok) throw Error("Mac не выполнил поиск.");
    const data = result.data as {matches?:Match[];truncated?:boolean;unreadable?:unknown[]};
    if (!Array.isArray(data?.matches)) throw Error("Mac не вернул результат поиска.");
    const matches = data.matches.flatMap(m=>{
      const relative=path.relative(target,m.path);
      return searchFolderPath(target,relative) ? [{...m,path:relative}] : [];
    }).slice(0,LIMIT);
    return {matches,limited:!!data.truncated || !!data.unreadable?.length || matches.length!==data.matches.length};
  }

  let stdout = "";
  try {
    ({stdout} = await exec("/usr/bin/rg",[
      "--json","--fixed-strings","--ignore-case","--max-filesize","1M","--max-count","4",
      "--glob","*.{ts,tsx,js,mjs,cjs,swift,py,go,rs,sh,css,html,md}",
      "--glob","!**/{dist,build,build_device,node_modules,vendor,target,secrets,credentials,keys}/**",
      "--",pattern,".",
    ],{cwd:target,env:{PATH:"/usr/bin:/bin",LANG:"C.UTF-8"},encoding:"utf8",timeout:6500,maxBuffer:160*1024}));
  } catch (e) {
    if ((e as {code?:unknown}).code === 1) return {matches:[],limited:false};
    throw Error("Не удалось закончить поиск. Попробуй сузить папку или запрос.");
  }
  const matches: Match[] = [];
  for (const raw of stdout.trim().split("\n").filter(Boolean)) {
    const event=JSON.parse(raw);
    if(event.type!=="match")continue;
    const relative=String(event.data?.path?.text ?? "").replace(/^\.\//,"");
    if (!relative || !searchFolderPath(target,relative)) continue;
    matches.push({path:relative,line:Number(event.data.line_number),text:String(event.data?.lines?.text ?? "").trim().slice(0,200)});
  }
  return {matches:matches.slice(0,LIMIT),limited:matches.length>LIMIT};
}

function saveMessage(c: Context, text: string, replyTo: string, question?: Options): string | null {
  return db.transaction(()=>{
    if (!roomActive(c)) return null;
    const id = randomUUID();
    db.prepare(`INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id, reply_to_message_id, rule_ref)
      VALUES (?, ?, ?, 'chat', ?, ?, ?)`).run(id,c.roleId,text,c.chatId,replyTo,ORIGIN);
    if(question)createQuestionRow({chatId:c.chatId,roleId:c.roleId,payload:question,messageId:id});
    db.prepare("UPDATE chats SET updated_at=datetime('now') WHERE id=?").run(c.chatId);
    return id;
  })();
}

function card(c: Context, replyTo: string, choices: Choice[], current?: Folder): string | null {
  const payload: Options = {
    serverOrigin:ORIGIN, folderSearch:{triggerId:c.triggerId,ownerId:c.ownerId,pattern:c.pattern,current,choices},
    questions:[{header:"Папка поиска",question:current ? "Где искать внутри «"+labelOf(current)+"»?" : "На какой машине искать?",
      options:choices.map(x=>({label:x.label,description:x.action==="search"?"Один поиск в этой папке":undefined}))}],
    note:current ? "Выбери папку или напиши относительный путь в своём варианте. «назад» возвращает на уровень выше." : "Рабочая папка чата не изменится. На Mac ищу по Swift, на ВМ по исходникам и Markdown.",
  };
  if (payload.questions[0].options.length < 4) payload.questions[0].options.push({label:CANCEL});
  return saveMessage(c,renderQuestionText(payload),replyTo,payload);
}

function machineCard(c: Context, replyTo: string) {
  const r = roots().slice(0,3);
  return card(c,replyTo,r.map((folder,i)=>({label:r.filter(x=>labelOf(x)===labelOf(folder)).length===1?labelOf(folder).slice(0,59):`Папка ${i+1} · ${labelOf(folder)}`.slice(0,59), folder,action:"browse"})));
}

async function folderCard(c: Context, replyTo: string, f: Folder, page=0) {
  const names = await children(f);
  const allowHere = f.machine==="mac" || !!f.rel;
  const size = allowHere ? 2 : 3;
  const offset = page*size;
  const choices: Choice[] = allowHere ? [{label:HERE,folder:f,action:"search"}] : [];
  const listed = names.slice(offset,offset+size);
  choices.push(...listed.map((name,i)=>({
    label:`${offset+i+1}. ${name}`.slice(0,59), folder:{...f,rel:f.rel?f.rel+"/"+name:name},action:"browse" as const,
  })));
  if(offset+size<names.length)choices.push({label:MORE,folder:f,action:"browse",page:page+1});
  else if(choices.length<4)choices.push({label:BACK,folder:f,action:"browse",page:-1});
  return card(c,replyTo,choices,f);
}

async function finish(c:Context, replyTo:string, f:Folder) {
  const result = await search(f,c.pattern);
  const lines=result.matches.map(m=>`${m.path}:${m.line}  ${m.text.slice(0,200).replace(/[\r\n]/g," ")}`);
  return saveMessage(c,[
    "Поиск: "+labelOf(f),
    lines.length?lines.map(x=>"    "+x).join("\n"):"Совпадений нет.",
    result.limited?"Показана часть результата. Для точного поиска сузь папку.":"",
  ].filter(Boolean).join("\n\n"),replyTo);
}

function dataOf(row: QuestionRow): Options["folderSearch"] | null {
  const payload = payloadOf(row) as Partial<Options>;
  return payload.serverOrigin === ORIGIN && payload.folderSearch ? payload.folderSearch : null;
}

export function folderSearchPlainAnswer(chatId: string, replyTo: string | null, text: string) {
  if (!replyTo || !text.trim() || text.length>240 || text.startsWith("/")) return null;
  const row=db.prepare("SELECT * FROM chat_questions WHERE chat_id=? AND message_id=? AND status='open'").get(chatId,replyTo) as QuestionRow|undefined;
  if (!row || !dataOf(row)) return null;
  const payload=payloadOf(row);
  return {questionId:row.id,payload,answer:validateAnswerPayload(payload,[{questionIndex:0,selected:[],custom:text}])};
}

export async function beginFolderSearch(c: Omit<Context,"pattern">, intent:Intent): Promise<string|null> {
  const ctx={...c,pattern:intent.pattern};
  if(!roomActive(ctx))return null;
  if(db.prepare("SELECT 1 FROM chat_messages WHERE chat_id=? AND from_user_id=? AND reply_to_message_id=? AND rule_ref=?").get(ctx.chatId,ctx.roleId,ctx.triggerId,ORIGIN))return null;
  const prior=db.prepare(`SELECT q.message_id FROM chat_questions q
    WHERE q.chat_id=? AND q.role_id=? AND json_extract(q.payload_json,'$.serverOrigin')=?
    AND json_extract(q.payload_json,'$.folderSearch.triggerId')=? LIMIT 1`).get(ctx.chatId,ctx.roleId,ORIGIN,ctx.triggerId);
  if(prior)return null; // Delivery retry must not broadcast another question.
  if(!intent.explicit)return machineCard(ctx,ctx.triggerId);
  const explicit=intent.explicit;
  const options=roots().filter(f=>f.machine===explicit.machine);
  if(options.length!==1)return machineCard(ctx,ctx.triggerId);
  const folder={...options[0]!,rel:explicit.rel};
  try {return await finish(ctx,ctx.triggerId,folder);}
  catch(e){return saveMessage(ctx,e instanceof Error?e.message:"Не удалось выполнить поиск.",ctx.triggerId);}
}

export async function answerFolderSearch(row: QuestionRow, ownerId: string, answer:AnswerPayload, replyTo:string): Promise<{handled:boolean; messageId?:string|null}> {
  const d=dataOf(row);
  if(!d)return {handled:false};
  const ctx={chatId:row.chat_id,roleId:row.role_id,ownerId,triggerId:d.triggerId,pattern:d.pattern};
  if(questionById(row.id)?.status!=="answered" || d.ownerId!==ownerId || !roomActive(ctx))return {handled:true};
  const entry=answer.answers[0];
  const selection=entry?.selected?.[0];
  if(selection===CANCEL || entry?.custom?.trim().toLowerCase()===CANCEL.toLowerCase())return {handled:true};
  const choice=d.choices.find(x=>x.label===selection);
  try {
    if (choice?.action==="search")
      return {handled:true,messageId:await finish(ctx,replyTo,choice.folder)};
    if (choice?.page===-1 || entry?.custom?.trim().toLowerCase()==="назад") {
      const current=d.current;
      if(!current?.rel)return {handled:true,messageId:machineCard(ctx,replyTo)};
      const parent=current.rel.split("/").slice(0,-1).join("/");
      return {handled:true,messageId:await folderCard(ctx,replyTo,{...current,rel:parent})};
    }
    if (choice)return {handled:true,messageId:await folderCard(ctx,replyTo,choice.folder,choice.page)};
    if(d.current && entry?.custom) {
      // Manual selection is relative to the selected machine root. Never interpret absolute paths.
      return {handled:true,messageId:await finish(ctx,replyTo,{...d.current,rel:entry.custom.trim()})};
    }
    return {handled:true,messageId:machineCard(ctx,replyTo)};
  } catch(e) {
    return {handled:true,messageId:saveMessage(ctx,e instanceof Error?e.message:"Поиск недоступен. Повтори команду.",replyTo)};
  }
}
