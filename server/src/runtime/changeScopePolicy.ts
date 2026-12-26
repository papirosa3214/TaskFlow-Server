// Server-owned, single-task change approval. Only complete trusted snapshots
// or actual server-generated diffs enter this policy. Never trust a model's
// description of the diff, and never apply changes in the live tree first.
import {createHash} from "node:crypto";
import {execFile} from "node:child_process";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,posix} from "node:path";
import {promisify} from "node:util";
import type {QuestionPayload} from "../lib/chatQuestions.js";

export type ScopeContext={chatId:string;roleId:string;requestId:string;machineId:string;root:string;baseRevision:string;workspaceRoot?:string};
export type Range={start:number;end:number};
export type FileRule={path:string;type:"modify"|"create"|"delete";ranges?:Range[]};
export type SnapshotEntry={text:string;mode:number}|{text:null;digest:string;bytes:number;mode:number};
export type TreeSnapshot=ReadonlyMap<string,SnapshotEntry>;
type BoundRule=FileRule&{baseline:string|null};
export type ScopeProposal={id:string;context:ScopeContext;goal:string;rules:BoundRule[];baseline:string;related:boolean;createdAt:number};
type ApprovalRow={id:string;chat_id:string;role_id:string;status:string;payload_json:string;answer_json:string|null;answered_at:string|null};
export type ApprovedScope={proposal:ScopeProposal;questionId:string;approvedAt:number};
export type Candidate={id:string;path:string;kind:"modify"|"create"|"delete"|"mode"|"binary";oldStart:number;oldCount:number;newCount:number;patch:string;baseline:string|null};
type Decision="approved"|"related"|"unrelated"|"owner";
export type ExtensionEvidence={goal:string;rules:BoundRule[];reason:string;candidates:Candidate[]};
export type ExtensionJudgment={id:string;verdict:"related"|"unrelated"|"unclear";reason:string;confidence:number};
export type ExtensionJudge=(evidence:ExtensionEvidence)=>Promise<ExtensionJudgment[]|null>;
const sha=(v:string)=>createHash("sha256").update(v).digest("hex");
export const SCOPE_MAX_FILES=10000, SCOPE_TEXT_BYTES=2*1024*1024, SCOPE_TOTAL_BYTES=128*1024*1024;
const LIMIT_FILES=SCOPE_MAX_FILES,LIMIT_BYTES=SCOPE_TEXT_BYTES,LIMIT_TOTAL=SCOPE_TOTAL_BYTES;
const MAX_EXTRA_HUNKS=12, MAX_EXTRA_LINES=200;
const APPROVE="Разрешить пакет";
const exec=promisify(execFile);

