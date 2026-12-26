// Linux: actual Pi tools use a disposable snapshot of the selected folder.
// Native observations may read explicit real paths; writes stay in the snapshot until a verified patch is applied.
import fs from "node:fs";
import {Type} from "typebox";
import {toolResultCapSettings} from "./toolResultCap.js";
import {mkdtemp,mkdir,lstat,readFile,writeFile,readdir,realpath,rm,chmod,readlink,symlink} from "node:fs/promises";
import {createHash} from "node:crypto";
import {spawn,execFile} from "node:child_process";
import {promisify} from "node:util";
import {join,resolve,relative,isAbsolute,sep,basename,dirname} from "node:path";
import {homedir,tmpdir} from "node:os";
import {createCodingTools,createReadOnlyTools,type BashOperations,type ReadOperations,type WriteOperations,type EditOperations,type GrepOperations} from "@earendil-works/pi-coding-agent";
import {roleBashKillError} from "./roleBashGuard.js";
import {liveGrep,readSafeHostFile,safeHostReadPath} from "./scopedLiveRead.js";
import {ScopeVerifier,validScopePath,scopeSnapshotHash,scopeEntryHash,SCOPE_MAX_FILES,SCOPE_TOTAL_BYTES,SCOPE_TEXT_BYTES,type ScopeContext,type TreeSnapshot,type SnapshotEntry,type ApprovedScope,protectedScopePath,verifyWithoutConfirmation,verifySelectiveWithoutGrant} from "./changeScopePolicy.js";

// Канон чтения Помощника: известны файл и строки — один read, а не grep+read.
// Неизвестно место — grep возвращает путь, номер и несколько соседних строк;
// если этого достаточно, чтение не требуется. Пределы заданы здесь, до SDK,
// а не только в промпте: модель не получит весь большой файл случайно.
// Описания схем ниже повторяют именно эти константы, а не дефолты SDK.
const READ_DEFAULT=30,READ_MAX=80,GREP_DEFAULT=8,GREP_MAX=50,GREP_CONTEXT=3,GREP_CONTEXT_MAX=5;
const readSchema=Type.Object({
 path:Type.String({description:"Путь относительно /workspace или точный абсолютный путь на реальной машине (без секретных файлов)."}),
 offset:Type.Optional(Type.Integer({minimum:1,description:"Первая нужная строка (с 1). Если известна — передай сразу."})),
 limit:Type.Optional(Type.Integer({minimum:1,maximum:READ_MAX,default:READ_DEFAULT,description:`Количество конкретно необходимых строк. По умолчанию ${READ_DEFAULT}, максимум ${READ_MAX}.`})),
});
const grepSchema=Type.Object({
 pattern:Type.String({description:"Точный шаблон поиска (регулярное выражение или строка)."}),
 path:Type.Optional(Type.String({description:"Папка или файл в /workspace либо точный абсолютный путь на реальной машине."})),
 glob:Type.Optional(Type.String({description:"Фильтр файлов, например src/**/*.ts."})),
 ignoreCase:Type.Optional(Type.Boolean({description:"Не учитывать регистр."})),
 literal:Type.Optional(Type.Boolean({description:"Считать pattern буквальной строкой."})),
 context:Type.Optional(Type.Integer({minimum:0,maximum:GREP_CONTEXT_MAX,default:GREP_CONTEXT,description:`Строки до и после совпадения: по умолчанию ${GREP_CONTEXT}, максимум ${GREP_CONTEXT_MAX}.`})),
 limit:Type.Optional(Type.Integer({minimum:1,maximum:GREP_MAX,default:GREP_DEFAULT,description:`Число совпадений, по умолчанию ${GREP_DEFAULT}, максимум ${GREP_MAX}. Уточни шаблон вместо большого вывода.`})),
});
export function machineShellOptions(){
 return {shellPath:"/bin/bash",exposeSessionEnvironment:false,spawnHook:(ctx:{command:string;cwd:string;env:NodeJS.ProcessEnv})=>{
  const env:NodeJS.ProcessEnv={};
  for(const [key,value] of Object.entries(ctx.env))if(/^(?:HOME|USER|LOGNAME|PATH|SHELL|TERM|LANG|LC_[A-Z_]+|XDG_(?:CONFIG|DATA|STATE|CACHE|RUNTIME)_HOME|XDG_RUNTIME_DIR|SSH_AUTH_SOCK|DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS|TMPDIR)$/.test(key))env[key]=value;
  return {...ctx,env};
 }};
}
const exec=promisify(execFile);
const gitEnv={PATH:"/usr/bin:/bin",LC_ALL:"C",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_TERMINAL_PROMPT:"0"};
const git=async(root:string,args:string[],signal?:AbortSignal)=>(await exec("/usr/bin/git",["-c","core.hooksPath=/dev/null",...args],
 {cwd:root,env:gitEnv,encoding:"utf8",timeout:10000,maxBuffer:16*1024*1024,signal})).stdout;
