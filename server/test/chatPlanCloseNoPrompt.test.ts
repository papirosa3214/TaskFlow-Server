import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { addClient, removeClient } from "../src/ws.js";
import { ensurePlanItemClosed } from "../src/runtime/chatPlanClose.js";
import { readChatWorkPlan, saveChatWorkPlan, type ChatWorkItem } from "../src/lib/subtaskWorkPlan.js";

const chatId = "chat-plan-close";
const roleId = "u-secretary";

function queueCount(id = chatId): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM chat_message_queue WHERE chat_id=? AND role_id=?")
    .get(id, roleId) as { n: number }).n;
}

describe("ensurePlanItemClosed", () => {
  beforeAll(() => {
    migrate();
    runMigrations();
  });

  beforeEach(() => {
    db.prepare("DELETE FROM chat_message_queue").run();
    db.prepare("DELETE FROM chat_work_plans").run();
    db.prepare("DELETE FROM chat_session_generation").run();
    db.prepare("DELETE FROM chats").run();
    withOwnerChatCreation("u1", () => {
      db.prepare("INSERT INTO chats(id,title,created_by,room_kind) VALUES('chat-plan-close','План','u1','dm')").run();
      db.prepare("INSERT INTO chats(id,title,created_by,room_kind) VALUES('chat-plan-stale','План','u1','dm')").run();
    });
    db.prepare("INSERT INTO chat_session_generation(chat_id, role_id, generation) VALUES('chat-plan-close',?,3)").run(roleId);
    db.prepare("INSERT INTO chat_session_generation(chat_id, role_id, generation) VALUES('chat-plan-stale',?,3)").run(roleId);
  });

  afterAll(() => {
    db.prepare("DELETE FROM chat_message_queue").run();
    db.prepare("DELETE FROM chat_work_plans").run();
    db.prepare("DELETE FROM chat_session_generation").run();
    db.prepare("DELETE FROM chats").run();
  });

  it("переводит несданный пункт в unclosed без prompt и не открывает следующий", async () => {
    const events: Array<Record<string, unknown>> = [];
    saveChatWorkPlan(chatId, roleId, 0, [
      { id: "first", title: "Первый пункт", state: "pending" },
      { id: "second", title: "Второй пункт", state: "pending" },
    ]);
    const socket = { readyState: 1, send: (payload: string) => events.push(JSON.parse(payload)) };
    addClient("u1", socket);
    db.prepare("INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,session_generation,payload_json) VALUES(?,?,?,?,?,?)")
      .run(randomUUID(), chatId, roleId, randomUUID(), 3, "{}");

    try {
      const result = ensurePlanItemClosed(chatId, roleId);

      expect(result).toBe("unclosed");
      expect(readChatWorkPlan(chatId, roleId)!.items.map(({ id, state }) => ({ id, state }))).toEqual([
        { id: "first", state: "in_progress" },
        { id: "second", state: "pending" },
      ]);
      expect(queueCount()).toBe(1);
      expect(events).toEqual([expect.objectContaining({
        type: "chat:work_plan",
        chatId,
        plan: expect.objectContaining({ current_item_id: "first" }),
      })]);
    } finally {
      removeClient("u1", socket as never);
    }
  });

  it("ничего не делает, когда нет текущего пункта", () => {
    const result = ensurePlanItemClosed(chatId, roleId);

    expect(result).toBe("none");
    expect(readChatWorkPlan(chatId, roleId)?.items ?? []).toEqual([]);
  });

  it("не трогает план и не потребляет очередь при устаревшей генерации", () => {
    const staleChatId = "chat-plan-stale";
    db.prepare("INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,session_generation,payload_json) VALUES(?,?,?,?,?,?)")
      .run(randomUUID(), staleChatId, roleId, randomUUID(), 3, "{}");
    db.prepare("UPDATE chat_session_generation SET generation=4 WHERE chat_id=? AND role_id=?").run(staleChatId, roleId);
    const delivery = db.prepare("SELECT delivery_id FROM chat_message_queue WHERE chat_id=? AND role_id=? AND status='pending'")
      .get(staleChatId, roleId) as { delivery_id: string };
    const before = db.prepare("SELECT generation FROM chat_session_generation WHERE chat_id=? AND role_id=?")
      .get(staleChatId, roleId);

    const result = ensurePlanItemClosed(staleChatId, roleId);

    expect(result).toBe("none");
    expect(queueCount(staleChatId)).toBe(1);
    expect(db.prepare("SELECT delivery_id FROM chat_message_queue WHERE chat_id=? AND role_id=? AND status='pending'")
      .get(staleChatId, roleId)).toEqual(delivery);
    expect(db.prepare("SELECT generation FROM chat_session_generation WHERE chat_id=? AND role_id=?")
      .get(staleChatId, roleId)).toEqual(before);
  });
it.each(["done","failed","superseded"])("terminal delivery %s cannot close an active plan item",(status)=>{
 const id="terminal-"+randomUUID();
 withOwnerChatCreation("u1",()=>db.prepare("INSERT INTO chats(id,title,created_by,room_kind) VALUES(?,?,'u1','dm')").run(id,"Terminal delivery"));
 db.prepare("INSERT INTO chat_session_generation(chat_id,role_id,generation) VALUES(?,?,3)").run(id,roleId);
 const deliveryId=randomUUID();
 db.prepare("INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,session_generation,status,payload_json) VALUES(?,?,?,?,3,?,'{}')").run(randomUUID(),id,roleId,deliveryId,status);
 saveChatWorkPlan(id,roleId,0,[{id:"first",title:"First",state:"pending"}]);
 const before=readChatWorkPlan(id,roleId);
 expect(ensurePlanItemClosed(id,roleId,{deliveryId,sessionGeneration:3,currentItemId:"first"})).toBe("none");
 expect(readChatWorkPlan(id,roleId)).toEqual(before);
 db.prepare("DELETE FROM chats WHERE id=?").run(id);
});

});
