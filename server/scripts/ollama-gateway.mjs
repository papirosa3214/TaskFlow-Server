// MAK-505: local-only inference admission. No prompts, keys, or bodies are logged.
// One active GPU request. Metadata bypasses the inference queue.
import http from "node:http";
import {existsSync} from "node:fs";
import {pathToFileURL} from "node:url";

import {OLLAMA_QWEN_CONTEXT,OLLAMA_QWEN_MODEL,OLLAMA_PRIORITY_HEADER,isProfiledQwen} from "../src/lib/ollamaProfile.ts";
export const RESIDENT_CONTEXT=OLLAMA_QWEN_CONTEXT;
const RESIDENT=OLLAMA_QWEN_MODEL;
const PRIORITIES=["critical","interactive","background"];
const INFERENCE=new Set(["/api/chat","/api/generate","/api/embed","/api/embeddings","/v1/chat/completions","/v1/completions","/v1/responses","/v1/embeddings","/v1/messages"]);
const NATIVE=new Set(["/api/chat","/api/generate"]);
const EMBEDDING=new Set(["/api/embed","/api/embeddings","/v1/embeddings"]);
const PRIORITY_HEADER=OLLAMA_PRIORITY_HEADER;
const HOP=new Set(["connection","keep-alive","proxy-connection","proxy-authenticate","proxy-authorization","te","trailer","transfer-encoding","upgrade",PRIORITY_HEADER]);
const isResident=isProfiledQwen;

export function normalizeOllamaBody(path,body) {
  if(!body||typeof body!=="object"||Array.isArray(body)||!isResident(body.model))return body;
  // Do not turn an explicit unload into an inference request.
  if(path==="/api/generate"&&body.keep_alive===0&&!body.prompt)return body;
  if(NATIVE.has(path))return {...body,...(body.keep_alive===undefined?{keep_alive:-1}:{}),options:{...body.options,num_ctx:RESIDENT_CONTEXT}};
  // OpenAI-compatible endpoints derive the context from the model's Modelfile.
  // Never introduce an unsupported field. If a client already supplied native
  // options, normalize that explicit value without rewriting any other option.
  if(path.startsWith("/v1/")&&body.options&&typeof body.options==="object"&&!Array.isArray(body.options)&&"num_ctx" in body.options)
    return {...body,options:{...body.options,num_ctx:RESIDENT_CONTEXT}};
  return body;
}

function trustedUpstream(value) {
  const u=new URL(value);
  const a=u.hostname.split(".").map(Number);
  const privateVM=a.length===4&&a[0]===172&&a[1]>=16&&a[1]<=31;
  if(u.protocol!=="http:"||!u.port||u.username||u.password||u.pathname!=="/"||u.search||u.hash||!(u.hostname==="127.0.0.1"||privateVM))
    throw Error("Ollama gateway requires a private IPv4 upstream with explicit port");
  return u;
}

function headersFor(headers,host,body) {
  const tokens=new Set(String(headers.connection||"").split(",").map(x=>x.trim().toLowerCase()));
  const clean=Object.fromEntries(Object.entries(headers).filter(([k])=>!HOP.has(k.toLowerCase())&&!tokens.has(k.toLowerCase())));
  delete clean.host;
  if(host)clean.host=host;
  if(body!==undefined)clean["content-length"]=String(body.length);
  return clean;
}
function jsonError(res,status,message,retryAfter) {
  if(res.destroyed||res.headersSent){if(!res.destroyed)res.destroy();return;}
  res.writeHead(status,{"content-type":"application/json","cache-control":"no-store",...(retryAfter?{"retry-after":String(retryAfter)}:{})});
  res.end(JSON.stringify({error:message}));
}

