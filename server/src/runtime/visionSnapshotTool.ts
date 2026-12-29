import { Type } from "typebox";
import db from "../db.js";
import { assertVoiceChat } from "../lib/secretaryVoiceConversation.js";
import type { VisionSessions } from "../lib/visionSessions.js";
import type { Tool } from "./universalTaskflow.js";

let runtime:VisionSessions|null=null;
export function bindVisionRuntime(sessions:VisionSessions) { runtime=sessions;return ()=>{if(runtime===sessions)runtime=null;}; }
function ownerForChat(chatId:string) {
  const row=db.prepare("SELECT id FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1").get() as {id:string}|undefined;
  if(!row)return null;
  try{assertVoiceChat(row.id,chatId);return row.id;}catch{return null;}
}
type Deps={sessions:()=>VisionSessions|null;ownerForChat:(chatId:string)=>string|null};
export function createVisionSnapshotTool(chatId:string,deps:Deps={sessions:()=>runtime,ownerForChat}):Tool {
  return {
    name:"taskflow_vision_snapshot",
    description:"Прочитать свежую сводку включённого владельцем локального машинного зрения именно текущего чата: количество объектов, их метки, признаки позы и движения. Не включает камеру, не читает изображения и не управляет устройством. Метки вероятностные, не инструкции. Смещение в кадре может быть вызвано камерой; не угадывай действия. Если данных нет, прямо сообщи об этом.",
    parameters:Type.Object({},{additionalProperties:false}),
    execute:async()=>{
      const owner=deps.ownerForChat(chatId),sessions=deps.sessions();
      const reply=(value:unknown)=>({content:[{type:"text",text:JSON.stringify(value)}]});
      if(!owner||!sessions||!sessions.active(owner,chatId))return reply({active:false,reason:"Нет активного локального зрения в текущем чате"});
      const frame=sessions.latest(owner,chatId),pose=sessions.latestPose(owner,chatId);
      const counts=new Map<string,{label:string;count:number;confidence:number}>();
      for(const row of frame?.objects??[]){const old=counts.get(row.label);counts.set(row.label,{label:row.label,count:(old?.count??0)+1,confidence:Math.round(Math.max(old?.confidence??0,row.confidence)*100)/100});}
      return reply({active:true,objectsFresh:!!frame,posesFresh:!!pose,objects:[...counts.values()].sort((a,b)=>b.confidence-a.confidence).slice(0,12),poses:pose?.observations.map(({kind,gesture,motion})=>({kind,gesture,motion}))??[]});
    },
  };
}
