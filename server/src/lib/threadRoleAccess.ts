// The ordinary thread is identified by its participants, not the legacy kind flag.
import db from "../db.js";

export function ordinaryRoleThread(threadId:string,roleId:string,ownerId?:string){
 return !!db.prepare(`SELECT 1 FROM chats t
 WHERE t.id=? AND t.closed_at IS NULL AND t.archived_at IS NULL
 AND t.task_id IS NULL AND t.project_id IS NULL AND t.call_role_id IS NULL
 AND (SELECT COUNT(*) FROM chat_members WHERE chat_id=t.id)=2
 AND EXISTS(SELECT 1 FROM chat_members m JOIN users u ON u.id=m.member_id
   WHERE m.chat_id=t.id AND u.id=? AND u.type='ai' AND COALESCE(u.archived,0)=0)
 AND EXISTS(SELECT 1 FROM chat_members m JOIN users u ON u.id=m.member_id
   WHERE m.chat_id=t.id AND u.type='human' AND u.role='owner'
   AND COALESCE(u.archived,0)=0 AND (? IS NULL OR u.id=?))`).get(threadId,roleId,ownerId??null,ownerId??null);
}

/** Ordinary two-participant addressing is inferred from membership. */
export function hasTwoThreadParticipants(threadId:string){
 return !!db.prepare(`SELECT 1 FROM chats t WHERE t.id=?
 AND t.task_id IS NULL AND t.project_id IS NULL
 AND (SELECT COUNT(*) FROM chat_members WHERE chat_id=t.id)=2
 AND COALESCE(t.room_kind,'') NOT IN ('common','handoff','wake','task')`).get(threadId);
}