// Git's patch format records only the executable bit, not full Unix permissions.
// Apply under a private umask, then restore the exact verified file modes.
const privateGitApply=async(root:string,args:string[])=>(await exec("/bin/sh",["-c",'umask 077; exec /usr/bin/git "$@"',"git","-c","core.hooksPath=/dev/null",...args],
 {cwd:root,env:gitEnv,encoding:"utf8",timeout:10000,maxBuffer:16*1024*1024})).stdout;

async function gitRoot(root:string):Promise<string|null>{
 try{
  const top=(await git(root,["rev-parse","--show-toplevel"])).trim();
  // The roles repository tracks role instructions, NOT the runtime thread files.
  // Git finds its ancestor even for ignored session files, which formerly made
  // a new chat's ordinary documents require a code-change grant and made Bash
  // mount its own working directory read-only. Exempt only the exact managed
  // session-files layout and only that role-config ancestor. A real nested
  // repository (including one in session files) keeps normal Git protection.
  const roles=resolve(process.env.TASKFLOW_ROLES_DIR||join(homedir(),"taskflow","roles"));
  const parts=relative(roles,root).split(sep);
  if(parts.length===7 && /^[a-z][a-z0-9_-]{1,31}$/.test(parts[0]) &&
     parts[1]==="workspace" && parts[2]==="threads" && parts[3].startsWith("thread-") &&
     parts[4]==="sessions" && parts[5]!=="" && parts[6]==="files" &&
     (top===roles||top===join(roles,parts[0])))return null;
  return top;
 }catch{return null;}
}
export async function selectedScopeRevision(root:string){
 const actual=await realpath(root),st=await lstat(actual);
 if(actual!==root||!st.isDirectory()||root==="/")throw Error("Выбери каноническую рабочую папку.");
 const top=await gitRoot(root);
 if(top){return (await git(root,["rev-parse","HEAD"])).trim();}
 return "directory:"+st.dev+":"+st.ino;
}
/** A selected local directory is supported; snapshot limits are checked at prepare. */
export async function eligibleScopeWorkspace(root:string):Promise<boolean>{
 try{
  if(process.platform!=="linux" || !(await lstat("/usr/bin/bwrap")).isFile())return false;
  await selectedScopeRevision(root);return true;
 }catch{return false;}
}
async function indexApply(root:string){
 return await gitRoot(root)===root && (await lstat(join(root,".git")).catch(()=>null))?.isFile() &&
  (await git(root,["branch","--show-current"])).trim().startsWith("roles/");
}
async function sourceFiles(root:string):Promise<string[]>{
 const top=await gitRoot(root);
 if(top){
  const files=(await git(root,["ls-files","-z","--cached","--others","--exclude-standard","--","."])).split("\0").filter(Boolean);
  return [...new Set(files)].filter(p=>!protectedScopePath(p));
 }
 const result:string[]=[];
 async function walk(dir:string){
  for(const entry of await readdir(dir,{withFileTypes:true})){
   const file=join(dir,entry.name),rel=relative(root,file);
   if(entry.name===".git"||entry.name==="node_modules"||protectedScopePath(rel))continue;
   validScopePath(rel);
   if(entry.isDirectory())await walk(file);
   else{
    if(!entry.isFile()&&!entry.isSymbolicLink())throw Error("Специальный файл вне обычной рабочей области: "+rel);
    result.push(rel);
    if(result.length>SCOPE_MAX_FILES)throw Error("Слишком много файлов для полной проверки. Выбери более узкую папку.");
   }
  }
 }
 await walk(root);return result;
}
const within=(root:string,path:string)=>path===root||path.startsWith(root+sep);
function safeRelative(root:string,path:string) {
 const absolute=resolve(root,path);
 if(!within(root,absolute)||absolute===root)throw Error("Путь вне выбранной копии.");
 return validScopePath(relative(root,absolute));
}
async function safeFile(root:string,rel:string,missing=false,allowFinalLink=false){
 validScopePath(rel);
 const file=join(root,rel);let cur=root;
 for(const part of rel.split("/")){
  cur=join(cur,part);
  const st=await lstat(cur).catch(e=>{if(e?.code==="ENOENT"&&missing)return null;throw e;});
  if(!st){if(missing)return file;throw Error("Файл не найден.");}
  if(st.isSymbolicLink()&&!(allowFinalLink&&cur===file))throw Error("Символьная ссылка не допускается: "+rel);
  if(cur!==file&&!st.isDirectory())throw Error("Недопустимый компонент пути: "+rel);
 }
 return file;
}
function asEntry(buffer:Buffer,mode:number):SnapshotEntry {
 if(buffer.length>SCOPE_TEXT_BYTES||buffer.includes(0))return {text:null,digest:createHash("sha256").update(buffer).digest("hex"),bytes:buffer.length,mode};
 try{return {text:new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(buffer),mode};}
 catch{return {text:null,digest:createHash("sha256").update(buffer).digest("hex"),bytes:buffer.length,mode};}
}
async function safeLink(root:string,file:string){
 const target=await readlink(file);
 if(isAbsolute(target)||!within(root,resolve(file,"..",target))||!within(root,await realpath(file))||protectedScopePath(await realpath(file)))
  throw Error("Ссылка выходит за границы копии: "+relative(root,file));
 return target;
}
async function readEntry(root:string,rel:string):Promise<SnapshotEntry|undefined>{
 const file=await safeFile(root,rel,true,true);const st=await lstat(file).catch(e=>{if(e?.code==="ENOENT"||e?.code==="ENOTDIR")return null;throw e;});
 if(!st)return undefined;
 if(st.isSymbolicLink()){
  const target=await safeLink(root,file);
  return {text:null,digest:createHash("sha256").update(target).digest("hex"),bytes:Buffer.byteLength(target),mode:0o120000};
 }
 if(!st.isFile()||st.size>SCOPE_TOTAL_BYTES)throw Error("Неподдерживаемый файл: "+rel);
 return asEntry(await readFile(file),st.mode&0o7777);
}
async function snapshot(root:string):Promise<TreeSnapshot>{
 const entries=new Map<string,SnapshotEntry>();let bytes=0;
 async function visit(dir:string){
  for(const item of await readdir(dir,{withFileTypes:true})){
   const file=join(dir,item.name),rel=safeRelative(root,file);
   if(protectedScopePath(rel))throw Error("Чувствительный путь вне обычного пакета: "+rel);
   if(item.isDirectory()){await visit(file);continue;}
   if(!item.isFile()&&!item.isSymbolicLink())throw Error("Специальный файл в копии: "+rel);
   if(entries.size>=SCOPE_MAX_FILES)throw Error("Копия слишком большая для полного контроля.");
   const stat=await lstat(file);bytes+=stat.size;
   if(bytes>SCOPE_TOTAL_BYTES)throw Error("Копия слишком большая для полного контроля.");
   entries.set(rel,(await readEntry(root,rel))!);
  }
 }
 await visit(root);return entries;
}
const localPath=(stage:string,p:string)=>{
 const relativePath=p==="/workspace"?"":p.startsWith("/workspace/")?p.slice("/workspace/".length):safeRelative(stage,p);
 const rel=validScopePath(relativePath);
 if(protectedScopePath(rel))throw Error("Чувствительный путь вне обычного пакета.");
 return rel;
};

