// Read-only diagnostics use dedicated server operations, never an unrestricted host shell.
// A public HTTP probe does not carry credentials, request bodies, redirects or DNS rebinding.
import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { promisify } from "node:util";
import { Type } from "typebox";
import { assistantDiagnoseTool } from "./assistantDiagnoseTool.js";
import { assistantLogsTool } from "./assistantLogsTool.js";
import type { Tool } from "./universalTaskflow.js";
const exec = promisify(execFile);
const response = (value:unknown) => ({content:[{type:"text",text:JSON.stringify(value)}]});
function publicIPv4(ip:string):boolean {
 if(isIP(ip)!==4)return false;
 const [a,b,c]=ip.split('.').map(Number);
 return a>0&&a<224&&a!==10&&a!==127&&!(a===100&&b>=64&&b<=127)&&!(a===169&&b===254)&&!(a===172&&b>=16&&b<=31)&&!(a===192&&(b===168||b===0||b===88&&c===99))&&!(a===198&&(b===18||b===19||b===51&&c===100))&&!(a===203&&b===0&&c===113);
}
type ProbeDeps={resolve?:(host:string)=>Promise<string[]>;run?:(args:string[],signal?:AbortSignal)=>Promise<string>};
export async function publicHttpProbe(raw:string,method:"GET"|"HEAD"="HEAD",signal?:AbortSignal,deps:ProbeDeps={}){
 const url=new URL(raw);
 if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash||isIP(url.hostname)===6||!['','80','443'].includes(url.port))throw Error('Для проверки укажи публичный HTTP(S) URL без авторизации, query и нестандартного порта.');
 if(method!=="GET"&&method!=="HEAD")throw Error('Только GET или HEAD.');
 signal?.throwIfAborted();
 const resolve=deps.resolve??(async host=>(await lookup(host,{all:true,family:4})).map(x=>x.address));
 let timer:ReturnType<typeof setTimeout>|undefined;
 let ips:string[];
 try{ips=await Promise.race([resolve(url.hostname),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('Таймаут DNS')),5000);})]);}finally{if(timer)clearTimeout(timer);}
 if(!ips.length||ips.some(ip=>!publicIPv4(ip)))throw Error('Проверка URL разрешена только для публичных IPv4-адресов; локальные сервисы проверяй через services/ports.');
 signal?.throwIfAborted();
 const port=url.port|| (url.protocol==='https:'?'443':'80');
 const flags=['--disable','--silent','--show-error','--max-time','8','--connect-timeout','4','--max-filesize','1048576','--noproxy','*','--proto','=http,https','--resolve',`${url.hostname}:${port}:${ips[0]}`,'--output','/dev/null','--write-out','%{http_code} %{time_namelookup} %{time_connect} %{time_appconnect}',...(method==='HEAD'?['--head']:[]),'--url',url.toString()];
 const run=deps.run??(async(args,s)=>(await exec('/usr/bin/curl',args,{signal:s,timeout:10000,maxBuffer:16384,encoding:'utf8',env:{PATH:'/usr/bin:/bin',HOME:'/tmp',LC_ALL:'C'}})).stdout);
 try{
  const [http,dns,connect,tls]=(await run(flags,signal)).trim().split(/\s+/);
  return {reachable:Number(http)>0,http_status:Number(http)||null,connect_seconds:Number(connect),tls_seconds:Number(tls),resolved_ip:ips[0]};
 }catch(error:any){if(signal?.aborted)throw signal.reason;return {reachable:false,code:typeof error?.code==='number'?error.code:null,hint:'DNS разрешён; HTTP-проба не завершилась. Не делай вывод о конфигурации MCP без проверки журнала.'};}
}
export function scopedDiagnosticTools():Tool[]{
 const diag=assistantDiagnoseTool(),logs=assistantLogsTool();
 const diagnose:Tool={name:'taskflow_diagnose',description:'Диагностика реальной Linux-ВМ без подтверждения, не из песочницы. services: units и manager (например taskflow-server.service, user); ports: port/pid; http: публичный URL, HEAD или GET без авторизации, статус и время соединения (405/401 тоже означают, что HTTP отвечает); network: адреса и маршруты реальной ВМ. Не изменяет сервисы, ключи или файлы.',
 parameters:Type.Object({action:Type.Union([Type.Literal('services'),Type.Literal('ports'),Type.Literal('http'),Type.Literal('network')]),manager:Type.Optional(Type.Union([Type.Literal('user'),Type.Literal('system')])),units:Type.Optional(Type.Array(Type.String({maxLength:200}),{maxItems:20})),pattern:Type.Optional(Type.String({maxLength:120})),pid:Type.Optional(Type.Integer({minimum:1})),port:Type.Optional(Type.Integer({minimum:1,maximum:65535})),limit:Type.Optional(Type.Integer({minimum:1,maximum:20})),url:Type.Optional(Type.String({maxLength:1000})),method:Type.Optional(Type.Union([Type.Literal('GET'),Type.Literal('HEAD')]))},{additionalProperties:false}),
 async execute(id,args,signal){
  if(args.action==='http')return response(await publicHttpProbe(args.url,args.method,signal));
  if(args.action==='network'){
   const run=async(a:string[])=>(await exec('/usr/bin/ip',a,{signal,timeout:5000,maxBuffer:128*1024,encoding:'utf8',env:{PATH:'/usr/bin:/bin',LC_ALL:'C'}})).stdout;
   return response({interfaces:JSON.parse(await run(['-j','address','show'])),routes:JSON.parse(await run(['-j','route','show']))});
  }
  if(args.action!=='services'&&args.action!=='ports')throw Error('Разрешена только диагностика services, ports, network, http.');
  return diag.execute(id,{action:args.action,manager:args.manager,units:args.units,pattern:args.pattern,pid:args.pid,port:args.port,limit:args.limit??10},signal);
 }};
 const journal:Tool={...logs,description:'Читать фактический журнал systemd на ВМ без вопросов. Пример: {"unit":"taskflow-server.service","manager":"user","regex":"21st|fetch failed","limit":8}. Фильтры since/until UTC, contains/regex, json_after, where, fields, limit 1–20. Маскирует секреты, не читает произвольные файлы или БД.',
 parameters:Type.Object({unit:Type.String({maxLength:200}),manager:Type.Union([Type.Literal('user'),Type.Literal('system')]),since:Type.Optional(Type.String({maxLength:40})),until:Type.Optional(Type.String({maxLength:40})),contains:Type.Optional(Type.String({maxLength:200})),regex:Type.Optional(Type.String({maxLength:200})),json_after:Type.Optional(Type.String({maxLength:60})),where:Type.Optional(Type.Record(Type.String({maxLength:100}),Type.Union([Type.String({maxLength:200}),Type.Number(),Type.Boolean()]))),fields:Type.Optional(Type.Array(Type.String({maxLength:100}),{maxItems:20})),limit:Type.Optional(Type.Integer({minimum:1,maximum:20}))},{additionalProperties:false}),
 async execute(id,args,signal){if(args.path!==undefined||typeof args.unit!=='string')throw Error('Укажи unit и manager, не путь к произвольному файлу.');return logs.execute(id,args,signal);}};
 return [diagnose,journal];
}
