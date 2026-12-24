// Отложенные сообщения владельца (12.11.2026, как в T3 Code): пока роль
// отвечает, новое сообщение встаёт в очередь, а не прерывает ход. Через
// настоящие маршруты; Pi замокан «висящим» ходом, который отпускает тест.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";
import { liveRoutingCatalog, liveRoutingProviders } from "./helpers/liveRoutingModels.js";
import { _resetActiveChatRunsForTests } from "../src/runtime/PiRuntimeAdapter.js";
import { _resetChatRoleLocksForTests, _resetChatRoleQueuesForTests } from "../src/runtime/chatSession.js";
import { configureQueuedRelease, enqueueQueued, queuedOfChat, releaseNextQueued, sendQueued } from "../src/runtime/chatQueued.js";
import { broadcastToUsers } from "../src/ws.js";

const CATALOG = liveRoutingCatalog();
const PROVIDERS = liveRoutingProviders();

const sessions: Array<{ prompts: string[]; aborted: boolean; waiting: boolean; released: boolean }> = [];
let hangText = "";

function makeSession(sessionId: string) {
  const record = { prompts: [] as string[], aborted: false, waiting: false, released: false };
  sessions.push(record);
  const session = {
    sessionId,
    subscribe: () => () => {},
    prompt: async (text: string) => {
      record.prompts.push(text);
      if (hangText && text.includes(hangText)) {
        record.waiting = true;
        await new Promise<void>((resolve) => {
          const timer = setInterval(() => {
            if (record.aborted || record.released) { clearInterval(timer); resolve(); }
          }, 5);
          timer.unref?.();
        });
        if (record.aborted) throw Object.assign(new Error("остановлен"), { code: "CHAT_RUN_CANCELLED" });
      }
    },
    abort: async () => { record.aborted = true; },
    waitForIdle: async () => {},
    dispose: () => {},
    getLastAssistantText: () => "ок",
  };
  return { record, session };
}

const mockRuntime = {
  getModels: vi.fn(() => CATALOG), getAvailable: vi.fn(async () => CATALOG), getProviders: vi.fn(() => PROVIDERS),
  getProvider: vi.fn(() => PROVIDERS[0]), getProviderAuthStatus: vi.fn(() => ({ configured: true })),
  checkAuth: vi.fn(async () => ({ type: "api_key" })), login: vi.fn(async () => ({ type: "api_key" })),
  refresh: vi.fn(async () => ({})), getError: vi.fn(() => undefined), setRuntimeApiKey: vi.fn(async () => {}),
  isUsingOAuth: vi.fn(() => false), isUsingSubscription: vi.fn(() => false), hasConfiguredAuth: vi.fn(() => true),
  logout: vi.fn(async () => {}),
};
let sessionCounter = 0;
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    getPackageDir: () => "/mock/pi-pkg",
    ModelRuntime: { create: vi.fn(async () => mockRuntime) },
    createAgentSession: vi.fn(async (opts: any) => {
      sessionCounter += 1;
      const existing = opts.sessionManager?.getSessionId?.();
      return makeSession(existing ? String(existing) : `sess-new-${sessionCounter}`);
    }),
  };
});
vi.mock("../src/ws.js", () => ({
  resetAllOffline: vi.fn(), addClient: vi.fn(), removeClient: vi.fn(), onUserGone: vi.fn(),
  broadcast: vi.fn(), broadcastTaskEvent: vi.fn(), broadcastToUsers: vi.fn(),
}));

let app: FastifyInstance;
let ownerHeader: Record<string, string> = {};
let chatId = "";

beforeAll(async () => {
  app = await buildApp();
  seedRoleAccounts(db);
  const reg = await app.inject({
    method: "POST", url: "/api/auth/register",
    payload: { name: "OwnerQueued", email: `owner-queued-${Date.now()}@test`, password: "password123" },
  });
  ownerHeader = { authorization: `Bearer ${reg.json().token}` };
  db.prepare("UPDATE users SET role='owner' WHERE id=?").run(reg.json().user.id);
});

