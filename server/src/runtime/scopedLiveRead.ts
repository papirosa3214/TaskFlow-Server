// Confirmed-mode inspection is observational only. Use literal argv and a
// clean environment, never a shell or the session's credentials. The normal
// native read/grep tools can inspect explicit paths without copying the tree.
import {execFile,spawn} from "node:child_process";
import {promisify} from "node:util";
import {createInterface} from "node:readline";
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync,realpathSync} from "node:fs";
import {open} from "node:fs/promises";
import {basename,isAbsolute,relative,resolve,sep} from "node:path";
import {protectedScopePath} from "./changeScopePolicy.js";

const env={PATH:"/usr/bin:/bin",LANG:"C",LC_ALL:"C",HOME:"/tmp"};
const exec=promisify(execFile);
const MAX_FILE_BYTES=32*1024*1024;
const sensitiveName=/^(?:\.git|\.aws|\.azure|\.kube|\.docker|\.netrc|\.npmrc|\.pypirc|\.password-store|gcloud|keychains?|secrets?|tokens?|credentials?|auth)(?:$|\.(?:json|ya?ml|toml|ini|txt|db|sqlite3?|conf|cfg)(?:\.|$))|^id_(?:rsa|dsa|ecdsa|ed25519)(?!\.pub$)|\.(?:session|sqlite3?|db)(?:$|[-.])/i;
const blockedRoots=["/proc","/sys","/dev","/run","/var/lib","/etc/ssl/private"];
const secretGlobs=[
 "!.git","!.git/**","!.env*","!.ssh","!.ssh/**","!.gnupg","!.gnupg/**",
 "!credentials*","!*.pem","!*.p12","!*.pfx","!*.key","!*.age",
 "!.aws","!.aws/**","!.azure","!.azure/**","!.kube","!.kube/**","!.docker","!.docker/**",
 "!.netrc","!.npmrc","!.pypirc","!.password-store","!.password-store/**","!gcloud","!gcloud/**",
 "!keychain","!keychain/**","!keychains","!keychains/**","!secrets","!secrets/**","!secret","!secret/**",
 "!tokens","!tokens/**","!token","!token/**","!auth","!auth/**","!credentials","!credentials/**",
 "!*.session","!*.db","!*.db-*","!*.sqlite","!*.sqlite3","!*.sqlite*",
 "!id_rsa","!id_dsa","!id_ecdsa","!id_ed25519",
 // The output validator is authoritative, even if a caller changes a glob.
 ...["credentials","secret","secrets","token","tokens","auth"].flatMap(n=>["json","yaml","yml","toml","ini","txt","conf","cfg"].map(ext=>"!"+n+"."+ext)),
];
const within=(root:string,path:string)=>path===root||path.startsWith(root+sep);
function deniedPath(path:string){
 return path==="/"||blockedRoots.some(root=>within(root,path))||
  protectedScopePath(path)||path.split(sep).some(part=>sensitiveName.test(part))||
  /^\/etc\/(?:shadow|gshadow|security\/opasswd)(?:$|[-.])/.test(path);
}

/** Absolute canonical path, no secret path components, links, or special files.
 * No following a final symlink or traversing one in a directory ancestor. */
export function safeHostReadPath(path:string,fileOnly=false):string{
 if(!isAbsolute(path)||/[\\\x00-\x1f\x7f]/.test(path)||path.split(sep).includes(".."))
  throw Error("Чтение: нужен точный абсолютный путь без .. и управляющих символов.");
 const absolute=resolve(path);
 if(deniedPath(absolute))throw Error("Чувствительный путь: чтение этим инструментом не допускается.");
 let current="";
 for(const part of absolute.split(sep).filter(Boolean)){
  current+=sep+part;
  const st=lstatSync(current);
  if(st.isSymbolicLink()||(current!==absolute&&!st.isDirectory()))
   throw Error("Чтение: символическая ссылка или неподдерживаемый путь.");
  if(current===absolute&&((fileOnly&&!st.isFile())||(!st.isFile()&&!st.isDirectory())||(st.isFile()&&st.nlink!==1)))
   throw Error("Чтение: нужен обычный файл или каталог без дополнительных ссылок.");
 }
 if(realpathSync(absolute)!==absolute)throw Error("Чтение: путь изменился.");
 return absolute;
}

/** O_NOFOLLOW prevents a last-component swap; the Linux descriptor identifies
 * the opened object before any contents can enter the model's context. */
export async function readSafeHostFile(path:string):Promise<Buffer>{
 const absolute=safeHostReadPath(path,true);
 const f=await open(absolute,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const st=await f.stat();
  if(!st.isFile()||st.nlink!==1||st.size>MAX_FILE_BYTES||
     realpathSync("/proc/self/fd/"+f.fd)!==absolute)
   throw Error("Чтение: неподдерживаемый, изменившийся или слишком большой файл.");
  // Bound allocation by the inspected size even if another process appends
  // to a log after f.stat(). Never allocate an unbounded live read.
  const buffer=Buffer.alloc(st.size);let used=0;
  while(used<buffer.length){
   const {bytesRead}=await f.read(buffer,used,buffer.length-used,used);
   if(!bytesRead)break;used+=bytesRead;
  }
  return buffer.subarray(0,used);
 }finally{await f.close();}
}

