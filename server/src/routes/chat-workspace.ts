import {roleTurnSocketForWorkspace} from "../host/gateway.js";
import {remoteWorkspaceOf,remoteWorkspaceListing,isRemoteThreadOwner,remoteThreadState,remoteThreadPilotEnabled} from "../runtime/remoteThreadAccess.js";
// Рабочая папка чата (LOCK-CHAT-WORKSPACE-20261027): что выбрано и из чего
// выбирать; выбор действует со следующего хода роли.
import type { FastifyInstance } from "fastify";
import db from "../db.js";
import {ordinaryRoleThread} from "../lib/threadRoleAccess.js";
import {eligibleScopeWorkspace} from "../runtime/scopedGitStage.js";
import {operationConfirmation,setOperationConfirmation} from "../runtime/operationConfirmation.js";
import { authOrApiToken } from "../auth.js";
import { isOwner } from "../access.js";
import { readChatWorkspaceDir, browseChatWorkspace, chatIdOfCopy, chatWorkspaceName, listChatWorkspaces, selectedWorkspaceUsesCopy, validChatWorkspace } from "../lib/chatWorkspace.js";

export function readWorkspaceState(chatId: string) {
  const remote=remoteWorkspaceOf(chatId);
  if(remote)return {selected:remote.workspaceRoot,branch:null,options:[{name:remote.workspaceRoot,git:false,copy:false}],
    environment_id:remote.environmentId,environment_name:remote.name,environment_locked:remote.locked};
  const selected = chatWorkspaceName(chatId);
  const options = listChatWorkspaces();
  const copy = selectedWorkspaceUsesCopy(selected,options);
  return { selected, branch: copy ? `roles/${chatIdOfCopy(chatId)}` : null, options };
}

export function registerChatWorkspaceRoutes(app: FastifyInstance): void {
  // The switch is stored by the owner, not inferred from a message or model.
  const confirmationState=async(id:string,ownerId:string)=>{
    const remote=remoteWorkspaceOf(id);
    if(remote&&isRemoteThreadOwner(id,ownerId))return {confirm_operations:operationConfirmation(id),available:true,scope_active:remoteThreadPilotEnabled()&&!!roleTurnSocketForWorkspace(remote.environmentId,remote.workspaceRoot)};
    const selected=readChatWorkspaceDir(id);
    const assistant=ordinaryRoleThread(id,"u-secretary",ownerId);
    // Visibility and saved preference must not depend on the current folder.
    // The actual ability to execute scoped tools remains independently gated.
    const available=assistant&&(process.env.TASKFLOW_SCOPED_ASSISTANT_CHAT_ID===id||
      process.env.TASKFLOW_SCOPED_ASSISTANT_CHAT_ID==="*");
    const scope_active=available&&!!selected&&await eligibleScopeWorkspace(selected.cwd);
    return {confirm_operations:operationConfirmation(id),available,scope_active};
  };
  app.get<{Params:{id:string}}>("/api/threads/:id/operation-confirmation",{preHandler:authOrApiToken},async(req:any,reply)=>{
    if(!db.prepare("SELECT id FROM users WHERE id=? AND role='owner' AND type='human'").get(req.userId))return reply.code(403).send({error:"только владелец"});
    if(!db.prepare("SELECT id FROM chats WHERE id=?").get(req.params.id))return reply.code(404).send({error:"чат не найден"});
    return confirmationState(req.params.id,req.userId);
  });
  app.put<{Params:{id:string};Body:{enabled?:boolean}}>("/api/threads/:id/operation-confirmation",{preHandler:authOrApiToken},async(req:any,reply)=>{
    if(!db.prepare("SELECT id FROM users WHERE id=? AND role='owner' AND type='human'").get(req.userId))return reply.code(403).send({error:"только владелец"});
    if(!ordinaryRoleThread(req.params.id,"u-secretary",req.userId))
      return reply.code(404).send({error:"Тред Помощника не найден"});
    if(typeof req.body?.enabled!=="boolean")return reply.code(400).send({error:"укажи enabled: true или false"});
    if(!(await confirmationState(req.params.id,req.userId)).available)return reply.code(409).send({error:"Настройка доступна в треде Помощника."});
    setOperationConfirmation(req.params.id,req.body.enabled);
    return confirmationState(req.params.id,req.userId);
  });

  app.get<{ Params: { id: string } }>("/api/threads/:id/workspace", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId)) return reply.code(403).send({ error: "только владелец" });
    if (!db.prepare("SELECT id FROM chats WHERE id = ?").get(req.params.id)) return reply.code(404).send({ error: "Not found" });
    return readWorkspaceState(req.params.id);
  });

  // Обзор папок для шторки выбора: заходить внутрь и выходить наверх.
  app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    "/api/threads/:id/workspace/browse",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!isOwner(req.userId)) return reply.code(403).send({ error: "только владелец" });
      if (!db.prepare("SELECT id FROM chats WHERE id = ?").get(req.params.id)) return reply.code(404).send({ error: "Чат не найден" });
      const remote=remoteWorkspaceOf(req.params.id);
      if(remote){
        if(!isRemoteThreadOwner(req.params.id,req.userId))return reply.code(404).send({error:"Тред не найден"});
        try{return await remoteWorkspaceListing(remote.environmentId,typeof req.query?.path==="string"?req.query.path:"",false,remote.locked?remote.workspaceRoot:undefined);}
        catch{return reply.code(409).send({error:"Папка Mac недоступна"});}
      }
      const listing = browseChatWorkspace(typeof req.query?.path === "string" ? req.query.path : "");
      if (!listing) return reply.code(404).send({ error: "такой папки нет" });
      return listing;
    },
  );

  app.put<{ Params: { id: string }; Body: { name?: string | null } }>(
    "/api/threads/:id/workspace",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!isOwner(req.userId)) return reply.code(403).send({ error: "только владелец" });
      if (!db.prepare("SELECT id FROM chats WHERE id = ?").get(req.params.id)) return reply.code(404).send({ error: "Not found" });
      const remote=remoteWorkspaceOf(req.params.id);
      if(remote){
        if(remote.locked||!isRemoteThreadOwner(req.params.id,req.userId))return reply.code(409).send({error:"Папка закреплена за этим тредом"});
        const name=typeof req.body?.name==="string"?req.body.name.trim():"";
        if(!name)return reply.code(400).send({error:"Выбери папку Mac"});
        try{
          await remoteWorkspaceListing(remote.environmentId,name);
          remoteThreadState()!.select({chatId:req.params.id,ownerId:req.userId,environmentId:remote.environmentId,workspaceRoot:name});
          return readWorkspaceState(req.params.id);
        }catch(error){return reply.code(409).send({error:(error as Error).message});}
      }
      const name = typeof req.body?.name === "string" && req.body.name.trim() ? req.body.name.trim() : null;
      if (name && !validChatWorkspace(name)) return reply.code(400).send({ error: name.startsWith("/") ? "Эту папку ВМ нельзя назначить рабочей. Выбери вложенную доступную папку." : "такой папки нет среди проектов" });
      db.prepare("UPDATE chats SET workspace = ? WHERE id = ?").run(name, req.params.id);
      return readWorkspaceState(req.params.id);
    },
  );
}
