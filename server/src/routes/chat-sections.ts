import type {FastifyInstance} from "fastify";
import {authOrApiToken} from "../auth.js";
import db from "../db.js";
import {broadcast} from "../ws.js";
import {listChatSections,saveChatSection,deleteChatSection,setChatSectionMembership,SectionError} from "../lib/chatSections.js";
export function registerChatSectionRoutes(app:FastifyInstance){
 const guard=async(req:any,reply:any)=>{await authOrApiToken(req,reply);if(reply.sent)return;const u=db.prepare("SELECT role,type FROM users WHERE id=?").get(req.userId) as any;if(u?.role!=="owner"||u?.type==="ai")return reply.code(403).send({error:"Разделами управляет владелец"});};
 const changed=<T>(owner:string,result:T):T=>{broadcast(owner,{type:"chat:sections_changed"});return result;};
 const fail=(error:any,reply:any)=>{if(error instanceof SectionError)return reply.code(error.status).send({error:error.message});if(String(error?.code).startsWith("SQLITE_CONSTRAINT_UNIQUE"))return reply.code(409).send({error:"Раздел с таким названием уже есть"});throw error;};
 app.get("/api/chat-sections",{preHandler:guard},async(req:any)=>({sections:listChatSections(req.userId)}));
 app.post("/api/chat-sections",{preHandler:guard},async(req:any,reply)=>{try{return reply.code(201).send(changed(req.userId,{section:saveChatSection(req.userId,null,req.body)}));}catch(e){return fail(e,reply);}});
 app.patch<{Params:{id:string}}>("/api/chat-sections/:id",{preHandler:guard},async(req:any,reply)=>{try{return changed(req.userId,{section:saveChatSection(req.userId,req.params.id,req.body)});}catch(e){return fail(e,reply);}});
 app.delete<{Params:{id:string}}>("/api/chat-sections/:id",{preHandler:guard},async(req:any,reply)=>{try{deleteChatSection(req.userId,req.params.id);return changed(req.userId,{ok:true});}catch(e){return fail(e,reply);}});

 for(const method of ["PUT","DELETE"] as const)app.route({method,url:"/api/chat-sections/:id/chats/:chatId",preHandler:guard,handler:async(req:any,reply:any)=>{try{return changed(req.userId,{section:setChatSectionMembership(req.userId,req.params.id,req.params.chatId,method==="PUT")});}catch(e){return fail(e,reply);}}});
}
