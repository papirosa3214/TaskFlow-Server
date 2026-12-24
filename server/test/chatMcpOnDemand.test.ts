import { expect,it,vi } from "vitest";
import { Type } from "typebox";
import { createOnDemandMcp } from "../src/runtime/chatMcpOnDemand.js";

const tool=(name:string)=>({name,description:name,parameters:Type.Object({query:Type.String()},{additionalProperties:false}),execute:vi.fn(async(_id:string,_args:unknown,_signal?:AbortSignal)=>({content:[]}))});
function fixture(){
  const allowed=tool("dev21st_search"),denied=tool("dev21st_delete");
  const a={tools:[allowed,denied],close:vi.fn(async()=>{})},b={tools:[],close:vi.fn(async()=>{})};
  const ca=vi.fn(async()=>a),cb=vi.fn(async()=>b);
  const invoke=vi.fn(async(t:typeof allowed,id:string,args:Record<string,unknown>,signal?:AbortSignal)=>t.execute(id,args,signal));
  const run=createOnDemandMcp([{id:"a",purpose:"UI интерфейс",connect:ca},{id:"b",purpose:"Other",connect:cb}],{authorize:name=>name===allowed.name,invoke:invoke as any});
  return {run,a,b,ca,cb,allowed,denied,invoke,list:run.tools[0],call:run.tools[1]};
}
it("does not dial a provider during startup or listing, even when enabled",async()=>{
 const x=fixture();
 expect(x.ca).not.toHaveBeenCalled();expect(x.cb).not.toHaveBeenCalled();
 const r=await x.list.execute("list",{});
 expect(r.content[0].text).toContain('"id":"a"');
 expect(x.ca).not.toHaveBeenCalled();expect(x.cb).not.toHaveBeenCalled();
 await x.run.close();
});
it("opens only the named provider and keeps its authorized tools available for this turn",async()=>{
 const x=fixture();
 const r=await x.list.execute("list",{service:"a"});
 expect(r.content[0].text).toContain("dev21st_search");
 expect(r.content[0].text).not.toContain("dev21st_delete");
 await x.call.execute("ok",{service:"a",tool_name:"dev21st_search",arguments:{query:"buttons"}});
 expect(x.ca).toHaveBeenCalledTimes(1);expect(x.cb).not.toHaveBeenCalled();
 expect(x.invoke).toHaveBeenCalledWith(x.allowed,"ok",{query:"buttons"},undefined);
 expect(x.allowed.execute).toHaveBeenCalledTimes(1);
 await x.run.close();
 expect(x.a.close).toHaveBeenCalledTimes(1);
});
it("rejects forbidden calls before connection and checks the exact remote schema",async()=>{
 const x=fixture();
 await expect(x.call.execute("bad",{service:"a",tool_name:"dev21st_delete",arguments:{query:"all"}})).rejects.toThrow("не разрешена");
 expect(x.ca).not.toHaveBeenCalled();
 await expect(x.call.execute("bad",{service:"a",tool_name:"dev21st_search",arguments:{query:22}})).rejects.toThrow("не соответствуют");
 expect(x.invoke).not.toHaveBeenCalled();
 await x.run.close();
});
it("gateway resolves a service by purpose, returns only the selected schema, then executes with arguments",async()=>{
 const x=fixture();
 const first:any=await x.run.gateway.resolve({id:"g1",request:"UI интерфейс search"});
 const missing=JSON.parse(first.content[0].text);
 expect(missing).toMatchObject({ok:false,status:"needs_arguments",resolved:{kind:"mcp",service:"a",tool_name:"dev21st_search"}});
 expect(first.details.gateway.status).toBe("needs_arguments");
  expect(missing.resolved.parameters.properties.query).toBeTruthy();
 expect(x.invoke).not.toHaveBeenCalled();
 const second:any=await x.run.gateway.resolve({id:"g2",request:"UI интерфейс search",arguments:{query:"buttons"}});
 expect(second.details.gateway).toEqual({kind:"mcp",service:"a",tool:"dev21st_search"});
 expect(x.invoke).toHaveBeenCalledWith(x.allowed,"g2",{query:"buttons"},undefined);
 await x.run.close();
});
it("gateway dispatches an explicitly named service without dialing others",async()=>{
 const x=fixture();
 const out:any=await x.run.gateway.resolve({id:"g",service:"b",request:"anything"});
 expect(JSON.parse(out.content[0].text)).toMatchObject({ok:false,status:"not_found",service:"b"});
 expect(x.cb).toHaveBeenCalledTimes(1);
 expect(x.ca).not.toHaveBeenCalled();
 await x.run.close();
});

