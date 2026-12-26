import {promises as fs,constants as fsc} from "node:fs";
import {createHash} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import os from "node:os";
import path from "node:path";
import {remoteDiagnostic,runIsolatedMacCommand,type ShellOptions} from "./remoteShell.js";

type Entry={text:string;mode:number};
type Wire={revision:string;files:Array<[string,Entry]>};
type Rule={path:string;type:"create"|"modify"|"delete";ranges?:Array<{start:number;end:number}>};
const exec=promisify(execFile);
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const hash=(tree:ReadonlyMap<string,Entry>)=>digest(JSON.stringify([...tree].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([p,e])=>[p,digest(JSON.stringify([e.mode,digest(e.text)]))])));
// Mirror the server-side protectedScopePath boundary for the native host
// before any file is transferred or copied; both verifiers reject secret trees.
const protectedPath=(p:string)=>{
 const sensitive=/^(?:\.git|\.aws|\.azure|\.kube|\.docker|\.netrc|\.npmrc|\.pypirc|\.password-store|gcloud|keychains?|secrets?|tokens?|credentials?|auth)(?:$|\.(?:json|ya?ml|toml|ini|txt|db|sqlite3?|conf|cfg)(?:\.|$))|^id_(?:rsa|dsa|ecdsa|ed25519)(?!\.pub$)|\.(?:session|sqlite3?|db)(?:$|[-.])/i;
 return /(?:^|\/)\.config\/gh\/hosts\.ya?ml(?:$|[.-])/.test(p)||p.split("/").some(part=>/^\.env(?:\.|$)|^\.ssh$|^\.gnupg$|^\.git$|^credentials(?:\.|$)|\.(?:pem|p12|pfx|key|age)$/i.test(part)||sensitive.test(part));
};
const git=async(cwd:string,args:string[])=>(await exec("/usr/bin/git",["-c","core.hooksPath=/dev/null",...args],{cwd,encoding:"utf8",timeout:10000,maxBuffer:2*1024*1024,env:{PATH:"/usr/bin:/bin",LC_ALL:"C",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_TERMINAL_PROMPT:"0"}})).stdout;

async function revision(root:string){
 if(await fs.realpath(root)!==root)throw Error("Папка изменилась или является ссылкой.");
 const stat=await fs.lstat(root);if(!stat.isDirectory())throw Error("Рабочая папка недоступна.");
 try{return (await git(root,["rev-parse","HEAD"])).trim();}
 catch{return "directory:"+stat.dev+":"+stat.ino;}
}

