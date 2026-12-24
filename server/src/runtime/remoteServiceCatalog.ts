import {randomUUID} from "node:crypto";
import {Check} from "typebox/value";
import type {Tool} from "./universalTaskflow.js";
import type {ThreadService} from "../host/remoteThreadWire.js";

/** Only pass the already scoped server catalog (e.g. scopedAssistantServiceTools),
 * never the universal host or old hub. Server validates the same original
 * schema and performs the tool under the current chat/request context. */
export function createRemoteServiceCatalog(tools:readonly Tool[]){
 const registry=new Map<string,Tool>();
 for(const tool of tools){
  if(!/^taskflow_[a-z0-9_]{1,70}$/.test(tool.name)||/^taskflow_(?:host(?:_|$)|bash(?:_|$)|shell(?:_|$)|execute(?:_|$)|tool_hub(?:_|$)|read_many(?:_|$))/i.test(tool.name))
   throw Error("Серверный тред не может получить обходной инструмент: "+tool.name);
  if(registry.has(tool.name))throw Error("Повтор инструмента: "+tool.name);
  registry.set(tool.name,tool);
 }
 const services:ThreadService[]=[...registry.values()].map(tool=>({
  name:tool.name,description:tool.description,
  parameters:JSON.parse(JSON.stringify(tool.parameters))
 }));
 async function execute(name:string,args:Record<string,unknown>,signal:AbortSignal){
  signal.throwIfAborted();
  const tool=registry.get(name);
  if(!tool)throw Error("Инструмент не назначен этому ходу.");
  if(!Check(tool.parameters,args))throw Error("Неверные параметры "+name+"; используй схему зарегистрированного инструмента.");
  const output=await tool.execute(randomUUID(),args,signal);
  signal.throwIfAborted();
  if(!output||typeof output!=="object"||!Array.isArray(output.content))throw Error("Некорректный результат инструмента.");
  return output as Record<string,unknown>;
 }
 return {services,execute};
}
