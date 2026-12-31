// Adapter to the existing owner-only question/answer flow. A model cannot
// generate, replace or self-approve a scope by calling this store. The runtime
// passes the verified owner request, selected machine and canonical root.
import {randomUUID} from "node:crypto";
import db from "../db.js";
import {assistantExecutionThread} from "../lib/threadRoleAccess.js";
import {createQuestionRow,questionById,cancelQuestionRowIfOpen} from "../lib/chatQuestions.js";
import {approveScope,createScopeProposal,scopeQuestion,type ScopeContext,type TreeSnapshot,type FileRule,type ScopeProposal} from "./changeScopePolicy.js";

type Row={id:string;chat_id:string;role_id:string;request_id:string;question_id:string;proposal_json:string;revoked_at:string|null;stage_dir:string|null;answer_message_id:string|null};
function ensure(){
 db.exec(`CREATE TABLE IF NOT EXISTS assistant_change_scopes(
  id TEXT PRIMARY KEY,chat_id TEXT NOT NULL,role_id TEXT NOT NULL,request_id TEXT NOT NULL,
  question_id TEXT NOT NULL UNIQUE,proposal_json TEXT NOT NULL,revoked_at TEXT,stage_dir TEXT,answer_message_id TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(chat_id,role_id,request_id)
 );`);
}
const get=(ctx:ScopeContext)=>db.prepare("SELECT * FROM assistant_change_scopes WHERE chat_id=? AND role_id=? AND request_id=?")
 .get(ctx.chatId,ctx.roleId,ctx.requestId) as Row|undefined;
const read=(row:Row)=>JSON.parse(row.proposal_json) as ScopeProposal;
export function assertScopeOwnerRequest(ctx:ScopeContext){
 // Never infer owner approval from assistant text, a role reply or an
 // arbitrary message id. The original owner request must belong to this chat.
 const found=db.prepare(`SELECT u.id FROM chat_messages m JOIN users u ON u.id=m.from_user_id
 WHERE m.id=? AND m.chat_id=? AND u.type='human' AND u.role='owner'`).get(ctx.requestId,ctx.chatId) as {id:string}|undefined;
 if(!found || ctx.roleId!=="u-secretary" || !assistantExecutionThread(ctx.chatId,ctx.roleId,found.id))
  throw Error("Согласование доступно только по исходному поручению владельца в треде Помощника.");
}
export function requestScopeApproval(ctx:ScopeContext,goal:string,rules:FileRule[],snapshot:TreeSnapshot,related:boolean,stageDir?:string){
 ensure();assertScopeOwnerRequest(ctx);
 return db.transaction(()=>{
  const prior=get(ctx);
  if(prior){
   if(prior.revoked_at)throw Error("Пакет этого поручения отозван.");
   const old=read(prior),proposed=createScopeProposal(ctx,goal,rules,snapshot,related,old.createdAt);
   if(old.id!==proposed.id || (stageDir && prior.stage_dir!==stageDir))throw Error("Для поручения уже есть неизменяемый пакет. Расширение согласуется отдельно.");
   return {proposal:old,question:questionById(prior.question_id)};
  }
  const proposal=createScopeProposal(ctx,goal,rules,snapshot,related);
  const question=createQuestionRow({chatId:ctx.chatId,roleId:ctx.roleId,messageId:randomUUID(),payload:scopeQuestion(proposal)});
  db.prepare("INSERT INTO assistant_change_scopes(id,chat_id,role_id,request_id,question_id,proposal_json,stage_dir) VALUES(?,?,?,?,?,?,?)")
   .run(proposal.id,ctx.chatId,ctx.roleId,ctx.requestId,question.id,JSON.stringify(proposal),stageDir??null);
  return {proposal,question};
 })();
}
export function approvedScopeFor(ctx:ScopeContext){
 ensure();assertScopeOwnerRequest(ctx);
 const row=get(ctx);
 if(!row||row.revoked_at)throw Error("Для этого поручения нет действующего согласованного пакета.");
 const proposal=read(row);
 if(JSON.stringify(proposal.context)!==JSON.stringify(ctx))throw Error("Машина, папка или базовая ревизия изменились.");
 const question=questionById(row.question_id);
 if(!question)throw Error("Запись согласования не найдена.");
 return approveScope(proposal,row.question_id,question);
}
export function revokeScope(ctx:ScopeContext){
 ensure();
 db.transaction(()=>{
  const prior=get(ctx);
  db.prepare("UPDATE assistant_change_scopes SET revoked_at=datetime('now') WHERE chat_id=? AND role_id=? AND request_id=? AND revoked_at IS NULL")
   .run(ctx.chatId,ctx.roleId,ctx.requestId);
  if(prior)cancelQuestionRowIfOpen(prior.question_id);
 })();
}

// Called from the existing owner answer endpoint in the same DB transaction.
// No new table is created on the ordinary question path.
export function linkScopeAnswerMessage(questionId:string,messageId:string){
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_change_scopes'").get())return;
 db.prepare(`UPDATE assistant_change_scopes SET answer_message_id=?
 WHERE question_id=? AND answer_message_id IS NULL AND revoked_at IS NULL
 AND EXISTS(SELECT 1 FROM chat_questions q WHERE q.id=question_id AND q.status='answered')`).run(messageId,questionId);
}
export function scopeForAnswerMessage(chatId:string,roleId:string,messageId:string){
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_change_scopes'").get())return null;
 const row=db.prepare("SELECT * FROM assistant_change_scopes WHERE chat_id=? AND role_id=? AND answer_message_id=? AND revoked_at IS NULL").get(chatId,roleId,messageId) as Row|undefined;
 if(!row||!row.stage_dir)return null;
 return {proposal:read(row),stageDir:row.stage_dir,questionId:row.question_id};
}

export function revokeOtherScopes(ctx:ScopeContext){
 ensure();
 db.transaction(()=>{
  const rows=db.prepare("SELECT question_id FROM assistant_change_scopes WHERE chat_id=? AND role_id=? AND request_id<>? AND revoked_at IS NULL").all(ctx.chatId,ctx.roleId,ctx.requestId) as {question_id:string}[];
  db.prepare("UPDATE assistant_change_scopes SET revoked_at=datetime('now') WHERE chat_id=? AND role_id=? AND request_id<>? AND revoked_at IS NULL").run(ctx.chatId,ctx.roleId,ctx.requestId);
  for(const row of rows)cancelQuestionRowIfOpen(row.question_id);
 })();
}