export async function createRemoteScopedFiles(options:{root:string;confirmation:boolean;signal?:AbortSignal;request:(args:Record<string,unknown>)=>Promise<Record<string,unknown>>}){
 const root=options.root,originalRevision=await revision(root);
 if(options.confirmation&&protectedPath(root))throw Error("Защищённая папка требует отдельного действия.");
 const base=new Map<string,Entry>(),stage=new Map<string,Entry>(),tracked=new Set<string>();
 let grant=false,relatedAllowed=false,applied=false,verifying=false;
 const normalize=(input:string)=>{
  if(typeof input!=="string"||input.includes("\0"))throw Error("Некорректный путь.");
  const p=path.relative(root,path.resolve(root,input)).split(path.sep).join("/");
  if(!p||p.startsWith("../")||p===".."||p.startsWith("/")||p.length>500||/[\x00-\x1f\x7f\\]/u.test(p)||protectedPath(p))throw Error("Путь вне выбранной папки или защищён.");
  return p;
 };
 async function filename(p:string,missing=false){
  if(await fs.realpath(root)!==root)throw Error("Корень изменился.");
  let target=root;
  for(const part of p.split("/")){
   target=path.join(target,part);
   const st=await fs.lstat(target).catch((e:NodeJS.ErrnoException)=>e.code==="ENOENT"&&missing?null:Promise.reject(e));
   if(st?.isSymbolicLink())throw Error("Символьная ссылка не допускается.");
   if(st&&target!==path.join(root,p)&&!st.isDirectory())throw Error("Компонент пути не является папкой.");
  }
  return target;
 }
 async function liveEntry(p:string):Promise<Entry|undefined>{
  const target=await filename(p,true);
  const st=await fs.lstat(target).catch((e:NodeJS.ErrnoException)=>e.code==="ENOENT"?null:Promise.reject(e));
  if(!st)return undefined;
  if(!st.isFile()||st.nlink!==1||st.size>512*1024||(st.mode&0o7000)!==0)throw Error("Нужен обычный небольшой текстовый файл.");
  const handle=await fs.open(target,fsc.O_RDONLY|fsc.O_NOFOLLOW|fsc.O_NONBLOCK);
  try{
   const before=await handle.stat();
   if(!before.isFile()||before.nlink!==1||before.size>512*1024)throw Error("Файл изменился.");
   const buffer=Buffer.alloc(before.size+1);
   let count=0;while(count<buffer.length){const read=await handle.read(buffer,count,buffer.length-count,count);if(!read.bytesRead)break;count+=read.bytesRead;}
   const after=await handle.stat();
   if(count!==before.size||after.size!==before.size||before.ctimeMs!==after.ctimeMs||await fs.realpath(target)!==target)throw Error("Файл изменился при чтении.");
   const text=new TextDecoder("utf-8",{fatal:true}).decode(buffer.subarray(0,count));
   if(text.includes("\0"))throw Error("Двоичный файл.");
   return {text,mode:before.mode&0o777};
  }finally{await handle.close();}
 }
 const wire=(tree:ReadonlyMap<string,Entry>):Wire=>({revision:originalRevision,files:[...tree]});
 const check=()=>{
  options.signal?.throwIfAborted();
  if(applied||verifying)throw Error("Пакет закрыт или проверяется.");
 };
 async function capture(p:string){
  check();
  if(tracked.has(p))return;
  if(grant&&!relatedAllowed)throw Error("Файл не входил в согласованный пакет.");
  if(tracked.size>=50)throw Error("Пакет должен включать до 50 файлов.");
  const entry=await liveEntry(p);
  if(grant&&!entry)throw Error("Создание нового файла требует отдельного согласования.");
  tracked.add(p);if(entry){base.set(p,entry);stage.set(p,{...entry});}
 }
 async function isFree(p:string){
  if(!originalRevision.startsWith("directory:")||!/\.(?:md|txt|rst|csv|tsv|rtf)$/i.test(p)||
     root.split("/").some(part=>/^(?:Проекты|projects|src|server|app|config|deploy|systemd|etc|usr|var|opt|srv|boot|sys|lib|root)$/i.test(part)||part.startsWith("."))||
     p.split("/").some(part=>part.startsWith(".")||/^(?:agents?|role|system|claude|skill|instructions?|requirements|design|makefile|dockerfile)(?:[._-]|$)/i.test(part)))return false;
  if([base.get(p),stage.get(p)].some(e=>e&&(e.mode&0o111)!==0))return false;
  const markers=[".git","package.json","pyproject.toml","Cargo.toml","go.mod","Makefile","Dockerfile","Package.swift","project.pbxproj"];
  for(let d=path.dirname(path.join(root,p));;d=path.dirname(d)){
   for(const marker of markers)if(await fs.lstat(path.join(d,marker)).then(()=>true,(e:NodeJS.ErrnoException)=>e.code==="ENOENT"||e.code==="ENOTDIR"?false:Promise.reject(e)))return false;
   if(d===root)break;
  }
  return true;
 }
 async function canWrite(p:string){
  check();if(options.confirmation&&!grant&&!await isFree(p))throw Error("Сначала согласуй полный пакет защищённых файлов через taskflow_change_scope action=propose.");
  await capture(p);
 }
 async function propose(goal:string,files:Rule[],related:boolean){
  check();if(!options.confirmation)return {status:"confirmation_disabled"};
  if(!Array.isArray(files)||files.length<1||files.length>50)throw Error("Укажи все файлы и диапазоны.");
  const normalized=files.map(rule=>({...rule,path:normalize(rule.path)}));
  for(const rule of normalized)await capture(rule.path);
  const protectedRules:Rule[]=[];
  for(const rule of normalized)if(rule.type==="delete"||!await isFree(rule.path))protectedRules.push(rule);
  if(!protectedRules.length)return {status:"approval_not_needed"};
  const r=await options.request({action:"propose",goal,files:protectedRules,related,base:wire(base)});
  grant=r.status==="approved";relatedAllowed=grant&&related;return r;
 }
 async function write(input:string,text:string){
  const p=normalize(input);await canWrite(p);
  if(typeof text!=="string"||text.includes("\0")||Buffer.byteLength(text)>512*1024)throw Error("Некорректное содержимое.");
  stage.set(p,{text,mode:base.get(p)?.mode??0o644});
 }
 async function read(input:string){
  const p=normalize(input);const entry=tracked.has(p)?stage.get(p):await liveEntry(p);
  if(!entry)throw Object.assign(Error("Файл не найден"),{code:"ENOENT"});return Buffer.from(entry.text);
 }
 /** Arbitrary shell runs only in a lazily created disposable copy. Routine
  * diagnostics never trigger this scan. All changed files are reconciled
  * against the captured originals before they enter the approval package. */
 async function runBash(command:string,opts:ShellOptions){
  check();
  const diagnostic=await remoteDiagnostic(command,root,opts);if(diagnostic)return diagnostic;
  if(process.platform!=="darwin")throw Error("Произвольный Bash удалённой среды требует macOS.");
  const temp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"tf-remote-bash-")));
  const copy=path.join(temp,"tree");await fs.mkdir(copy);
  type ManifestEntry={digest:string;mode:number;size:number};
  const ignored=(p:string)=>p.split("/").some(part=>part==="node_modules"||part===".taskflow-command-tmp"||protectedPath(part));
  const fileNames=async(directory:string,repo:boolean)=>{
   if(repo){
    const paths=(await git(directory,["ls-files","-z","--cached","--others","--exclude-standard","--","."])).split("\0").filter(Boolean);
    return [...new Set(paths)].filter(p=>!ignored(p));
   }
   const out:string[]=[];
   async function walk(dir:string){
    opts.signal?.throwIfAborted();
    for(const entry of await fs.readdir(dir,{withFileTypes:true})){
     const full=path.join(dir,entry.name),rel=path.relative(directory,full).split(path.sep).join("/");
     if(ignored(rel))continue;
     if(entry.isDirectory())await walk(full);
     else if(entry.isFile())out.push(rel);
     if(out.length>10000)throw Error("Слишком много файлов для копии команды. Выбери более узкую папку.");
    }
   }
   await walk(directory);return out;
  };
  const manifest=async(directory:string,repo:boolean,copyTarget?:string)=>{
   const map=new Map<string,ManifestEntry>();let bytes=0;
   const files=await fileNames(directory,repo);
   if(files.length>10000)throw Error("Слишком много файлов для копии команды.");
   for(const rel of files){
    opts.signal?.throwIfAborted();
    if(rel!==path.relative(directory,path.resolve(directory,rel))||rel.startsWith("..")||ignored(rel))throw Error("Некорректный путь в снимке.");
    const src=path.join(directory,rel),stat=await fs.lstat(src).catch((e:NodeJS.ErrnoException)=>e.code==="ENOENT"?null:Promise.reject(e));
    if(!stat||!stat.isFile()||stat.isSymbolicLink())continue;
    if(stat.nlink!==1)throw Error("Файл имеет дополнительные жёсткие ссылки: "+rel);
    if(await fs.realpath(src)!==src)throw Error("Ссылка в копии команды.");
    bytes+=stat.size;if(bytes>128*1024*1024)throw Error("Копия команды превысила 128 МиБ. Выбери более узкую папку.");
    const data=await fs.readFile(src);
    const after=await fs.lstat(src);
    if(data.length!==stat.size||after.size!==stat.size||after.ctimeMs!==stat.ctimeMs)throw Error("Файл изменился при подготовке команды: "+rel);
    const mode=stat.mode&0o777;
    map.set(rel,{digest:createHash("sha256").update(data).digest("hex"),mode,size:data.length});
    if(copyTarget){const dest=path.join(copyTarget,rel);await fs.mkdir(path.dirname(dest),{recursive:true});await fs.writeFile(dest,data,{mode});await fs.chmod(dest,mode);}
   }
   return map;
  };
  try{
   if(await revision(root)!==originalRevision)throw Error("Ревизия изменилась.");
   const originals=await manifest(root,!originalRevision.startsWith("directory:"),copy);
   // Overlay previously staged edits without touching the actual checkout.
   for(const p of tracked){
    const dst=path.join(copy,p),entry=stage.get(p);
    if(entry){await fs.mkdir(path.dirname(dst),{recursive:true});await fs.writeFile(dst,entry.text,{mode:entry.mode});await fs.chmod(dst,entry.mode);}
    else await fs.rm(dst,{force:true});
   }
   const before=await manifest(copy,false);
   const answer=await runIsolatedMacCommand(command,copy,root,opts);
   opts.signal?.throwIfAborted();
   if(answer.exitCode!==0)return answer; // unsuccessful commands cannot alter the pending package
   const after=await manifest(copy,false);
   const updates=new Map<string,Entry|undefined>();
   for(const p of new Set([...before.keys(),...after.keys()])){
    if(JSON.stringify(before.get(p))===JSON.stringify(after.get(p)))continue;
    if(grant&&!tracked.has(p)&&(!relatedAllowed||!originals.has(p)||!after.has(p)))throw Error("Создание, удаление или изменение за пределом пакета требует отдельного согласования: "+p);
    const entry=after.get(p);
    if(entry){
     if(entry.size>512*1024)throw Error("Команда изменила слишком большой текстовый файл: "+p);
     const data=await fs.readFile(path.join(copy,p));
     const text=new TextDecoder("utf-8",{fatal:true}).decode(data);
     if(text.includes("\0"))throw Error("Команда изменила двоичный файл: "+p);
     updates.set(p,{text,mode:entry.mode});
    }else updates.set(p,undefined);
    if(updates.size>50)throw Error("Команда изменила слишком много файлов для одного пакета.");
   }
   // Revalidate all sources before accepting a single update.
   for(const p of updates.keys())if(!tracked.has(p)){
    const live=await liveEntry(p),old=originals.get(p);
    if((!live)!==(!old)||(live&&old&&(digest(live.text)!==old.digest||live.mode!==old.mode)))throw Error("Исходный файл изменился во время команды: "+p);
   }
   if(new Set([...tracked,...updates.keys()]).size>50)throw Error("Команда расширила пакет за предел 50 файлов.");
   for(const p of updates.keys())await capture(p);
   for(const [p,entry]of updates)if(entry)stage.set(p,entry);else stage.delete(p);
   if(updates.size)opts.onData(Buffer.from("\nИзменения только в изолированном пакете: "+[...updates.keys()].join(", ")+". Для оригинала нужен taskflow_change_scope apply.\n"));
   return answer;
  }finally{await fs.rm(temp,{recursive:true,force:true});}
 }
 async function apply(reason:string){
  check();verifying=true;
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),"tf-remote-apply-"));
  try{
   if(await revision(root)!==originalRevision)throw Error("Ревизия оригинала изменилась.");
   const live=new Map<string,Entry>();
   for(const p of tracked){const entry=await liveEntry(p);if(entry)live.set(p,entry);}
   const freePaths:string[]=[];for(const p of tracked)if(await isFree(p))freePaths.push(p);
   const response=await options.request({action:"apply",reason,base:wire(base),stage:wire(stage),live:wire(live),freePaths});
   options.signal?.throwIfAborted();
   if(response.status!=="verified")return response;
   if(response.baseHash!==hash(base)||response.stageHash!==hash(stage))throw Error("Сервер подтвердил другой снимок.");
   const before=path.join(temp,"base"),after=path.join(temp,"stage"),repo=path.join(temp,"apply.git");
   await fs.mkdir(before);await fs.mkdir(after);
   for(const [dir,tree] of [[before,base],[after,stage]] as const)for(const [p,entry]of tree){
    const dst=path.join(dir,p);await fs.mkdir(path.dirname(dst),{recursive:true});await fs.writeFile(dst,entry.text,{mode:entry.mode});await fs.chmod(dst,entry.mode);
   }
   let patch="";
   try{patch=await git(temp,["diff","--no-index","--no-renames","--no-color","--no-ext-diff","--no-textconv","--","base","stage"]);}
   catch(e:any){if(e.code!==1||typeof e.stdout!=="string")throw Error("Не удалось сформировать патч.");patch=e.stdout;}
   if(patch){
    await git(temp,["init","--bare","-q",repo]);const patchPath=path.join(temp,"approved.patch");await fs.writeFile(patchPath,patch,{mode:0o600});
    const apply=(check:boolean)=>git(root,["--git-dir="+repo,"--work-tree="+root,"apply",...(check?["--check"]:[]),"-p2","--",patchPath]);
    const revalidate=async()=>{
     options.signal?.throwIfAborted();
     if(await revision(root)!==originalRevision)throw Error("Ревизия изменилась перед применением.");
     for(const p of tracked){const entry=await liveEntry(p);if(JSON.stringify(entry)!==JSON.stringify(base.get(p)))throw Error("Файл изменился после проверки: "+p);}
     for(const p of freePaths)if(!await isFree(p))throw Error("Документ стал частью защищённой области.");
    };
    await revalidate();
    await apply(true);
    await revalidate();
    // If the turn was stopped while awaiting the verifier or doing the
    // dry-run, do not start a mutation. Once git apply is actually in
    // flight, let it settle rather than kill it mid-write.
    options.signal?.throwIfAborted();
    await apply(false);
    for(const [p,e]of stage){if(JSON.stringify(base.get(p))===JSON.stringify(e))continue;const value=await liveEntry(p);if(value?.text!==e.text)throw Error("Итог не совпал: "+p);if(value.mode!==e.mode)await fs.chmod(await filename(p),e.mode);}
    for(const p of tracked)if(JSON.stringify(await liveEntry(p))!==JSON.stringify(stage.get(p)))throw Error("Проверка применения не прошла: "+p);
   }
   applied=true;return {status:"applied",changes:response.changes};
  }finally{verifying=false;await fs.rm(temp,{recursive:true,force:true});}
 }
 async function cancel(){check();await options.request({action:"cancel"});applied=true;stage.clear();}
 return {propose,write,read,apply,cancel,runBash,
  overlays:()=>applied?[]:[...tracked].filter(p=>JSON.stringify(base.get(p))!==JSON.stringify(stage.get(p))).map(p=>({relative:p,text:stage.get(p)?.text??null})),
  overlayRead:async(input:string)=>{const p=normalize(input);return tracked.has(p)?read(p):undefined;},canWrite:async(input:string)=>canWrite(normalize(input))};
}
