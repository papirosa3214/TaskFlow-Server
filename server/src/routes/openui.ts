import type {FastifyInstance} from 'fastify';
import {resolveUserId} from '../auth.js';
import {openUIStateService,OpenUIStateError} from '../lib/openUIState.js';
import {nativeCatalog,nativeLibraryNames} from '../lib/openUICatalog.js';
import {resolveOpenUIMedia} from '../lib/openUIMedia.js';
import {compileNativeOpenUI} from '../lib/openUINative.js';
import {hydrateF1Charts} from '../lib/openF1Data.js';
const object=(x:unknown):x is Record<string,any>=>!!x&&typeof x==='object'&&!Array.isArray(x);
export function registerOpenUIRoutes(app:FastifyInstance,service=openUIStateService){
 const authorize=async(req:any,reply:any)=>{
  const token=/^Bearer (.+)$/i.exec(req.headers.authorization??'')?.[1];const identity=resolveUserId(app,token);
  if(!identity)return reply.code(401).send({error:'Нужен вход владельца'});
  if((identity.via==='api_token'&&!req.url.startsWith('/api/openui/catalog'))||!service.isOwner(identity.userId))return reply.code(403).send({error:'Доступно владельцу'});
  req.openUIOwner=identity.userId;
 };
 const fail=(reply:any,error:unknown)=>error instanceof OpenUIStateError?reply.code(error.status).send({error:error.message,...(error.widget?{widget:error.widget}:{})}):reply.code(422).send({error:'OpenUI недоступен'});
 const index=(value:string)=>/^\d{1,5}$/.test(value)?Number(value):-1;
 const base='/api/threads/:chatId/messages/:messageId/openui/:widgetIndex';
 app.get(base,{preHandler:authorize},async(req:any,reply)=>{
  const i=index(req.params.widgetIndex);if(i<0)return reply.code(422).send({error:'widget_index'});
  try{return await service.load(req.openUIOwner,req.params.chatId,req.params.messageId,i);}catch(e){return fail(reply,e);}
 });
 app.post(base,{preHandler:authorize,bodyLimit:120000},async(req:any,reply)=>{
  const b=req.body,i=index(req.params.widgetIndex);
  if(i<0||!object(b)||Object.keys(b).some(k=>!['node_id','event','field','value','revision','request_id'].includes(k))||typeof b.node_id!=='string'||b.node_id.length>2000||!['press','change'].includes(b.event)||!Number.isSafeInteger(b.revision)||b.revision<0||typeof b.request_id!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(b.request_id)||(b.field!==undefined&&typeof b.field!=='string'))return reply.code(422).send({error:'Неверное событие OpenUI'});
  try{return service.execute(req.openUIOwner,req.params.chatId,req.params.messageId,{widget_index:i,node_id:b.node_id,event:b.event,field:b.field,value:b.value,revision:b.revision,request_id:b.request_id});}catch(e){return fail(reply,e);}
 });
 app.get('/api/openui/media',{preHandler:authorize},async(req:any,reply)=>{
  try{return await resolveOpenUIMedia(req.query?.q);}catch(e){return reply.code(422).send({error:e instanceof Error?e.message:'Источник недоступен'});}
 });
 app.get('/api/openui/catalog',{preHandler:authorize},async(req:any,reply)=>{
  const name=req.query?.library;
  if(name===undefined)return {libraries:nativeLibraryNames};
  try{const c=nativeCatalog(String(name));return {library:name,...c};}catch(e){return fail(reply,e);}
 });
 app.post('/api/openui/preview',{preHandler:authorize,bodyLimit:180000},async(req:any,reply)=>{
  const b=req.body;
  if(!object(b)||Object.keys(b).some(k=>!['library','program','state','event'].includes(k))||typeof b.library!=='string'||typeof b.program!=='string'||(b.state!==undefined&&!object(b.state)))return reply.code(422).send({error:'Неверная программа OpenUI'});
  if(b.event!==undefined&&(!object(b.event)||typeof b.event.node_id!=='string'||!['press','change'].includes(b.event.event)))return reply.code(422).send({error:'Неверное событие'});
  const result=compileNativeOpenUI(b.library,b.program,b.state??{},b.event);
  if(!result.widget)return reply.code(422).send({error:result.errors.join('; '),errors:result.errors});
  await hydrateF1Charts(result.widget);
  // Preview only: no conversation, URL or external action is executed.
  // `program` — чтобы клиент мог отрисовать превью официальным рендерером OpenUI.
  return {...result,effects:[],widget:result.widget?{...result.widget,program:b.program}:result.widget};
 });
}
