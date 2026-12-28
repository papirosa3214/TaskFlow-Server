import type { FastifyInstance } from "fastify";
import { Readable } from "node:stream";
import { resolveUserIdFromToken } from "../auth.js";
import db from "../db.js";
import {isOwnerLibraryPath,readNotebookOwnerCredential} from "../lib/notebookOwnerCredential.js";

/** Fixed loopback upstream: never accept a remote host from a request. */
export function registerNotebookEmbed(app: FastifyInstance): void {
 app.register(async (scope) => {
 scope.removeAllContentTypeParsers();
 scope.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
 scope.get("/research", async (_req, reply) => reply.redirect("/research/"));
 scope.route({method:["GET","POST","PUT","PATCH","DELETE","HEAD"],url:"/research/*",bodyLimit:52_428_800,handler:async(req,reply)=>{
  const cookie=(req.headers.cookie??"").split(";").map(v=>v.trim()).find(v=>v.startsWith("tf_notebook="))?.slice(12);
  const bearer=req.headers.authorization?.replace(/^Bearer /i,"");
  const user=resolveUserIdFromToken(app,bearer??cookie);
  const role=user?(db.prepare("SELECT role FROM users WHERE id=?").get(user) as {role:string}|undefined)?.role:null;
  if(role!=="owner")return reply.code(401).send({error:"unauthorized"});
  const origin=req.headers.origin;
  if(!["GET","HEAD"].includes(req.method)&&origin&&new URL(origin).host!==req.headers.host)return reply.code(403).send({error:"origin"});
  const path=req.raw.url!.slice("/research".length);
  if(path.includes("..") || path.startsWith("//"))return reply.code(400).send({error:"path"});
  const api=path.startsWith("/api/");
  const headers:Record<string,string>={};
  if(req.headers["content-type"])headers["content-type"]=req.headers["content-type"];
  const body:BodyInit|undefined=["GET","HEAD"].includes(req.method)?undefined:Buffer.isBuffer(req.body)?new Uint8Array(req.body):typeof req.body==="string"?req.body:JSON.stringify(req.body);
  try {
   if(api&&isOwnerLibraryPath(path))headers.authorization="Bearer "+await readNotebookOwnerCredential();
   const init:any={method:req.method,headers,body,redirect:"manual"};
   const upstream=await fetch(`http://127.0.0.1:${api?4001:8085}${path}`,init);
   reply.code(upstream.status).header("Cache-Control","no-store");
   const type=upstream.headers.get("content-type");if(type)reply.header("Content-Type",type);
   const disposition=upstream.headers.get("content-disposition");if(disposition)reply.header("Content-Disposition",disposition);
   const nosniff=upstream.headers.get("x-content-type-options");if(nosniff)reply.header("X-Content-Type-Options",nosniff);
   const location=upstream.headers.get("location");if(location?.startsWith("/"))reply.header("Location","/research"+location);
   if(type?.includes("text/html")) {
    const html=(await upstream.text()).replace(/(["\'(])\/(?!\/|research\/)(assets\/|favicon|manifest|icons\/)/g, '$1/research/$2');
    return reply.send(html);
   }
   return upstream.body?reply.send(Readable.fromWeb(upstream.body as any)):reply.send();
  }catch{return reply.code(502).send({error:"Notebook недоступен"});}
 }});
 });
}