function fail(message:string):never {throw new Error(message);}
export function validScopePath(value:string):string {
 if(typeof value!=="string"||!value||value.length>500||value.startsWith("/")||
    /[\\\x00-\x1f\x7f]/.test(value)||value.split("/").some(part=>!part||part==="."||part===".."||part===".git")||
    posix.normalize(value)!==value) fail("Недопустимый путь области работ: "+String(value).slice(0,100)+'. В files[].path укажи путь относительно /workspace, без начального / и без ..: {"path":"REPORT.md","type":"create"} или {"path":"src/file.ts","type":"modify","ranges":[{"start":10,"end":15}]}.');
 return value;
}
// Raw credentials and key files do not enter the normal code-change package.
// One sensitive path boundary for both real inspection and staging. Do not copy
// credentials or database/session files into an agent-readable working snapshot.
export function protectedScopePath(path:string){
 const blockedRoots=["/proc","/sys","/dev","/run","/var/lib","/etc/ssl/private"];
 const sensitiveName=/^(?:\.git|\.aws|\.azure|\.kube|\.docker|\.netrc|\.npmrc|\.pypirc|\.password-store|gcloud|keychains?|secrets?|tokens?|credentials?|auth)(?:$|\.(?:json|ya?ml|toml|ini|txt|db|sqlite3?|conf|cfg)(?:\.|$))|^id_(?:rsa|dsa|ecdsa|ed25519)(?!\.pub$)|\.(?:session|sqlite3?|db)(?:$|[-.])/i;
 return path==="/"||/(?:^|\/)\.config\/gh\/hosts\.ya?ml(?:$|[.-])/.test(path)||blockedRoots.some(root=>path===root||path.startsWith(root+"/"))||
  /^\/etc\/(?:shadow|gshadow|security\/opasswd)(?:$|[-.])/.test(path)||
  path.split("/").some(part=>/^\.env(?:\.|$)|^\.ssh$|^\.gnupg$|^credentials(?:\.|$)|\.(?:pem|p12|pfx|key|age)$/i.test(part)||sensitiveName.test(part));
}
function validEntry(e:SnapshotEntry) {
 return Number.isSafeInteger(e.mode)&&(typeof e.text==="string"
  ? !e.text.includes("\0")&&Buffer.byteLength(e.text)<=LIMIT_BYTES
  : e.text===null&&/^[a-f0-9]{64}$/.test(e.digest)&&Number.isSafeInteger(e.bytes)&&e.bytes>=0);
}
export function scopeEntryHash(e:SnapshotEntry|undefined):string|null {
 if(!e)return null;
 if(!validEntry(e))fail("Неполный снимок файла.");
 return sha(JSON.stringify([e.mode,e.text===null?e.digest:sha(e.text)]));
}
export function scopeSnapshotHash(tree:TreeSnapshot):string {
 if(tree.size>LIMIT_FILES)fail("Снимок слишком большой; невозможно проверить весь diff.");
 let bytes=0;
 const rows=[...tree].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([p,e])=>{
   validScopePath(p);
   if(!validEntry(e))fail("Неполный или неподдерживаемый снимок: "+p);
   bytes+=e.text===null?e.bytes:Buffer.byteLength(e.text);if(bytes>LIMIT_TOTAL)fail("Снимок превышает безопасный предел.");
   return [p,scopeEntryHash(e)];
 });
 return sha(JSON.stringify(rows));
}
function identity(ctx:ScopeContext) {
 if(Object.values(ctx).some(v=>typeof v!=="string"||!v.trim())||!posix.isAbsolute(ctx.root)||posix.normalize(ctx.root)!==ctx.root|| (ctx.workspaceRoot!==undefined&&(!posix.isAbsolute(ctx.workspaceRoot)||posix.normalize(ctx.workspaceRoot)!==ctx.workspaceRoot)))
  fail("Нужна точная машина, канонический корень, запрос и базовая ревизия.");
 return JSON.stringify([ctx.chatId,ctx.roleId,ctx.requestId,ctx.machineId,ctx.root,ctx.baseRevision,ctx.workspaceRoot??ctx.root]);
}
const lineCount=(text:string)=>text===""?0:text.split("\n").length-(text.endsWith("\n")?1:0);
function mergeRanges(ranges:Range[],max:number):Range[]{
 if(!ranges.length||ranges.length>100)fail("Укажи диапазоны строк.");
 const out:Range[]=[];
 for(const r of [...ranges].sort((a,b)=>a.start-b.start||a.end-b.end)){
  if(!Number.isSafeInteger(r.start)||!Number.isSafeInteger(r.end)||r.start<1||r.end<r.start||r.end>Math.max(1,max))
   fail("Диапазон вне исходного файла.");
  const last=out.at(-1);
  if(last&&r.start<=last.end+1)last.end=Math.max(last.end,r.end);
  else out.push({...r});
 }
 return out;
}
export function createScopeProposal(context:ScopeContext,goal:string,rules:FileRule[],base:TreeSnapshot,related=false,now=Date.now()):ScopeProposal {
 identity(context);
 if(!goal.trim()||goal.length>2000||rules.length<1||rules.length>50)fail("Укажи цель и 1–50 файлов одного пакета.");
 const baseline=scopeSnapshotHash(base);
 const paths=new Set<string>();
 const bound=rules.map(rule=>{
  const path=validScopePath(rule.path);
  if(protectedScopePath(path))fail("Чувствительные файлы требуют отдельного доступа: "+path);
  if(paths.has(path))fail("Объедини диапазоны одного файла в одну запись: "+path);
  paths.add(path);
  const old=base.get(path);
  if(rule.type==="create"){
   if(old||rule.ranges?.length)fail("Создание согласуется отдельно: "+path);
   return {path,type:rule.type,baseline:null};
  }
  if(!old)fail("Исходный файл не найден: "+path);
  if(rule.type==="delete"){
   if(rule.ranges?.length)fail("Удаление согласуется отдельно: "+path);
   return {path,type:rule.type,baseline:scopeEntryHash(old)};
  }
  if(rule.type!=="modify")fail("Неизвестный вид изменения.");
  if(old.text===null)fail("Двоичный файл нельзя согласовать диапазоном строк: "+path);
  return {path,type:rule.type,ranges:mergeRanges(rule.ranges??[],lineCount(old.text)),baseline:scopeEntryHash(old)};
 });
 const data={context:{...context},goal:goal.trim(),rules:bound,baseline,related,createdAt:now};
 return {id:sha(JSON.stringify(data)),...data};
}
function verifyProposal(p:ScopeProposal) {
 const {id,...rest}=p;
 if(id!==sha(JSON.stringify(rest)))fail("Пакет согласования изменён после создания.");
}
export function scopeQuestion(proposal:ScopeProposal):QuestionPayload {
 verifyProposal(proposal);
 const lines=proposal.rules.map(r=>r.path+" — "+(r.type==="modify"?
  r.ranges!.map(x=>x.start+"–"+x.end).join(", "):r.type==="create"?"создать":"удалить"));
 return {presentation:"composer",questions:[{header:"Область правок",
  question:"Разрешить все перечисленные изменения для этого поручения?",
  options:[{label:APPROVE,description:"Разрешить весь пакет сразу; отдельные команды не требуют повторного подтверждения в согласованной области."},
   {label:"Отклонить",description:"Не разрешать правки."}],multiSelect:false}],
  note:[proposal.goal,proposal.context.machineId+" · "+proposal.context.root,
   ...lines,proposal.related?"Допустимы только необходимые зависимые текстовые правки в этом же проекте после локальной проверки; новые файлы, удаления и системные/чувствительные настройки — отдельно.":"Только перечисленные диапазоны и действия.",
   "Пакет: "+proposal.id].join("\n")};
}
/** The row must originate from the owner-only answer endpoint, not tool input.
 * The server binds questionId to the immutable proposal when creating it. */
