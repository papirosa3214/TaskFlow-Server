import {describe,expect,it,vi} from "vitest";
import {Type} from "typebox";
import {createNativeCodeModeTool} from "../src/runtime/nativeCodeMode.js";
import {presentedToolCall,stepDetail} from "../src/runtime/chatLiveTurn.js";
import {createScriptSandboxDriver} from "../src/runtime/scriptSandbox.js";
import {TOOL_INTENT_MARK} from "../src/runtime/toolIntent.js";

const read={name:"read",description:"Read a fixture",parameters:Type.Object({path:Type.String()},{additionalProperties:false}),execute:vi.fn(async(_id:string,args:any)=>({content:[{type:"text",text:args.path}]}))};
describe("native read-only Code Mode",()=>{
 it("preserves the existing factory worker transport and its isolated API",async()=>{
  const agent=vi.fn(async()=>({text:"fixture"}));
  const result=await createScriptSandboxDriver({source:"return {reply:await agent('fixture'),tools:typeof tools};",timeoutMs:1000})({args:{},api:{agent} as any});
  expect(result).toEqual({reply:{text:"fixture"},tools:"undefined"});
  expect(agent).toHaveBeenCalledTimes(1);
 });
 it("runs twenty reads inside one call, returns only a compact summary and uses current intent",async()=>{
  read.execute.mockClear();
  const t=createNativeCodeModeTool([read])!;
  const result=await t.execute("batch",{operation:"code",intent:"Сверяю двадцать файлов",source:"let count=0; for(let i=0;i<20;i++){const r=await tools.call('read',{path:'file-'+i});if(r.content[0].text.startsWith('file-')) count++;} return {count};"});
  expect(read.execute).toHaveBeenCalledTimes(20);
  expect(JSON.parse(result.content[0].text)).toMatchObject({result:{count:20},calls:20});
  expect(result.content[0].text).not.toContain("file-");
  const displayed=presentedToolCall(t.name,{operation:"code",intent:"Сверяю двадцать файлов",source:"private-code"});
  expect(JSON.stringify(displayed)).not.toContain("private-code");
  expect(stepDetail(displayed.tool,displayed.args)).toBe(TOOL_INTENT_MARK+"Сверяю двадцать файлов");
 });
 it("only exposes explicitly allowed native read tools, never calls writes or shell",async()=>{
  const write={...read,name:"write",execute:vi.fn(async()=>({content:[]}))};
  const t=createNativeCodeModeTool([read,write])!;
  await expect(t.execute("bad",{operation:"code",intent:"Проверяю доступ",source:"return await tools.call('write',{path:'x'});"})).rejects.toThrow();
  expect(write.execute).not.toHaveBeenCalled();
  await expect(t.execute("bad-schema",{operation:"code",intent:"Проверяю схему",source:"return tools.call('read',{path:1});"})).rejects.toThrow();
  await expect(t.execute("no-intent",{operation:"code",source:"return 1;"})).rejects.toThrow(/intent/);
  const isolated=await t.execute("isolation",{operation:"code",intent:"Проверяю среду",source:"return [typeof process,typeof require,typeof fetch,typeof agent];"});
  expect(JSON.parse(isolated.content[0].text).result).toEqual(["undefined","undefined","undefined","undefined"]);
 });
 it("uses only the Assistant's existing authorized knowledge MCP path",async()=>{
  const invoke=vi.fn(async()=>({content:[{type:"text",text:"fixture"}]}));
  const discovery=vi.fn(async()=>({content:[{type:"text",text:JSON.stringify({name:"knowledge_search",parameters:{type:"object",properties:{query:{type:"string"}}}})}]}));
  const integration={name:"taskflow_integration_call",description:"native integration",parameters:Type.Object({service:Type.String(),tool_name:Type.String(),arguments:Type.Record(Type.String(),Type.Unknown())}),execute:invoke};
  const catalog={name:"taskflow_integrations",description:"catalog",parameters:Type.Object({service:Type.String(),tool_name:Type.String()}),execute:discovery};
  expect(createNativeCodeModeTool([integration,catalog],undefined,undefined,false)).toBeUndefined();
  const t=createNativeCodeModeTool([integration,catalog],undefined,undefined,true)!;
  await t.execute("describe",{operation:"describe",intent:"Уточняю поиск",names:["knowledge_search"]});
  expect(discovery).toHaveBeenCalledWith(expect.any(String),{service:"knowledge",tool_name:"knowledge_search"},undefined);
  await t.execute("batch",{operation:"code",intent:"Читаю базу знаний",source:"return await tools.call('knowledge_search',{query:'fixture'});"});
  expect(invoke).toHaveBeenCalledWith(expect.any(String),{service:"knowledge",tool_name:"knowledge_search",arguments:{query:"fixture"}},expect.any(AbortSignal));
  await expect(t.execute("blocked",{operation:"code",intent:"Проверяю запрет",source:"return tools.call('knowledge_research',{query:'fixture'});"})).rejects.toThrow();
  expect(invoke).toHaveBeenCalledTimes(1);
 });
 it("does not execute after abort or exceed bounded read calls",async()=>{
  const t=createNativeCodeModeTool([read])!;
  const aborted=new AbortController();aborted.abort();
  await expect(t.execute("cancel",{operation:"code",intent:"Читаю",source:"return tools.call('read',{path:'a'});"},aborted.signal)).rejects.toThrow();
  read.execute.mockClear();
  await expect(t.execute("limit",{operation:"code",intent:"Проверяю лимит",source:"for(let i=0;i<40;i++){await tools.call('read',{path:'a'});} return 1;"})).rejects.toThrow(/лимит/i);
  expect(read.execute).toHaveBeenCalledTimes(30);
 });
});