// Verify only the bytes we return from rg. No untrusted child-process
// output reaches the model if a path has raced to a link/secret between
// traversal and the final check. This costs a single bounded pread per line.
function verifiedGrepLine(path:string,offset:number,text:string):string|null{
 if(!Number.isSafeInteger(offset)||offset<0)return null;
 const prefix=text.slice(0,500);
 const expected=Buffer.from(prefix,"utf8");
 let fd:number|undefined;
 try{
  fd=openSync(safeHostReadPath(path,true),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const st=fstatSync(fd);
  if(!st.isFile()||st.nlink!==1||realpathSync("/proc/self/fd/"+fd)!==path||offset+expected.length>st.size)return null;
  const actual=Buffer.alloc(expected.length);
  return readSync(fd,actual,0,actual.length,offset)===actual.length&&actual.equals(expected)
   ?prefix.replace(/\r?\n$/,""):null;
 }catch{return null;}
 finally{if(fd!==undefined)closeSync(fd);}
}

export type HostRead={file:string;args:string[];pathCommand?:boolean};
/** Literal argv subset only. Anything else must use the existing protected
 * operation path; no interpretation of the command's intent by a model. */
export function hostReadCommand(command:string):HostRead|null{
 if(typeof command!=="string"||command.length>4096||/[\r\n]/.test(command))return null;
 const words=command.trim().split(/[ \t]+/);
 if(!words.every(w=>/^[\p{L}\p{N}_./:@%+=,-]+$/u.test(w)))return null;
 const [name,...args]=words,argv=args.join(" ");
 const exact=(...choices:string[])=>choices.includes(argv);
 if(name==="ls"||name==="stat"){
  let i=0;
  if(name==="ls")while(i<args.length&&/^-[ahl1d]+$/.test(args[i]))i++;
  if(args[i]==="--")i++;
  const paths=args.slice(i);
  if(paths.length>8||paths.some(p=>p.startsWith("-")||p.split("/").includes(".."))||
     (name==="stat"&&!paths.length))return null;
  return {file:"/usr/bin/"+name,args,pathCommand:true};
 }
 const allowed=name==="pwd"&&exact("")||
  name==="whoami"&&exact("")||
  name==="free"&&exact("","-h","-m","-b")||
  name==="uptime"&&exact("","-p","-s")||
  name==="hostname"&&exact("","-s","-f","-I")||
  name==="tailscale"&&exact("status","ip -4","ip -6")||
  name==="uname"&&exact("","-a","-r","-m","-s")||
  name==="df"&&exact("","-h","-hT","-Th","-T","-i")||
  name==="lsblk"&&exact("","-f","-J","-o NAME,SIZE,TYPE,MOUNTPOINTS")||
  name==="ip"&&exact("addr","a","addr show","address","address show","route","r","route show","-j address show","-j route show","link","link show","-br addr","-br address")||
  name==="ss"&&exact("-lnt","-lnu","-lntu","-lntp","-lntup","-tuln","-tulnp","-s")||
  name==="ping"&&args.length===3&&args[0]==="-c"&&/^[1-4]$/.test(args[1])&&/^[a-zA-Z0-9.:-]+$/.test(args[2])&&!args[2].startsWith("-")||
  name==="getent"&&args.length===2&&["hosts","ahosts","ahostsv4","ahostsv6"].includes(args[0])&&/^[a-zA-Z0-9.:-]+$/.test(args[1])&&!args[1].startsWith("-")||
  name==="ps"&&exact("-e","-eo pid,comm,%cpu,%mem,rss","-eo pid,comm,rss,%mem,%cpu","-eo pid,comm,rss,pcpu,pmem")||
  name==="systemctl"&&(/^(?:--user )?is-(?:active|enabled) [a-zA-Z0-9_.@:-]+\.(?:service|socket|timer|path)$/.test(argv));
 return allowed?{file:"/usr/bin/"+name,args}:null;
}
export async function executeHostRead(spec:HostRead,signal?:AbortSignal,timeout?:number,cwd="/"){
 // Reparse even internal calls; an untrusted spec must not widen the argv list.
 const parsed=hostReadCommand([basename(spec.file),...spec.args].join(" "));
 if(!parsed||parsed.file!==spec.file||JSON.stringify(parsed.args)!==JSON.stringify(spec.args))
  throw Error("Диагностика: команда не входит в безопасный набор.");
 const working=cwd==="/"?cwd:safeHostReadPath(cwd);
 let args=parsed.args;
 if(parsed.pathCommand){
  let i=0;while(i<args.length&&/^-[ahl1d]+$/.test(args[i]))i++;
  const flags=args.slice(0,i);if(args[i]==="--")i++;
  const paths=args.slice(i);
  args=[...flags,"--",...(paths.length?paths:["."]).map(path=>safeHostReadPath(resolve(working,path)))];
 }
 try{
  const r=await exec(parsed.file,args,{cwd:working,env:{...env,...(parsed.file==="/usr/bin/systemctl"&&args[0]==="--user"?
   {XDG_RUNTIME_DIR:"/run/user/"+process.getuid?.(),DBUS_SESSION_BUS_ADDRESS:"unix:path=/run/user/"+process.getuid?.()+"/bus"}:{})},
   encoding:"utf8",signal,timeout:Math.min(15000,Math.max(1000,(timeout??15)*1000)),maxBuffer:128*1024});
  return {output:r.stdout+r.stderr,exitCode:0};
 }catch(error:any){
  if(signal?.aborted)throw signal.reason;
  if(typeof error?.code!=="number")throw Error("Диагностика не завершилась: "+String(error?.code??"unknown"));
  return {output:String(error.stdout??"")+String(error.stderr??""),exitCode:error.code};
 }
}

/** rg never uses user config, follows no links, accepts only the schema's
 * options, ignores credential trees, and enforces a global result cap. */
export async function liveGrep(labelRoot:string|undefined,searchPath:string,args:any,signal?:AbortSignal){
 const search=safeHostReadPath(searchPath);
 const limit=args.limit as number,context=args.context as number;
 if(typeof args.pattern!=="string"||!args.pattern||args.pattern.length>2000)throw Error("grep: укажи непустой шаблон до 2000 символов.");
 if(args.glob!==undefined&&(typeof args.glob!=="string"||args.glob.length>500))throw Error("grep: неверный glob.");
 const flags=["--no-config","--json","--line-number","--color=never","--hidden","--no-follow","--max-filesize","32M",
  ...(args.ignoreCase?["--ignore-case"]:[]),...(args.literal?["--fixed-strings"]:[]),
  ...(args.glob?["--glob="+args.glob]:[]),...secretGlobs.map(g=>"--iglob="+g),
  "--context",String(context),"--",args.pattern,search];
 signal?.throwIfAborted();
 return new Promise<{content:{type:"text";text:string}[]}>((ok,fail)=>{
  const child=spawn("/usr/bin/rg",flags,{cwd:"/",env,stdio:["ignore","pipe","pipe"]});
  const reader=createInterface({input:child.stdout});
  let matches=0,bytes=0,rawBytes=0,over=false,done=false,stderr="",lastPath="",lastLine=0;
  const lines:string[]=[],paths=new Map<string,string|null>();
  const stop=()=>child.kill("SIGKILL");
  const timer=setTimeout(()=>{if(!done){done=true;stop();fail(Error("grep: поиск не завершился за 15 секунд; сузь папку."));}},15000);
  const abort=()=>{if(!done){done=true;clearTimeout(timer);stop();fail(signal?.reason??Error("Поиск отменён"));}};
  signal?.addEventListener("abort",abort,{once:true});if(signal?.aborted)abort();
  child.stdout.on("data",b=>{rawBytes+=b.length;if(rawBytes>2*1024*1024&&!done){over=true;stop();}});
  child.stderr.on("data",b=>{if(stderr.length<1200)stderr+=b.toString().slice(0,1200);});
  reader.on("line",line=>{
   if(done||over)return;
   let event:any;try{event=JSON.parse(line);}catch{return;}
   if(!["match","context"].includes(event.type))return;
   const path=event.data?.path?.text;if(typeof path!=="string"||!isAbsolute(path))return;
   if(!paths.has(path))try{
    const safe=safeHostReadPath(path,true);
    const privateStage=safe.split(sep).some(part=>part.startsWith("tf-scoped-stage-"));
    paths.set(path,within(search,safe)&&(!privateStage||(labelRoot&&within(labelRoot,safe)))?safe:null);
   }catch{paths.set(path,null);}
   const safe=paths.get(path);if(!safe)return;
   const n=event.data.line_number,t=event.data?.lines?.text;if(typeof n!=="number"||typeof t!=="string")return;
   const verified=verifiedGrepLine(safe,event.data.absolute_offset,t);if(verified===null)return;
   if(event.type==="match"){
    if(matches>=limit){over=true;stop();return;}
    matches++;lastPath=safe;lastLine=n;
   }else if(matches>=limit&&(safe!==lastPath||n>lastLine+context)){over=true;stop();return;}
   const name=labelRoot&&within(labelRoot,safe)?relative(labelRoot,safe):safe;
   const entry=name+(event.type==="match"?`:${n}: `:`-${n}- `)+verified;
   bytes+=Buffer.byteLength(entry)+1;
   if(bytes>32000){over=true;stop();return;}
   lines.push(entry);
  });
  child.once("error",error=>{clearTimeout(timer);signal?.removeEventListener("abort",abort);if(!done){done=true;fail(error);}});
  child.once("close",code=>{
   clearTimeout(timer);signal?.removeEventListener("abort",abort);if(done)return;done=true;
   if(!over&&code!==0&&code!==1)return fail(Error("grep: "+(stderr||"ошибка поиска")));
   ok({content:[{type:"text",text:lines.length?lines.join("\n")+(over?`\n[${limit} matches limit or output cap reached; narrow the pattern]`:""):"Совпадений нет."}]});
  });
 });
}
