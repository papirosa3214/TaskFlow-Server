// Only the authenticated owner route changes this preference. Default on;
// lack of a record or a DB error is never a grant of unattended execution.
import db from "../db.js";
import {assistantVoiceBranchParent} from "../lib/threadRoleAccess.js";
import {cancelQuestionRowIfOpen} from "../lib/chatQuestions.js";
import {cancelQuestionWait} from "../lib/questionWait.js";

export function operationConfirmation(chatId:string):boolean{
 try{
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_operation_confirmation'").get())return true;
  const source=assistantVoiceBranchParent(chatId,"u-secretary")??chatId;
  const row=db.prepare("SELECT enabled FROM chat_operation_confirmation WHERE chat_id=?").get(source) as {enabled:number}|undefined;
  return row?.enabled!==0;
 }catch{return true;}
}
export function setOperationConfirmation(chatId:string,enabled:boolean){
 if(typeof enabled!=="boolean")throw Error("Некорректный режим подтверждений.");
 db.exec(`CREATE TABLE IF NOT EXISTS chat_operation_confirmation(
  chat_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), updated_at TEXT NOT NULL DEFAULT(datetime('now'))
 );`);
 db.prepare("INSERT INTO chat_operation_confirmation(chat_id,enabled) VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET enabled=excluded.enabled,updated_at=datetime('now')").run(chatId,enabled?1:0);
 if(!enabled && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_change_scopes'").get()){
  const pending=db.prepare("SELECT s.question_id AS id FROM assistant_change_scopes s JOIN chat_questions q ON q.id=s.question_id WHERE s.chat_id=? AND s.revoked_at IS NULL AND q.status='open'").all(chatId) as {id:string}[];
  for(const {id} of pending){cancelQuestionRowIfOpen(id);cancelQuestionWait(id);}
 }
 if(!enabled){
  const commands=db.prepare(`SELECT id FROM chat_questions WHERE chat_id=? AND status='open'
   AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.ownerOperation')=1 ELSE 0 END`).all(chatId) as {id:string}[];
  for(const {id} of commands){cancelQuestionRowIfOpen(id);cancelQuestionWait(id);}
 }
 return operationConfirmation(chatId);
}
