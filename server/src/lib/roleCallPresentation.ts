import db from "../db.js";
import type { Coordination } from "../runtime/chatCoordination.js";

// The native role-call digest is an internal delivery trigger, not a second
// user-visible answer. Restrict recognition to the server's own author,
// exact legacy envelope, and existing card for the same child and parent.
const EVIDENCE_PREFIX = "Проверяемые данные сервера (конец хода не доказывает выполнение задачи; качество исследования отдельно не проверено):";
const ANSWER_PREFIX = "Текст ответа роли (её утверждения сверяй с данными сервера):";
const CHILD_PREFIX = "Дочерняя сессия: ";
const CHILD_SUFFIX = ". Прочитать исходный ответ:";
type DigestRow = {chat_id?: string; from_user_id?: string; message_type?: string; text?: unknown};
function digestRoomId(row: DigestRow): string | undefined {
  if (row.from_user_id!=="taskflow_system" || row.message_type!=="system" || typeof row.text!=="string" ||
      !row.text.startsWith("Ответ роли «") || !row.text.includes("\n"+EVIDENCE_PREFIX+"\n") ||
      !row.text.includes("\n"+ANSWER_PREFIX+"\n")) return undefined;
  const match=/(?:^|\n)Дочерняя сессия: ([A-Za-z0-9_-]{1,160})\. Прочитать исходный ответ: taskflow_chat_read\(chat_id="([A-Za-z0-9_-]{1,160})"\)\./.exec(row.text);
  return match && match[1]===match[2] ? match[1] : undefined;
}

export function roleCallDigestCard(row: DigestRow): {id:string; from_user_id:string} | undefined {
  const child=digestRoomId(row);
  if (!child || !row.chat_id) return undefined;
  return db.prepare(`SELECT m.id,m.from_user_id FROM chat_messages m
    WHERE m.chat_id=? AND m.message_type='system'
    AND CASE WHEN json_valid(m.steps) THEN json_extract(m.steps,'$.coordination.call_kind')='subagent'
      AND json_extract(m.steps,'$.coordination.child_chat_id')=? ELSE 0 END
    ORDER BY m.rowid DESC LIMIT 1`).get(row.chat_id,child) as {id:string;from_user_id:string}|undefined;
}

/** Exactly the same generated envelope in the SQL list preview predicate. */
export function roleCallDigestHiddenSql(p:string): string {
  return `(${p}from_user_id='taskflow_system' AND ${p}message_type='system'
    AND instr(${p}text,'Ответ роли «')=1
    AND instr(${p}text,char(10)||'${EVIDENCE_PREFIX}'||char(10))>0
    AND instr(${p}text,char(10)||'${ANSWER_PREFIX}'||char(10))>0
    AND EXISTS (SELECT 1 FROM chat_messages role_call_card WHERE role_call_card.chat_id=${p}chat_id
      AND role_call_card.message_type='system'
      AND CASE WHEN json_valid(role_call_card.steps) THEN
        json_extract(role_call_card.steps,'$.coordination.call_kind')='subagent'
        AND instr(${p}text,char(10)||'${CHILD_PREFIX}'||json_extract(role_call_card.steps,'$.coordination.child_chat_id')||
          '${CHILD_SUFFIX} taskflow_chat_read(chat_id="'||json_extract(role_call_card.steps,'$.coordination.child_chat_id')||'").')>0
      ELSE 0 END))`;
}

function compact(value: string, limit: number): string {
  const one=value.replace(/\s+/gu," ").trim();
  return one.length>limit ? one.slice(0,limit).trimEnd()+"…" : one;
}
type Evidence = {room_chat_id?: unknown; tools?: Record<string,{ok:number;error:number}>;
  document_write_status?: unknown; documents?: unknown[]};