it("gateway ignores a generic word like поиск when choosing a service by purpose, but resolves a distinctive phrase and a command prefix",async()=>{
 const graftTool=tool("graft_search");
 const graft={tools:[graftTool],close:vi.fn(async()=>{})};
 const cg=vi.fn(async()=>graft);
 const run=createOnDemandMcp([{id:"graft",purpose:"Поиск по графу исходного кода",connect:cg}],{authorize:()=>true});
 const generic:any=await run.gateway.resolve({id:"g1",request:"поиск по файлам роли"});
 expect(generic).toBeUndefined();
 expect(cg).not.toHaveBeenCalled();
 const phrase:any=await run.gateway.resolve({id:"g2",request:"поиск по графу исходного кода"});
 expect(JSON.parse(phrase.content[0].text)).toMatchObject({ok:false,status:"needs_arguments",resolved:{kind:"mcp",service:"graft",tool_name:"graft_search"}});
 expect(cg).toHaveBeenCalledTimes(1);
 const prefixed:any=await run.gateway.resolve({id:"g3",tool_name:"graft_search"});
 expect(JSON.parse(prefixed.content[0].text)).toMatchObject({ok:false,status:"needs_arguments",resolved:{service:"graft",tool_name:"graft_search"}});
 await run.close();
});

it("closes a late connection and evicts the failed attempt so a retry reconnects",async()=>{
 const close=vi.fn(async()=>{});let resolve!:(c:{tools:[];close:typeof close})=>void;
 const ca=vi.fn(()=>new Promise<{tools:[];close:typeof close}>(yes=>{resolve=yes;}));
 const cb=vi.fn(async()=>({tools:[],close}));
 const run=createOnDemandMcp([{id:"a",purpose:"UI",connect:ca},{id:"b",purpose:"Other",connect:cb}],{authorize:()=>true,timeoutMs:8});
 const list=run.tools[0];
 await expect(list.execute("a",{service:"a"})).rejects.toThrow("вовремя");
 await expect(list.execute("again",{service:"a"})).rejects.toThrow("вовремя");
 expect(ca).toHaveBeenCalledTimes(2);expect(cb).not.toHaveBeenCalled();
 await run.close();resolve({tools:[],close});
 await vi.waitFor(()=>expect(close).toHaveBeenCalledTimes(1));
});

