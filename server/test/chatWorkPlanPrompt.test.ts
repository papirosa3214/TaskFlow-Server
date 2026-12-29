import { beforeAll, afterAll, it, expect } from "vitest";
import crypto from "node:crypto";
import { buildApp } from "../src/index.js";
import db, {withOwnerChatCreation} from "../src/db.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";
import { setInProcessApp } from "../src/runtime/inProcessRun.js";
import {
  chatPlanView,
  saveChatWorkPlan,
  stopChatWorkPlan,
  submitChatWorkItem,
} from "../src/lib/subtaskWorkPlan.js";

const items = [
  { id: "inspect", title: "Изучить контракт", state: "pending" as const },
  { id: "implement", title: "Реализовать", state: "pending" as const },
  { id: "verify", title: "Проверить", state: "pending" as const },
];

let app: any;
const role = "role_builder";

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  setInProcessApp(app);
  seedRoleAccounts(db);
});
afterAll(async () => { await app.close(); });

function chatWithRun() {
  const chatId = crypto.randomUUID();
  withOwnerChatCreation("u1",()=>db.prepare("INSERT INTO chats(id,kind,created_by) VALUES(?,'direct','u1')").run(chatId));
  for (const member of ["u1", role])
    db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(chatId, member);
  db.prepare("INSERT INTO chat_session_generation(chat_id,role_id,generation) VALUES(?,?,1)").run(chatId, role);
  const messageId = crypto.randomUUID();
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,created_at) VALUES(?,?,'u1','Работай',datetime('now'))").run(messageId, chatId);
  const deliveryId = crypto.randomUUID();
  db.prepare(
    `INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,message_id,session_generation,payload_json,status,updated_at)
     VALUES(?,?,?,?,?,1,'{}','picked',datetime('now'))`,
  ).run(deliveryId, chatId, role, deliveryId, messageId);
  return { chatId, messageId };
}

it("без плана — нет фактов о текущем пункте", () => {
  const {chatId}=chatWithRun();
  expect(chatPlanView(chatId,role)).toBeNull();
});

it("выдаёт ровно текущий пункт и его id", () => {
  const { chatId, messageId } = chatWithRun();
  saveChatWorkPlan(chatId, role, 0, items as any);
  submitChatWorkItem({ chatId, roleId: role, itemId: "inspect", result: "Изучил.", outcome: "done", messageId });
  expect(chatPlanView(chatId,role)).toMatchObject({
    revision:2,current_item_id:"implement",items:[
      {id:"inspect",state:"done",result:"Изучил."},
      {id:"implement",state:"in_progress"},
      {id:"verify",state:"pending"},
    ],
  });
});

it("завершённый план не имеет текущего пункта", () => {
  const { chatId, messageId } = chatWithRun();
  saveChatWorkPlan(chatId, role, 0, [{ id: "only", title: "Сделать", state: "pending" }] as any);
  submitChatWorkItem({ chatId, roleId: role, itemId: "only", result: "Сделал.", outcome: "done", messageId });
  expect(chatPlanView(chatId, role)!.status).toBe("finished");
  expect(chatPlanView(chatId,role)?.current_item_id).toBeNull();
});

it("закрытый стопом план не имеет текущего пункта", () => {
  const { chatId } = chatWithRun();
  saveChatWorkPlan(chatId, role, 0, items as any);
  stopChatWorkPlan(chatId, role, "owner_stop");
  // Стоп сразу закрывает план (11.11.2026): вести больше не по чему.
  expect(chatPlanView(chatId,role)?.current_item_id).toBeNull();
});

it("ведущий пункт берётся из сохранённого плана чата, а не из головы роли", () => {
  const { chatId } = chatWithRun();
  saveChatWorkPlan(chatId, role, 0, items as any);
  expect(chatPlanView(chatId,role)?.current_item_id).toBe("inspect");
  // План для другой роли в том же чате не подмешивается.
  expect(chatPlanView(chatId,"role_critic_verifier")).toBeNull();
});
