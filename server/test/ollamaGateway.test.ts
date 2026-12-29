import {afterEach, describe, expect, it, vi} from "vitest";
import {createServer, type Server} from "node:http";
import type { AddressInfo } from "node:net";
import {createOllamaGateway, normalizeOllamaBody, RESIDENT_CONTEXT} from "../scripts/ollama-gateway.mjs";

const servers:Server[]=[];
const listen=async(s:Server)=>{await new Promise<void>(r=>s.listen(0,"127.0.0.1",()=>r()));servers.push(s);return (s.address() as AddressInfo).port;};
const post=(port:number,body:any,priority?:string,signal?:AbortSignal)=>fetch("http://127.0.0.1:"+port+"/api/chat",{method:"POST",headers:{"content-type":"application/json",...(priority?{"x-taskflow-ollama-priority":priority}:{})},body:JSON.stringify(body),signal});
const sample=(tag:string)=>({model:"qwen3.5:9b",messages:[{role:"user",content:tag}],options:{num_ctx:4096,num_predict:120},stream:false,think:false});
afterEach(async()=>{for(const s of servers.splice(0)){s.closeAllConnections();await new Promise<void>(r=>s.close(()=>r()));}});
describe("MAK-505 Ollama priority gateway",()=>{
 it("normalizes only Qwen native context and preserves requests otherwise",()=>{
  expect(RESIDENT_CONTEXT).toBe(65536);
  expect(normalizeOllamaBody("/api/chat",sample("x"))).toEqual({...sample("x"),keep_alive:-1,options:{num_ctx:65536,num_predict:120}});
  const other={...sample("x"),model:"other:9b"};
  expect(normalizeOllamaBody("/api/chat",other)).toEqual(other);
  const external={model:"qwen3.5:9b",messages:[{role:"user",content:"fixture"}],stream:true,max_tokens:50};
  expect(normalizeOllamaBody("/v1/chat/completions",external)).toEqual(external);
  expect(normalizeOllamaBody("/api/generate",{model:"qwen3.5:9b",keep_alive:0})).toEqual({model:"qwen3.5:9b",keep_alive:0});
 });
 it("one active inference, critical before foreground before background, strips scheduling header, metadata bypass",async()=>{
  let release!:()=>void; const started:string[]=[];let active=0,peak=0;
  const upPort=await listen(createServer(async(req,res)=>{
   if(req.method==="GET"){res.end(JSON.stringify({ok:true}));return;}
   let raw=""; for await(const c of req)raw+=c;
   const body=JSON.parse(raw);const tag=body.messages[0].content;started.push(tag);active++;peak=Math.max(peak,active);
   expect(body.options.num_ctx).toBe(65536);
   expect(req.headers["x-taskflow-ollama-priority"]).toBeUndefined();
   if(tag==="hold")await new Promise<void>(r=>release=r);
   active--;res.end(JSON.stringify({tag}));
  }));
  const gateway=createOllamaGateway({upstream:"http://127.0.0.1:"+upPort,maxQueued:8});
  const port=await listen(gateway.server);
  const first=post(port,sample("hold"),"interactive");
  await vi.waitFor(()=>expect(started).toEqual(["hold"]));
  const bg=post(port,sample("bg"),"background");
  await vi.waitFor(()=>expect(gateway.status().queued.background).toBe(1));
  const mid=post(port,sample("mid"),"interactive");
  await vi.waitFor(()=>expect(gateway.status().queued.interactive).toBe(1));
  const critical=post(port,sample("critical"),"critical");
  await vi.waitFor(()=>expect(gateway.status().queued.critical).toBe(1));
  expect((await fetch("http://127.0.0.1:"+port+"/api/tags")).status).toBe(200);
  expect(started).toEqual(["hold"]);
  release(); await Promise.all([first,bg,mid,critical]);
  expect(started).toEqual(["hold","critical","mid","bg"]);
  expect(peak).toBe(1);
 });
 it("bounded pending queue and cancellation do not send discarded work upstream",async()=>{
  let release!:()=>void;const started:string[]=[];
  const upPort=await listen(createServer(async(req,res)=>{
   let raw="";for await(const c of req)raw+=c;const tag=JSON.parse(raw).messages[0].content;started.push(tag);
   if(tag==="hold")await new Promise<void>(r=>release=r);
   res.end("{}");
  }));
  const gateway=createOllamaGateway({upstream:"http://127.0.0.1:"+upPort,maxQueued:1});
  const port=await listen(gateway.server);
  const first=post(port,sample("hold"));
  await vi.waitFor(()=>expect(started).toEqual(["hold"]));
  const ac=new AbortController();const queued=post(port,sample("cancelled"),"background",ac.signal).catch(()=>null);
  await vi.waitFor(()=>expect(gateway.status().queued.background).toBe(1));
  const rejected=await post(port,sample("full"));
  expect(rejected.status).toBe(503);expect(rejected.headers.get("retry-after")).toBeTruthy();
  ac.abort();await queued;await vi.waitFor(()=>expect(gateway.status().queued.background).toBe(0));
  const next=post(port,sample("next"));
  await vi.waitFor(()=>expect(gateway.status().queued.interactive).toBe(1));
  release();await first;await next;expect(started).toEqual(["hold","next"]);
 });
 it("forwards actual streaming unchanged, releasing the slot only after end",async()=>{
  let finish!:()=>void;
  const upPort=await listen(createServer(async(req,res)=>{
   for await(const _ of req){}
   res.writeHead(200,{"content-type":"application/x-ndjson"});
   res.write('{"chunk":1}\n');await new Promise<void>(r=>finish=r);res.end('{"chunk":2}\n');
  }));
  const gateway=createOllamaGateway({upstream:"http://127.0.0.1:"+upPort});
  const port=await listen(gateway.server);
  const res=await post(port,{...sample("x"),stream:true});
  const rd=res.body!.getReader();const first=await rd.read();expect(new TextDecoder().decode(first.value)).toContain('"chunk":1');
  expect(gateway.status().active).toBe("interactive");
  finish();const second=await rd.read();expect(new TextDecoder().decode(second.value)).toContain('"chunk":2');
  await rd.read();await vi.waitFor(()=>expect(gateway.status().active).toBeNull());
 });
 it("background listener shares the queue and cannot starve behind repeated critical requests",async()=>{
  let release!:()=>void;const started:string[]=[];
  const upPort=await listen(createServer(async(req,res)=>{
   let raw=""; for await(const c of req)raw+=c;const tag=JSON.parse(raw).messages[0].content;started.push(tag);
   if(tag==="hold")await new Promise<void>(r=>release=r);
   res.end("{}");
  }));
  const gateway=createOllamaGateway({upstream:"http://127.0.0.1:"+upPort,maxQueued:12});
  const port=await listen(gateway.server), bgPort=await listen(gateway.backgroundServer);
  const first=post(port,sample("hold"),"interactive");
  await vi.waitFor(()=>expect(started).toEqual(["hold"]));
  const bg=post(bgPort,sample("memory"));
  await vi.waitFor(()=>expect(gateway.status().queued.background).toBe(1));
  const jobs=Array.from({length:6},(_,j)=>post(port,sample("critical"+j),"critical"));
  await vi.waitFor(()=>expect(gateway.status().queued.critical).toBe(6));
  release();await Promise.all([first,bg,...jobs]);
  expect(started.indexOf("memory")).toBeLessThan(5);
  expect(started).toHaveLength(8);
 });
 it("expired queued request is never dispatched, and external upstream is refused",async()=>{
  expect(()=>createOllamaGateway({upstream:"https://example.com:443"})).toThrow();
  let release!:()=>void;const started:string[]=[];
  const upPort=await listen(createServer(async(req,res)=>{
   let raw="";for await(const c of req)raw+=c;const tag=JSON.parse(raw).messages[0].content;started.push(tag);
   if(tag==="hold")await new Promise<void>(r=>release=r);
   res.end("{}");
  }));
  const gateway=createOllamaGateway({upstream:"http://127.0.0.1:"+upPort,maxWaitMs:60});
  const port=await listen(gateway.server);
  const first=post(port,sample("hold"));
  await vi.waitFor(()=>expect(started).toEqual(["hold"]));
  expect((await post(port,sample("expired"))).status).toBe(503);
  release();await first;expect(started).toEqual(["hold"]);
 });

 it("maintenance pause holds new work without dispatching until resumed",async()=>{
  const {mkdtempSync,writeFileSync,rmSync,unlinkSync}=await import("node:fs");
  const {join}=await import("node:path");const {tmpdir}=await import("node:os");
  const dir=mkdtempSync(join(tmpdir(),"tf-gateway-pause-"));const flag=join(dir,"pause");writeFileSync(flag,"");
  const calls:string[]=[];
  try{
   const upPort=await listen(createServer(async(req,res)=>{for await(const _ of req){}calls.push("upstream");res.end("{}");}));
   const g=createOllamaGateway({upstream:"http://127.0.0.1:"+upPort,pauseFile:flag,pauseCheckMs:15});
   const port=await listen(g.server);
   const request=post(port,sample("paused"));
   await vi.waitFor(()=>expect(g.status().queued.interactive).toBe(1));
   expect(g.status().paused).toBe(true);expect(calls).toEqual([]);
   unlinkSync(flag);expect((await request).status).toBe(200);
   expect(calls).toEqual(["upstream"]);
  }finally{rmSync(dir,{recursive:true,force:true});}
 });

});
