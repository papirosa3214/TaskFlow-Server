import Fastify, { type FastifyInstance } from "fastify";
import { RoomServiceClient, ServerError } from "livekit-server-sdk";
import { authOrApiToken } from "../auth.js";
import { assertVoiceChat } from "../lib/secretaryVoiceConversation.js";
import { readVisionConfig } from "../lib/visionTokens.js";
import { VisionSessions } from "../lib/visionSessions.js";
import { bindVisionRuntime } from "../runtime/visionSnapshotTool.js";
import { registerVisionRoutes } from "./secretary-vision.js";

export function registerConfiguredVisionRoutes(app:FastifyInstance) {
  const config=readVisionConfig();
  const analyzerSecret=process.env.VISION_ANALYZER_SECRET||"";
  if(!config?.adminUrl||analyzerSecret.length<32||analyzerSecret===config.apiSecret||analyzerSecret===process.env.LIVEKIT_API_SECRET)return;
  // VM loopback is forwarded to the local GPU machine over private SSH; no public admin API.
  const media=new RoomServiceClient(config.adminUrl,config.apiKey,config.apiSecret,{requestTimeout:5});
  const sessions=new VisionSessions(config,async(room)=>{
    try { await media.deleteRoom(room); }
    catch (error) { if(!(error instanceof ServerError && error.status===404 && error.code==="not_found")) throw error; }
  },Date.now,counts=>app.log.info({vision:counts},"Локальное зрение: итог сеанса (без кадров и содержимого)"));
  // The GPU worker control path is deliberately NOT mounted on TaskFlow public/API listeners.
  const worker=Fastify({logger:false});let ready=false;
  const release=bindVisionRuntime(sessions);
  registerVisionRoutes(app,{sessions,authorize:authOrApiToken,assertChat:assertVoiceChat,analyzerIP:"127.0.0.1",analyzerSecret,ready:()=>ready},worker);
  app.addHook("onReady",async()=>{
    try{await worker.listen({host:"127.0.0.1",port:17884});ready=true;}
    catch{app.log.warn("Private vision worker listener unavailable; camera start disabled");}
  });
  app.addHook("onClose",async()=>{ready=false;release();await worker.close().catch(()=>{});});
}
