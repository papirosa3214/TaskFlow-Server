import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readFile, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { Type } from "typebox";
import { Check, Errors } from "typebox/value";
import type { Tool } from "./universalTaskflow.js";
import { projectDiagnostics } from "./assistantProjectDiagnostics.js";
import { safeReviewDiagnostic } from "./chatReviewDiagnostics.js";

type Workspace = {cwd:string;chatId:string;branch?:string|null};
type Git = (args:string[],signal?:AbortSignal)=>Promise<string>;
type Verify = (cwd:string)=>Promise<void>;
type Systemctl = (args:string[],signal?:AbortSignal)=>Promise<string>;
type Diagnostics = ReturnType<typeof projectDiagnostics>;
type Deps = {system?:Systemctl;diagnostics?:Diagnostics};
const exec = promisify(execFile);
const recipes = ["build","test","start","preview","deploy"] as const;
type Recipe = typeof recipes[number];
const legacyActions = ["git_remote","git_fetch","git_switch_main","git_commit","git_push","run","status","check","stop","services","logs","health","restart"] as const;
const actions = ["list", ...legacyActions] as const;
const unitName = /^[a-zA-Z0-9_.@-]+\.service$/u;
const systemctl:Systemctl=async(args,signal)=>(await exec("/usr/bin/systemctl",args,{
  signal,timeout:6000,maxBuffer:256*1024,env:{...process.env,SYSTEMD_COLORS:"0",SYSTEMD_PAGER:""},
})).stdout;

type FieldSpec =
  | {name:string; type:"string"; description:string; required?:boolean; maxLength?:number; pattern?:string}
  | {name:string; type:"string[]"; description:string; required?:boolean; maxLength?:number; maxItems?:number}
  | {name:string; type:"integer"; description:string; required?:boolean; minimum?:number; maximum?:number}
  | {name:string; type:"choice"; description:string; required?:boolean; choices:readonly string[]}
  | {name:string; type:"boolean"; description:string; required?:boolean};

type Availability = {available:boolean; reason?:string};
type OperationContext = {
  workspace:Workspace;
  git:Git;
  diagnose:Diagnostics;
  runSystemctl:Systemctl;
  runRecipe:(recipe:Recipe)=>Promise<unknown>;
  signal?:AbortSignal;
};
type Operation = {
  id:string;
  description:string;
  fields:readonly FieldSpec[];
  available?:(ctx:OperationContext)=>Promise<Availability>|Availability;
  run:(args:Record<string, any>, ctx:OperationContext)=>Promise<unknown>;
};

function fieldSchema(field:FieldSpec):any {
  switch(field.type) {
    case "string":
      return Type.String({
        ...(field.maxLength===undefined?{}:{maxLength:field.maxLength}),
        ...(field.pattern===undefined?{}:{pattern:field.pattern}),
      });
    case "string[]":
      return Type.Array(Type.String({maxLength:field.maxLength??300}),{
        ...(field.maxItems===undefined?{}:{maxItems:field.maxItems}),
      });
    case "integer":
      return Type.Integer({
        ...(field.minimum===undefined?{}:{minimum:field.minimum}),
        ...(field.maximum===undefined?{}:{maximum:field.maximum}),
      });
    case "choice":
      return Type.Union(field.choices.map(choice=>Type.Literal(choice)));
    case "boolean":
      return Type.Boolean();
  }
}
function operationSchema(fields:readonly FieldSpec[]):any {
  return Type.Object(Object.fromEntries(fields.map(field=>[
    field.name,
    field.required ? fieldSchema(field) : Type.Optional(fieldSchema(field)),
  ])),{additionalProperties:false});
}
function fieldSummary(field:FieldSpec) {
  return {
    name:field.name,
    type:field.type==="choice" ? "string" : field.type,
    required:Boolean(field.required),
    description:field.description,
    ...(field.type==="choice" ? {choices:[...field.choices]} : {}),
  };
}

