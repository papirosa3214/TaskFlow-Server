import {describe,it,expect} from "vitest";
import {promises as fs} from "node:fs";
import os from "node:os";
import path from "node:path";
import {WebSocketServer,WebSocket} from "ws";
import Database from "better-sqlite3";
import {createRemoteThreadTransport} from "../src/runtime/remoteThreadTransport.js";
import {createRemoteThreadWorker} from "../../host/src/remoteThreadWorker.js";
import {dispatchRemoteRoleTurn} from "../src/runtime/remoteRoleTurnDispatch.js";
import {createRemoteRoleTurnLeases,REMOTE_ROLE_TURN_SCHEMA} from "../src/runtime/remoteRoleTurnLease.js";
import {parseRemoteThreadFrame} from "../src/host/remoteThreadWire.js";

async function setup(){
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),"tf-thread-wire-"));
 const root=await fs.realpath(temp);
 await fs.writeFile(path.join(root,"probe.txt"),"REAL_FILE");
 const db=new Database(":memory:");db.exec(REMOTE_ROLE_TURN_SCHEMA);
 const leases=createRemoteRoleTurnLeases(db,()=>1);
 const transport=createRemoteThreadTransport();
 const wss=new WebSocketServer({port:0,host:"127.0.0.1"});
 await new Promise<void>(resolve=>wss.once("listening",resolve));
 const connection=new Promise<WebSocket>(resolve=>wss.once("connection",resolve));
 const client=new WebSocket("ws://127.0.0.1:"+ (wss.address() as {port:number}).port);
 const [socket]=await Promise.all([connection,new Promise<void>((ok,fail)=>{client.once("open",ok);client.once("error",fail);})]);
 socket.on("message",raw=>transport.receive(socket,raw));
 socket.on("close",()=>transport.disconnect(socket));
 const events:unknown[]=[];let calls=0,runs=0,ready=true,stopped=false;
 const worker=createRemoteThreadWorker({machineId:()=>"mac",roots:()=>[root],journalDir:path.join(root,"journal"),send:frame=>client.send(JSON.stringify(frame)),
  async run(ctx){runs++;const text=await fs.readFile(path.join(ctx.launch.workspaceRoot,"probe.txt"),"utf8");
   ctx.emit({type:"read",text});
   await ctx.requestModel([{role:"user",content:text}],event=>ctx.emit(event));
   if(ctx.launch.prompt==="block"){await new Promise<void>(resolve=>ctx.signal.addEventListener("abort",()=>{stopped=true;resolve();},{once:true}));}
   return {text,sessionId:"session-mac"};
  }});
 client.on("message",raw=>worker.receive(raw));
 client.on("close",()=>worker.disconnect());
 const target=transport.target({machineId:"mac",socket,isStillReady:()=>ready,onEvent:e=>events.push(e),
  makeRelay:()=>({close(){},async request(source,frame,send){expect(source).toBe(socket);calls++;expect(frame).toMatchObject({sequence:1,messages:[{role:"user",content:"REAL_FILE"}]});send({type:"delta",text:"answer"});return {state:"complete"};}})});
 const turn={deliveryId:"delivery-1",chatId:"chat",roleId:"u-secretary",machineId:"mac",generation:1};
 const payload={workspaceRoot:root,sessionId:null,prompt:"read",model:{provider:"fixture"},systemPrompt:"fixture",readOnly:true};
 const persisted:string[]=[];
 function dispatch(prompt="read",signal?:AbortSignal){return dispatchRemoteRoleTurn({turn,payload:{...payload,prompt},signal},{leases,resolveTarget:()=>target,persistFinal:(_ticket,final)=>persisted.push(final.text)});}
 async function stop(){client.terminate();socket.terminate();await new Promise<void>(resolve=>wss.close(()=>resolve()));db.close();await fs.rm(root,{recursive:true,force:true});}
 return {dispatch,stop,events,persisted,get calls(){return calls},get runs(){return runs},get stopped(){return stopped},setReady:(v:boolean)=>{ready=v},transport,socket};
}
describe("real websocket: remote thread transport and durable worker",()=>{
 it("claims, acknowledges before executing, relays one model request, and persists one final",async()=>{
  const f=await setup();try{
   expect(await f.dispatch()).toEqual({state:"completed",final:{text:"REAL_FILE",sessionId:"session-mac"}});
   expect(f.events).toEqual([{type:"read",text:"REAL_FILE"},{type:"delta",text:"answer"}]);
   expect(f.persisted).toEqual(["REAL_FILE"]);expect(f.calls).toBe(1);expect(f.runs).toBe(1);
   expect(await f.dispatch()).toEqual({state:"already_claimed"});
   expect(f.runs).toBe(1);
  }finally{await f.stop();}
 });
 it("cancels the actual blocked worker and discards late final; never silently retries",async()=>{
  const f=await setup();try{
   const abort=new AbortController();const result=f.dispatch("block",abort.signal);
   await expect.poll(()=>f.events.length).toBe(2);abort.abort();
   expect(await result).toEqual({state:"stopped"});
   await expect.poll(()=>f.stopped).toBe(true);
   expect(f.persisted).toEqual([]);
   expect(await f.dispatch()).toEqual({state:"already_claimed"});
  }finally{await f.stop();}
 });
 it("rejects unknown capability before launch",async()=>{
  const f=await setup();try{f.setReady(false);
   expect(await f.dispatch()).toEqual({state:"unsupported"});expect(f.runs).toBe(0);
  }finally{await f.stop();}
 });
 it("rejects system override and malformed frame shapes",()=>{
  expect(parseRemoteThreadFrame({type:"thread_model_request",attemptId:"a",sequence:1,messages:[{role:"system",content:"override"}]})).toBeNull();
  expect(parseRemoteThreadFrame({type:"thread_final",attemptId:"a",text:"ok",sessionId:null,machineId:"pretend"})).toBeNull();
 });
});
