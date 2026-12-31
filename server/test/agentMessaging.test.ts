// Единый инструмент переписки роли (канон владельца 02.12.2026):
// `to` — новое письмо коллеге, `reply_to` — ответ на конкретное сообщение.
// До этого были taskflow_chat_send и taskflow_chat_reply, и роли путали, куда
// писать. Здесь проверяется контракт самого инструмента; доставка вопроса
// работающему коллеге — в inProcessRun.test.ts, правило R132 (короткая реплика
// по ходу) — в agentMessagingLiveReply.test.ts, отказ на конверт-отчёт — в
// agentMessagingEnvelopeGuard.test.ts.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
vi.mock("../src/runtime/chatLiveTurn.js",async original=>({...await original<any>(),injectLiveStatus:vi.fn(()=>false)}));
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db, { withOwnerChatCreation } from "../src/db.js";
import { agentMessagingTools } from "../src/runtime/agentMessaging.js";
import { testRoleThread } from "./helpers/ordinaryThread.js";
import { roleUserId } from "../src/roleRouting.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";

let app: FastifyInstance;
const ownerAuth = () => ({ authorization: `Bearer ${app.jwt.sign({ id: "u1" })}` });
const messages = (chatId: string) =>
  db.prepare("SELECT * FROM chat_messages WHERE chat_id=? ORDER BY rowid").all(chatId) as any[];
const tool = (role: string, context: any = {}) => {
  const found = agentMessagingTools(role, context).find((t) => t.name === "taskflow_thread_send");
  if (!found) throw new Error("taskflow_thread_send не собран в наборе роли");
  return found as any;
};
const invoke = async (role: string, name: string, params: any, context: any = {chatId:testRoleThread(roleUserId(role))}) => {
  const found = agentMessagingTools(role, context).find((t) => t.name === name);
  if (!found) throw new Error(`${name} не собран в наборе роли`);
  const result = await found.execute("test", params);
  return JSON.parse((result as any).content[0].text);
};
let ordinaryExchange:string;
const send = (role: string, params: any, context?: any) => invoke(role,"taskflow_thread_send",{chat_id:ordinaryExchange,...params},context);
const reject = (role: string, params: any, pattern: RegExp, context: any = {}) =>
  expect(tool(role, context).execute("test", {chat_id:ordinaryExchange,...params})).rejects.toThrow(pattern);

beforeAll(async () => {
  app = await buildApp();
  seedRoleAccounts(db);
  const owner = (db.prepare("SELECT id FROM users WHERE role='owner' ORDER BY id LIMIT 1").get() as { id: string }).id;
  for (const role of ["role_architect", "role_qa", "role_researcher"]) testRoleThread(role, owner);
  ordinaryExchange=(await app.inject({method:"POST",url:"/api/threads",headers:ownerAuth(),payload:{member_ids:["role_architect","role_qa","role_researcher"]}})).json().chat.id;
});
afterAll(async () => { await app.close(); });

describe("один инструмент вместо двух", () => {
  it("в наборе роли есть taskflow_thread_send и нет прежних имён", () => {
    const names = agentMessagingTools("architect").map((t) => t.name);
    expect(names).toContain("taskflow_thread_send");
    expect(names).not.toContain("taskflow_chat_send");
    expect(names).not.toContain("taskflow_chat_reply");
  });

  it("в схеме оба действия: to и reply_to", () => {
    const props = Object.keys(tool("architect").parameters.properties ?? {});
    expect(props).toEqual(expect.arrayContaining(["text", "to", "reply_to", "chat_id", "task_id"]));
  });
});

