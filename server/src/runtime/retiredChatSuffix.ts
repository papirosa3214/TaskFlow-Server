// Recognition only: the two retired server-generated lines from the pre-file-prompt
// runtime. This text is NEVER appended or sent to a model.
import db from "../db.js";
import {createHash} from "node:crypto";

const head="\nОтвечаешь на сообщение ";
// SHA-256 of exact historical suffix after the message ID (commit 0a1a9c68^).
const retiredTailSha256="64cc034037c7be2779c179a73519d1ee70c6f93a17c00e3ac2c70535f98fd8ee";
type Scope={chatId:string;roleId:string;generation:number};
type Evidence={picked_at:string;finished_at:string;payload_json:string;text:string;from_user_id:string;name:string|null};
function timestamp(value:string):number {
  return typeof value==="string"?Date.parse(value.replace(" ","T")+"Z"):NaN;
}
function candidate(message:any,scope:Scope):{id:string;replacement:any}|null {
  if(message?.role!=="user" || !Number.isFinite(message.timestamp))return null;
  const blocks=Array.isArray(message.content)?message.content:null;
  const texts=blocks?.filter((b:any)=>b?.type==="text")??[];
  if(blocks && texts.length!==1)return null;
  const content=blocks?texts[0].text:message.content;
  if(typeof content!=="string")return null;
  const start=content.lastIndexOf(head);
  if(start<0)return null;
  const semicolon=content.indexOf(";",start+head.length);
  if(semicolon<0)return null;
  const id=content.slice(start+head.length,semicolon);
  if(!/^[a-zA-Z0-9_-]{1,128}$/.test(id))return null;
  if(createHash("sha256").update(content.slice(semicolon)).digest("hex")!==retiredTailSha256)return null;
  const rows=db.prepare(`SELECT q.picked_at,q.finished_at,q.payload_json,m.text,m.from_user_id,u.name
    FROM chat_message_queue q JOIN chat_messages m ON m.id=q.message_id AND m.chat_id=q.chat_id
    JOIN users u ON u.id=m.from_user_id AND u.type='human' AND u.role='owner'
    WHERE q.chat_id=? AND q.role_id=? AND q.session_generation=? AND q.message_id=?
    AND q.status='done' LIMIT 2`).all(scope.chatId,scope.roleId,scope.generation,id) as Evidence[];
  if(rows.length!==1)return null;
  const r=rows[0];
  let payload:any;
  try{payload=JSON.parse(r.payload_json);}catch{return null;}
  if(!payload||typeof payload!=="object"||Array.isArray(payload)||payload.batchMessageIds?.length||payload.subtaskId||payload.roleCallChild)return null;
  const from=timestamp(r.picked_at),to=timestamp(r.finished_at)+999;
  if(!(message.timestamp>=from && message.timestamp<=to))return null;
  // Do not mistake a literal quote or a user's own suffix for a server addition.
  if(r.text.includes(head)||!r.text.trim())return null;
  const prefix=content.slice(0,start);
  const userLine=(r.name||r.from_user_id)+": "+r.text;
  const matches=["Новое сообщение:\n","Новое сообщение, на которое нужно ответить:\n"]
    .map(marker=>{
      const needle=marker+userLine;
      const i=prefix.indexOf(needle);
      if(i<0)return 0;
      if(prefix.indexOf(needle,i+needle.length)>=0)return 2;
      const end=i+needle.length;
      return (i===0||prefix[i-1]==="\n")&&(end===prefix.length||prefix[end]==="\n")?1:0;
    }).reduce<number>((a,b)=>a+b,0);
  if(matches!==1)return null;
  return {id,replacement:{...message,content:blocks?blocks.map((b:any)=>b===texts[0]?{...b,text:prefix}:b):prefix}};
}
/** Read-only request projection. No session file or stored chat message changes. */
export function projectRetiredChatSuffixes(messages:any[],scope:Scope):any[] {
  let lastUser=-1;
  for(let i=messages.length-1;i>=0;i--)if(messages[i]?.role==="user"){lastUser=i;break;}
  const candidates=new Map<number,{id:string;replacement:any}>();
  const counts=new Map<string,number>();
  for(let i=0;i<lastUser;i++){
    const c=candidate(messages[i],scope);
    if(c){candidates.set(i,c);counts.set(c.id,(counts.get(c.id)??0)+1);}
  }
  return messages.map((m,i)=>{
    const c=candidates.get(i);
    return c&&counts.get(c.id)===1?c.replacement:m;
  });
}
