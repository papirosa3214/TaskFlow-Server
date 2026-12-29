import type { FastifyInstance } from "fastify";
import { authOrApiToken } from "../auth.js";
import { SiteIconCache } from "../lib/sourceIcons.js";
const cache=new SiteIconCache();
export function registerSourceIconRoutes(app:FastifyInstance) {
  app.get<{Querystring:{host?:string}}>("/api/chat/source-icon",{preHandler:authOrApiToken,config:{rateLimit:{max:90,timeWindow:"1 minute"}}},async(req,reply)=>{
    reply.header("Cache-Control","private, no-store");
    return {icon:await cache.get(req.query.host)};
  });
}