it("gateway: неизвестный service — структурированный not_found со списком, регистр не важен",async()=>{
 const x=fixture();
 const out:any=await x.run.gateway.resolve({id:"n1",service:"NOPE"});
 const data=JSON.parse(out.content[0].text);
 expect(data.status).toBe("not_found");
 expect(data.services.map((service:any)=>service.id)).toEqual(["a","b"]);
 expect(out.details.gateway.status).toBe("not_found");
 expect(x.ca).not.toHaveBeenCalled();expect(x.cb).not.toHaveBeenCalled();
 await x.run.gateway.resolve({id:"n2",service:"A",tool_name:"dev21st_search",arguments:{query:"x"}});
 expect(x.ca).toHaveBeenCalledTimes(1);
 expect(x.invoke).toHaveBeenCalled();
 await x.run.close();
});
it("gateway: service-only возвращает команды сервиса без выполнения",async()=>{
 const x=fixture();
 const out:any=await x.run.gateway.resolve({id:"s1",service:"a"});
 const data=JSON.parse(out.content[0].text);
 expect(data).toMatchObject({ok:true,status:"service_commands",service:"a"});
 expect(data.choices).toHaveLength(1);
 expect(data.choices[0]).toMatchObject({kind:"mcp",service:"a",tool_name:"dev21st_search"});
 expect(data.choices[0].fields).toContain("query");
 expect(out.details.gateway.status).toBe("service_commands");
 expect(x.invoke).not.toHaveBeenCalled();
 await x.run.close();
});
it("gateway: null-поля отбрасываются до проверки схемы",async()=>{
 const x=fixture();
 const out:any=await x.run.gateway.resolve({id:"z1",service:"a",tool_name:"dev21st_search",arguments:{query:"buttons",note:null}});
 expect(x.invoke).toHaveBeenCalledWith(x.allowed,"z1",{query:"buttons"},undefined);
 expect(out.details.gateway).toEqual({kind:"mcp",service:"a",tool:"dev21st_search"});
 await x.run.close();
});
it("gateway: слабый единственный внешний кандидат — ambiguous, не выполнение",async()=>{
 const weak={name:"alpha_beta",description:"gammaword",parameters:Type.Object({query:Type.String()},{additionalProperties:false}),execute:vi.fn(async()=>({content:[]}))};
 const conn={tools:[weak],close:vi.fn(async()=>{})};
 const run=createOnDemandMcp([{id:"s",purpose:"Special purpose",connect:vi.fn(async()=>conn)}],{authorize:()=>true});
 const out:any=await run.gateway.resolve({id:"w1",service:"s",request:"gammawordx"});
 const data=JSON.parse(out.content[0].text);
 expect(data.status).toBe("ambiguous");
 expect(data.choices).toHaveLength(1);
 expect(data.choices[0]).toMatchObject({kind:"mcp",service:"s",tool_name:"alpha_beta"});
 expect(out.details.gateway.status).toBe("ambiguous");
 expect(weak.execute).not.toHaveBeenCalled();
 await run.close();
});
it("gateway: внешняя команда требует отрыва не меньше двух",async()=>{
 const mk=(name:string,description:string)=>({name,description,parameters:Type.Object({query:Type.String()},{additionalProperties:false}),execute:vi.fn(async()=>({content:[]}))});
 const close=vi.fn(async()=>{});
 const run1=createOnDemandMcp([{id:"s",purpose:"Svc",connect:vi.fn(async()=>({tools:[mk("svc_search","поиск"),mk("svc_find","поиски")],close}))}],{authorize:()=>true});
 const tied:any=await run1.gateway.resolve({id:"t1",service:"s",request:"поиск"});
 const tiedData=JSON.parse(tied.content[0].text);
 expect(tiedData.status).toBe("ambiguous");
 expect(tiedData.choices.map((choice:any)=>choice.tool_name).sort()).toEqual(["svc_find","svc_search"]);
 await run1.close();
 const run2=createOnDemandMcp([{id:"s",purpose:"Svc",connect:vi.fn(async()=>({tools:[mk("svc_search","поиск"),mk("svc_find","другое")],close}))}],{authorize:()=>true});
 const clear:any=await run2.gateway.resolve({id:"t2",service:"s",request:"поиск"});
 expect(JSON.parse(clear.content[0].text)).toMatchObject({ok:false,status:"needs_arguments",resolved:{service:"s",tool_name:"svc_search"}});
 await run2.close();
});
it("gateway: равенство по назначению graft/gortex — сервисный ambiguous без подключений; слабое назначение не открывает сервис",async()=>{
 const cg=vi.fn(async()=>({tools:[],close:vi.fn(async()=>{})}));
 const cx=vi.fn(async()=>({tools:[],close:vi.fn(async()=>{})}));
 const run=createOnDemandMcp([
  {id:"graft",purpose:"Поиск по графу исходного кода",connect:cg},
  {id:"gortex",purpose:"Граф кода Gortex",connect:cx},
 ],{authorize:()=>true});
 const out:any=await run.gateway.resolve({id:"p1",request:"граф кода"});
 const data=JSON.parse(out.content[0].text);
 expect(data.status).toBe("ambiguous");
 expect(data.choices.map((choice:any)=>choice.service).sort()).toEqual(["gortex","graft"]);
 expect(data.choices[0]).toMatchObject({kind:"service"});
 expect(out.details.gateway.status).toBe("ambiguous");
 expect(cg).not.toHaveBeenCalled();expect(cx).not.toHaveBeenCalled();
 await run.close();

 const x=fixture();
 const weak:any=await x.run.gateway.resolve({id:"p2",request:"UI"});
 expect(weak).toBeUndefined();
 expect(x.ca).not.toHaveBeenCalled();
 await x.run.close();
});
it("gateway: вложенная схема MCP возвращается в needs_arguments и выполняется вложенно",async()=>{
 const nested={name:"svc_nested",description:"nested",parameters:Type.Object({arguments:Type.Object({query:Type.String()},{additionalProperties:false})},{additionalProperties:false}),execute:vi.fn(async(_id:string,args:unknown)=>({content:[{type:"text",text:JSON.stringify(args)}]}))};
 const conn={tools:[nested],close:vi.fn(async()=>{})};
 const run=createOnDemandMcp([{id:"s",purpose:"Svc",connect:vi.fn(async()=>conn)}],{authorize:()=>true});
 const flat:any=await run.gateway.resolve({id:"n1",service:"s",tool_name:"svc_nested",arguments:{query:"x"}});
 const flatData=JSON.parse(flat.content[0].text);
 expect(flatData.status).toBe("needs_arguments");
 expect(flatData.resolved.parameters.properties.arguments).toBeTruthy();
 expect(nested.execute).not.toHaveBeenCalled();
 const ok:any=await run.gateway.resolve({id:"n2",service:"s",tool_name:"svc_nested",arguments:{arguments:{query:"x"}}});
 expect(JSON.parse(ok.content[0].text)).toEqual({arguments:{query:"x"}});
 await run.close();
});
it("gateway: ошибка отсутствующего аргумента внешнего вызова становится needs_arguments при непустых аргументах",async()=>{
 const broken={name:"svc_broken",description:"broken",parameters:Type.Object({query:Type.String()},{additionalProperties:false}),execute:vi.fn(async()=>{throw new Error("Укажи query явно.");})};
 const conn={tools:[broken],close:vi.fn(async()=>{})};
 const run=createOnDemandMcp([{id:"s",purpose:"Svc",connect:vi.fn(async()=>conn)}],{authorize:()=>true});
 const out:any=await run.gateway.resolve({id:"b1",service:"s",tool_name:"svc_broken",arguments:{query:"x"}});
 expect(JSON.parse(out.content[0].text)).toMatchObject({ok:false,status:"needs_arguments",error:"Укажи query явно.",resolved:{service:"s",tool_name:"svc_broken"}});
 expect(out.details.gateway.status).toBe("needs_arguments");
 await run.close();
});
it("gateway: not_found внешней команды несёт список сервисов и details.status",async()=>{
 const x=fixture();
 const out:any=await x.run.gateway.resolve({id:"f1",service:"b",tool_name:"nope_nope"});
 const data=JSON.parse(out.content[0].text);
 expect(data.status).toBe("not_found");
 expect(data.services.map((service:any)=>service.id)).toEqual(["a","b"]);
 expect(out.details.gateway.status).toBe("not_found");
 await x.run.close();
});
it("gateway: runtime-ошибка со словом required не выдаётся за нехватку аргументов",async()=>{
 const broken={name:"svc_broken",description:"broken",parameters:Type.Object({query:Type.String()},{additionalProperties:false}),execute:vi.fn(async()=>{throw new Error("apiKey required for provider");})};
 const conn={tools:[broken],close:vi.fn(async()=>{})};
 const run=createOnDemandMcp([{id:"s",purpose:"Svc",connect:vi.fn(async()=>conn)}],{authorize:()=>true});
 await expect(run.gateway.resolve({id:"r1",service:"s",tool_name:"svc_broken",arguments:{query:"x"}})).rejects.toThrow("apiKey required for provider");
 await run.close();
});

