import type {FastifyInstance} from "fastify";
import {resolveUserId} from "../auth.js";
import {integrationActionService} from "../lib/integrationActionService.js";
export function registerIntegrationActionRoutes(app:FastifyInstance,service=integrationActionService){
 const authorize=async(req:any,reply:any)=>{
  const token=/^Bearer (.+)$/i.exec(req.headers.authorization??'')?.[1];
  const identity=resolveUserId(app,token);
  if(!identity)return reply.code(401).send({error:'Нужен вход владельца'});
  if(identity.via==='api_token'||!service.canAccess(identity.userId,req.params.chatId,'room'))return reply.code(403).send({error:'Действие доступно владельцу в этом чате'});
  req.userId=identity.userId;
 };
 const base='/api/threads/:chatId/integration-actions/:id';
 app.get(base,{preHandler:authorize},async(req:any,reply)=>{
  try{return await service.load(req.userId,req.params.chatId,req.params.id);}catch{return reply.code(403).send({error:'Действие недоступно'});}
 });
 app.post(base+'/execute',{preHandler:authorize,bodyLimit:400_000},async(req:any,reply)=>{
  const b=req.body;
  if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['requestId','operation','revision','fields'].includes(k))||typeof b.requestId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(b.requestId)||!Number.isSafeInteger(b.revision)||b.revision<1||!['save','send'].includes(b.operation)||(b.operation==='send'&&b.fields!==undefined))return reply.code(422).send({error:'Неверная команда формы'});
  try{return await service.execute(req.userId,req.params.chatId,req.params.id,b);}catch{return reply.code(403).send({error:'Действие недоступно'});}
 });
}
