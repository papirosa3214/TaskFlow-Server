import type { FastifyInstance } from "fastify";
import { RoomServiceClient, ServerError } from "livekit-server-sdk";
import { authOrApiToken } from "../auth.js";
import { assertVoiceChat } from "../lib/secretaryVoiceConversation.js";
import { readVisionConfig } from "../lib/visionTokens.js";
import { VisionSessions } from "../lib/visionSessions.js";
import { registerVisionRoutes } from "./secretary-vision.js";

function isPrivateIPv4(value:string) {
  const parts=value.split(".");if(parts.length!==4||parts.some(x=>!/^\d{1,3}$/.test(x)||Number(x)>255))return false;
  const [a,b]=parts.map(Number);return a===10||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===100&&b>=64&&b<=127);
}
export function registerConfiguredVisionRoutes(app:FastifyInstance) {
  const config=readVisionConfig();
  const analyzerIP=process.env.VISION_ANALYZER_IP||"", analyzerSecret=process.env.VISION_ANALYZER_SECRET||"";
  if(!config||!isPrivateIPv4(analyzerIP)||analyzerSecret.length<32||analyzerSecret===config.apiSecret||analyzerSecret===process.env.LIVEKIT_API_SECRET)return;
  const endpoint=new URL(config.url);endpoint.protocol="https:";
  const media=new RoomServiceClient(endpoint.origin,config.apiKey,config.apiSecret);
  const sessions=new VisionSessions(config,async(room)=>{
    try { await media.deleteRoom(room); }
    catch (error) { if(!(error instanceof ServerError && error.status===404 && error.code==="not_found")) throw error; }
  });
  registerVisionRoutes(app,{sessions,authorize:authOrApiToken,assertChat:assertVoiceChat,analyzerIP,analyzerSecret});
}