it("service-level ambiguous choices carry no tool_name", async () => {
  const connect = () => Promise.resolve({ tools: [], close: vi.fn(async () => {}) });
  const run = createOnDemandMcp([
    { id: "gortex", purpose: "Граф кода Gortex", connect },
    { id: "graft", purpose: "Поиск по графу исходного кода", connect },
  ], { authorize: () => true });
  const out: any = await run.gateway.resolve({ id: "1", request: "gortex graft посмотри символы" });
  const data = JSON.parse(out.content[0].text);
  expect(data.status).toBe("ambiguous");
  for (const choice of data.choices) expect("tool_name" in choice).toBe(false);
  await run.close();
});

it("separate Assistant MCP cannot invoke host editing or fall back through the old gateway",async()=>{
 const search=tool("gortex_search"),edit=tool("gortex_edit"),refactor=tool("gortex_refactor");
 const conn={tools:[search,edit,refactor],close:vi.fn(async()=>{})};
 const run=createOnDemandMcp([{id:"gortex",purpose:"Code",connect:async()=>conn}],{authorize:()=>true},true);
 try{
  const catalog=await run.tools[0].execute("1",{service:"gortex"});
  expect(JSON.parse((catalog.content[0] as any).text).tools.map((x:any)=>x.name)).toEqual(["gortex_search"]);
  await expect(run.tools[1].execute("2",{service:"gortex",tool_name:"gortex_edit",arguments:{query:"outside"}})).rejects.toThrow();
  expect(await run.gateway.resolve({id:"3",service:"gortex",tool_name:"gortex_search",arguments:{query:"fixture"}})).toBeUndefined();
  await run.tools[1].execute("4",{service:"gortex",tool_name:"gortex_search",arguments:{query:"fixture"}});
  expect(search.execute).toHaveBeenCalledTimes(1);expect(edit.execute).not.toHaveBeenCalled();expect(refactor.execute).not.toHaveBeenCalled();
 }finally{await run.close();}
});

