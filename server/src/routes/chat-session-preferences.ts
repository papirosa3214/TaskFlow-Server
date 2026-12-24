import {hermesNativeModels} from "../runtime/hermesModelCatalog.js";
import {hermesPilotEnabled} from "../runtime/hermesNativeChat.js";
import type {FastifyInstance} from "fastify";
import db from "../db.js";
import {authOrApiToken} from "../auth.js";
import {isOwner} from "../access.js";
import {piRuntime} from "../runtime/PiRuntimeAdapter.js";
import {loadRoleRouting, externalRuntime} from "../roleRouting.js";
import {externalAgentCatalog} from "../runtime/externalAgentSession.js";
import {chatEffortLevel} from "../runtime/acpAgentSession.js";
import type {CatalogModel} from "../runtime/modelCatalog.js";
import {readChatPreferences,writeChatPreferences} from "../lib/chatSessionPreferences.js";
export function registerChatSessionPreferenceRoutes(app:FastifyInstance){
 const access=(req:any,reply:any)=>{
  if(!isOwner(req.userId)||(db.prepare("SELECT type FROM users WHERE id=?").get(req.userId) as any)?.type!=="human") {reply.code(403).send({error:"только владелец"});return false;}
  const row=db.prepare("SELECT c.closed_at FROM chats c JOIN chat_members m ON m.chat_id=c.id AND m.member_id=? WHERE c.id=?").get(req.userId,req.params.id) as any;
  if(!row){reply.code(404).send({error:"Чат не найден"});return false;}
  const members=db.prepare("SELECT member_id FROM chat_members WHERE chat_id=?").all(req.params.id) as any[];
  // Роль в личном чате: владелец и одна роль. Раньше правило было «только
  // Помощник» — и в чате с любой другой ролью выбор модели и уровня
  // рассуждений был недоступен (владелец 29.10.2026: «с другими всеми
  // ролями должна быть именно та схема — мозг и папка»).
  const other=members.map((m:any)=>String(m.member_id)).find((id:string)=>id!==String(req.userId))??"";
  const roleKey=other.startsWith("role_")?other.slice(5):other==="u-secretary"?"secretary":null;
  if(members.length!==2||!roleKey){reply.code(400).send({error:"Настройки доступны в треде с одной ролью"});return false;}
  return {...row,roleKey};
 };
 app.get("/api/threads/:id/session-preferences",{preHandler:authOrApiToken},async(req:any,reply)=>{
  if(!access(req,reply))return;
  return readChatPreferences(req.params.id);
 });
 app.put("/api/threads/:id/session-preferences",{preHandler:authOrApiToken},async(req:any,reply)=>{
  const row=access(req,reply);if(!row)return;
  if(row.closed_at)return reply.code(409).send({error:"Сессия закрыта"});
  if(hermesPilotEnabled(req.params.id,row.roleKey)){
   const native=await hermesNativeModels();
   const catalog:CatalogModel[]=native.models.map(model=>({id:model.id,provider:model.providerSlug,name:model.title,available:model.available}));
   try{return writeChatPreferences(req.params.id,req.body??{},catalog,native.current,
    (list,ref)=>list.find(model=>model.id===ref)??null);}
   catch(error){return reply.code(400).send({error:(error as Error).message});}
  }
  // Каталог для проверки выбора. Внутренняя роль — каталог Pi («провайдер/модель»).
  // Внешний агент называет свои модели сам (ACP config options), и id у него свои
  // («custom:…:модель»), поэтому такой выбор проверяется точным id по каталогу агента
  // и с его же уровнями размышлений: иначе пилюля показывает каталог Гермеса,
  // а сохранение отвечает «Выбранная модель недоступна» (владелец 02.12.2026).
  const runtime=externalRuntime(row.roleKey);
  const agent=runtime?await externalAgentCatalog(runtime,{probeWhenEmpty:true}):null;
  const catalog:CatalogModel[]=agent
   ?agent.models.map((model)=>({id:model.id,provider:runtime as string,name:model.title,thinkingLevels:agent.thinkingLevels}))
   :await piRuntime.listModels();
  // Модель по умолчанию — из маршрутизации той роли, с которой владелец
  // говорит в этом чате (у Помощника это secretary, как и раньше). У внешнего
  // агента своей модели по умолчанию нет: он работает на своей, пока не выбрали.
  const defaultModel=agent?null:loadRoleRouting().models[row.roleKey]??null;
  // Уровень приходит из словаря TaskFlow; ACP зовёт выключенные «none» — приводим
  // сразу, чтобы в базе и в подсказках жило одно написание.
  const body={...(req.body??{})};
  if(typeof body.thinkingLevel==="string")body.thinkingLevel=chatEffortLevel(body.thinkingLevel);
  const resolve=agent?(list:CatalogModel[],ref:string|null|undefined)=>list.find((model)=>model.id===(ref??"").trim())??null:undefined;
  try{return writeChatPreferences(req.params.id,body,catalog,defaultModel,resolve);}
  catch(error){return reply.code(400).send({error:(error as Error).message});}
 });
}
