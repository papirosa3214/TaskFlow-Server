import db from "../db.js";
import {loadRoleRouting} from "../roleRouting.js";
import {roleHome} from "../runtime/roleHome.js";
import {readChatPreferences} from "./chatSessionPreferences.js";
export function rememberChatSessionDetails(chat:string,role:string,session:string|null,model:string,cwd:string){
 try { db.prepare("INSERT INTO chat_session_details(chat_id,role_id,session_id,model,cwd) VALUES(?,?,?,?,?) ON CONFLICT(chat_id,role_id) DO UPDATE SET session_id=excluded.session_id,model=excluded.model,cwd=excluded.cwd,updated_at=datetime('now')").run(chat,role,session,model,cwd); } catch(error) { console.warn("[chat-session-details] не записаны метаданные сессии:",String(error)); }
}
/** Только чтение: список никогда не создаёт рабочие копии или сессии. */
export function createChatSessionDetailsReader(){
 let defaults:Record<string,string>={};
 try { defaults=loadRoleRouting().models; } catch { /* Optional metadata never hides the list. */ }
 return (chat:string,workspace:string|null=null)=>{try {

 const members=db.prepare("SELECT u.id,u.role_key FROM chat_members m JOIN users u ON u.id=m.member_id WHERE m.chat_id=? AND u.role_key IS NOT NULL").all(chat) as {id:string;role_key:string}[];

 const preference=readChatPreferences(chat).model;
 const models=new Set<string>(),dirs=new Set<string>();

 for(const member of members){
  const last=db.prepare("SELECT model,cwd FROM chat_session_details WHERE chat_id=? AND role_id=?").get(chat,member.id) as {model:string;cwd:string}|undefined;
  const model=last?.model??preference??defaults[member.role_key];if(model)models.add(model);
  // До первого запуска выбранная папка ещё не является фактической рабочей копией.
  const dir=last?.cwd??(!workspace?roleHome(member.role_key).workspace:null);if(dir)dirs.add(dir);
 }
 return {session_model:models.size===1?[...models][0]:models.size?"Несколько моделей":null,
 working_directory:dirs.size===1?[...dirs][0]:dirs.size?"Разные рабочие папки":null,
 workspace_label:!dirs.size&&workspace?"Выбрано: "+workspace:null};
 } catch { return {session_model:null,working_directory:null,workspace_label:null}; }
 };
}