export class ScopedGitStage {
 private active=0;private toolBusy=false;private sealed=false;private applied=false;
 private constructor(readonly context:ScopeContext,readonly dir:string,readonly baseline:TreeSnapshot,private readonly approval:()=>ApprovedScope,private readonly confirmation:()=>boolean,readonly writeBlockReason:string|null=null,private readonly readOnly=false,readonly directMode=false,readonly machineOnly=false){}
 private get realWorkspace(){return this.directMode||this.machineOnly;}
 get cwd(){return this.realWorkspace?this.context.root:join(this.dir,"stage");}
 /** Explicit owner opt-out: use the same SDK tools against actual files.
  * No copy, size limit, apply or Qwen review is involved. Rechecking the
  * setting at each mutating call fences subsequent operations after revocation. */
 static async direct(context:ScopeContext,confirmation:()=>boolean){
  if(confirmation()||context.machineId!=="server-110"||process.platform!=="linux")throw Error("Нет разрешения владельца на прямое выполнение.");
  if(await selectedScopeRevision(context.root)!==context.baseRevision)throw Error("Рабочая папка изменилась.");
  return new ScopedGitStage(context,context.root,new Map(),()=>{throw Error("Подтверждения отключены.");},confirmation,null,false,true);
 }
 /** A large, special or unavailable snapshot must not disable actual
  * machine operations. Read real files and ask for an exact machine script.
  * Never pretend that we can validate a whole-project patch without a copy. */
 static async machineFallback(context:ScopeContext,confirmation:()=>boolean){
  if(context.machineId!=="server-110"||process.platform!=="linux"||
    await selectedScopeRevision(context.root)!==context.baseRevision)throw Error("Рабочая папка изменилась.");
  return new ScopedGitStage(context,context.root,new Map(),()=>{throw Error("Для этой папки согласуй точную команду Bash.");},confirmation,
   "Полный снимок этой папки недоступен. Читай напрямую через read/grep с абсолютными путями; для связанных правок вызови taskflow_change_scope action=propose с root — узкой абсолютной папкой изменений и точными файлами/диапазонами. Для непроверяемых скриптов используй bash с target=machine: сервер запросит отдельное разрешение на точный скрипт.",false,false,true);
 }
 private get baselineDir(){return join(this.dir,"base");}
 static async prepare(context:ScopeContext,approval:()=>ApprovedScope,confirmation:()=>boolean=()=>true,readOnly=false){
  if(process.platform!=="linux"||context.machineId!=="server-110")throw Error("Локальная изоляция доступна только на Linux .110.");
  const root=await realpath(context.root);
  if(root!==context.root||protectedScopePath(root)||!(await lstat(root)).isDirectory())throw Error("Выбери каноническую рабочую папку.");
  if(await selectedScopeRevision(root)!==context.baseRevision)throw Error("Ревизия выбранной папки изменилась.");
  const indexed=await indexApply(root);
  const writeBlockReason=indexed&&(await git(root,["diff","--cached","--name-only"])).trim()
   ?"В индексе есть предыдущие изменения. Читать файлы, пользоваться памятью и сохранять документы TaskFlow можно; для нового пакета файлов попроси владельца завершить прежние staged-изменения или выбрать другую папку. Не повторяй propose.":null;
  const files=await sourceFiles(root);
  if(files.length>SCOPE_MAX_FILES)throw Error("Слишком много файлов для полной проверки. Выбери более узкую папку.");
  const dir=await mkdtemp(join(tmpdir(),"tf-scoped-stage-"));
  try{
   const baseDir=join(dir,"base"),stageDir=join(dir,"stage");
   await mkdir(baseDir);await mkdir(stageDir);let bytes=0;
   for(const rel of files){
    validScopePath(rel);
    if(protectedScopePath(rel))continue; // never mount/read tracked credential files
    const src=await safeFile(root,rel,true,true),st=await lstat(src).catch(e=>{if(e?.code==="ENOENT"||e?.code==="ENOTDIR")return null;throw e;});
    if(!st)continue; // a pre-existing deletion is not resurrected
    if(st.isSymbolicLink()){
     const target=await safeLink(root,src);
     for(const d of [baseDir,stageDir]){
       const dst=join(d,rel);await mkdir(resolve(dst,".."),{recursive:true});await symlink(target,dst);
     }
     continue;
    }
    if(!st.isFile()||st.nlink!==1)throw Error("Необычный тип файла: "+rel);
    bytes+=st.size;if(bytes>SCOPE_TOTAL_BYTES)throw Error("Проект превышает предел полного снимка.");
    const data=await readFile(src);
    for(const d of [baseDir,stageDir]){
     const dst=join(d,rel);await mkdir(resolve(dst,".."),{recursive:true});await writeFile(dst,data,{mode:st.mode&0o7777});await chmod(dst,st.mode&0o7777);
    }
   }
   if(await selectedScopeRevision(root)!==context.baseRevision)throw Error("Исходная папка изменилась во время подготовки.");
   const baseline=await snapshot(baseDir);
   if(scopeSnapshotHash(baseline)!==scopeSnapshotHash(await snapshot(stageDir)))throw Error("Не удалось создать точную копию.");
   for(const rel of baseline.keys())if(scopeEntryHash(baseline.get(rel))!==scopeEntryHash(await readEntry(root,rel)))
    throw Error("Исходный файл изменился во время подготовки: "+rel);
   return new ScopedGitStage(context,dir,baseline,approval,confirmation,writeBlockReason,readOnly);
  }catch(e){await rm(dir,{recursive:true,force:true});throw e;}
 }
 static async reopen(context:ScopeContext,dir:string,baselineHash:string,approval:()=>ApprovedScope,confirmation:()=>boolean=()=>true){
  const canonical=await realpath(dir);
  const st=await lstat(canonical);
  if(canonical!==dir||dirname(canonical)!==await realpath(tmpdir())||!basename(canonical).startsWith("tf-scoped-stage-")||
     !st.isDirectory()||st.uid!==process.getuid?.()||(st.mode&0o077)!==0)
   throw Error("Рабочая копия согласования недоступна.");
  const baseline=await snapshot(join(dir,"base"));
  if(scopeSnapshotHash(baseline)!==baselineHash)throw Error("Базовый снимок изменился.");
  await snapshot(join(dir,"stage"));
  return new ScopedGitStage(context,dir,baseline,approval,confirmation);
 }
 private assertStageMutable(){
  if(this.realWorkspace&&this.confirmation())throw Error(this.machineOnly?this.writeBlockReason!:"Владелец включил подтверждения. Новые изменения не выполнялись; начни следующий ход с согласованием.");
  if(this.readOnly||this.sealed||this.applied)throw Error("Копия только для чтения, проверяется или уже применена.");
  if(this.writeBlockReason&&!(this.machineOnly&&!this.confirmation()))throw Error(this.writeBlockReason);
 }
 private assertGrant(){
  const grant=this.approval();
  if(JSON.stringify(grant.proposal.context)!==JSON.stringify(this.context)||grant.proposal.baseline!==scopeSnapshotHash(this.baseline))
   throw Error("Разрешение другой области или снимка.");
  return grant;
 }
 /** Free writes are ordinary document types outside any Git/application/system root.
  * Check on the real host, not the agent's labels or file contents. Unknown paths fail closed. */
 async isFreeDocument(rel:string,after?:SnapshotEntry):Promise<boolean>{
  validScopePath(rel);
  if(!this.context.baseRevision.startsWith("directory:")||protectedScopePath(rel))return false;
  const components=resolve(this.context.root,rel).split(sep).filter(Boolean);
  if(["etc","usr","var","opt","srv","boot","sys","lib","root"].includes(components[0])||components.some(p=>p.startsWith(".")||/^(?:Проекты|projects|src|server|app|config|deploy|systemd|node_modules|\.xcodeproj)$/i.test(p)))return false;
  if(/^(?:agents?|role|system|claude|skill|instructions?|requirements|design|makefile|dockerfile)(?:[._-]|$)/i.test(basename(rel)))return false;
  if(!/\.(?:md|txt|rst|csv|tsv|rtf|pdf|docx|xlsx|pptx|png|jpe?g|gif|webp)$/i.test(rel))return false;
  const before=this.baseline.get(rel);
  if([before,after].some(e=>e&&(e.mode>0o7777||(e.mode&0o7111)!==0)))return false;
  const markers=[".git","package.json","pyproject.toml","Cargo.toml","go.mod","Makefile","Dockerfile","Package.swift","project.pbxproj"];
  for(let dir=dirname(join(this.context.root,rel));within(this.context.root,dir);dir=dirname(dir)){
   for(const marker of markers){
    const present=await lstat(join(dir,marker)).then(()=>true,e=>{if(e?.code==='ENOENT'||e?.code==='ENOTDIR')return false;throw e;});
    if(present)return false;
   }
   if(dir===this.context.root)break;
  }
  return true;
 }
 private async canWritePath(rel:string){
  this.assertStageMutable();
  if(!this.confirmation()||await this.isFreeDocument(rel))return;
  this.assertGrant();
 }
 private async writeOp<T>(operation:()=>Promise<T>,rel?:string){
  this.assertStageMutable();if(rel)await this.canWritePath(rel);this.active++;
  try{return await operation();}finally{this.active--;}
 }
 private bashOperations():BashOperations{
  return {exec:async(command,cwd,options)=>{
   if(cwd!==this.cwd||this.sealed||this.applied)throw Error("Bash не принадлежит активной копии.");
   options.signal?.throwIfAborted();const refusal=roleBashKillError(command);if(refusal)throw Error(refusal);
   let writable=false;try{this.assertStageMutable();if(this.confirmation()&&!this.context.baseRevision.startsWith("directory:"))this.assertGrant();writable=true;}catch{/* Git/code stage before approval and child continuations remain read-only. Plain folder changes are gated at apply. */}
   this.active++;
   try{return await new Promise<{exitCode:number|null}>((ok,fail)=>{
    const args=["--unshare-all","--unshare-user","--disable-userns","--die-with-parent","--new-session","--clearenv","--cap-drop","ALL",
      "--ro-bind","/usr","/usr","--symlink","usr/bin","/bin","--symlink","usr/lib","/lib","--symlink","usr/lib64","/lib64",
      "--tmpfs","/tmp","--dev","/dev","--proc","/proc",writable?"--bind":"--ro-bind",this.cwd,"/workspace",
      "--chdir","/workspace","--setenv","PATH","/usr/bin:/bin","--setenv","HOME","/tmp","/bin/bash","-c",command];
    const child=spawn("/usr/bin/bwrap",args,{cwd:this.cwd,env:{PATH:"/usr/bin:/bin"},stdio:["ignore","pipe","pipe"],detached:true});
    const stop=()=>{try{if(child.pid)process.kill(-child.pid,"SIGKILL");}catch{/* exited */}};
    let output=0;
    const consume=(data:Buffer)=>{output+=data.length;if(output>5*1024*1024){stop();return;}options.onData(data);};
    child.stdout.on("data",consume);child.stderr.on("data",consume);
    const timeout=setTimeout(stop,Math.min(180,Math.max(1,options.timeout??60))*1000);timeout.unref();
    options.signal?.addEventListener("abort",stop,{once:true});
    if(options.signal?.aborted)stop();
    child.once("error",error=>{clearTimeout(timeout);options.signal?.removeEventListener("abort",stop);fail(error);});
    child.once("close",code=>{
     clearTimeout(timeout);options.signal?.removeEventListener("abort",stop);
     if(options.signal?.aborted){fail(options.signal.reason);return;}
     if(output>5*1024*1024){fail(Error("Превышен предел вывода Bash."));return;}
     ok({exitCode:code});
    });
   });}finally{this.active--;}
  }};
 }
 tools(){
  const R=async(p:string)=>this.realWorkspace?resolve(this.cwd,p):safeFile(this.cwd,localPath(this.cwd,p));
  const W=async(p:string)=>safeFile(this.cwd,localPath(this.cwd,p),true);
  // Only inspection may escape the snapshot, and only through an explicitly
  // absolute path. A path under the real selected root resolves to its staged
  // counterpart, so an agent sees its own uncommitted changes, not stale live files.
  const inspectionPath=(p:string)=>{
   if(typeof p!=="string"||!p||/[\\\x00-\x1f\x7f]/.test(p)||p.split(sep).includes(".."))
    throw Error("Чтение: нужен точный путь без .. и управляющих символов.");
   let path=resolve(this.cwd,p);
   if(!this.realWorkspace){
    if(p==="/workspace"||p.startsWith("/workspace/"))
     path=resolve(this.cwd,p==="/workspace"?".":p.slice("/workspace/".length));
    else if(isAbsolute(p)&&within(this.context.root,path)&&!within(this.cwd,path))
     path=resolve(this.cwd,relative(this.context.root,path));
    if(!within(this.cwd,path)&&(!isAbsolute(p)||within(this.dir,path)||
      path.split(sep).some(part=>part.startsWith("tf-scoped-stage-"))))
     throw Error("Чтение: укажи точный внешний абсолютный путь.");
   }
   return safeHostReadPath(path);
  };
  const read:ReadOperations={access:async p=>{await fs.promises.access(safeHostReadPath(inspectionPath(p),true),fs.constants.R_OK);},
   readFile:async p=>readSafeHostFile(inspectionPath(p))};
  const write:WriteOperations={mkdir:async p=>{if(p===this.cwd||p==="/workspace")return;await this.writeOp(async()=>{await mkdir(await W(p),{recursive:true});});},
   writeFile:async(p,content)=>{await this.writeOp(async()=>{await writeFile(await W(p),content,"utf8");},localPath(this.cwd,p));}};
  const edit:EditOperations={readFile:async p=>readFile(await R(p)),access:async p=>{await this.canWritePath(localPath(this.cwd,p));await readFile(await R(p));},writeFile:write.writeFile};
  const grep:GrepOperations={isDirectory:async p=>(await lstat(inspectionPath(p))).isDirectory(),
   readFile:async p=>(await readSafeHostFile(inspectionPath(p))).toString("utf8")};
  // Квитанции живут в пределах хода и снимка. Точно повторённый запрос
  // не загружает текст снова; вложенный диапазон пропускаем только если весь
  // его текст ранее дошёл в рамках лимита, а не был усечён.
  const pages=new Set<string>();
  const covered=new Map<string,Array<[number,number]>>();
  const alreadyCovered=(path:string,from:number,to:number)=>{
   let next=from;
   for(const [a,b] of [...(covered.get(path)??[])].sort((a,b)=>a[0]-b[0])){
    if(a>next)break;if(b>=next)next=b+1;
    if(next>to)return true;
   }
   return false;
  };
  const options=this.realWorkspace?{bash:machineShellOptions(),read:{operations:read},grep:{operations:grep}}:
   {bash:{operations:this.bashOperations(),exposeSessionEnvironment:false},read:{operations:read},write:{operations:write},edit:{operations:edit},grep:{operations:grep}};
  return [...new Map([...createCodingTools(this.cwd,options),...createReadOnlyTools(this.cwd,options)].map(tool=>[tool.name,tool])).values()]
   .filter(tool=>["read","write","edit","grep","bash"].includes(tool.name)).map(tool=>({...tool,
    description:tool.name==="read"?`Читать конкретный диапазон файла в ${this.realWorkspace?"реальной рабочей папке (абсолютные пути доступны) ":"/workspace или по явному абсолютному пути на реальной машине"}. Если знаешь файл и строки, сразу передай offset и limit; grep не нужен. Если место неизвестно, найди его через grep. По умолчанию ${READ_DEFAULT} строк, максимум ${READ_MAX}. Повтор уже полученного диапазона не загружает текст. Для усечённого результата используй taskflow_tool_result, не перечитывай файл.`:tool.name==="grep"?`Найти точное место в ${this.realWorkspace?"реальной файловой системе":"/workspace или по явному абсолютному пути на реальной машине"}: путь, номер строки и контекст. По умолчанию ${GREP_DEFAULT} совпадений и ${GREP_CONTEXT} строки вокруг; максимум ${GREP_MAX} совпадений и ${GREP_CONTEXT_MAX} строк контекста. Если вывод уже отвечает на вопрос, read не вызывай; иначе передай в read конкретный диапазон.`:tool.description,
    parameters:tool.name==="read"?(this.realWorkspace?Type.Object({...readSchema.properties,path:Type.String({description:"Реальный путь, абсолютный либо относительно выбранной папки."})}):readSchema):
     tool.name==="grep"?(this.realWorkspace?Type.Object({...grepSchema.properties,path:Type.Optional(Type.String({description:"Реальная папка или файл; по умолчанию выбранная папка."}))}):grepSchema):tool.parameters,
    execute:async(id:string,args:any,signal?:AbortSignal,onUpdate?:any)=>{
     if(this.toolBusy||this.sealed||this.applied)throw Error("Дождись завершения текущего инструмента копии.");
     this.toolBusy=true;
     try{
      // grep's SDK spawns rg with the actual path, not through GrepOperations.
      // Normalize that path here so /workspace is never a host path.
      if(tool.name==="read"){
       const offset=args?.offset??1,limit=args?.limit??READ_DEFAULT;
       if(!Number.isSafeInteger(offset)||offset<1||!Number.isSafeInteger(limit)||limit<1||limit>READ_MAX)
        throw Error(`read: offset — номер строки от 1, limit — 1–${READ_MAX}. Пример: {"path":"src/file.ts","offset":101,"limit":12}.`);
       const path=inspectionPath(args.path);
       const stat=await lstat(path,{bigint:true});
       const version=[path,stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(":");
       const key=JSON.stringify([version,offset,limit]);
       if(pages.has(key)||alreadyCovered(version,offset,offset+limit-1))return {content:[{type:"text",text:`Диапазон уже получен в этом ходе: ${args.path}, offset=${offset}, limit=${limit}. Используй предыдущий вывод или taskflow_tool_result из его сводки; не повторяй тот же вызов. Для недостающего участка укажи другой точный диапазон.`}]};
       const result=await tool.execute(id,{...args,path,offset,limit},signal,onUpdate);
       if(!(result as any)?.isError && pages.size<200){
        pages.add(key);
        const block=(result as any)?.content;
        const text=Array.isArray(block)&&block.length===1&&block[0]?.type==="text"?block[0].text:undefined;
        const cap=toolResultCapSettings();
        // Запас учитывает служебное предупреждение бюджета, которое добавляется
        // перед общим cap. Не отмечаем укороченный текст или картинку как
        // полностью доступное модели содержимое заданных строк.
        if(typeof text==="string"&&!(result as any)?.details?.truncation&&(!cap.enabled||text.length<=cap.maxChars-300)){
         const visible=text.replace(/\n\n\[\d+ more lines in file\. Use offset=\d+ to continue\.\]$/,"");
         const count=Math.min(limit,visible===""?0:visible.split("\n").length-(visible.endsWith("\n")?1:0));
         if(count>0){const spans=covered.get(version)??[];spans.push([offset,offset+count-1]);covered.set(version,spans);}
        }
       }
       return result;
      }
      if(tool.name==="grep"){
       const limit=args?.limit??GREP_DEFAULT,context=args?.context??GREP_CONTEXT;
       if(!Number.isSafeInteger(limit)||limit<1||limit>GREP_MAX||!Number.isSafeInteger(context)||context<0||context>GREP_CONTEXT_MAX)
        throw Error(`grep: limit 1–${GREP_MAX}, context 0–${GREP_CONTEXT_MAX}. Пример: {"pattern":"имя_функции","path":".","limit":8,"context":3}.`);
       const raw=args?.path;
       const search=inspectionPath(raw??".");
       return await liveGrep(within(this.cwd,search)?this.cwd:undefined,search,{...args,limit,context},signal);
      }
      // Shell may modify files too. Any potentially mutating call invalidates previous page receipts.
      if(["write","edit","bash"].includes(tool.name)){
       if(this.realWorkspace)this.assertStageMutable();
       pages.clear();covered.clear();
      }
      return await tool.execute(id,args,signal,onUpdate);
     }finally{this.toolBusy=false;}
    },
   }));
 }
 /** Probe the real changed files, not a model's proposed diff. */
 async inspect(verifier:ScopeVerifier,reason:string){
  this.assertStageMutable();
  if(this.active||this.toolBusy)throw Error("Дождись завершения операций в копии.");
  this.sealed=true;
  try{
   const staged=await snapshot(this.cwd),live=new Map<string,SnapshotEntry>();
   for(const path of new Set([...this.baseline.keys(),...staged.keys()])){
    const entry=await readEntry(this.context.root,path);if(entry)live.set(path,entry);
   }
   if(await selectedScopeRevision(this.context.root)!==this.context.baseRevision)throw Error("Базовая ревизия изменилась.");
   const confirmed=this.confirmation(),freePaths=new Set<string>();
   if(confirmed)for(const path of new Set([...this.baseline.keys(),...staged.keys()])){
    if(scopeEntryHash(this.baseline.get(path))!==scopeEntryHash(staged.get(path))&&await this.isFreeDocument(path,staged.get(path)))freePaths.add(path);
   }
   let grant:ApprovedScope|undefined;
   if(confirmed)try{grant=this.assertGrant();}catch{/* no valid grant: protected changes will be rejected */}
   const result=!confirmed?await verifyWithoutConfirmation(this.baseline,staged,live):grant?await verifier.verify(grant,this.context,this.baseline,staged,live,reason,Date.now(),freePaths):await verifySelectiveWithoutGrant(this.baseline,staged,live,freePaths);
   const requiresGrant=confirmed&&result.changes.some(c=>c.kind==="mode"||c.kind==="delete"||!freePaths.has(c.path));
   return {result,staged,confirmed,requiresGrant,freePaths};
  }finally{this.sealed=false;}
 }
 /** Apply only the verified selected-folder diff; preserve a normal repository's index. */
 async apply(verifier:ScopeVerifier,reason:string){
  const indexed=await indexApply(this.context.root);
  if(indexed&&(await git(this.context.root,["diff","--cached","--name-only"])).trim())
   throw Error("После подготовки в индексе появились другие изменения; ничего не применено. Заверши их или выбери другую папку.");
  const {result,staged,confirmed,requiresGrant,freePaths}=await this.inspect(verifier,reason);
  if(!result.allowed)return result;
  if(this.active||this.toolBusy||this.sealed||this.applied)throw Error("Копия занята.");
  this.assertStageMutable();
  if(requiresGrant)this.assertGrant();
  if(this.confirmation()!==confirmed)throw Error("Режим подтверждений изменился; повтори проверку.");
  this.sealed=true;
  try{
   if(scopeSnapshotHash(staged)!==scopeSnapshotHash(await snapshot(this.cwd)))throw Error("Копия изменилась после проверки.");
   if(!result.changes.length){this.applied=true;return result;}
   let patch:string;
   try{patch=await git(this.dir,["diff","--no-index","--no-renames","--no-color","--no-ext-diff","--no-textconv","--binary","--","base","stage"]);}
   catch(error:any){if(error?.code!==1||typeof error.stdout!=="string")throw Error("Не удалось сформировать полный патч.");patch=error.stdout;}
   if(!patch)throw Error("Пустой патч при наличии правок.");
   if(scopeSnapshotHash(staged)!==scopeSnapshotHash(await snapshot(this.cwd)))throw Error("Копия изменилась при формировании патча.");
   if(await selectedScopeRevision(this.context.root)!==this.context.baseRevision)throw Error("Базовая ревизия изменилась.");
   const patchFile=join(this.dir,"approved.patch");await writeFile(patchFile,patch,{mode:0o600});
   if(this.confirmation()!==confirmed)throw Error("Режим подтверждений изменился; повтори проверку.");
   if(requiresGrant)this.assertGrant(); // owner may have revoked while diff was generated
   // An independent temporary Git directory prevents path-prefix filtering
   // inside a nested Git folder, and avoids changing the user's existing index.
   const applyDir=join(this.dir,"apply.git");
   if(!indexed)await git(this.dir,["init","--bare","-q",applyDir]);
   const apply=(check:boolean)=>privateGitApply(this.context.root,[...(!indexed?["--git-dir="+applyDir,"--work-tree="+this.context.root]:[]),
    "apply",...(check?["--check"]:[]),...(indexed?["--index"]:[]),"-p2","--",patchFile]);
   for(const path of new Set(result.changes.map(c=>c.path))){
    const mode=staged.get(path)?.mode;
    if(mode!==undefined && (mode>0o7777 || (mode&0o7000)!==0))throw Error("Особые права файла требуют отдельного действия: "+path);
   }
   await apply(true);
   // Detect a concurrent edit after the preflight, before touching the folder.
   for(const path of new Set(result.changes.map(c=>c.path))){
    if(scopeEntryHash(this.baseline.get(path))!==scopeEntryHash(await readEntry(this.context.root,path)))
     throw Error("Исходный файл изменился после проверки: "+path);
   }
   if(this.confirmation()!==confirmed)throw Error("Режим подтверждений изменился; повтори проверку.");
   if(requiresGrant)this.assertGrant();
   for(const path of freePaths)if(!await this.isFreeDocument(path,staged.get(path)))throw Error("Документ стал частью защищённой области: "+path);
   await apply(false);
   this.applied=true;
   for(const path of new Set(result.changes.map(c=>c.path))){
    const expected=staged.get(path);
    if(expected){
     const current=await readEntry(this.context.root,path);
     if(!current||scopeEntryHash({...current,mode:expected.mode})!==scopeEntryHash(expected))
      throw Error("Содержимое применённого файла изменилось: "+path);
     await chmod(await safeFile(this.context.root,path),expected.mode);
    }
    if(scopeEntryHash(expected)!==scopeEntryHash(await readEntry(this.context.root,path)))throw Error("Проверка применённого изменения не прошла: "+path);
   }
   return result;
  }finally{this.sealed=false;}
 }
 async dispose(){if(this.active||this.toolBusy)throw Error("Копия ещё используется.");if(!this.realWorkspace)await rm(this.dir,{recursive:true,force:true});}
}
