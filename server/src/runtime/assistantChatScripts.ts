import {execFile} from "node:child_process";
import {lstat, readdir, readFile, realpath, stat} from "node:fs/promises";
import {basename, join, relative, resolve, sep} from "node:path";
import {promisify} from "node:util";
import {Type} from "typebox";
import type {Tool} from "./universalTaskflow.js";

import {ASSISTANT_SCRIPT,assistantScriptBrief,grepContextBrief,type GrepContextWindow} from "./assistantScriptBrief.js";
export {ASSISTANT_SCRIPT} from "./assistantScriptBrief.js";
const LIMIT = 64 * 1024;
const names = (name:string) => name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu,"");
const brief = (operation:string, output:unknown[]) => ({
  content:[{type:"text",text:assistantScriptBrief(operation,output)}],details:{script:true},
});

export async function runAssistantFilter(program:string, data:unknown, signal?:AbortSignal):Promise<string> {
  const serialized = JSON.stringify(data ?? null);
  if (!program.trim() || program.length > 3000 || Buffer.byteLength(serialized)>LIMIT)
    throw Error("Скрипт: 1–3000 символов jq, входные данные до 64 КиБ.");
  return runJqSerialized(program, serialized, signal);
}

async function runJqSerialized(program:string, serialized:string, signal?:AbortSignal):Promise<string> {
  if (!program.trim() || program.length > 3000)
    throw Error("Скрипт: 1–3000 символов jq.");
  signal?.throwIfAborted();
  return new Promise((ok,fail)=>{
    const child = execFile("/usr/bin/prlimit",[
      "--as=134217728","--cpu=2","--nofile=64","--",
      "/usr/bin/bwrap","--unshare-all","--unshare-user","--disable-userns","--die-with-parent",
      "--new-session","--clearenv","--cap-drop","ALL",
      "--ro-bind","/usr","/usr","--symlink","usr/lib","/lib","--symlink","usr/lib64","/lib64",
      "--size","1048576","--tmpfs","/tmp","--chdir","/tmp",
      "/usr/bin/jq","-L","/tmp","-c","--",program,
    ],{
      cwd:"/",env:{},timeout:3500,killSignal:"SIGKILL",maxBuffer:128*1024,signal,encoding:"utf8",
    },(error,stdout,stderr)=>{
      if(!error) return ok(stdout.trimEnd());
      if (signal?.aborted) return fail(signal.reason);
      if (error.code==="ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
        return fail(Error("Скрипт превысил внутренний лимит вывода. Верни совпадения или нужные строки, а не весь документ."));
      if (error.code==="ENOENT" || stderr.startsWith("bwrap:") || stderr.startsWith("prlimit:"))
        return fail(Error("Песочница скриптов недоступна. Запуска вне неё не будет."));
      fail(Error("Скрипт jq не выполнен: проверь синтаксис, тип входа и лимиты времени/вывода."));
    });
    child.stdin?.on("error",()=>{});
    child.stdin?.end(serialized+"\n");
  });
}

type Workspace = {name:string; cwd:string; branch:string|null};
type Scope = {root:string; projects:()=>{name:string;git:boolean;copy:boolean}[]; workspace?:Workspace|null; unavailable:boolean};
const gitExec = promisify(execFile);
const FILE_LIMIT = 16 * 1024 * 1024;
const GREP_FILE_MAX = 2 * 1024 * 1024;
const GREP_FILES_MAX = 500;
const GREP_MAX = 50;
const GREP_CONTEXT_MAX = 30;
const GREP_CONTEXT_MATCHES_MAX = 8;

async function scriptBase(scope:Scope):Promise<string> {
  if(scope.unavailable) throw Error("Рабочая папка проекта недоступна.");
  const base=await realpath(scope.workspace?.cwd ?? scope.root).catch(()=>null);
  const info=base ? await stat(base).catch(()=>null) : null;
  if(!base || !info?.isDirectory()) throw Error("Рабочая папка проекта недоступна.");
  return base;
}

async function scriptPath(scope:Scope, raw:string):Promise<{base:string;target:string;rel:string}> {
  if(!raw || raw.length>400) throw Error("Укажи путь к файлу или папке в рабочей папке проекта.");
  const base=await scriptBase(scope);
  const target=await realpath(resolve(base, raw)).catch(()=>null);
  if(!target || (target!==base && !target.startsWith(base+sep)))
    throw Error("Файл вне доступной рабочей папки: "+raw);
  return {base,target,rel:relative(base,target).split(sep).join("/")};
}

const SECRET_FILE=/[^/]*(?:secret|token|password|credential|private[_-]?key)[^/]*|[^/]*\.(?:pem|key|p12|pfx|age)$/i;
const SKIP_DIRS=new Set([".git","node_modules"]);
function skippedRel(rel:string):boolean {
  return rel.split("/").some(part=>part.startsWith(".")||SECRET_FILE.test(part));
}
function skipFsError(error:unknown):boolean {
  const code=(error as {code?:string}|null)?.code;
  return code==="EACCES"||code==="EPERM"||code==="ENOENT"||code==="ENOTDIR";
}
function globMatch(glob:string, rel:string):boolean {
  const patterns=glob.split(",").map(p=>p.trim()).filter(Boolean);
  if(!patterns.length) return true;
  const base=rel.split("/").at(-1)??rel;
  return patterns.some(pattern=>{
    const re=new RegExp("^"+pattern.replace(/[.+^${}()|[\]\\]/g,"\\$&").replace(/\*/g,".*").replace(/\?/g,".")+"$");
    return re.test(base)||re.test(rel);
  });
}

async function grepScript(scope:Scope, rawPath:string, pattern:string, globInput:unknown, limitInput:unknown, contextInput:unknown, signal?:AbortSignal) {
  if(!pattern || pattern.length>200) throw Error("Укажи шаблон поиска (1–200 символов).");
  let re:RegExp;
  try { re=new RegExp(pattern,"u"); } catch { throw Error("Некорректный шаблон поиска."); }
  if(globInput!==undefined && (typeof globInput!=="string" || globInput.length>100)) throw Error("glob — строка до 100 символов.");
  const glob=typeof globInput==="string" ? globInput : "";
  if(contextInput!==undefined && (!Number.isSafeInteger(contextInput) || Number(contextInput)<0 ||
     Number(contextInput)>GREP_CONTEXT_MAX)) throw Error("context — целое число от 0 до 30.");
  const context=Number(contextInput??0);
  const max=context ? GREP_CONTEXT_MATCHES_MAX : GREP_MAX;
  const limit=Number.isSafeInteger(limitInput) ? Math.min(max,Math.max(1,Number(limitInput))) : context?3:GREP_MAX;
  const {base,target}=await scriptPath(scope,rawPath);
  const matches:Array<{path:string;line:number;text:string}>= [];
  const windows:GrepContextWindow[]=[];
  let files=0, truncated=false;
  const visit=async(file:string):Promise<void>=>{
    if(truncated || matches.length>=limit) return;
    signal?.throwIfAborted();
    let info;
    try { info=await lstat(file); } catch(error) { if(skipFsError(error)) return; throw error; }
    if(info.isSymbolicLink()) return;
    const rel=relative(base,file).split(sep).join("/");
    if(rel && skippedRel(rel)) return;
    if(info.isDirectory()) {
      if(SKIP_DIRS.has(basename(file))) return;
      let entries;
      try { entries=(await readdir(file,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name)); }
      catch(error) { if(skipFsError(error)) return; throw error; }
      for(const entry of entries) {
        if(truncated || matches.length>=limit) break;
        if(entry.isSymbolicLink()) continue;
        try { await visit(join(file,entry.name)); }
        catch(error) { if(!skipFsError(error)) throw error; }
      }
      return;
    }
    if(!info.isFile() || info.size>GREP_FILE_MAX) return;
    if(glob && !globMatch(glob,rel)) return;
    files++;
    if(files>GREP_FILES_MAX) { truncated=true; return; }
    let text:string;
    try { text=await readFile(file,"utf8"); }
    catch(error) { if(skipFsError(error)) return; throw error; }
    if(text.includes("\0")) return;
    const lines=text.split(/\r?\n/);
    const ranges:Array<{start_line:number;end_line:number;match_lines:number[]}>= [];
    for(let i=0;i<lines.length;i++) {
      if(!re.test(lines[i])) continue;
      matches.push({path:rel,line:i+1,text:context ? "" : lines[i].trim().slice(0,240)});
      if(context){
        const line=i+1,start_line=Math.max(1,line-context),end_line=Math.min(lines.length,line+context);
        const previous=ranges.at(-1);
        if(previous && start_line<=previous.end_line+1){
          previous.end_line=Math.max(previous.end_line,end_line);
          previous.match_lines.push(line);
        } else ranges.push({start_line,end_line,match_lines:[line]});
      }
      if(matches.length>=limit) { truncated=true; break; }
    }
    for(const range of ranges) windows.push({path:rel,...range,
      text:lines.slice(range.start_line-1,range.end_line).join("\n")});
  };
  await visit(target);
  return {matches,files,truncated,windows};
}

async function jqFileScript(scope:Scope, rawPath:string, program:string, signal?:AbortSignal):Promise<string> {
  if(!program.trim() || program.length>3000) throw Error("Скрипт: 1–3000 символов jq.");
  const {base,target,rel}=await scriptPath(scope,rawPath);
  if(rel && skippedRel(rel)) throw Error("Файл недоступен.");
  const info=await stat(target);
  if(!info.isFile()) throw Error("Укажи файл, а не папку.");
  if(info.size>FILE_LIMIT) throw Error("Файл больше 16 МиБ — сузь выборку через grep или jq_file.");
  let data:unknown;
  try { data=JSON.parse(await readFile(target,"utf8")); }
  catch { throw Error("Файл не JSON: используй operation=grep или read с offset/limit."); }
  return runJqSerialized(program,JSON.stringify(data),signal);
}
async function locateProject(scope:Scope, project:string, signal?:AbortSignal) {
  const wanted=names(project);
  if(!wanted || scope.unavailable) throw Error("Укажи название доступного проекта.");
  const workspace=scope.workspace;
  const list = workspace
    ? [{name:workspace.name,git:true,copy:false}].filter(p=>[p.name,p.name.split("/").at(-1)].some(n=>!!n&&names(n)===wanted))
    : scope.projects().filter(p=>p.git && names(p.name)===wanted);
  if(list.length!==1) return {status:list.length?"multiple":"not_found",matches:list.map(p=>p.name)};
  const picked=list[0];
  const root=await realpath(scope.root);
  const target=resolve(workspace?.cwd ?? join(root,picked.name));
  if ((await realpath(target))!==target || (!workspace && !target.startsWith(root+"/"))) return {status:"unavailable"};
  // No external worktree pointers or local git config hooks are run by the status probe.
  const gitDir=await lstat(join(target,".git")).catch(()=>null);
  if(!gitDir?.isDirectory() || gitDir.isSymbolicLink())
    return {status:"found",path:target,branch:workspace?.branch??null,git_status:"not_checked"};
  const git=async(args:string[]) => (await gitExec("/usr/bin/git",[
    "--no-optional-locks","--no-pager","-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null",...args,
  ],{cwd:target,env:{PATH:"/usr/bin:/bin",GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1",
    GIT_ATTR_NOSYSTEM:"1",GIT_TERMINAL_PROMPT:"0",GIT_NO_LAZY_FETCH:"1"},timeout:1900,
    maxBuffer:LIMIT,signal,encoding:"utf8"})).stdout.trimEnd();
  try {
    if(await git(["rev-parse","--show-toplevel"])!==target) return {status:"unavailable"};
    const branch=await git(["rev-parse","--abbrev-ref","HEAD"]);
    const config=await git(["config","--name-only","--list"]);
    if(config.split("\n").some(k=>/^filter\..*\.(?:clean|process)$/i.test(k)))
      return {status:"found",path:target,branch,git_status:"not_checked"};
    const changed=await git(["status","--porcelain=v1","--untracked-files=normal","--ignore-submodules=all"]);
    return {status:"found",path:target,branch,git_status:changed?"dirty":"clean"};
  } catch {
    signal?.throwIfAborted();
    return {status:"found",path:target,branch:workspace?.branch??null,git_status:"not_checked"};
  }
}

export function assistantScriptTools(tools:Tool[], scope:Scope):Tool[] {
  let active=false;
  const tool:Tool = {
    name:ASSISTANT_SCRIPT,
    description:"Готовый скрипт без оболочки. locate_project (project) — путь, ветка и статус Git проекта. grep (path, pattern, glob?, limit?, context?) — искать строки в файле/папке. Для поиска по коду укажи context:8, limit:3: вернёт целые участки вокруг совпадений, с точными start_line/end_line, без повторного read. Пересечения объединяются. context=0 — только короткие совпадения. jq_file (path, program) — прогнать jq-программу по JSON-файлу и вернуть только результат. jq (program, input) — то же для небольших данных, уже полученных в контекст (до 64 КиБ). Не читай большие файлы через read целиком: фильтруй здесь или читай нужный фрагмент read с offset/limit. Краткий режим ограничен 8 позициями и 1100 символами JSON; контекстный поиск — до 3800 символов, невместившийся участок явно помечен omitted. Сохраняй path, file_id, line/start_line/end_line.",
    parameters:Type.Object({
      operation:Type.Union([Type.Literal("locate_project"),Type.Literal("grep"),Type.Literal("jq_file"),Type.Literal("jq")]),
      project:Type.Optional(Type.String({minLength:1,maxLength:160})),
      path:Type.Optional(Type.String({minLength:1,maxLength:400})),
      pattern:Type.Optional(Type.String({minLength:1,maxLength:200})),
      glob:Type.Optional(Type.String({minLength:1,maxLength:100})),
      limit:Type.Optional(Type.Integer({minimum:1,maximum:GREP_MAX})),
      context:Type.Optional(Type.Integer({minimum:0,maximum:GREP_CONTEXT_MAX,description:"Строк до/после совпадения. Для кода обычно 8; без context — краткий поиск."})),
      program:Type.Optional(Type.String({minLength:1,maxLength:3000})),
      input:Type.Optional(Type.Unknown()),
    },{additionalProperties:false}),
    async execute(_id,args,signal) {
      signal?.throwIfAborted();
      if(active) throw Error("Дождись завершения текущего скрипта.");
      active=true;
      try {
        if(args?.operation==="locate_project" && typeof args.project==="string" && args.project.length<=160 &&
           args.program===undefined && args.input===undefined) return brief("locate_project",[await locateProject(scope,args.project,signal)]);
        if(args?.operation==="grep" && typeof args.path==="string" && typeof args.pattern==="string"){
          const result=await grepScript(scope,args.path,args.pattern,args.glob,args.limit,args.context,signal);
          return Number(args.context??0)>0
            ? {content:[{type:"text",text:grepContextBrief(result)}],details:{script:true}}
            : brief("grep",[result]);
        }
        if(args?.operation==="jq_file" && typeof args.path==="string" && typeof args.program==="string") {
          const output=await jqFileScript(scope,args.path,args.program,signal);
          return brief("jq_file",output ? output.split("\n").map(line=>JSON.parse(line)) : []);
        }
        if(args?.operation==="jq" && typeof args.program==="string" && args.path===undefined) {
          const output=await runAssistantFilter(args.program,args.input,signal);
          return brief("jq",output ? output.split("\n").map(line=>JSON.parse(line)) : []);
        }
        throw Error("Укажи locate_project, grep (path, pattern), jq_file (path, program) или jq (program, input).");
      } finally {
        active=false;
      }
    },
  };
  return [...tools.filter(t=>t.name!=="bash"),tool];
}