export function approveScope(proposal:ScopeProposal,questionId:string,row:ApprovalRow,now=Date.now()):ApprovedScope{
 verifyProposal(proposal);
 if(row.id!==questionId||row.chat_id!==proposal.context.chatId||row.role_id!==proposal.context.roleId||
   row.status!=="answered"||!row.answer_json||!row.answered_at||now<proposal.createdAt)
  fail("Нет подтверждения владельца для этого пакета.");
 let payload:unknown,answer:any;
 try {payload=JSON.parse(row.payload_json);answer=JSON.parse(row.answer_json);} catch {fail("Некорректная запись согласования.");}
 if(JSON.stringify(payload)!==JSON.stringify(scopeQuestion(proposal))||
   !Array.isArray(answer?.answers)||answer.answers.length!==1||answer.answers[0].questionIndex!==0||
   answer.answers[0].custom||answer.note||!Array.isArray(answer.answers[0].selected)||
   answer.answers[0].selected.length!==1||answer.answers[0].selected[0]!==APPROVE)
  fail("Владелец не подтвердил точный пакет.");
 const at=Date.parse(row.answered_at.replace(" ","T")+(row.answered_at.endsWith("Z")?"":"Z"));
 if(!Number.isFinite(at)||at<Math.floor(proposal.createdAt/1000)*1000||at>now)fail("Ответ не относится к текущему пакету.");
 return {proposal,questionId,approvedAt:Math.max(at,proposal.createdAt)};
}