function storedEvidence(chatId:string,child:string): Evidence|undefined {
  const rows=db.prepare(`SELECT chat_id,from_user_id,message_type,text FROM chat_messages
    WHERE chat_id=? AND from_user_id='taskflow_system' AND message_type='system' AND instr(text,?)>0
    ORDER BY rowid DESC`).all(chatId,"\n"+CHILD_PREFIX+child+CHILD_SUFFIX) as Array<DigestRow & {text:string}>;
  for(const row of rows){
    if(digestRoomId(row)!==child) continue;
    try {
      const evidence=JSON.parse(row.text.split("\n"+EVIDENCE_PREFIX+"\n")[1]?.split("\n")[0]??"");
      if(evidence?.room_chat_id===child) return evidence;
    } catch { /* malformed legacy envelope does not prove a saved document */ }
  }
  return undefined;
}

function safeDocumentLinks(evidence:Evidence): string[] {
  return (Array.isArray(evidence.documents)?evidence.documents:[]).flatMap(doc=>{
    if(!doc||typeof doc!=="object")return [];
    const {id,title,ref}=doc as Record<string,unknown>;
    if(typeof id!=="string"||!/^[A-Za-z0-9_-]{1,160}$/.test(id)||typeof title!=="string"||ref!==`note://${id}`) return [];
    // The title is derived from the verified receipt; never let a note title
    // inject a Markdown link or alter the destination.
    const label=compact(title,120).replace(/[\\\[\]<>*_`]/g," ");
    return [`[${label || "Документ"}](${ref})`];
  });
}

/** A presentation only: the original answer and audit stay in the child and
 * the full digest remains the exact input delivered to the calling model. */
export function presentRoleCallCard(c:Coordination|undefined,chatId:string): Coordination|undefined {
  if(!c||c.call_kind!=="subagent"||!c.terminal||!c.child_chat_id||c.child_chat_id===chatId)return c;
  const child=db.prepare("SELECT call_state FROM chats WHERE id=? AND COALESCE(branch_of_chat_id,parent_chat_id)=? AND call_role_id=?")
    .get(c.child_chat_id,chatId,c.recipient_id) as {call_state:string|null}|undefined;
  if(!child)return c;
  const evidence=storedEvidence(chatId,c.child_chat_id);
  // Voice branches share the existing card type but use a different delivery
  // contract. Compact exclusively native role-call cards with their digest.
  if(!evidence)return c;
  const cancelled=c.status==="cancelled"||c.status==="superseded";
  const failed=!cancelled&&(c.status==="error"||child.call_state==="failed");
  const links=evidence?.document_write_status==="saved"?safeDocumentLinks(evidence):[];
  // A verified document replaces the redundant summary of that document.
  // For all other outcomes, preserve a readable excerpt; full answer in child.
  const text=(c.answer??"").replace(/^Ход роли не состоялся:\s*/u,"");
  const parts:string[]=[];
  if(cancelled)parts.push(compact(text||c.activity||"Обращение остановлено",260));
  else if(failed) parts.push(compact(text||"Ход роли не состоялся",260));
  else if(links.length) parts.push(links.length===1?"Документ сохранён в базе знаний.":`Сохранено документов: ${links.length}.`);
  else if(text) parts.push(compact(text,360));
  if(links.length){
    parts.push(links.slice(0,3).join("\n\n"));
    if(links.length>3)parts.push(`Ещё документов: ${links.length-3}. Все материалы — в дочерней сессии.`);
  } else if(evidence?.document_write_status==="failed"||evidence?.document_write_status==="unverified"){
    parts.push(evidence.document_write_status==="failed"?"Документ не сохранён.":"Сохранение документа не подтверждено.");
  }
  if(evidence?.tools && typeof evidence.tools==="object"){
    let ok=0,errors=0;
    for(const entry of Object.values(evidence.tools)){
      if(Number.isSafeInteger(entry?.ok)&&entry.ok>=0)ok+=entry.ok;
      if(Number.isSafeInteger(entry?.error)&&entry.error>=0)errors+=entry.error;
    }
    if(ok||errors)parts.push(`Действия: успешно — ${ok}, с ошибками — ${errors}.`);
  }
  if(!parts.length)return c;
  return {...c,...(failed?{status:"error",activity:"Ход завершился ошибкой"}:{}),question:compact(c.question,180),answer:parts.join("\n\n")};
}
