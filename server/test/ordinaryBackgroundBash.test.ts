import { expect, it } from "vitest";
import { Type } from "typebox";
import { createBackgroundJobs } from "../src/runtime/backgroundJobs.js";
import { withOrdinaryBackgroundBash, runLocalBackgroundBash } from "../src/runtime/ordinaryBackgroundBash.js";

const context={role:"secretary",chatId:"chat-a",cwd:"/tmp"};
const original:any={name:"bash",description:"shell",parameters:Type.Object({command:Type.String(),timeout:Type.Optional(Type.Number())}),execute:async()=>({content:[{type:"text",text:"foreground"}],details:{}})};
const decode=(r:any)=>JSON.parse(r.content[0].text);

it("background bash returns a tracked job; turn abort does not cancel it; completion reports once",async()=>{
 let complete!:(value:any)=>void;
 const ended:string[]=[];
 const jobs=createBackgroundJobs({run:()=>new Promise(resolve=>{complete=resolve;}),onStateChange:job=>{if(job.state==="done")ended.push(job.id);}});
 const tool=withOrdinaryBackgroundBash(original,context,jobs);
 const turn=new AbortController();
 const raw=await tool.execute("call",{command:"printf background",background:true},turn.signal);
 expect(raw.details).toHaveProperty("job_id");
 const result=decode(raw);
 expect(result.job_id).toMatch(/^bg_/);
 expect(jobs.status(result.job_id).state).toBe("running");
 turn.abort();
 expect(jobs.status(result.job_id).state).toBe("running");
 complete({ok:true,exitCode:0});
 await expect.poll(()=>jobs.status(result.job_id).state).toBe("done");
 expect(ended).toEqual([result.job_id]);
});
it("ordinary foreground bash keeps its original result",async()=>{
 const jobs=createBackgroundJobs({run:async()=>({ok:true})});
 const tool=withOrdinaryBackgroundBash(original,context,jobs);
 expect((await tool.execute("x",{command:"printf foreground"})).content[0].text).toBe("foreground");
});
it("job status and output stay in the originating conversation",async()=>{
 const jobs=createBackgroundJobs({run:async input=>{input.onChunk({stream:"stdout",data:"finished"});return {ok:true,exitCode:0};}});
 const tool=withOrdinaryBackgroundBash(original,context,jobs);
 const raw=await tool.execute("x",{command:"printf finished",background:true});
 expect(raw.details).toHaveProperty("job_id");
 const {job_id}=decode(raw);
 await expect.poll(()=>jobs.status(job_id).state).toBe("done");
 expect(decode(await tool.execute("s",{job_id,action:"status"})).state).toBe("done");
 expect(decode(await tool.execute("o",{job_id,action:"output"})).data).toBe("finished");
 const other=withOrdinaryBackgroundBash(original,{...context,chatId:"chat-b"},jobs);
 await expect(other.execute("bad",{job_id,action:"stop"})).rejects.toThrow(/другой переписке/);
});
it("local runner executes the real ordinary bash and captures its output",async()=>{
 const chunks:string[]=[];
 const result=await runLocalBackgroundBash({machineId:"server-110",command:"printf 'ordinary-runner-ready'",cwd:"/tmp",timeoutMs:2000,signal:new AbortController().signal,onChunk:c=>chunks.push(c.data)});
 expect(result).toMatchObject({ok:true,exitCode:0});
 expect(chunks.join("")).toContain("ordinary-runner-ready");
});

it("ordinary bash can stop its own tracked command",async()=>{
 let signal:AbortSignal|undefined;
 const jobs=createBackgroundJobs({run:input=>{signal=input.signal;return new Promise(()=>{});}});
 const tool=withOrdinaryBackgroundBash(original,context,jobs);
 const {job_id}=decode(await tool.execute("start",{command:"printf waiting",background:true}));
 const result=decode(await tool.execute("stop",{job_id,action:"stop"}));
 expect(result.state).toBe("stopped");
 expect(signal?.aborted).toBe(true);
});
it("local runner preserves a failing command exit code",async()=>{
 const chunks:string[]=[];
 const result=await runLocalBackgroundBash({machineId:"server-110",command:"printf 'failed-output'; exit 7",cwd:"/tmp",timeoutMs:2000,signal:new AbortController().signal,onChunk:c=>chunks.push(c.data)});
 expect(result).toMatchObject({exitCode:7});
 expect(chunks.join("")).toContain("failed-output");
});
