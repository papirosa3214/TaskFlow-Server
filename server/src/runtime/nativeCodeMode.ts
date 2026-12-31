import {Type} from "typebox";
import {Check} from "typebox/value";
import {runCodeSandbox} from "./scriptSandbox.js";
import {ASSISTANT_SCRIPT} from "./assistantScriptBrief.js";
import type {Tool} from "./universalTaskflow.js";

// Explicit capabilities, never regex-based inference from tool names. Each
// binding is the already-authorized native instance for this turn.
const READS=new Set(["read","grep","find","ls","taskflow_host_read","taskflow_host_grep",
 "taskflow_host_find","taskflow_host_ls","taskflow_library","taskflow_doc_read",
 "taskflow_kb_search","taskflow_rag_search","taskflow_tool_result","knowledge_search","knowledge_notes_search","knowledge_read"]);
export function createNativeCodeModeTool(native:readonly Tool[],legacy?:Tool,available:(name:string)=>boolean=()=>true,knowledgeEnabled=false):Tool|undefined{
 const bindings=new Map(native.filter(t=>READS.has(t.name)).map(t=>[t.name,t]));
 const describeMcp=new Map<string,(id:string,signal?:AbortSignal)=>Promise<unknown>>();
 // No generic service/operation dispatch in the sandbox. This adapter pins
 // both service and exact read operation; normal MCP authorization and schema
 // validation still execute on every call. Other roles never inherit it.
 const invoke=knowledgeEnabled?native.find(t=>t.name==="taskflow_integration_call"):undefined;
 const catalog=knowledgeEnabled?native.find(t=>t.name==="taskflow_integrations"):undefined;
 if(invoke&&catalog)for(const name of ["knowledge_search","knowledge_notes_search","knowledge_read"]){
  if(bindings.has(name))continue;
  const target={service:"knowledge",tool_name:name};
  bindings.set(name,{name,description:"Read-only knowledge MCP; exact schema via describe",
   parameters:Type.Record(Type.String(),Type.Unknown()),
   execute:(id,args,signal)=>invoke.execute(id,{...target,arguments:args},signal)});
  describeMcp.set(name,async(id,signal)=>{
   const response=await catalog.execute(id,target,signal);
   if(response?.isError)throw Error("Схема MCP недоступна");
   const schema=JSON.parse(response?.content?.find((p:any)=>p.type==="text")?.text??"null");
   if(schema?.name!==name||!schema.parameters)throw Error("Схема MCP не подтверждена");
   return {name,schema:schema.parameters};
  });
 }
 if(!bindings.size)return legacy;
 const names=[...bindings.keys()];
 const legacyOps=legacy?["locate_project","grep","jq_file","jq"]:[];
 const label=Type.String({minLength:1,maxLength:160,description:"Короткая фраза по-русски: что выполняется и зачем."});
 const parameters=Type.Object({
  ...(legacy?.parameters?.properties??{}),
  operation:Type.Union(["code","describe",...legacyOps].map(op=>Type.Literal(op))),
  source:Type.Optional(Type.String({minLength:1,maxLength:12000,description:"JavaScript: await tools.call(имя, аргументы), return только нужный результат."})),
  names:Type.Optional(Type.Array(Type.String(),{minItems:1,maxItems:8})),
  intent:legacy?Type.Optional(label):label,
 },{additionalProperties:false});
 let active=false;
 return {
  name:ASSISTANT_SCRIPT,parameters,
  description:"Code Mode (чтение): для нескольких связанных поисков, чтений и подсчётов выполни один JavaScript-скрипт с await tools.call(name,args); верни только выборку/итог. Обязателен intent. Доступны: "+names.join(", ")+". operation=describe, names — схемы выбранных операций; operation=code, source — скрипт. Без shell, сети, записи и запуска моделей. "+(legacy?"Также прежние locate_project, grep, jq_file, jq.":""),
  async execute(id,args,signal,onUpdate){
   signal?.throwIfAborted();
   if((args?.operation==="code"||args?.operation==="describe")&&(typeof args.intent!=="string"||!args.intent.trim()))throw Error("Code Mode: обязательное поле intent");
   if(!Check(parameters,args??{}))throw Error("Некорректные аргументы Code Mode");
   const operation=args.operation;
   if(legacyOps.includes(operation)&&legacy){
    const {intent,source,names,...original}=args;
    return legacy.execute(id,original,signal,onUpdate);
   }
   if(typeof args.intent!=="string"||!args.intent.trim())throw Error("Code Mode: обязательное поле intent");
   if(operation==="describe"){
    const selected=args.names??names.filter(available).slice(0,8);
    if(selected.some((name:string)=>!bindings.has(name)||!available(name)))throw Error("Недоступная операция Code Mode");
    const schemas:unknown[]=[];
    for(const name of selected){
      signal?.throwIfAborted();
      const discover=describeMcp.get(name);
      schemas.push(discover?await discover(id+":schema:"+name,signal):{name,schema:bindings.get(name)!.parameters});
    }
    return {content:[{type:"text",text:JSON.stringify(schemas)}]};
   }
   if(operation!=="code"||typeof args.source!=="string"||!args.source.trim())throw Error("Укажи operation=code и source");
   if(active)throw Error("Дождись завершения текущего Code Mode");
   active=true;
   const ctrl=new AbortController();
   const deadline=AbortSignal.timeout(30_000);
   const childSignal=AbortSignal.any([ctrl.signal,deadline,...(signal?[signal]:[])]);
   const operations:{id:string;tool:string;isError:boolean}[]=[];
   let next=0;
   try{
    const result=await runCodeSandbox(args.source,async payload=>{
     childSignal.throwIfAborted();
     const binding=typeof payload.name==="string"?bindings.get(payload.name):undefined;
     if(!binding||!available(binding.name)||!Check(binding.parameters,payload.args??{}))throw Error("Недоступная операция Code Mode или неверные аргументы");
     const callId=id+":code:"+(next++);
     let outcome:"done"|"error"="error";
     try{
      const data=await binding.execute(callId,payload.args??{},childSignal);
      if(data?.isError)throw Error("Операция чтения завершилась ошибкой: "+binding.name);
      if(!Array.isArray(data?.content)||data.content.some((c:any)=>c.type!=="text"))throw Error("Code Mode поддерживает только текстовые данные");
      outcome="done";
      return {content:data.content.map((c:any)=>({type:"text",text:String(c.text??"")}))};
     }finally{
      operations.push({id:callId,tool:binding.name,isError:outcome==="error"});
      onUpdate?.({content:[],details:{operation_calls:[...operations]}});
     }
    },childSignal);
    return {content:[{type:"text",text:JSON.stringify({result,calls:operations.length})}],details:{operation_calls:operations}};
   }finally{ctrl.abort();active=false;}
  },
 };
}