export function createOllamaGateway({upstream,maxQueued=32,maxWaitMs=120_000,maxBodyBytes=32*1024*1024,maxQueuedBytes=128*1024*1024,maxRunMs=900_000,pauseFile, pauseCheckMs=1000}={}){
  const origin=trustedUpstream(upstream);
  const agent=new http.Agent({keepAlive:true,maxSockets:16,maxFreeSockets:4});
  const waiting=[];let active=null,queuedBytes=0,readingBytes=0,reading=0,burst=0;
  let received=0,completed=0,rejected=0,cancelled=0,upstream503=0,upstream_errors=0,normalized=0;
  const routeCounts=Object.fromEntries([...INFERENCE].map(path=>[path,0]));

  const paused=()=>Boolean(pauseFile&&existsSync(pauseFile));
  const pauseTimer=pauseFile?setInterval(()=>drain(),pauseCheckMs):null;
  pauseTimer?.unref();
  function status(){
    return {resident_model:RESIDENT,resident_context:RESIDENT_CONTEXT,paused:paused(),active:active?.priority??null,active_route:active?.path??null,active_age_ms:active?Date.now()-active.started:0,
      queued:Object.fromEntries(PRIORITIES.map(p=>[p,waiting.filter(x=>x.priority===p).length])),
      queued_bytes:queuedBytes,oldest_wait_ms:waiting.length?Math.max(0,Date.now()-waiting[0].created):0,
      received,completed,rejected,cancelled,upstream503,upstream_errors,normalized,route_counts:{...routeCounts}};
  }

  function forward(req,res,body,onDone=()=>{}) {
    let finished=false,upstreamResponse;
    const finish=(outcome="completed")=>{if(finished)return;finished=true;onDone(outcome);};
    const outgoing=http.request({protocol:"http:",hostname:origin.hostname,port:origin.port,method:req.method,
      path:req.url,headers:headersFor(req.headers,origin.host,body),agent},incoming=>{
      upstreamResponse=incoming;
      if(incoming.statusCode===503)upstream503++;
      if(res.destroyed){incoming.destroy();outgoing.destroy();finish("cancelled");return;}
      res.writeHead(incoming.statusCode??502,headersFor(incoming.headers));
      incoming.once("end",()=>finish());
      incoming.once("aborted",()=>{if(!res.destroyed)res.destroy();finish("error");});
      incoming.once("error",()=>{if(!res.destroyed)res.destroy();finish("error");});
      incoming.pipe(res);
    });
    outgoing.setTimeout(maxRunMs,()=>outgoing.destroy(Error("upstream timeout")));
    outgoing.once("error",()=>{jsonError(res,502,"local Ollama unavailable");finish("error");});
    res.once("close",()=>{if(!res.writableEnded){upstreamResponse?.destroy();outgoing.destroy();finish("cancelled");}});
    if(body!==undefined)outgoing.end(body);else req.pipe(outgoing);
    return outgoing;
  }
  function remove(job) {
    const index=waiting.indexOf(job);
    if(index<0)return false;
    waiting.splice(index,1);queuedBytes-=job.body.length;clearTimeout(job.timer);return true;
  }
  function drain() {
    if(active||paused())return;
    for(const job of [...waiting])if(job.res.destroyed){remove(job);cancelled++;}
    if(!waiting.length)return;
    // Urgent requests get the next slot, but no client can starve the oldest
    // request forever. Background also receives a slot after four higher lanes.
    const aged=waiting.find(j=>Date.now()-j.created>=30_000);
    const bg=waiting.find(j=>j.priority==="background");
    const chosen=aged??(burst>=4&&bg?bg:PRIORITIES.map(p=>waiting.find(j=>j.priority===p)).find(Boolean));
    remove(chosen);
    active=chosen;chosen.started=Date.now();
    burst=chosen.priority==="background"?0:burst+1;
    forward(chosen.req,chosen.res,chosen.body,(outcome)=>{if(outcome==="cancelled")cancelled++;else if(outcome==="error")upstream_errors++;else completed++;active=null;drain();});
  }

  function handler(defaultPriority) {
    return async function(req,res){
      const path=(req.url||"").split("?")[0];
      // Require path form to prevent an HTTP proxy request for an external URL.
      if(!path.startsWith("/")||path.startsWith("//")){jsonError(res,400,"invalid local API path");return;}
      if(req.method==="GET"&&path==="/taskflow/queue-status"){
        res.writeHead(200,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify(status()));return;
      }
      if(req.method!=="POST"||!INFERENCE.has(path)){forward(req,res);return;}
      received++;routeCounts[path]++;
      let chunks=[],length=0;
      if(reading>=8){rejected++;jsonError(res,503,"local request admission is busy",5);req.resume();return;}
      reading++;
      try{
        const declared=Number(req.headers["content-length"]);
        if(declared>maxBodyBytes){rejected++;jsonError(res,413,"model input exceeds local gateway limit");req.resume();return;}
        for await(const part of req){
          length+=part.length;readingBytes+=part.length;
          if(length>maxBodyBytes||queuedBytes+readingBytes+(active?.body.length??0)>maxQueuedBytes){rejected++;jsonError(res,413,"model input exceeds local gateway limit");return;}
          chunks.push(part);
        }
      }catch{cancelled++;return;}finally{reading--;readingBytes-=length;}
      if(res.destroyed){cancelled++;return;}
      let body;
      try{
        const original=JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if(!original||typeof original!=="object"||Array.isArray(original))throw Error("bad JSON");
        const projected=normalizeOllamaBody(path,original);
        if(projected?.options?.num_ctx!==original?.options?.num_ctx)normalized++;
        body=Buffer.from(JSON.stringify(projected));
      }catch{rejected++;jsonError(res,400,"invalid model request JSON");return;}
      chunks=[];
      const asked=req.headers[PRIORITY_HEADER];
      const priority=PRIORITIES.includes(asked)?asked:EMBEDDING.has(path)?"background":defaultPriority;
      if(((active||paused())&&waiting.length>=maxQueued)||queuedBytes+body.length>maxQueuedBytes){rejected++;jsonError(res,503,"local inference queue is full",5);return;}
      const job={req,res,body,path,priority,created:Date.now(),timer:null};
      waiting.push(job);queuedBytes+=body.length;
      job.timer=setTimeout(()=>{if(remove(job)){rejected++;jsonError(res,503,"local inference wait limit reached",5);}},maxWaitMs);
      job.timer.unref?.();
      res.once("close",()=>{if(remove(job))cancelled++;});
      drain();
    };
  }
  function server(priority){
    const s=http.createServer({requestTimeout:120_000,headersTimeout:15_000},handler(priority));
    s.on("close",()=>{if(!primary.listening&&!backgroundServer.listening){agent.destroy();if(pauseTimer)clearInterval(pauseTimer);} });
    return s;
  }
  // Distinct loopback entry for memory clients that cannot set a priority header.
  const primary=server("interactive");
  const backgroundServer=server("background");
  return {server:primary,backgroundServer,status};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const g=createOllamaGateway({upstream:process.env.TASKFLOW_OLLAMA_UPSTREAM,pauseFile:process.env.TASKFLOW_OLLAMA_PAUSE_FILE});
  // No listener can be made public via environment variables.
  g.server.listen(Number(process.env.TASKFLOW_OLLAMA_PORT||11434),"127.0.0.1");
  g.backgroundServer.listen(Number(process.env.TASKFLOW_OLLAMA_BACKGROUND_PORT||11438),"127.0.0.1");
  console.log("TaskFlow Ollama gateway: local-only, one GPU request, Qwen context 65536");
  for(const signal of ["SIGINT","SIGTERM"])process.on(signal,()=>{g.server.close();g.backgroundServer.close();g.server.closeAllConnections();g.backgroundServer.closeAllConnections();});
}