async function textualDiff(path:string,before:{text:string;mode:number},after:{text:string;mode:number}):Promise<Candidate[]>{
 if(before.text===after.text)return [];
 const from=scopeEntryHash(before);
 const dir=await mkdtemp(join(tmpdir(),"tf-scope-diff-"));
 try {
  await writeFile(join(dir,"old"),before.text,{mode:0o600});
  await writeFile(join(dir,"new"),after.text,{mode:0o600});
  let text:string;
  try {
   const r=await exec("/usr/bin/git",["diff","--no-index","--no-color","--no-ext-diff","--no-textconv","--text","--unified=0","--diff-algorithm=myers","--","old","new"],{
    cwd:dir,env:{PATH:"/usr/bin:/bin",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",LC_ALL:"C"},encoding:"utf8",timeout:5000,maxBuffer:5*1024*1024});
   text=r.stdout;
  }catch(error:any){
   if(error?.code!==1||typeof error.stdout!=="string")fail("Не удалось получить полный diff: "+path);
   text=error.stdout;
  }
  const out:Candidate[]=[];
  let current:{oldStart:number;oldCount:number;newCount:number;lines:string[]}|undefined;
  const flush=()=>{
   if(!current)return;
   const patch=current.lines.join("\n");
   const {oldStart,oldCount,newCount}=current;
   // The new line number changes after unrelated earlier edits. The approved
   // original anchor and the actual hunk content are the immutable identity.
   out.push({id:sha(JSON.stringify([path,from,oldStart,oldCount,newCount,patch])),path,kind:"modify",oldStart,oldCount,newCount,patch,baseline:from});
  };
  for(const line of text.split("\n")){
   const m=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/.exec(line);
   if(m){flush();current={oldStart:Number(m[1]),oldCount:Number(m[2]??1),newCount:Number(m[4]??1),lines:[]};}
   else if(current&&(line.startsWith("+")||line.startsWith("-")||line.startsWith("\\")))current.lines.push(line);
  }
  flush();
  if(!out.length)fail("Git не вернул диапазоны изменённого файла: "+path);
  for(const h of out){
   const lines=h.patch.split("\n");
   if(lines.filter(l=>l.startsWith("-")).length!==h.oldCount||lines.filter(l=>l.startsWith("+")).length!==h.newCount)
    fail("Неполный diff: "+path);
  }
  return out;
 } finally {await rm(dir,{recursive:true,force:true});}
}
function candidateKind(path:string,kind:"create"|"delete"|"mode"|"binary",before:TreeSnapshot,staged:TreeSnapshot):Candidate {
 const a=before.get(path),b=staged.get(path);
 return {id:sha(JSON.stringify([path,kind,scopeEntryHash(a),scopeEntryHash(b)])),path,kind,oldStart:0,oldCount:a?.text!=null?lineCount(a.text):0,newCount:b?.text!=null?lineCount(b.text):0,patch:"",baseline:scopeEntryHash(a)};
}
async function actualChanges(base:TreeSnapshot,staged:TreeSnapshot,live:TreeSnapshot):Promise<Candidate[]> {
  scopeSnapshotHash(base);scopeSnapshotHash(staged);scopeSnapshotHash(live);
  const changes:Candidate[]=[];
  for(const path of new Set([...base.keys(),...staged.keys()])){
   const a=base.get(path),b=staged.get(path);
   if(scopeEntryHash(a)===scopeEntryHash(b))continue;
   if(scopeEntryHash(a)!==scopeEntryHash(live.get(path)))fail("Исходный файл изменил другой исполнитель: "+path);
   if(!a){changes.push(candidateKind(path,b!.mode>0o7777?"mode":"create",base,staged));continue;}
   if(!b){changes.push(candidateKind(path,a.mode>0o7777?"mode":"delete",base,staged));continue;}
   if(a.mode!==b.mode){changes.push(candidateKind(path,"mode",base,staged));continue;}
   if(a.text===null||b.text===null){changes.push(candidateKind(path,"binary",base,staged));continue;}
   changes.push(...await textualDiff(path,{text:a.text,mode:a.mode},{text:b.text,mode:b.mode}));
  }
  return changes;
}
/** No grant is needed for ordinary documents outside the protected code/server tree.
 * The caller determines freePaths from actual live filesystem ancestry; all other paths fail closed. */
export async function verifySelectiveWithoutGrant(base:TreeSnapshot,staged:TreeSnapshot,live:TreeSnapshot,freePaths:ReadonlySet<string>){
 const changes=await actualChanges(base,staged,live);
 const out=changes.map(c=>({...c,decision:(!protectedScopePath(c.path)&&c.kind!=="mode"&&c.kind!=="delete"&&freePaths.has(c.path)?"approved":"owner") as Decision,
   reason:freePaths.has(c.path)&&c.kind!=="mode"&&c.kind!=="delete"?"Обычный документ вне кодовой базы.":"Защищённое изменение требует согласованного пакета."}));
 return {allowed:out.every(c=>c.decision==="approved"),changes:out};
}
export async function verifyWithoutConfirmation(base:TreeSnapshot,staged:TreeSnapshot,live:TreeSnapshot){
 const changes=await actualChanges(base,staged,live);
 const out=changes.map(c=>({...c,decision:(protectedScopePath(c.path)||c.kind==="mode"||c.kind==="binary"?"owner":"approved") as Decision,
   reason:"Режим без подтверждений: проверяются только технические границы изоляции."}));
 return {allowed:out.every(c=>c.decision==="approved"),changes:out};
}
function covers(rule:BoundRule|undefined,c:Candidate) {
 if(!rule||rule.type!==c.kind||rule.baseline!==c.baseline)return false;
 if(c.kind==="create"||c.kind==="delete")return true;
 if(c.kind!=="modify")return false;
 const start=c.oldCount?c.oldStart:Math.max(1,c.oldStart);
 const end=c.oldCount?c.oldStart+c.oldCount-1:start;
 return rule.ranges?.some(r=>r.start<=start&&r.end>=end)??false;
}
/** Qwen can classify only ordinary existing textual code/test changes
 * explicitly permitted as related by the original owner grant. */
function eligible(c:Candidate){
 return c.kind==="modify" && /\.(?:[cm]?[jt]sx?|swift|m|mm|h|hpp|c|cpp|py|rs|go|java|kt|cs|css|scss|html|vue|svelte|rb|php|sql|md)$/i.test(c.path)
  && !c.path.split("/").some(p=>p.startsWith(".")||/secret|credential|password|token|keychain|auth|permission|security|migration|systemd|deploy|config|settings|workflow|lockfile/i.test(p));
}
export function extensionSupported(c:Candidate){
 return !protectedScopePath(c.path)&&["modify","create","delete"].includes(c.kind)&&/^[a-f0-9]{64}$/.test(c.id);
}
export class ScopeVerifier {
 private decisions=new Map<string,ExtensionJudgment>();
 private ownerExtensions=new Set<string>();
 /** Called only by the server after an exact owner answer, never by a tool or
  * the local judge. The candidate ID covers original digest, operation and
  * actual patch; changing a single line invalidates this additional approval. */
 recordOwnerExtension(grant:ApprovedScope,candidates:readonly Candidate[]){
  verifyProposal(grant.proposal);
  if(!grant.questionId||!candidates.length||candidates.length>50||candidates.some(c=>!extensionSupported(c)))fail("Дополнительное изменение требует отдельной операции.");
  for(const candidate of candidates)this.ownerExtensions.add(grant.proposal.id+":"+candidate.id);
 }
 constructor(private readonly judge:ExtensionJudge){}
 async verify(grant:ApprovedScope,context:ScopeContext,base:TreeSnapshot,staged:TreeSnapshot,live:TreeSnapshot,reason:string,now=Date.now(),freePaths:ReadonlySet<string>=new Set(),approvedBaseline:TreeSnapshot=base){
  const p=grant.proposal;verifyProposal(p);
  if(identity(p.context)!==identity(context)||now<grant.approvedAt||!grant.questionId)fail("Согласование другой машины, папки или поручения.");
  if(scopeSnapshotHash(approvedBaseline)!==p.baseline)fail("Изменился исходный снимок согласованного пакета.");
  // Remote workers may capture additional existing text files during an approved
  // related-change allowance. The original owner-approved baseline is immutable.
  for(const [path,entry]of approvedBaseline)if(scopeEntryHash(entry)!==scopeEntryHash(base.get(path)))fail("Изменился исходный снимок согласованного пакета: "+path);
  for(const rule of p.rules)if(scopeEntryHash(base.get(rule.path))!==rule.baseline)fail("Изменилась согласованная основа файла: "+rule.path);
  if(base.size!==approvedBaseline.size&&!p.related)fail("Дополнительные файлы за пределами согласованного пакета.");
  scopeSnapshotHash(staged);scopeSnapshotHash(live);
  const changes=await actualChanges(base,staged,live);
  type ChangeDecision=Candidate&{decision:Decision;reason:string};
  const out:ChangeDecision[]=[];
  const extra:Candidate[]=[];
  for(const c of changes){
   if(!protectedScopePath(c.path)&&c.kind!=="mode"&&c.kind!=="delete"&&freePaths.has(c.path)){out.push({...c,decision:"approved",reason:"Обычный документ вне кодовой базы."});continue;}
   if(this.ownerExtensions.has(p.id+":"+c.id)&&extensionSupported(c)){out.push({...c,decision:"approved",reason:"Точное дополнение согласовано владельцем."});continue;}
   if(covers(p.rules.find(r=>r.path===c.path),c)){out.push({...c,decision:"approved",reason:"Диапазон согласован владельцем."});continue;}
   if(!p.related||!eligible(c)){out.push({...c,decision:"owner",reason:"Выход за область исходного разрешения."});continue;}
   extra.push(c);
  }
  const budget=extra.length<=MAX_EXTRA_HUNKS&&extra.reduce((n,c)=>n+c.oldCount+c.newCount,0)<=MAX_EXTRA_LINES;
  const cacheKey=(c:Candidate)=>p.id+":"+sha(reason)+":"+c.id;
  const missing=budget&&reason.trim()?extra.filter(c=>!this.decisions.has(cacheKey(c))):[];
  if(missing.length){
   let judgments:ExtensionJudgment[]|null=null;
   try{judgments=await this.judge({goal:p.goal,rules:p.rules,reason:reason.slice(0,2500),candidates:missing});}catch{/* no external fallback */}
   if(judgments&&judgments.length===missing.length&&new Set(judgments.map(j=>j.id)).size===missing.length&&
    judgments.every(j=>missing.some(c=>c.id===j.id)&&["related","unrelated","unclear"].includes(j.verdict)&&
     typeof j.reason==="string"&&j.reason.length>0&&Number.isFinite(j.confidence)&&j.confidence>=0&&j.confidence<=1)){
    for(const j of judgments){
     if(this.decisions.size>=2048)this.decisions.delete(this.decisions.keys().next().value!);
     this.decisions.set(cacheKey(missing.find(c=>c.id===j.id)!),{...j,reason:j.reason.slice(0,600)});
    }
   }
  }
  for(const c of extra){
   const j=budget&&reason.trim()?this.decisions.get(cacheKey(c)):undefined;
   const decision:Decision=j&&j.confidence>=.85&&j.verdict==="related"?"related":j&&j.confidence>=.85&&j.verdict==="unrelated"?"unrelated":"owner";
   out.push({...c,decision,reason:j?.reason??"Дополнительная правка не подтверждена."});
  }
  return {allowed:out.every(c=>c.decision==="approved"||c.decision==="related"),changes:out};
 }
}