// Only a named, non-protected feature branch may be changed or published.
async function requireWorkingBranch(ctx:OperationContext):Promise<string> {
  const branch=await ctx.git(["rev-parse","--abbrev-ref","HEAD"]);
  if (!branch || /^(main|master|HEAD)$/iu.test(branch) || branch.startsWith("-") || /[\r\n]/u.test(branch))
    throw Error("Сначала создай отдельную рабочую ветку от актуального main: git switch -c fix/<название>. Прямой коммит и push main запрещены; затем открой Pull Request.");
  await ctx.git(["check-ref-format","--branch",branch]);
  return branch;
}
function commitFiles(files: unknown): string[] {
  if (!Array.isArray(files) || !files.length || files.length > 100) throw Error("Укажи файлы для коммита (files).");
  return files.map(file => {
    if (typeof file !== "string" || !file || file.length > 300 || file.startsWith("-") || file.startsWith("/") ||
        file === "." || /[\\*?[\]{}\n\r]/u.test(file) ||
        file.split("/").some(part => part === ".." || part === ""))
      throw Error("Недопустимый путь файла для коммита: " + String(file));
    return file;
  });
}
type Job = {cwd:string;child:ChildProcess; state:"running"|"stopping"|"done"|"failed"; exitCode:number|null; log:string};
const jobs = new Map<string,Job>();

async function verifyWorkspace(cwd:string) {
  if (!path.isAbsolute(cwd) || await realpath(cwd)!==cwd || !(await lstat(cwd)).isDirectory())
    throw Error("Рабочая папка проекта недоступна.");
}

async function projectRecipe(cwd:string, recipe:Recipe) {
  const manifest = await lstat(path.join(cwd,"package.json")).catch(()=>null);
  if (manifest?.isFile() && !manifest.isSymbolicLink() && manifest.size<1024*1024) {
    const pkg=JSON.parse(await readFile(path.join(cwd,"package.json"),"utf8"));
    if (typeof pkg.scripts?.[recipe]==="string" && pkg.scripts[recipe].trim())
      return {file:"npm",args:["--silent","run",recipe]};
  }
  if (recipe==="preview") {
    const preview=await lstat(path.join(cwd,"preview.mjs")).catch(()=>null);
    if (preview?.isFile() && !preview.isSymbolicLink()) return {file:process.execPath,args:["preview.mjs"]};
  }
  throw Error("В проекте нет штатного скрипта "+recipe+".");
}

function jobResult(job:Job) {
  return {cwd:job.cwd,state:job.state,exit_code:job.exitCode,log:job.log};
}

async function runRecipe(workspace:Workspace, recipe:Recipe) {
  const key=workspace.chatId;
  const previous=jobs.get(key);
  if (previous?.state==="running" || previous?.state==="stopping") {
    if (previous.cwd!==workspace.cwd) throw Error("В этом чате уже запущен другой проект.");
    return jobResult(previous);
  }
  const {file,args}=await projectRecipe(workspace.cwd,recipe);
  if ([...jobs.values()].filter(job=>job.state==="running" || job.state==="stopping").length>=4)
    throw Error("Дождись завершения текущих запусков.");
  const child=spawn(file,args,{
    cwd:workspace.cwd,stdio:["ignore","pipe","pipe"],shell:false,detached:true,
    env:{PATH:process.env.PATH,HOME:process.env.HOME,LANG:process.env.LANG},
  });
  const job:Job={cwd:workspace.cwd,child,state:"running",exitCode:null,log:""};
  jobs.set(key,job);
  const append=(data:Buffer|string)=>{job.log=(job.log+data.toString()).slice(-8000);};
  child.stdout?.on("data",append);
  child.stderr?.on("data",append);
  child.on("error",error=>{job.state="failed";append(error.message);});
  child.on("exit",code=>{job.exitCode=code;job.state=code===0?"done":"failed";});
  const timeout=setTimeout(()=>stopJob(job),40*60_000);
  timeout.unref();
  child.once("close",()=>{clearTimeout(timeout);});
  if (jobs.size>64) {
    const oldest=[...jobs].find(([,candidate])=>candidate.state==="done" || candidate.state==="failed");
    if (oldest) jobs.delete(oldest[0]);
  }
  return jobResult(job);
}