beforeEach(async () => {
  sessions.length = 0; hangText = ""; sessionCounter = 0;
  _resetActiveChatRunsForTests(); _resetChatRoleLocksForTests(); _resetChatRoleQueuesForTests();
  const chat = await app.inject({ method: "POST", url: "/api/threads", headers: ownerHeader, payload: { kind: "direct", member_ids: ["role_builder"] } });
  chatId = chat.json().chat.id;
});
afterEach(async () => {
  for (const s of sessions) s.released = true;
  await new Promise((r) => setTimeout(r, 300));
});
afterAll(async () => { await app.close(); });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const send = (text: string) => app.inject({ method: "POST", url: `/api/threads/${chatId}/messages`, headers: ownerHeader, payload: { text } });
const status = async () => (await app.inject({ method: "GET", url: `/api/threads/${chatId}/composer-status`, headers: ownerHeader })).json();
const inFeed = (needle: string) => (db.prepare("SELECT 1 FROM chat_messages WHERE chat_id=? AND text LIKE ?").get(chatId, `%${needle}%`) ? true : false);
const hung = () => sessions.find((s) => hangText && s.prompts.some((p) => p.includes(hangText)));
async function startHungTurn(marker: string) {
  hangText = marker;
  expect((await send(`@builder ${marker}`)).statusCode).toBe(200);
  for (let i = 0; i < 500 && !(hung()?.waiting ?? false); i += 1) await sleep(20);
  expect(hung()?.waiting).toBe(true);
}
async function until(cond: () => boolean | Promise<boolean>, ms = 9000) {
  for (let t = 0; t < ms; t += 50) { if (await cond()) return true; await sleep(50); }
  return false;
}

describe("отложенные сообщения владельца", () => {
  it("во время хода сообщение встаёт в очередь: ход не прерван, в ленте его нет", async () => {
    await startHungTurn("Долгая работа Q1");
    const res = await send("@builder Уточнение Q1");
    expect(res.statusCode).toBe(200);
    expect(res.json().queued).toBe(true);
    expect(res.json().message.queued).toBe(true);
    expect(hung()!.aborted).toBe(false);
    expect(inFeed("Уточнение Q1")).toBe(false);
    const st = await status();
    expect(st.queued).toHaveLength(1);
    expect(st.queued[0]).toMatchObject({ message_id: res.json().message.id, text: "@builder Уточнение Q1" });
    expect(st.running).toEqual([]);
    expect(broadcastToUsers).toHaveBeenCalledWith(expect.anything(), { type: "chat.composer_status", chat_id: chatId });
  });

  it("после хода первое отложенное уходит роли само, обычным сообщением", async () => {
    await startHungTurn("Долгая работа Q2");
    const res = await send("@builder Уточнение Q2");
    const id = res.json().message.id;
    hung()!.released = true; // ход закончился
    expect(await until(() => inFeed("Уточнение Q2"))).toBe(true);
    expect(db.prepare("SELECT id FROM chat_messages WHERE chat_id=? AND text LIKE '%Уточнение Q2%'").get(chatId)).toEqual({ id });
    expect(await until(() => sessions.some((s) => s.prompts.some((p) => p.includes("Уточнение Q2"))))).toBe(true);
    expect((await status()).queued).toEqual([]);
  });

  it("«Отправить сейчас» останавливает текущий ход и уходит в новый запуск", async () => {
    await startHungTurn("Долгая работа Q3");
    const id = (await send("@builder Срочное Q3")).json().message.id;
    const res = await app.inject({ method: "POST", url: `/api/threads/${chatId}/queued/${id}/send-now`, headers: ownerHeader });
    expect(res.statusCode).toBe(200);
    expect(res.json().queued).toEqual([]);
    expect(inFeed("Срочное Q3")).toBe(true);
    // Владелец 29.11.2026: «Отправить сейчас» — прямое указание, ход обрывается,
    // а сообщение уходит в новый запуск со свежим контекстом этой же сессии.
    expect(await until(() => hung()!.aborted)).toBe(true);
    expect(await until(() => sessions.some((s) => s.prompts.some((p) => p.includes("Срочное Q3"))))).toBe(true);
    // повтор: сообщения в очереди уже нет
    const again = await app.inject({ method: "POST", url: `/api/threads/${chatId}/queued/${id}/send-now`, headers: ownerHeader });
    expect(again.statusCode).toBe(404);
  });

  it("«Убрать» отменяет: роль сообщение не получает, в ленте его нет", async () => {
    await startHungTurn("Долгая работа Q4");
    const id = (await send("@builder Лишнее Q4")).json().message.id;
    const res = await app.inject({ method: "DELETE", url: `/api/threads/${chatId}/queued/${id}`, headers: ownerHeader });
    expect(res.statusCode).toBe(200);
    expect(res.json().queued).toEqual([]);
    hung()!.released = true;
    await sleep(2500);
    expect(inFeed("Лишнее Q4")).toBe(false);
    expect(sessions.some((s) => s.prompts.some((p) => p.includes("Лишнее Q4")))).toBe(false);
  });

  it("накопленные сообщения сохраняются по порядку и поступают в один следующий ход", async () => {
    await startHungTurn("Долгая работа Q5");
    await send("@builder Первое Q5");
    await send("@builder Второе Q5");
    expect((await status()).queued.map((q: any) => q.text)).toEqual(["@builder Первое Q5", "@builder Второе Q5"]);
    hung()!.released = true;
    expect(await until(() => inFeed("Первое Q5") && inFeed("Второе Q5"), 15000)).toBe(true);
    const rows = db.prepare("SELECT text FROM chat_messages WHERE chat_id=? AND text LIKE '%Q5' AND from_user_id NOT LIKE 'role_%' ORDER BY rowid").all(chatId) as Array<{ text: string }>;
    expect(rows.map((r) => r.text).slice(-2)).toEqual(["@builder Первое Q5", "@builder Второе Q5"]);
    expect(await until(()=>sessions.some(s=>s.prompts.some(p=>p.includes("Первое Q5")&&p.includes("Второе Q5"))))).toBe(true);
    const prompts=sessions.flatMap(s=>s.prompts);
    expect(prompts.filter(p=>p.includes("Первое Q5")||p.includes("Второе Q5"))).toHaveLength(1);
    const combined=prompts.find(p=>p.includes("Первое Q5")&&p.includes("Второе Q5"))!;
    expect(combined.split("Первое Q5")).toHaveLength(2);
    expect(combined.split("Второе Q5")).toHaveLength(2);
    expect((await status()).queued).toEqual([]);
  });
});

