import {createHash} from 'node:crypto';
import type {Database} from 'better-sqlite3';
import db from '../db.js';
import {compileNativeOpenUI,nativeProgram,nativeSourceID,type NativeWidget,type NativeEvent} from './openUINative.js';
import {hydrateF1Charts} from './openF1Data.js';
import {markdownSegmentsV1} from './chatV1/markdownSegmentsV1.js';
import type {BlockV1} from './chatV1/blockTypes.js';
export const OPENUI_STATE_SCHEMA=`CREATE TABLE IF NOT EXISTS chat_openui_state (
 message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
 block_id TEXT NOT NULL, library TEXT NOT NULL, schema_version INTEGER NOT NULL DEFAULT 1,
 source_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
 state_json TEXT NOT NULL, widget_json TEXT NOT NULL, requests_json TEXT NOT NULL DEFAULT '{}',
 updated_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY(message_id,block_id)
);`;
export class OpenUIStateError extends Error {constructor(public status:number,message:string,public widget?:NativeWidget){super(message);}}
export interface OpenUICommand extends NativeEvent {widget_index:number;revision:number;request_id:string}
interface Row {source_id:string;revision:number;state_json:string;widget_json:string;requests_json:string}
function sourceFor(text:string,index:number){
 const segment=markdownSegmentsV1(text,true).find(s=>s.kind==='widget'&&s.widget_index===index);
 if(!segment||segment.kind!=='widget'||segment.component!=='openui')throw new OpenUIStateError(404,'OpenUI block unavailable');
 const sourceID=segment.props.source_id;
 for(const match of text.matchAll(/(?:^|\n)[ \t]*```openui[^\n]*\n([\s\S]*?)\n[ \t]*```/g)){
  const source=nativeProgram(match[1]);
  if(source&&nativeSourceID(source.library,source.program)===sourceID)return source;
 }
 throw new OpenUIStateError(404,'OpenUI source unavailable');
}
// Клиент с официальным рендерером OpenUI (пакет thesysdev/openui) принимает
// текст программы OpenUI Lang, а не только вычисленное дерево. Прикладываем
// program к отдаваемому виджету: дерево не меняем, поле необязательное, и
// старый клиент его просто игнорирует.
function withProgram(widget:NativeWidget,program:string):NativeWidget {
 return {...widget,program};
}
export function createOpenUIStateService(database:Database,hydrate=hydrateF1Charts){
 const loading=new Map<string,Promise<NativeWidget>>();
 const canAccess=(owner:string,chat:string)=>!!database.prepare(`SELECT 1 FROM users u JOIN chat_members cm ON cm.member_id=u.id WHERE u.id=? AND u.role='owner' AND cm.chat_id=?`).get(owner,chat);
 function bound(owner:string,chat:string,message:string,index:number){
  if(!canAccess(owner,chat))throw new OpenUIStateError(403,'forbidden');
  const record=database.prepare('SELECT text FROM chat_messages WHERE id=? AND chat_id=?').get(message,chat) as {text:string}|undefined;
  if(!record)throw new OpenUIStateError(403,'forbidden');
  if(!Number.isSafeInteger(index)||index<0||index>10000)throw new OpenUIStateError(422,'widget_index');
  const source=sourceFor(record.text,index);const sourceID=nativeSourceID(source.library,source.program);
  let row=database.prepare('SELECT * FROM chat_openui_state WHERE message_id=? AND block_id=?').get(message,String(index)) as Row|undefined;
  if(row?.source_id!==sourceID)row=undefined;
  return {source,sourceID,row};
 }
 function snapshot(source:{library:string;program:string},row?:Row){
  if(row)return JSON.parse(row.widget_json) as NativeWidget;
  const result=compileNativeOpenUI(source.library,source.program);
  if(!result.widget)throw new OpenUIStateError(422,result.errors.join('; '));
  return result.widget;
 }
 return {
  canAccess,
  isOwner(owner:string){return !!database.prepare("SELECT 1 FROM users WHERE id=? AND role='owner'").get(owner);},
  async load(owner:string,chat:string,message:string,index:number){
   const {source,sourceID,row}=bound(owner,chat,message,index);
   const widget=snapshot(source,row);
   if(widget.library!=='f1')return withProgram(widget,source.program);
   const version=row?.revision??0;
   const key=JSON.stringify([message,index,sourceID,version]);
   const running=loading.get(key);
   if(running)return withProgram(await running,source.program);
   // iOS accepts a replacement of the seed only when its revision increases.
   // Preserve the enriched snapshot even if the request that started it times out.
   const before=JSON.stringify(widget.root);
   const work=(async()=>{
    const enriched=await hydrate(widget);
    return database.transaction(()=>{
     const current=bound(owner,chat,message,index);
     if(current.sourceID!==sourceID||(current.row?.revision??0)!==version)
      return withProgram(snapshot(current.source,current.row),current.source.program);
     if(JSON.stringify(enriched.root)===before)return withProgram(enriched,source.program);
     const revision=version+1;
     enriched.revision=revision;
     const state=row?.state_json??JSON.stringify(compileNativeOpenUI(source.library,source.program).state);
     database.prepare(`INSERT INTO chat_openui_state(message_id,block_id,library,source_id,revision,state_json,widget_json,requests_json) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(message_id,block_id) DO UPDATE SET library=excluded.library,source_id=excluded.source_id,revision=excluded.revision,state_json=excluded.state_json,widget_json=excluded.widget_json,requests_json=excluded.requests_json,updated_at=datetime('now')`)
       .run(message,String(index),source.library,sourceID,revision,state,JSON.stringify(enriched),row?.requests_json??'{}');
     return withProgram(enriched,source.program);
    })();
   })();
   loading.set(key,work);
   try{return withProgram(await work,source.program);}finally{loading.delete(key);}
  },
  execute(owner:string,chat:string,message:string,command:OpenUICommand){
   return database.transaction(()=>{
    const {source,sourceID,row}=bound(owner,chat,message,command.widget_index);
    if(!/^[a-zA-Z0-9_-]{1,128}$/.test(command.request_id)||!Number.isSafeInteger(command.revision)||command.revision<0)throw new OpenUIStateError(422,'invalid command');
    const hash=createHash('sha256').update(JSON.stringify([command.widget_index,command.node_id,command.event,command.field??null,command.value??null,command.revision])).digest('hex');
    const receipts=JSON.parse(row?.requests_json??'{}') as Record<string,{hash:string;revision:number;effects:unknown[]}>;
    if(Object.hasOwn(receipts,command.request_id)){
     const receipt=receipts[command.request_id];if(receipt.hash!==hash)throw new OpenUIStateError(409,'request_id reused');
     return {widget:withProgram(snapshot(source,row),source.program),effects:receipt.effects,duplicate:true,resulting_revision:receipt.revision};
    }
    if(command.revision!==(row?.revision??0))throw new OpenUIStateError(409,'revision conflict',withProgram(snapshot(source,row),source.program));
    if(Object.keys(receipts).length>=4096)throw new OpenUIStateError(422,'OpenUI event history limit');
    const result=compileNativeOpenUI(source.library,source.program,JSON.parse(row?.state_json??'{}'),command);
    if(!result.widget)throw new OpenUIStateError(422,result.errors.join('; '));
    const revision=(row?.revision??0)+1;result.widget.revision=revision;
    receipts[command.request_id]={hash,revision,effects:result.effects};
    database.prepare(`INSERT INTO chat_openui_state(message_id,block_id,library,source_id,revision,state_json,widget_json,requests_json) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(message_id,block_id) DO UPDATE SET library=excluded.library,source_id=excluded.source_id,revision=excluded.revision,state_json=excluded.state_json,widget_json=excluded.widget_json,requests_json=excluded.requests_json,updated_at=datetime('now')`).run(message,String(command.widget_index),source.library,sourceID,revision,JSON.stringify(result.state),JSON.stringify(result.widget),JSON.stringify(receipts));
    return {widget:withProgram(result.widget,source.program),effects:result.effects,duplicate:false,resulting_revision:revision};
   })();
  },
 };
}
/** Overlay a fresh object; never mutate the shared history parser cache. */
export function overlayOpenUIState(messageID:string,blocks:BlockV1[],database:Database=db):BlockV1[]{
 if(!blocks.some(b=>b.type==='widget'&&(b as any).component==='openui'))return blocks;
 const rows=database.prepare('SELECT block_id,source_id,widget_json FROM chat_openui_state WHERE message_id=?').all(messageID) as Array<{block_id:string;source_id:string;widget_json:string}>;
 const byIndex=new Map(rows.map(r=>[r.block_id,r]));
 return blocks.map(block=>{
  if(block.type!=='widget'||(block as any).component!=='openui')return block;
  const b=block as any;const row=byIndex.get(String(b.widget_index));
  return row&&row.source_id===b.props.source_id?{...block,props:JSON.parse(row.widget_json)}:block;
 });
}
export const openUIStateService=createOpenUIStateService(db);