it("owner gate exposes formerly hidden MCP commands, rejects before executing, then passes exact arguments",async()=>{
 const search=tool("graft_search"),index=tool("graft_index");
 const ownerApprove=vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
 const run=createOnDemandMcp([{id:"graft",purpose:"code",connect:async()=>({tools:[search,index],close:async()=>{}})}],{authorize:()=>true,ownerApprove},true);
 try{
  const [list,call]=run.tools;
  expect((await list.execute("list",{service:"graft"})).content[0].text).toContain("graft_index");
  expect(await run.gateway.resolve({request:"index"} as any)).toBeUndefined();
  await call.execute("read",{service:"graft",tool_name:"graft_search",arguments:{query:"read"}});
  expect(ownerApprove).not.toHaveBeenCalled();expect(search.execute).toHaveBeenCalledTimes(1);
  const arguments1={query:"approved project"};
  const refused=await call.execute("denied",{service:"graft",tool_name:"graft_index",arguments:arguments1});
  expect(refused.content[0].text).toContain("not_approved");expect(index.execute).not.toHaveBeenCalled();
  await call.execute("allowed",{service:"graft",tool_name:"graft_index",arguments:arguments1});
  expect(ownerApprove).toHaveBeenLastCalledWith("graft","graft_index",arguments1,undefined);
  expect(index.execute).toHaveBeenCalledWith("allowed",arguments1,undefined);
 }finally{await run.close();}
});
