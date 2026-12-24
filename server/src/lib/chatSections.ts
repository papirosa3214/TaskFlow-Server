import crypto from "node:crypto";
import db from "../db.js";
export class SectionError extends Error {constructor(message:string,public status:number){super(message);}}
export function listChatSections(owner:string){
 return (db.prepare("SELECT id,name,position FROM chat_sections WHERE owner_id=? ORDER BY position,rowid").all(owner) as any[]).map(s=>({...s,chat_ids:(db.prepare("SELECT m.chat_id FROM chat_section_members m JOIN chat_members c ON c.chat_id=m.chat_id AND c.member_id=? WHERE m.section_id=? ORDER BY m.chat_id").all(owner,s.id) as any[]).map(c=>c.chat_id)}));
}
function owned(owner:string,id:string){const row=db.prepare("SELECT id FROM chat_sections WHERE id=? AND owner_id=?").get(id,owner);if(!row)throw new SectionError("Раздел не найден",404);}
export function saveChatSection(owner:string,id:string|null,body:any){
 if(!body||typeof body!=="object")throw new SectionError("Нужны данные раздела",400);
 if(Object.hasOwn(body,"name")&&(typeof body.name!=="string"||!body.name.trim()||body.name.trim().length>80))throw new SectionError("Название: от 1 до 80 символов",400);
 if(!id&&!Object.hasOwn(body,"name"))throw new SectionError("Нужно название раздела",400);
 const ids=body.chat_ids;
 if(ids!==undefined&&(!Array.isArray(ids)||ids.length>500||ids.some(x=>typeof x!=="string"||!x)))throw new SectionError("Нужен список разговоров",400);
 const sectionId=id??crypto.randomUUID();
 db.transaction(()=>{
  if(id)owned(owner,id);
  if(ids)for(const chat of new Set<string>(ids)){if(!db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id=?").get(chat,owner))throw new SectionError("Разговор не найден",404);}
  if(!id)db.prepare("INSERT INTO chat_sections(id,owner_id,name,position) VALUES(?,?,?,COALESCE((SELECT MAX(position)+1 FROM chat_sections WHERE owner_id=?),0))").run(sectionId,owner,body.name.trim(),owner);
  else if(Object.hasOwn(body,"name"))db.prepare("UPDATE chat_sections SET name=? WHERE id=?").run(body.name.trim(),id);
  if(ids){db.prepare("DELETE FROM chat_section_members WHERE section_id=?").run(sectionId);for(const chat of new Set<string>(ids))db.prepare("INSERT INTO chat_section_members(section_id,chat_id) VALUES(?,?)").run(sectionId,chat);}
 })();
 return listChatSections(owner).find(s=>s.id===sectionId)!;
}
export function deleteChatSection(owner:string,id:string){db.transaction(()=>{owned(owner,id);db.prepare("DELETE FROM chat_sections WHERE id=?").run(id);})();}

/** Add/remove one membership without replacing a stale whole-section snapshot. */
export function setChatSectionMembership(owner:string,id:string,chat:string,included:boolean){
 db.transaction(()=>{
  owned(owner,id);
  if(!db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id=?").get(chat,owner))throw new SectionError("Разговор не найден",404);
  if(included){
   const count=(db.prepare("SELECT COUNT(*) n FROM chat_section_members WHERE section_id=?").get(id) as {n:number}).n;
   if(count>=500&&!db.prepare("SELECT 1 FROM chat_section_members WHERE section_id=? AND chat_id=?").get(id,chat))throw new SectionError("Не более 500 разговоров в разделе",400);
   db.prepare("INSERT OR IGNORE INTO chat_section_members(section_id,chat_id) VALUES(?,?)").run(id,chat);
  } else db.prepare("DELETE FROM chat_section_members WHERE section_id=? AND chat_id=?").run(id,chat);
 })();
 return listChatSections(owner).find(s=>s.id===id)!;
}
