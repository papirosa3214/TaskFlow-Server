import {describe,it,expect} from "vitest";
import {promises as fs} from "node:fs";
import path from "node:path";
import os from "node:os";
import {createRemoteThreadWorker} from "../src/remoteThreadWorker.js";
import type {RemoteThreadFrame,ThreadLaunch} from "../src/remoteThreadWire.js";
async function fixture(){
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"tf-thread-worker-")));
 const inside=path.join(root,"project");await fs.mkdir(inside);
 const journal=path.join(root,"journal");let runs=0;const frames:RemoteThreadFrame[]=[];
 function make(){return createRemoteThreadWorker({machineId:()=>"mac",roots:()=>[inside],journalDir:journal,send:f=>frames.push(f),async run(){runs++;return {text:"ok",sessionId:"s"};}})}
 const launch:ThreadLaunch={ticket:{attemptId:"attempt",deliveryId:"delivery",chatId:"chat",roleId:"u-secretary",machineId:"mac",generation:1},workspaceRoot:inside,sessionId:null,prompt:"test",model:{provider:"fixture"},systemPrompt:"fixture",readOnly:true};
 function start(worker:ReturnType<typeof make>,l=launch){worker.receive({type:"thread_start",attemptId:l.ticket.attemptId,launch:l});}
 return {root,inside,launch,make,start,frames,get runs(){return runs},cleanup:()=>fs.rm(root,{recursive:true,force:true})};
}
describe("remote host worker first-accept and local path guards",()=>{
 it("does not execute before server run and will not re-execute a delivery after restart",async()=>{
  const f=await fixture();try{const worker=f.make();f.start(worker);
   await expect.poll(()=>f.frames.at(-1)?.type).toBe("thread_prepared");
   expect(f.runs).toBe(0);
   worker.receive({type:"thread_run",attemptId:"attempt"});
   await expect.poll(()=>f.frames.at(-1)?.type).toBe("thread_final");expect(f.runs).toBe(1);
   const other=f.make();f.start(other,{...f.launch,ticket:{...f.launch.ticket,attemptId:"attempt-again"}});
   await expect.poll(()=>f.frames.at(-1)?.type).toBe("thread_failed");expect(f.runs).toBe(1);
  }finally{await f.cleanup();}
 });
 it("denies writes in read-only pilot and outside roots, regardless of valid frame",async()=>{
  const f=await fixture();try{const worker=f.make();f.start(worker,{...f.launch,readOnly:false});
   await expect.poll(()=>f.frames.at(-1)?.type).toBe("thread_failed");
   const denied=f.make();f.start(denied,{...f.launch,workspaceRoot:f.root});
   await expect.poll(()=>f.frames.length).toBe(2);expect(f.frames.at(-1)?.type).toBe("thread_failed");expect(f.runs).toBe(0);
  }finally{await f.cleanup();}
 });
 it("denies symlink selections and rejects a different machine identity",async()=>{
  const f=await fixture();try{const link=path.join(f.inside,"escape");await fs.symlink(f.root,link);
   const worker=f.make();f.start(worker,{...f.launch,workspaceRoot:link});
   await expect.poll(()=>f.frames.at(-1)?.type).toBe("thread_failed");
   f.start(worker,{...f.launch,ticket:{...f.launch.ticket,machineId:"other"}});
   await expect.poll(()=>f.frames.length).toBe(2);expect(f.frames.at(-1)?.type).toBe("thread_failed");expect(f.runs).toBe(0);
  }finally{await f.cleanup();}
 });
});