let batchSeed=0;
function seedQueued(text:string,options:Record<string,unknown>={},target=chatId){
 const user=(db.prepare("SELECT created_by FROM chats WHERE id=?").get(target) as {created_by:string}).created_by;
 enqueueQueued({message_id:"batch-fixture-"+(++batchSeed),chat_id:target,user_id:user,text,body_json:JSON.stringify({text,...options}),idempotency_key:null});
}
describe("границы и сохранность пачки",()=>{
 it("сбой передачи сохраняет всю пачку до успешного повторного приёма",async()=>{
  const receive=vi.fn().mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue(true);
  const previous=configureQueuedRelease({isBusy:()=>false,release:async()=>true,releaseBatch:receive});
  try{
   seedQueued("Первое");seedQueued("Второе");
   expect(await releaseNextQueued(chatId)).toBe(false);
   expect(queuedOfChat(chatId).map(r=>r.text)).toEqual(["Первое","Второе"]);
   expect(await releaseNextQueued(chatId)).toBe(true);
   expect(receive).toHaveBeenCalledTimes(2);
   expect(queuedOfChat(chatId)).toEqual([]);
  }finally{configureQueuedRelease(previous);}
 });
 it("разные модели и режимы не смешиваются и не меняют порядок",async()=>{
  const batches:string[][]=[];const singles:string[]=[];
  const previous=configureQueuedRelease({isBusy:()=>false,release:async row=>{singles.push(row.text);return true;},releaseBatch:async rows=>{batches.push(rows.map(r=>r.text));return true;}});
  try{
   seedQueued("A",{model:"one"});seedQueued("B",{model:"one"});seedQueued("C",{model:"two"});seedQueued("D",{model:"two",work_mode:"plan"});
   expect(await releaseNextQueued(chatId)).toBe(true);
   expect(batches).toEqual([["A","B"]]);
   expect(queuedOfChat(chatId).map(r=>r.text)).toEqual(["C","D"]);
   await releaseNextQueued(chatId);await releaseNextQueued(chatId);
   expect(singles).toEqual(["C","D"]);
  }finally{configureQueuedRelease(previous);}
 });
 it("пачку нельзя взять дважды, другая сессия выполняется независимо",async()=>{
  const other=(await app.inject({method:"POST",url:"/api/threads",headers:ownerHeader,payload:{kind:"direct",member_ids:["role_builder"]}})).json().chat.id;
  let unblock!:()=>void;const gate=new Promise<void>(r=>unblock=r);
  const received:string[]=[];
  const previous=configureQueuedRelease({isBusy:()=>false,release:async()=>true,releaseBatch:async rows=>{received.push(rows[0].chat_id);if(rows[0].chat_id===chatId)await gate;return true;}});
  seedQueued("A");seedQueued("B");seedQueued("C",{},other);seedQueued("D",{},other);
  const running=releaseNextQueued(chatId);
  try{
   expect(await releaseNextQueued(chatId)).toBe(false);
   expect(await sendQueued(queuedOfChat(chatId)[0],true)).toBe(false);
   seedQueued("Пришло позже");
   expect(await releaseNextQueued(other)).toBe(true);
   expect(received).toEqual([chatId,other]);
  }finally{unblock();await running;configureQueuedRelease(previous);}
  expect(queuedOfChat(chatId).map(r=>r.text)).toEqual(["Пришло позже"]);
  db.prepare("DELETE FROM chat_queued_messages WHERE chat_id=?").run(chatId);
 });
});
