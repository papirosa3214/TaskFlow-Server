import {randomUUID} from "node:crypto";
import {EnvHttpProxyAgent, fetch as undiciFetch} from "undici";
import {admitModelRequest,currentModelRequestScope,withModelPurpose} from "./chatModelRequests.js";
import {readVaultKey} from "./mcpAdapter.js";

const endpoint="https://api.search.brave.com/res/v1/chat/completions";
const maxAnswer=2400;
const maxStreamBytes=256_000;
type Request={query:string; max_results?:number; country?:string};
type Source={number:number;url:string};
type Reply={provider:"brave_answers";answer:string;sources:Source[];truncated:boolean};
type WireReader={read():Promise<{done:boolean;value?:Uint8Array}>;cancel():Promise<void>;releaseLock():void};
type Wire={ok:boolean;status:number;body:{getReader():WireReader;cancel():Promise<void>}|null};
type Dependencies={key:()=>Promise<string>;send:(url:string,init:RequestInit)=>Promise<Wire>;admit:()=>void};
let dispatcher:EnvHttpProxyAgent|undefined;
const defaults:Dependencies={
 key:async()=> {
   try{return await readVaultKey("BRAVE_API_KEY");}
   catch{throw new Error("Brave Answers: ключ недоступен.");}
 },
 send:(url,init)=>{
   if(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) dispatcher??=new EnvHttpProxyAgent();
   return undiciFetch(url,{method:init.method,headers:init.headers as Record<string,string>,body:String(init.body),signal:init.signal,redirect:"error",dispatcher});
 },
 admit:()=>withModelPurpose("service",()=>admitModelRequest(currentModelRequestScope(),randomUUID(),{provider:"brave_answers",model:"brave"},"http")),
};

/** Choose exactly one route. An Answers error is never a signal to rerun legacy search. */
export function routeWebSearch<T>(enabled:boolean,answer:()=>Promise<T>,legacy:()=>Promise<unknown>):Promise<unknown>{
 return enabled?answer():legacy();
}

export async function getWebAnswer(input:Request,deps:Dependencies=defaults):Promise<Reply>{
 const query=input.query?.trim();
 if(!query || query.length>1200)throw new Error("Brave Answers: нужен запрос от 1 до 1200 символов.");
 const country=input.country?.trim().toUpperCase();
 if(country && !/^[A-Z]{2}$/.test(country))throw new Error("Brave Answers: страна задаётся двухбуквенным кодом.");
 const limit=Math.max(1,Math.min(5,Math.trunc(input.max_results||5)));
 const key=await deps.key();
 deps.admit();
 let response:Wire;
 try{
  response=await deps.send(endpoint,{
   method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer "+key},
   body:JSON.stringify({model:"brave",messages:[{role:"user",content:"Дай краткую справку по запросу, опираясь на источники. Если данных нет, скажи прямо. Запрос: "+query}],
    stream:true,enable_citations:true,enable_research:false,...(country?{country}:{})}),signal:AbortSignal.timeout(22_000),
  });
 }catch{throw new Error("Brave Answers: сеть или ожидание ответа; повтор не отправлен.");}
 if(!response.ok){
  await response.body?.cancel().catch(()=>{});
  if(response.status===402)throw new Error("Brave Answers: HTTP 402, проверь доступ к тарифу Answers или баланс.");
  throw new Error("Brave Answers: HTTP "+response.status+"; старый поиск не запущен.");
 }
 if(!response.body)throw new Error("Brave Answers: пустой ответ.");
 const reader=response.body.getReader(), decoder=new TextDecoder();
 let pending="",bytes=0,raw="",complete=false,done=false;
 function line(value:string){
  if(!value.startsWith("data:"))return;
  const data=value.slice(5).trim();
  if(data==="[DONE]"){done=true;return;}
  if(!data)return;
  const event=JSON.parse(data);
  if(event?.error)throw new Error("stream rejected");
  const choice=event?.choices?.[0];
  if(typeof choice?.delta?.content==="string")raw+=choice.delta.content;
  if(choice?.finish_reason==="stop")complete=true;
 }
 try{
  while(!done){
   const part=await reader.read();
   if(part.done)break;
   if(!(part.value instanceof Uint8Array))throw new Error("invalid stream chunk");
   bytes+=part.value.byteLength;
   if(bytes>maxStreamBytes)throw new Error("oversize stream");
   pending+=decoder.decode(part.value,{stream:true});
   const lines=pending.split("\n");pending=lines.pop()??"";
   for(const value of lines)line(value.trimEnd());
  }
  pending+=decoder.decode();
  if(pending&&!done)line(pending.trimEnd());
 }catch{throw new Error("Brave Answers: неполный или некорректный ответ.");}
 finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
 if(!complete)throw new Error("Brave Answers: выжимка не завершена.");
 const sources:Source[]=[];
 const text=raw.replace(/<(citation|usage|progress|entity)>([\s\S]*?)<\/\1>/g,(_match,tag:string,body:string)=>{
  if(tag!=="citation"||sources.length>=limit)return "";
  try{
   const entry=JSON.parse(body);
   const url=new URL(entry.url);
   if((url.protocol!=="https:"&&url.protocol!=="http:")||url.username||url.password||url.href.length>215
      ||!Number.isSafeInteger(entry.number)||entry.number<1||sources.some(s=>s.url===url.href))return "";
   sources.push({number:entry.number,url:url.href});
  }catch{/* No source can be fabricated for an invalid citation. */}
  return "";
 }).trim();
 if(!text||!sources.length)throw new Error("Brave Answers: не вернул выжимку с проверяемыми ссылками.");
 return {provider:"brave_answers",answer:text.slice(0,maxAnswer),sources,truncated:text.length>maxAnswer};
}
