import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest, FastifyReply, preHandlerHookHandler } from "fastify";
import type { VisionSessions } from "../lib/visionSessions.js";

type Options={sessions:VisionSessions;authorize:preHandlerHookHandler;assertChat:(owner:string,chat:unknown)=>void;analyzerSecret:string;analyzerIP:string};
function secretMatches(value:unknown,expected:string) {
  if(typeof value!=="string"||!value.startsWith("Bearer "))return false;
  const a=Buffer.from(value.slice(7)),b=Buffer.from(expected);
  return a.length===b.length && timingSafeEqual(a,b);
}
function requester(req:FastifyRequest) {return (req as FastifyRequest&{userId?:string}).userId||"";}
function body(req:FastifyRequest) {return (req.body??{}) as {chat_id?:unknown;room?:unknown};}
export function registerVisionRoutes(app:FastifyInstance, opts:Options) {
  const {sessions,authorize,assertChat,analyzerSecret,analyzerIP}=opts;
  function identity(req:FastifyRequest,reply:FastifyReply) {
    const owner=requester(req),{chat_id:chat}=body(req);
    try {assertChat(owner,chat);if(typeof chat!=="string"||!chat)throw Error();return {owner,chat};}
    catch {reply.code(403).send({error:"нужен доступный личный чат с Помощником"});return null;}
  }
  app.post("/api/secretary/vision/start",{preHandler:authorize},async(req,reply)=>{
    const who=identity(req,reply);if(!who)return;
    try{return await sessions.start(who.owner,who.chat);}catch{return reply.code(409).send({error:"сессия зрения уже открыта или завершается"});}
  });
  for(const action of ["heartbeat","stop"] as const) app.post(`/api/secretary/vision/${action}`,{preHandler:authorize},async(req,reply)=>{
    const who=identity(req,reply),{room}=body(req);if(!who)return;
    if(typeof room!=="string"||!room)return reply.code(400).send({error:"room required"});
    try{const ok=await sessions[action](who.owner,who.chat,room);return ok?{ok:true}:reply.code(404).send({error:"сессия недоступна"});}
    catch{return reply.code(503).send({error:"закрытие медиасессии ожидает повтора"});}
  });
  app.post("/api/secretary/vision/claim",async(req,reply)=>{
    const addr=req.socket.remoteAddress?.replace(/^::ffff:/,"");
    // Never trust forwarded headers; the analyzer must connect directly from its configured address.
    if(addr!==analyzerIP||!secretMatches(req.headers.authorization,analyzerSecret))return reply.code(403).send({error:"forbidden"});
    try{const job=await sessions.claim();return job??reply.code(204).send();}
    catch{return reply.code(503).send({error:"сессия завершается"});}
  });
  const timer=setInterval(()=>{void sessions.sweep().catch(()=>app.log.warn("Vision room cleanup pending"));},5000);timer.unref();
  app.addHook("onClose",async()=>{clearInterval(timer);await sessions.shutdown().catch(()=>app.log.warn("Vision room shutdown pending"));});
}
