import { expect, it, vi } from "vitest";
import { Type } from "typebox";
import { Agent } from "@earendil-works/pi-agent-core";
import { SecretarySelfCheckGuard } from "../src/runtime/secretarySelfCheckGuard.js";

async function run(observe: (guard: SecretarySelfCheckGuard, event: any) => unknown) {
 const guard = new SecretarySelfCheckGuard();
 const executed: string[] = [], contexts: any[][] = [], hints: string[] = [];
 const model: any = { id:"fixture", name:"fixture", api:"openai-completions", provider:"fixture", baseUrl:"", reasoning:false, input:["text"], cost:{input:0,output:0,cacheRead:0,cacheWrite:0}, contextWindow:10000,maxTokens:1000 };
 const agent = new Agent({ initialState: { model, tools: [{ name:"probe", label:"probe", description:"read-only probe", parameters:Type.Object({query:Type.String()}), execute:async (_id:string,args:any)=>{executed.push(args.query);return {content:[{type:"text",text:"real result"}],details:{}};}}]}, streamFn: (_model:any,context:any)=>{
  contexts.push(structuredClone(context.messages));
  const index=contexts.length;
  const message:any={role:"assistant",content:index<=2?[{type:"toolCall",id:`call-${index}`,name:"probe",arguments:{query:"same"}}]:[{type:"text",text:"done"}], api:model.api,provider:model.provider,model:model.id,stopReason:index<=2?"toolUse":"stop",timestamp:Date.now(),usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
  return {async *[Symbol.asyncIterator](){yield {type:"done",reason:message.stopReason,message};},result:async()=>message};
 }});
 agent.toolExecution="sequential";
 agent.subscribe((event:any)=>{const hint=observe(guard,event);if(typeof hint==="string")hints.push(hint);});
 await agent.prompt("probe twice");
 return {agent,executed,contexts,hints};
}

it("SDK tool start without toolCalls does not abort execution or lose tool results",async()=>{
 const result=await run((guard,event)=>{if(event.type==="tool_execution_start")guard.noteParallelDispatch(event.toolCalls);});
 expect(result.executed).toEqual(["same","same"]);
 expect(result.agent.state.messages.filter((m:any)=>m.role==="toolResult")).toHaveLength(2);
 expect(result.contexts.at(-1)?.filter((m:any)=>m.role==="toolResult")).toHaveLength(2);
});

it("real SDK events retain start arguments for self-check and pass both results to the model",async()=>{
 const result=await run((guard,event)=>(guard as any).observeEvent(event));
 expect(result.executed).toEqual(["same","same"]);
 expect(result.hints).toHaveLength(1);
 expect(result.hints[0]).toContain("точный повтор");
 expect(result.agent.state.messages.filter((m:any)=>m.role==="toolResult").map((m:any)=>m.content[0].text)).toEqual(["real result","real result"]);
});

it("a soft self-check failure cannot abort a real SDK tool batch",async()=>{
 const warning=vi.spyOn(console,"warn").mockImplementation(()=>{});
 try {
  const result=await run((guard,event)=>{
   guard.observe=()=>{throw new Error("self-check failure");};
   return guard.observeEvent(event);
  });
  expect(result.executed).toEqual(["same","same"]);
  expect(result.agent.state.messages.filter((m:any)=>m.role==="toolResult")).toHaveLength(2);
  expect(warning).toHaveBeenCalled();
 } finally {warning.mockRestore();}
});
