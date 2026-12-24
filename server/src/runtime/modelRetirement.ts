import {randomUUID} from "node:crypto";
import type Database from "better-sqlite3";
import db from "../db.js";
import {ModelNotAvailableError} from "./errors.js";

// A permanent model-specific upstream verdict, not a provider limit or transient error.
export const MODEL_RETIREMENT_SCHEMA = `CREATE TABLE IF NOT EXISTS model_retirements (
 provider TEXT NOT NULL, model TEXT NOT NULL, retired_at TEXT NOT NULL,
 reason TEXT NOT NULL, PRIMARY KEY(provider,model)
)`;
type Notice = {userId:string; id:string};
const validRef=(value:unknown):value is string=>typeof value==="string" && /^[A-Za-z0-9._:/+\-]{1,200}$/.test(value);
const permanentCode=(value:unknown)=>typeof value==="string" && /^model[_ -]?(deprecated|retired|decommissioned)$/i.test(value.trim());
export function isConfirmedModelRetirement(status:unknown,error:unknown):boolean {
 if(status!==410) return false;
 if(error && typeof error==="object") {
  const e=error as Record<string,unknown>;
  return permanentCode(e.type)||permanentCode(e.code);
 }
 // SDK error path: require the actual upstream HTTP status and an explicit structured code.
 return typeof error==="string" && /["'](?:type|code)["']\s*:\s*["']model[_ -]?(?:deprecated|retired|decommissioned)["']/i.test(error);
}
export function createModelRetirementRegistry(database:Database.Database,publish:(notice:Notice)=>void=()=>{}) {
 database.exec(MODEL_RETIREMENT_SCHEMA);
 const retired=(provider:unknown,model:unknown)=>validRef(provider)&&validRef(model)&&Boolean(database.prepare("SELECT 1 FROM model_retirements WHERE provider=? AND model=?").get(provider,model));
 const mark=database.transaction((provider:string,model:string):Notice[]=>{
  const inserted=database.prepare("INSERT OR IGNORE INTO model_retirements(provider,model,retired_at,reason) VALUES(?,?,?,?)").run(provider,model,new Date().toISOString(),"ModelDeprecated (HTTP 410)");
  if(!inserted.changes)return [];
  const owners=database.prepare("SELECT id FROM users WHERE role='owner' AND type='human'").all() as {id:string}[];
  const notices:Notice[]=[];
  for(const owner of owners){
   const id=randomUUID();
   database.prepare("INSERT INTO notifications(id,user_id,type,text) VALUES(?,?,?,?)").run(id,owner.id,"model_catalog_watch",`Модель ${provider}/${model} отключена: провайдер подтвердил её снятие с обслуживания (HTTP 410). Повторные запросы остановлены. Остальные модели провайдера не отключены. Выберите другую модель.`.slice(0,500));
   notices.push({id,userId:owner.id});
  }
  return notices;
 });
 function note(provider:unknown,model:unknown,status:unknown,error:unknown):boolean {
  if(!validRef(provider)||!validRef(model)||!isConfirmedModelRetirement(status,error))return false;
  const notices=mark(provider,model);
  for(const notice of notices)try{publish(notice);}catch{/* durable inbox row remains available */}
  return true;
 }
 return {retired,note};
}
let instance:ReturnType<typeof createModelRetirementRegistry>|undefined;
function registry(){return instance??=createModelRetirementRegistry(db,notice=>{
 void import("../ws.js").then(({broadcastToUsers})=>broadcastToUsers([notice.userId],{type:"notification:new",notificationId:notice.id,taskId:null})).catch(()=>{});
});}
export function isModelRetired(provider:unknown,model:unknown):boolean {return registry().retired(provider,model);}
export function assertModelNotRetired(provider:unknown,model:unknown):void {
 if(isModelRetired(provider,model))throw new ModelNotAvailableError(String(model),String(provider));
}
export function noteModelRetirement(provider:unknown,model:unknown,status:unknown,error:unknown):boolean {
 try {return registry().note(provider,model,status,error);} catch(err){console.warn("model-retirement: failed to record verified verdict",err instanceof Error?err.name:"unknown");return false;}
}
