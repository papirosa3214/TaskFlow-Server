import {describe,it,expect,vi} from "vitest";
vi.mock("../src/runtime/essenceJournal.js",()=>({appendEssence:vi.fn(()=>"fixture-essence"),recentEssence:vi.fn(()=>[])}));
import {randomUUID} from "node:crypto";
import {ModelRuntime} from "@earendil-works/pi-coding-agent";
import {createAssistantMessageEventStream,type Api,type AssistantMessage,type Message,type Model,type Provider} from "@earendil-works/pi-ai";
import {compactRemoteViaSdk,createRemoteCompactionController,validRemoteProjection} from "../src/runtime/remoteThreadCompaction.js";
const model={id:"compact-fixture",provider:"fixture-remote-compact",api:"openai-completions",name:"Fixture",baseUrl:"https://invalid.invalid",input:["text"],reasoning:false,contextWindow:64000,maxTokens:4000,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}} as Model<Api>;
const usage={input:100,output:40,cacheRead:0,cacheWrite:0,totalTokens:140,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
const summary="Цель: проверить удалённое исполнение. Сохраняем решения и точные пути. Выполнены исходные проверки. Открытый вопрос: убедиться, что последние сообщения сохраняются. Следующий шаг: проверить результат с владельцем.";
function history():Message[]{
 const messages:Message[]=[];
 for(let i=0;i<36;i++){
  messages.push({role:"user",content:"owner "+i+" "+("specific context "+i+" ").repeat(130),timestamp:Date.now()+i*2});
  messages.push({role:"assistant",api:model.api,provider:model.provider,model:model.id,content:[{type:"text",text:"answer "+i+" "+("observed result "+i+" ").repeat(130)}],stopReason:"stop",timestamp:Date.now()+i*2+1,usage});
 }
 return messages;
}
describe("remote compaction reuses the actual SDK",()=>{
 it("compacts an in-memory SDK projection through a synthetic native provider, retaining recent turns",async()=>{
  const runtime=await ModelRuntime.create({allowModelNetwork:false,refreshOnCreate:false});let calls=0;
  const stream=()=>{
   calls++;const s=createAssistantMessageEventStream();
   const m={role:"assistant",api:model.api,provider:model.provider,model:model.id,content:[{type:"text",text:summary}],stopReason:"stop",timestamp:Date.now(),usage} as AssistantMessage;
   s.push({type:"start",partial:m});s.push({type:"done",message:m,reason:"stop"});s.end();return s;
  };
  const provider:Provider={id:model.provider,name:"Offline fixture",auth:{apiKey:{resolve:async()=>({auth:{apiKey:"fixture-only"}})}},getModels:()=>[model],stream:stream as any,streamSimple:stream};
  runtime.registerNativeProvider(provider);
  try{
   const messages=history();
   const candidate=await compactRemoteViaSdk({runtime,model,sessionId:randomUUID(),messages,signal:AbortSignal.timeout(10000)});
   expect(candidate).not.toBeNull();expect(calls).toBeGreaterThan(0);
   expect(candidate!.summary).toContain("удалённое исполнение");expect(JSON.stringify(candidate!.messages)).toContain("answer 35");
   expect(JSON.stringify(candidate!.messages).length).toBeLessThan(JSON.stringify(messages).length);
   expect(messages.length).toBe(72);expect(validRemoteProjection(candidate!.messages)).toBe(true);
  }finally{await runtime.dispose();}
 },20000);
 it("does not mark a candidate applied without exact host acknowledgement",async()=>{
  let applied=0;const messages=history();
  const controller=createRemoteCompactionController({chatId:"fixture",roleId:"u-secretary",model,runtime:{} as ModelRuntime,systemPrompt:"role",tools:[],onApplied:()=>{applied++},
   compactor:async()=>({summary,messages:[{role:"user",content:summary,timestamp:Date.now()},...messages.slice(-4)]})});
  const signal=new AbortController().signal;
  const proposed=await controller.execute("session",{phase:"manual",messages},signal);
  expect(proposed.status).toBe("verified");expect(applied).toBe(0);
  await expect(controller.execute("session",{phase:"ack",id:"wrong",source:proposed.source,candidate:proposed.candidate},signal)).rejects.toThrow();
  expect(applied).toBe(0);
  expect(await controller.execute("session",{phase:"ack",id:proposed.id,source:proposed.source,candidate:proposed.candidate},signal)).toEqual({status:"applied"});
  expect(applied).toBe(1);
 });
 it("rejects orphan tool results",()=>{
  expect(validRemoteProjection([{role:"toolResult",toolCallId:"missing",toolName:"read",content:[{type:"text",text:"fixture"}],isError:false,timestamp:1}])).toBe(false);
 });
});
