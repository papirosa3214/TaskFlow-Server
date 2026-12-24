import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { get } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { safeReviewDiagnostic } from "./chatReviewDiagnostics.js";

type Manager = "user" | "system";
type Options = {unit?:string;manager?:Manager;pid?:number;port?:number;path?:string};
type Command = (file:string,args:string[],signal?:AbortSignal)=>Promise<string>;
type Probe = (url:string,options:RequestInit)=>Promise<Response>;
type Service = {unit:string;state:string;pid:number};
const exec = promisify(execFile);
const unitName = /^[a-zA-Z0-9._@-]+\.service$/u;
const command:Command=async(file,args,signal)=>(await exec(file,args,{
  signal,timeout:6000,maxBuffer:512*1024,env:{...process.env,SYSTEMD_COLORS:"0",SYSTEMD_PAGER:""},
})).stdout;

const probe:Probe=(url,options)=>new Promise((resolve,reject)=>{
  const req=get(url,{agent:false,signal:options.signal??undefined},answer=>{
    answer.destroy();
    resolve(new Response(null,{status:answer.statusCode??502}));
  });
  req.on("error",reject);
});

function localPorts(sockets:string,processes:string,pid:number):Set<number> {
  const edges=new Map<number,number[]>();
  for (const line of processes.trim().split("\n")){
    const [child,parent]=line.trim().split(/\s+/u).map(Number);
    if (!child || !parent) continue;
    const siblings=edges.get(parent) ?? [];
    siblings.push(child);
    edges.set(parent,siblings);
  }
  const family=new Set([pid]);
  for(const member of family) for(const child of edges.get(member)??[]) family.add(child);
  const ports=new Set<number>();
  for(const row of sockets.split("\n")){
    const address=row.trim().split(/\s+/u)[3];
    const port=/^(?:127\.0\.0\.1|0\.0\.0\.0|\*):(\d+)$/u.exec(address??"")?.[1];
    if(port && [...row.matchAll(/pid=(\d+)/gu)].some(match=>family.has(Number(match[1]))))ports.add(Number(port));
  }
  return ports;
}

export function projectDiagnostics(
  cwd:string,run:Command=command,resolve:(dir:string)=>Promise<string>=realpath,request:Probe=probe,
) {
  async function services(names:string[],manager:Manager,signal?:AbortSignal):Promise<Service[]> {
    if (!names.length) return [];
    const scope=manager==="user"?["--user"]:[];
    const raw=await run("/usr/bin/systemctl",[...scope,"show","--no-pager",
      "--property=Id,WorkingDirectory,MainPID,ActiveState","--",...names],signal);
    const matches:Service[]=[];
    for(const block of raw.trim().split(/\n\s*\n/u)){
      const fields=new Map(block.split("\n").map(line=>{
        const i=line.indexOf("=");
        return [line.slice(0,i),line.slice(i+1)];
      }));
      const dir=fields.get("WorkingDirectory");
      const unit=fields.get("Id");
      if(!dir || !unit || !names.includes(unit))continue;
      const canonical=await resolve(dir).catch(()=>null);
      if(!canonical)continue;
      const rel=path.relative(cwd,canonical);
      if(rel===".." || rel.startsWith(".."+path.sep) || path.isAbsolute(rel))continue;
      matches.push({unit,state:fields.get("ActiveState")??"unknown",pid:Number(fields.get("MainPID"))||0});
    }
    return matches;
  }

  return async(action:"services"|"logs"|"health",options:Options,signal?:AbortSignal)=>{
    const manager=options.manager??"user";
    if(manager!=="user" && manager!=="system")throw Error("Укажи менеджер systemd: user или system.");
    const scope=manager==="user"?["--user"]:[];
    if(action==="services") {
      const raw=await run("/usr/bin/systemctl",[...scope,"list-units","--type=service","--all","--plain","--no-legend","--no-pager"],signal);
      const names=raw.split("\n").map(line=>line.trim().split(/\s+/u)[0]).filter(name=>unitName.test(name));
      const found:Service[]=[];
      for(let index=0;index<names.length;index+=64)found.push(...await services(names.slice(index,index+64),manager,signal));
      return found;
    }
    let service:Service|undefined;
    if(options.unit){
      if(!unitName.test(options.unit) || options.unit.startsWith("-"))throw Error("Некорректное имя сервиса.");
      [service]=await services([options.unit],manager,signal);
      if(!service)throw Error("Сервис не относится к выбранной рабочей папке.");
    }
    if(action==="logs"){
      if(!service)throw Error("Укажи имя сервиса из services.");
      const raw=await run("/usr/bin/journalctl",[...scope,"-u",service.unit,"-n","25","--no-pager","-o","cat"],signal);
      return {unit:service.unit,log:raw.split("\n").map(line=>safeReviewDiagnostic(line)??"").join("\n").slice(-6000)};
    }
    const route=options.path??"/health";
    if(!/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]*$/u.test(route))throw Error("Путь проверки должен быть локальным, например /api/health.");
    const pid=service?.pid??options.pid;
    if(!pid)throw Error("Нужен работающий сервис проекта или запущенный в этом чате процесс.");
    const [sockets,processes]=await Promise.all([
      run("/usr/bin/ss",["-H","-ltnp"],signal),
      run("/usr/bin/ps",["-e","-o","pid=","-o","ppid="],signal),
    ]);
    const ports=localPorts(sockets,processes,pid);
    const port=options.port??(ports.size===1?[...ports][0]:undefined);
    if(!port || !ports.has(port))throw Error("Порт не подтверждён для процесса проекта. Найдены порты: "+[...ports].join(", "));
    const timeout=AbortSignal.timeout(5000);
    const response=await request("http://127.0.0.1:"+port+route,{
      redirect:"manual",signal:signal?AbortSignal.any([signal,timeout]):timeout,
    });
    await response.body?.cancel();
    return {port,path:route,status:response.status,ok:response.ok};
  };
}
