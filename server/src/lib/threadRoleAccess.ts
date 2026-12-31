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

// A voice branch is a real owner request, not a generic role-call room.
// Require its original owner message, server coordination receipt and exact
// membership; do not broaden ordinaryRoleThread or trust a marker by itself.
export function assistantVoiceBranchParent(threadId:string,roleId:string,ownerId?:string):string|null{
 if(roleId!=="u-secretary")return null;
 const row=db.prepare(`SELECT t.branch_of_chat_id AS parent,t.created_by AS owner
   FROM chats t JOIN chat_messages origin ON origin.id=t.branch_of_message_id
   JOIN users u ON u.id=t.created_by
   WHERE t.id=? AND t.call_role_id=? AND t.task_id IS NULL AND t.project_id IS NULL
    AND t.closed_at IS NULL AND t.archived_at IS NULL AND t.call_state='open'
    AND origin.chat_id=t.branch_of_chat_id AND origin.from_user_id=t.created_by
    AND u.type='human' AND u.role='owner' AND COALESCE(u.archived,0)=0
    AND (? IS NULL OR t.created_by=?)
    AND (SELECT COUNT(*) FROM chat_members WHERE chat_id=t.id)=2
    AND EXISTS(SELECT 1 FROM chat_members WHERE chat_id=t.id AND member_id=t.created_by)
    AND EXISTS(SELECT 1 FROM chat_members WHERE chat_id=t.id AND member_id=?)
    AND EXISTS(SELECT 1 FROM chat_messages card
      WHERE card.chat_id=t.branch_of_chat_id AND card.message_type='system'
       AND card.from_user_id IN (?,t.created_by) AND json_valid(card.steps)
       AND json_extract(card.steps,'$.coordination.child_chat_id')=t.id
       AND json_extract(card.steps,'$.coordination.recipient_id')=?
       AND json_extract(card.steps,'$.coordination.origin_message_id')=t.branch_of_message_id)
   `).get(threadId,roleId,ownerId??null,ownerId??null,roleId,roleId,roleId) as {parent:string;owner:string}|undefined;
 return row&&ordinaryRoleThread(row.parent,roleId,row.owner)?row.parent:null;
}
export function assistantExecutionThread(threadId:string,roleId:string,ownerId?:string):boolean{
 return ordinaryRoleThread(threadId,roleId,ownerId)||assistantVoiceBranchParent(threadId,roleId,ownerId)!==null;
}
