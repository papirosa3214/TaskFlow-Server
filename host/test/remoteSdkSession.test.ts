import {describe,it,expect} from "vitest";
import {promises as fs} from "node:fs";
import path from "node:path";
import os from "node:os";
import {createRemoteSdkRunner} from "../src/remoteSdkSession.js";
import type {ThreadLaunch} from "../src/remoteThreadWire.js";

const model={id:"offline-fixture",provider:"fixture",api:"openai-completions",name:"Fixture",contextWindow:32000,maxTokens:1000};
const usage={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
function message(content:Record<string,unknown>[],stopReason:"toolUse"|"stop"){return {role:"assistant",api:model.api,provider:model.provider,model:model.id,content,stopReason,timestamp:Date.now(),usage};}
async function fixture(){
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"tf-sdk-pilot-")));
 const project=path.join(root,"project");await fs.mkdir(project);
 await fs.writeFile(path.join(project,"probe.txt"),"line one\nREAL_REMOTE_FILE\nline three\n");
 await fs.writeFile(path.join(root,"private.txt"),"PRIVATE_FIXTURE");
 const launch:ThreadLaunch={ticket:{attemptId:"a",deliveryId:"d",chatId:"chat",roleId:"u-secretary",machineId:"mac",generation:1},workspaceRoot:project,sessionId:null,prompt:"Read the file",model,systemPrompt:"Fixture canon",readOnly:true};
 return {root,project,launch,sessionDir:path.join(root,"sessions"),cleanup:()=>fs.rm(root,{recursive:true,force:true})};
}
describe("actual SDK session using only synthetic model relay",()=>{
 it("really invokes read in the remote cwd, returns a final, resumes the same session",async()=>{
  const f=await fixture();try{
   const runner=createRemoteSdkRunner(f.sessionDir);const events:Record<string,unknown>[]=[];let calls=0;
   const first=await runner({launch:f.launch,signal:new AbortController().signal,requestTool:async()=>{throw Error("Unexpected tool")},emit:e=>events.push(e),
    async requestModel(messages,emit){calls++;
     expect(messages.some(m=>m.role==="system")).toBe(false);
     if(calls===1){
      const m=message([{type:"toolCall",id:"read-1",name:"read",arguments:{path:"probe.txt",offset:2,limit:1}}],"toolUse");
      emit({type:"start",partial:m});emit({type:"done",message:m,reason:"toolUse"});
     }else{
      const answer=JSON.stringify(messages.find(m=>m.role==="toolResult"));
      expect(answer).toContain("REAL_REMOTE_FILE");expect(answer).not.toContain("line one");
      const m=message([{type:"text",text:"Read confirmed"}],"stop");emit({type:"start",partial:m});emit({type:"done",message:m,reason:"stop"});
     }
    }});
   expect(first.text).toBe("Read confirmed");expect(calls).toBe(2);expect(events.some(e=>e.type==="tool_execution_end"&&!e.isError)).toBe(true);
   const second=await runner({launch:{...f.launch,sessionId:first.sessionId,prompt:"Continue",ticket:{...f.launch.ticket,attemptId:"b",deliveryId:"d2"}},signal:new AbortController().signal,requestTool:async()=>{throw Error("Unexpected tool")},emit:()=>{},
    async requestModel(messages,emit){expect(JSON.stringify(messages)).toContain("Read confirmed");expect(messages.some(m=>m.role==="system")).toBe(false);
     const m=message([{type:"text",text:"Resumed"}],"stop");emit({type:"start",partial:m});emit({type:"done",message:m,reason:"stop"});
    }});
   expect(second).toEqual({sessionId:first.sessionId,text:"Resumed"});
   const files=await fs.readdir(f.sessionDir);expect(files.length).toBe(1);const st=await fs.stat(path.join(f.sessionDir,files[0]!));expect(st.mode&0o077).toBe(0);
  }finally{await f.cleanup();}
 });
 it("adopts a stopped thread's new generation without losing its session; explicit fresh session does not replay history",async()=>{
  const f=await fixture();try{
   const runner=createRemoteSdkRunner(f.sessionDir);
   const answer=(launch:ThreadLaunch,expected?:string,excluded?:string)=>runner({launch,signal:new AbortController().signal,requestTool:async()=>{throw Error("Unexpected tool");},emit:()=>{},async requestModel(messages,emit){
    if(expected)expect(JSON.stringify(messages)).toContain(expected);
    if(excluded)expect(JSON.stringify(messages)).not.toContain(excluded);
    const m=message([{type:"text",text:launch.prompt}],"stop");emit({type:"start",partial:m});emit({type:"done",message:m,reason:"stop"});
   }});
   const first=await answer({...f.launch,prompt:"old answer"});
   const stopped=await answer({...f.launch,sessionId:first.sessionId,prompt:"resume after stop",ticket:{...f.launch.ticket,generation:2,attemptId:"b",deliveryId:"d2"}},"old answer");
   expect(stopped.sessionId).toBe(first.sessionId);
   const fresh=await answer({...f.launch,sessionId:null,prompt:"fresh",ticket:{...f.launch.ticket,generation:3,attemptId:"c",deliveryId:"d3"}},undefined,"old answer");
   expect(fresh.sessionId).not.toBe(first.sessionId);
   expect((await fs.readdir(path.join(f.sessionDir,"archive"))).length).toBe(1);
  }finally{await f.cleanup();}
 });
 it("uses the registered server service via RPC without a second hub",async()=>{
  const f=await fixture();try{
   const runner=createRemoteSdkRunner(f.sessionDir);let calls=0,tools=0;
   const services=[{name:"taskflow_fixture_lookup",description:"Fixture service",parameters:{type:"object",properties:{query:{type:"string"}},required:["query"],additionalProperties:false}}];
   const r=await runner({launch:{...f.launch,services},signal:new AbortController().signal,emit:()=>{},
    async requestTool(name,args){tools++;expect(name).toBe("taskflow_fixture_lookup");expect(args).toEqual({query:"memory"});return {content:[{type:"text",text:"SERVER_RESULT"}],details:{}};},
    async requestModel(messages,emit){calls++;
     const m=calls===1?message([{type:"toolCall",id:"service",name:"taskflow_fixture_lookup",arguments:{query:"memory"}}],"toolUse"):message([{type:"text",text:"Confirmed"}],"stop");
     if(calls>1)expect(JSON.stringify(messages)).toContain("SERVER_RESULT");
     emit({type:"start",partial:m});emit({type:"done",message:m,reason:m.stopReason});
    }});
   expect(r.text).toBe("Confirmed");expect(calls).toBe(2);expect(tools).toBe(1);
  }finally{await f.cleanup();}
 });
 it("refuses path beyond chosen root and does not expose protected text",async()=>{
  const f=await fixture();try{
   const runner=createRemoteSdkRunner(f.sessionDir);let calls=0;
   await runner({launch:f.launch,signal:new AbortController().signal,requestTool:async()=>{throw Error("Unexpected tool")},emit:()=>{},
    async requestModel(messages,emit){calls++;
     const m=calls===1?message([{type:"toolCall",id:"bad",name:"read",arguments:{path:"../private.txt"}}],"toolUse"):message([{type:"text",text:"Denied"}],"stop");
     if(calls>1){const data=JSON.stringify(messages.find(m=>m.role==="toolResult"));expect(data).not.toContain("PRIVATE_FIXTURE");expect(data).toContain("вне разрешённой");}
     emit({type:"start",partial:m});emit({type:"done",message:m,reason:m.stopReason});
    }});
   expect(calls).toBe(2);
  }finally{await f.cleanup();}
 });
});
