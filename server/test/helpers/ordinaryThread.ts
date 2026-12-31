import crypto from "node:crypto";
import db, { withOwnerChatCreation } from "../../src/db.js";

/** Synthetic fixture only: never creates a role-addressed production room. */
export function testRoleThread(roleId: string, requestedBy?: string): string {
  const owner=requestedBy ?? (db.prepare("SELECT id FROM users WHERE role='owner' ORDER BY id LIMIT 1").get() as {id:string}).id;
  const existing=db.prepare("SELECT c.id FROM chats c WHERE c.room_kind IS NULL AND c.title='Synthetic role thread' AND c.created_by=? AND c.archived_at IS NULL AND c.closed_at IS NULL AND EXISTS(SELECT 1 FROM chat_members m WHERE m.chat_id=c.id AND m.member_id=?) ORDER BY c.rowid LIMIT 1").get(owner,roleId) as {id:string}|undefined;
  if (existing) return existing.id;
  const id=crypto.randomUUID();
  withOwnerChatCreation(owner,()=>{
    db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES(?,'Synthetic role thread','direct',?)").run(id,owner);
    for (const member of new Set([owner,roleId])) db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(id,member);
  });
  return id;
}

/** Explicit synthetic construction for ACL/history tests, never a production helper. */
export function testRolePairThread(a:string,b:string): string {
 const owner=(db.prepare("SELECT id FROM users WHERE role='owner' ORDER BY id LIMIT 1").get() as {id:string}).id;
 const id=crypto.randomUUID();
 withOwnerChatCreation(owner,()=>{
  db.prepare("INSERT INTO chats(id,kind,created_by) VALUES(?,'direct',?)").run(id,owner);
  for(const member of new Set([a,b])) db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(id,member);
 });return id;
}