function stopJob(job:Job) {
  if (job.state!=="running" || !job.child.pid) return;
  job.state="stopping";
  const pid=job.child.pid;
  try { process.kill(-pid,"SIGTERM"); } catch { job.state="failed"; return; }
  const timer=setTimeout(()=>{if(job.state==="stopping")try {process.kill(-pid,"SIGKILL");} catch { /* process exited */ }},5000);
  timer.unref();
  job.child.once("close",()=>clearTimeout(timer));
}

const recipeDescriptions:Record<Recipe,string> = {
  build:"Собрать проект штатным скриптом package.json: npm run build.",
  test:"Запустить тесты проекта штатным скриптом package.json: npm run test.",
  start:"Запустить проект штатным скриптом package.json: npm run start.",
  preview:"Запустить предпросмотр: npm run preview или preview.mjs.",
  deploy:"Запустить штатный deploy из package.json проекта.",
};

export function assistantProjectTool(workspace:Workspace, git?:Git, verify:Verify=verifyWorkspace, deps:Deps={}):Tool {
  const diagnose=deps.diagnostics ?? projectDiagnostics(workspace.cwd);
  const runSystemctl=deps.system ?? systemctl;
  const gitCommand:Git=git ?? (async(args,signal)=>(await exec("/usr/bin/git",[
    "-c","core.hooksPath=/dev/null",...args,
  ],{cwd:workspace.cwd,signal,timeout:30_000,maxBuffer:256*1024,env:{...process.env,GIT_TERMINAL_PROMPT:"0"}})).stdout.trim());
  const operationList:Operation[] = [
    {
      id:"git_remote",
      description:"Настроить origin на GitHub: repository вида OWNER/REPO. Только для обычной копии без ветки карточки.",
      fields:[{name:"repository",type:"string",required:true,maxLength:200,pattern:"^[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+$",description:"Репозиторий GitHub в виде OWNER/REPO."}],
      available:ctx=>ctx.workspace.branch ? {available:false,reason:"Проект открыт в ветке карточки: менять origin нельзя."} : {available:true},
      async run({repository},ctx) {
        if (ctx.workspace.branch || typeof repository!=="string" || !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/u.test(repository) ||
            repository.split("/")[1].startsWith(".")) throw Error("Укажи OWNER/REPO отдельного проекта GitHub.");
        return ctx.git(["remote","set-url","origin","https://github.com/"+repository+".git"]);
      },
    },
    {
      id:"git_fetch",
      description:"Получить main из origin на GitHub (без тегов).",
      fields:[],
      async run(_args,ctx) {
        const origin=await ctx.git(["remote","get-url","origin"]);
        if (!/^https:\/\/github\.com\/[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/u.test(origin))
          throw Error("Для fetch нужен origin на github.com по HTTPS.");
        return ctx.git(["fetch","--no-tags","origin","refs/heads/main:refs/remotes/origin/main"]);
      },
    },
    {
      id:"git_switch_main",
      description:"Переключиться на main и обновить fast-forward; нужна чистая обычная копия.",
      fields:[],
      available:ctx=>ctx.workspace.branch ? {available:false,reason:"Для перехода на main нужна чистая обычная копия проекта."} : {available:true},
      async run(_args,ctx) {
        if (ctx.workspace.branch || await ctx.git(["status","--porcelain"])) throw Error("Для перехода на main нужна чистая обычная копия проекта.");
        await ctx.git(["rev-parse","--verify","refs/remotes/origin/main"]);
        const local=await ctx.git(["branch","--list","main"]);
        if (local) {
          await ctx.git(["merge-base","--is-ancestor","main","origin/main"]);
          await ctx.git(["switch","main"]);
          await ctx.git(["merge","--ff-only","origin/main"]);
        } else await ctx.git(["switch","--create","main","--no-track","origin/main"]);
        return ctx.git(["rev-parse","--short","HEAD"]);
      },
    },
    {
      id:"git_commit",
      description:"Закоммитить только перечисленные файлы (message и files) в отдельной рабочей ветке проекта; main запрещён.",
      fields:[
        {name:"message",type:"string",required:true,maxLength:2000,description:"Сообщение коммита."},
        {name:"files",type:"string[]",required:true,maxLength:300,maxItems:100,description:"Пути файлов относительно корня проекта."},
      ],
      available:ctx=>ctx.workspace.branch ? {available:false,reason:"Для коммита нужна обычная копия проекта, не ветка карточки."} : {available:true},
      async run({message,files},ctx) {
        if (ctx.workspace.branch) throw Error("Для коммита нужна обычная копия проекта, не ветка карточки.");
        const text=typeof message==="string" ? message.trim() : "";
        if (!text) throw Error("Укажи сообщение коммита (message).");
        const paths=commitFiles(files);
        await requireWorkingBranch(ctx);
        await ctx.git(["add","-A","--",...paths]);
        return ctx.git(["commit","-m",text,"--",...paths]);
      },
    },
    {
      id:"git_push",
      description:"Отправить текущую рабочую ветку в GitHub для Pull Request; прямой push main запрещён.",
      fields:[],
      async run(_args,ctx) {
        const origin=await ctx.git(["remote","get-url","origin"]);
        if (!/^https:\/\/github\.com\/[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/u.test(origin))
          throw Error("Для push нужен origin на github.com по HTTPS.");
        const branch=await requireWorkingBranch(ctx);
        const output=await ctx.git(["push","origin","HEAD:refs/heads/"+branch]);
        return [output,"Ветка "+branch+" опубликована. Открой Pull Request в main и дождись CI и ревью."].filter(Boolean).join("\n");
      },
    },
    ...recipes.map((recipe):Operation=>({
      id:recipe,
      description:recipeDescriptions[recipe],
      fields:[],
      async available(ctx) {
        try {
          await projectRecipe(ctx.workspace.cwd,recipe);
          return {available:true};
        } catch(error) {
          return {available:false,reason:safeReviewDiagnostic((error as Error).message)};
        }
      },
      run:(_args,ctx)=>ctx.runRecipe(recipe),
    })),
    {
      id:"status",
      description:"Состояние своего запуска в этом чате: state, exit_code, log.",
      fields:[],
      async run(_args,ctx) {
        const candidate=jobs.get(ctx.workspace.chatId);
        const job=candidate?.cwd===ctx.workspace.cwd ? candidate : undefined;
        return job ? jobResult(job) : {state:"idle"};
      },
    },
    {
      id:"check",
      description:"Проверить свой запуск: состояние, короткий лог и локальный HTTP (port, path).",
      fields:[
        {name:"port",type:"integer",minimum:1,maximum:65535,description:"Порт локального HTTP."},
        {name:"path",type:"string",maxLength:180,description:"Локальный путь, например /api/health."},
      ],
      async run({port,path:route},ctx) {
        const candidate=jobs.get(ctx.workspace.chatId);
        const job=candidate?.cwd===ctx.workspace.cwd ? candidate : undefined;
        if (!job) return {state:"idle"};
        const summary={state:job.state,exit_code:job.exitCode,log_tail:safeReviewDiagnostic(job.log.slice(-600),true)};
        let http:unknown;
        if (job.state==="running" && job.child.pid) {
          try {
            http=await ctx.diagnose("health",{pid:job.child.pid,port:port as number|undefined,path:route??"/"},ctx.signal);
          } catch(error) {
            ctx.signal?.throwIfAborted();
            http={status:"not_confirmed",reason:safeReviewDiagnostic((error as Error).message)};
          }
        }
        return {...summary,...(http===undefined?{}:{local_http:http})};
      },
    },
    {
      id:"stop",
      description:"Остановить свой запуск в этом чате.",
      fields:[],
      available:ctx=>{
        const candidate=jobs.get(ctx.workspace.chatId);
        return candidate?.cwd===ctx.workspace.cwd ? {available:true} : {available:false,reason:"В этом чате нет запуска."};
      },
      async run(_args,ctx) {
        const candidate=jobs.get(ctx.workspace.chatId);
        const job=candidate?.cwd===ctx.workspace.cwd ? candidate : undefined;
        if (!job) throw Error("В этом чате нет запуска.");
        stopJob(job);
        return jobResult(job);
      },
    },
    {
      id:"services",
      description:"Список сервисов systemd, относящихся к выбранной рабочей папке (manager: user или system).",
      fields:[
        {name:"unit",type:"string",maxLength:200,description:"Имя сервиса .service (необязательно)."},
        {name:"manager",type:"choice",choices:["user","system"],description:"Менеджер systemd: user или system."},
      ],
      async run({unit,manager},ctx) {
        const job=jobs.get(ctx.workspace.chatId);
        const pid=job?.cwd===ctx.workspace.cwd && job.state==="running" ? job.child.pid : undefined;
        return ctx.diagnose("services",{unit,manager,pid},ctx.signal);
      },
    },
    {
      id:"logs",
      description:"Журнал сервиса проекта (unit из services, manager): последние 25 строк.",
      fields:[
        {name:"unit",type:"string",maxLength:200,description:"Имя сервиса .service из services."},
        {name:"manager",type:"choice",choices:["user","system"],description:"Менеджер systemd: user или system."},
      ],
      async run({unit,manager},ctx) {
        const job=jobs.get(ctx.workspace.chatId);
        const pid=job?.cwd===ctx.workspace.cwd && job.state==="running" ? job.child.pid : undefined;
        return ctx.diagnose("logs",{unit,manager,pid},ctx.signal);
      },
    },
    {
      id:"health",
      description:"Проверить HTTP на локальном порту проекта (unit или свой запуск; port, path).",
      fields:[
        {name:"unit",type:"string",maxLength:200,description:"Имя сервиса .service из services."},
        {name:"manager",type:"choice",choices:["user","system"],description:"Менеджер systemd: user или system."},
        {name:"port",type:"integer",minimum:1,maximum:65535,description:"Порт локального HTTP."},
        {name:"path",type:"string",maxLength:180,description:"Локальный путь, например /api/health."},
      ],
      async run({unit,manager,port,path:route},ctx) {
        const job=jobs.get(ctx.workspace.chatId);
        const pid=job?.cwd===ctx.workspace.cwd && job.state==="running" ? job.child.pid : undefined;
        return ctx.diagnose("health",{unit,manager,port,path:route,pid},ctx.signal);
      },
    },
    {
      id:"restart",
      description:"Перезапустить сервис проекта без ожидания завершения (unit из services, manager).",
      fields:[
        {name:"unit",type:"string",required:true,maxLength:200,description:"Имя сервиса .service из services."},
        {name:"manager",type:"choice",choices:["user","system"],description:"Менеджер systemd: user или system."},
      ],
      async run({unit,manager},ctx) {
        const managerName=manager??"user";
        if(managerName!=="user" && managerName!=="system") throw Error("Укажи менеджер systemd: user или system.");
        if(typeof unit!=="string" || !unit) throw Error("Укажи unit сервиса из services.");
        if(!unitName.test(unit) || unit.startsWith("-")) throw Error("Некорректное имя сервиса.");
        const services=await ctx.diagnose("services",{manager:managerName},ctx.signal);
        if(!Array.isArray(services) || !services.some(service=>service.unit===unit))
          throw Error("Сервис не относится к выбранной рабочей папке.");
        const scope=managerName==="user" ? ["--user"] : [];
        await ctx.runSystemctl([...scope,"restart","--no-block",unit],ctx.signal);
        return {unit,manager:managerName,restart:"scheduled"};
      },
    },
  ];
  const operationById=new Map(operationList.map(operation=>[operation.id,operation]));
  const schemaById=new Map(operationList.map(operation=>[operation.id,operationSchema(operation.fields)]));
  const context=(signal?:AbortSignal):OperationContext=>({
    workspace,git:(args)=>gitCommand(args,signal),diagnose,runSystemctl,
    runRecipe:(recipe)=>runRecipe(workspace,recipe),signal,
  });
  const runOperation=async(id:string, rawArgs:unknown, signal?:AbortSignal)=>{
    const operation=operationById.get(id);
    if(!operation) throw Error("Неизвестная операция проекта: "+id+". Доступные: "+[...operationById.keys()].join(", ")+".");
    if(rawArgs!==undefined && (typeof rawArgs!=="object" || rawArgs===null || Array.isArray(rawArgs)))
      throw Error("args операции должны быть объектом.");
    const args=(rawArgs ?? {}) as Record<string, unknown>;
    const schema=schemaById.get(id)!;
    if(!Check(schema,args)){
      const issues=[...Errors(schema,args)].slice(0,4).map((error:any)=>`${error.instancePath||error.path||"/"}: ${error.message}`).join("; ");
      throw Error("Неверные аргументы операции "+id+": "+issues);
    }
    return operation.run(args,context(signal));
  };
  return {
    name:"taskflow_project_run",
    description:"Управляемые операции проекта на сервере .110 без shell. list — какие операции доступны и почему недоступны (id, description, parameters, available, reason). run с id и args — выполнить зарегистрированную операцию; новые операции появляются в list автоматически. Операции: git_remote, git_fetch, git_switch_main, git_commit, git_push, build, test, start, preview, deploy, status, check, stop, services, logs, health, restart. Устаревшие прямые action сохранены для совместимости: run с recipe запускает build/test/start/preview/deploy.",
    parameters:Type.Object({
      action:Type.Union(actions.map(action=>Type.Literal(action))),
      id:Type.Optional(Type.String({minLength:1,maxLength:80,pattern:"^[a-zA-Z0-9_]+$"})),
      args:Type.Optional(Type.Object({},{additionalProperties:true})),
      repository:Type.Optional(Type.String({pattern:"^[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+$"})),
      message:Type.Optional(Type.String({maxLength:2000})),
      files:Type.Optional(Type.Array(Type.String({maxLength:300}),{maxItems:100})),
      recipe:Type.Optional(Type.Union(recipes.map(recipe=>Type.Literal(recipe)))),
      unit:Type.Optional(Type.String({maxLength:200})),
      manager:Type.Optional(Type.Union([Type.Literal("user"),Type.Literal("system")])),
      port:Type.Optional(Type.Integer({minimum:1,maximum:65535})),
      path:Type.Optional(Type.String({maxLength:180})),
    },{additionalProperties:false}),
    async execute(_id,{action,repository,message,files,recipe,unit,manager,port,path:route,id,args},signal){
      signal?.throwIfAborted();
      await verify(workspace.cwd);
      let result:unknown;
      if(action==="list") {
        const operations=[];
        for(const operation of operationList) {
          let availability:Availability={available:true};
          if(operation.available) {
            try { availability=await operation.available(context(signal)); }
            catch(error) { availability={available:false,reason:safeReviewDiagnostic((error as Error).message)}; }
          }
          operations.push({
            id:operation.id,
            description:operation.description,
            parameters:operation.fields.map(fieldSummary),
            available:availability.available,
            ...(availability.reason?{reason:availability.reason}:{}),
          });
        }
        result={operations};
      } else if(action==="run" && id!==undefined) {
        result=await runOperation(id,args,signal);
      } else if(action==="run") {
        if(recipe===undefined) throw Error("Укажи id операции из list или recipe из build, test, start, preview, deploy.");
        result=await runOperation(recipe,{},signal);
      } else {
        const legacyArgs:Record<string,unknown>={};
        const values:Record<string,unknown>={repository,message,files,unit,manager,port,path:route};
        for(const [key,value] of Object.entries(values)) if(value!==undefined) legacyArgs[key]=value;
        result=await runOperation(action,legacyArgs,signal);
      }
      return {content:[{type:"text",text:JSON.stringify({cwd:workspace.cwd,result})}]};
    },
  };
}