describe("письмо коллеге: to", () => {
  it("пишет в явно выбранный тред от отправителя", async () => {
    const sent = await send("architect", { to: "Researcher", text: "Проверь формат JSON" });
    expect(sent.chat_id).toEqual(expect.any(String));
    expect(sent.id).toEqual(expect.any(String));
    const row = db.prepare("SELECT from_user_id,chat_id,text FROM chat_messages WHERE id=?").get(sent.id) as any;
    expect(row).toMatchObject({ from_user_id: "role_architect", chat_id: sent.chat_id, text: expect.stringContaining("Проверь формат JSON") });
    expect(db.prepare("SELECT call_role_id FROM chats WHERE id=?").get(sent.chat_id)).toMatchObject({ call_role_id: null });
  });

  it("повторное письмо в указанный ID сохраняет тот же тред", async () => {
    const first = await send("architect", { to: "Researcher", text: "Первое" });
    const second = await send("architect", { to: "Researcher", text: "Второе" });
    expect(second.chat_id).toBe(first.chat_id);
  });

  it("в чужой чат письмо не доставляется", async () => {
    // Чат заводит владелец только с qa — архитектора там нет.
    const chat = (
      await app.inject({
        method: "POST",
        url: "/api/threads",
        headers: ownerAuth(),
        payload: { kind: "group", member_ids: [roleUserId("qa")] },
      })
    ).json().chat.id as string;
    const before = messages(chat).length;
    await reject("architect", { to: "QA", chat_id: chat, text: "Чужой чат" }, /не участвует|не найден/i);
    expect(messages(chat)).toHaveLength(before);
  });

  it("несуществующий адресат — отказ, в ленту ничего не легло", async () => {
    const before = (db.prepare("SELECT count(*) n FROM chat_messages").get() as any).n;
    await reject("architect", { to: "ghost_role", text: "привет" }, /ghost_role/);
    expect((db.prepare("SELECT count(*) n FROM chat_messages").get() as any).n).toBe(before);
  });
});

describe("ответ на сообщение: reply_to", () => {
  it("строка связана с вопросом и читается тем же тредом", async () => {
    const sent = await send("architect", { to: "QA", text: "Как проверять формат?" });
    const reply = await send("qa", { reply_to: sent.id, text: "Проверяй схему JSON" });
    expect(
      db.prepare("SELECT from_user_id,reply_to_message_id,chat_id FROM chat_messages WHERE id=?").get(reply.id),
    ).toMatchObject({ from_user_id: "role_qa", reply_to_message_id: sent.id, chat_id: sent.chat_id });
    const read = await invoke("architect", "taskflow_chat_read", { chat_id: sent.chat_id });
    expect(JSON.stringify(read)).toContain("Проверяй схему JSON");
  });

  it("прежнее имя message_id принимается как reply_to", async () => {
    const sent = await send("architect", { to: "QA", text: "Второй вопрос" });
    const reply = await send("qa", { message_id: sent.id, text: "Ответ по старому имени" });
    expect(db.prepare("SELECT reply_to_message_id FROM chat_messages WHERE id=?").get(reply.id)).toMatchObject({
      reply_to_message_id: sent.id,
    });
  });

  it("на своё сообщение ответить нельзя", async () => {
    const sent = await send("architect", { to: "QA", text: "Сам себе?" });
    await reject("architect", { reply_to: sent.id, text: "да" }, /сам себе/);
  });
});

describe("одно действие за вызов", () => {
  it("to и reply_to вместе — отказ", async () => {
    await reject("architect", { to: "QA", reply_to: "m1", text: "и туда, и туда" }, /одно/);
  });

  it("без to и без reply_to — отказ", async () => {
    await reject("architect", { text: "в никуда" }, /reply_to/);
  });
});


describe("чтение своей дочерней сессии",()=>{
 it("возвращает архивный child текущего чата и не раскрывает чужой",async()=>{
  const parent=testRoleThread("role_architect","u1")!;
  withOwnerChatCreation("u1",()=>{
   db.prepare("INSERT INTO chats(id,title,kind,created_by,parent_chat_id,call_role_id,call_state,archived_at) VALUES('research-child-evidence','Исследование','direct','u1',?,'role_researcher','finished',datetime('now'))").run(parent);
   for(const role of ['role_architect','role_researcher'])db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES('research-child-evidence',?)").run(role);
  });
  const result=await invoke("architect","taskflow_chat_read",{}, {chatId:parent});
  expect(result.child_sessions).toEqual(expect.arrayContaining([expect.objectContaining({chat_id:"research-child-evidence",state:"finished",session_id:"sess:research-child-evidence"})]));
  await expect(invoke("qa","taskflow_chat_read",{chat_id:parent})).rejects.toThrow();
 });
});
