// Раздел «Чаты»: постоянные комнаты и лички ролей (21.10.2026,
// docs/2026-10-21-chats-rooms-and-sessions.md).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db, { withOwnerChatCreation } from "../src/db.js";
import { ensureDirectRoom, ensurePersonalRoom, roomsSnapshot } from "../src/lib/chatRooms.js";
import { readChatWorkPlan, saveChatWorkPlan, submitChatWorkItem, validateWorkPlan } from "../src/lib/subtaskWorkPlan.js";
import crypto from "node:crypto";
import { demoteSeededOwner } from "./helpers/seedOwner.js";

/** Живой ход роли в комнате: сдача принимается только в ходе чата. */
function liveRun(chatId: string, roleId = "role_builder"): string {
  const messageId = crypto.randomUUID();
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,created_at) VALUES(?,?,?,?,datetime('now'))").run(messageId, chatId, "u1", "Работай");
  const deliveryId = crypto.randomUUID();
  db.prepare(
    `INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,message_id,session_generation,payload_json,status,updated_at)
     VALUES(?,?,?,?,?,1,'{}','picked',datetime('now'))`,
  ).run(deliveryId, chatId, roleId, deliveryId, messageId);
  return messageId;
}

vi.mock("../src/lib/embeddingClient.js", () => ({
  getEmbeddings: vi.fn(async () => ({ embeddings: [], dim: 0, durationMs: 0 })),
}));
vi.mock("../src/ws.js", () => ({
  resetAllOffline: vi.fn(), addClient: vi.fn(), removeClient: vi.fn(), onUserGone: vi.fn(),
  broadcast: vi.fn(), broadcastTaskEvent: vi.fn(), broadcastToUsers: vi.fn(),
}));

describe("комнаты ролей и лички", () => {
  let app: FastifyInstance;
  let ownerId: string;
  let ownerAuth: Record<string, string>;
  let strangerAuth: Record<string, string>;

  async function reg(name: string) {
    const res = await app.inject({ method: "POST", url: "/api/auth/register",
      payload: { name, email: `${name}-${Date.now()}-${Math.random()}@test`, password: "password123" } });
    const body = res.json();
    return { id: body.user.id as string, auth: { authorization: `Bearer ${body.token}` } };
  }

  beforeAll(async () => {
    app = await buildApp();
    // Сид-владелец u1 иначе оказывается «самым ранним владельцем»: личная
    // комната роли заводится на него, а тест ждёт своего владельца.
    demoteSeededOwner(db);
    const insert = db.prepare(`INSERT OR IGNORE INTO users (id, name, role, role_key, type, email, password_hash, is_system_bot)
      VALUES (?, ?, 'agent', ?, 'ai', ?, '!test', 1)`);
    db.prepare("INSERT OR IGNORE INTO roles (key, title, summary, enabled, position) VALUES ('code_orchestrator','Оркестратор','оркестратор',1,9)").run();
    for (const r of ["builder", "code_orchestrator"]) insert.run(`role_${r}`, r, r, `${r}@rooms-test`);
    db.prepare("UPDATE users SET role='agent' WHERE role='owner'").run();
    const owner = await reg("RoomsOwner");
    ownerId = owner.id;
    ownerAuth = owner.auth;
    db.prepare("UPDATE users SET role='owner' WHERE id=?").run(ownerId);
    // buildApp завёл комнаты ролей ещё на сид-владельца u1 — убираем их,
    // чтобы проверка шла на настоящем владельце этого теста.
    db.prepare("DELETE FROM chat_members WHERE chat_id IN (SELECT id FROM chats WHERE room_kind='personal')").run();
    db.prepare("DELETE FROM chats WHERE room_kind='personal'").run();
    strangerAuth = (await reg("RoomsStranger")).auth;
  });

  afterAll(async () => { if (app) await app.close(); });

  it("личная комната роли одна и помечена personal", () => {
    const a = ensurePersonalRoom("role_builder");
    const b = ensurePersonalRoom("role_builder");
    expect(a).toBe(b);
    expect(db.prepare("SELECT room_kind FROM chats WHERE id=?").get(a)).toMatchObject({ room_kind: "personal" });
    const members = (db.prepare("SELECT member_id FROM chat_members WHERE chat_id=?").all(a) as any[]).map((m) => m.member_id).sort();
    expect(members).toEqual([ownerId, "role_builder"].sort());
  });

  it("личная комната остаётся в архиве до явного восстановления владельцем", async () => {
    const id = ensurePersonalRoom("role_builder")!;
    const msg = crypto.randomUUID();
    db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text) VALUES(?,?,?,?)").run(msg,id,ownerId,"Архив не стирает историю");
    try {
      // У старых комнат создателем мог числиться не текущий владелец.
      db.prepare("UPDATE chats SET created_by='role_builder' WHERE id=?").run(id);
      const encoded = encodeURIComponent(id);
      const make = (url: string, headers = ownerAuth) => app.inject({method:"POST",url,headers});
      expect((await make(`/api/threads/${encoded}/archive`,strangerAuth)).statusCode).toBe(404);
      expect((await make(`/api/threads/${encoded}/archive`)).statusCode).toBe(200);
      expect(ensurePersonalRoom("role_builder")).toBeNull();
      const reopen = await app.inject({method:"POST",url:"/api/threads/with-role",headers:ownerAuth,payload:{role_id:"role_builder"}});
      expect(reopen.statusCode).toBe(409);
      expect(roomsSnapshot().roles.find(r=>r.id==="role_builder")?.personal_chat_id).toBeNull();
      const get = (url: string) => app.inject({url,headers:ownerAuth});
      expect((await get("/api/threads")).json().chats.some((c:any)=>c.id===id)).toBe(false);
      expect((await get("/api/threads?include_closed=1")).json().chats.find((c:any)=>c.id===id)?.archived_at).toBeTruthy();
      expect((await make(`/api/threads/${encoded}/unarchive`)).statusCode).toBe(200);
      expect(ensurePersonalRoom("role_builder")).toBe(id);
      expect(db.prepare("SELECT text FROM chat_messages WHERE id=?").get(msg)).toEqual({text:"Архив не стирает историю"});
    } finally {
      db.prepare("UPDATE chats SET created_by=?,archived_at=NULL,closed_at=NULL WHERE id=?").run(ownerId,id);
      db.prepare("DELETE FROM chat_messages WHERE id=?").run(msg);
    }
  });

  it("служебный чат на тех же двоих личкой не считается", () => {
    // Страж базы: чат заводит только владелец (владелец 29.11.2026).
    withOwnerChatCreation(ownerId, () =>
      db.prepare("INSERT OR IGNORE INTO chats(id,title,kind,created_by,room_kind) VALUES ('integration:role_code_orchestrator','Передача принятых изменений','direct',?,'handoff')").run(ownerId),
    );
    for (const m of ["role_builder", "role_code_orchestrator"]) db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES ('integration:role_code_orchestrator',?)").run(m);
    const dm = ensureDirectRoom("role_builder", "role_code_orchestrator");
    expect(dm).not.toBe("integration:role_code_orchestrator");
    expect(ensureDirectRoom("role_code_orchestrator", "role_builder")).toBe(dm);
  });

  it("снимок отдаёт личку у обеих ролей с одним ключом пары", () => {
    // Снимок только читает: комнаты заводятся заранее, как на старте сервера.
    ensurePersonalRoom("role_builder");
    ensurePersonalRoom("role_code_orchestrator");
    const dm = ensureDirectRoom("role_builder", "role_code_orchestrator");
    db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES (?,?,?,'chat',?)").run("rooms-msg-1", "role_builder", "посмотри план", dm);
    const snap = roomsSnapshot();
    const builder = snap.roles.find((r) => r.id === "role_builder")!;
    const orch = snap.roles.find((r) => r.id === "role_code_orchestrator")!;
    const a = builder.dms.find((d) => d.chat_id === dm)!;
    const b = orch.dms.find((d) => d.chat_id === dm)!;
    expect(a.pair).toBe(b.pair);
    // Сообщение без доставки в очереди — разговор не идёт, облачка нет.
    expect(a.live).toBe(false);
    expect(a.peer_id).toBe("role_code_orchestrator");
    expect(orch.personal_chat_id).toBeTruthy();
  });

  it("владелец читает личку ролей, но не пишет в неё; чужой не видит комнат", async () => {
    const dm = ensureDirectRoom("role_builder", "role_code_orchestrator");
    expect((await app.inject({ method: "GET", url: `/api/threads/${dm}/messages`, headers: ownerAuth })).statusCode).toBe(200);
    const write = await app.inject({ method: "POST", url: `/api/threads/${dm}/messages`, headers: ownerAuth, payload: { text: "привет" } });
    expect(write.statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/threads/rooms", headers: strangerAuth })).statusCode).toBe(403);
    const rooms = await app.inject({ method: "GET", url: "/api/threads/rooms", headers: ownerAuth });
    expect(rooms.statusCode).toBe(200);
    expect(rooms.json().common.chat_id).toBe("");
  });

  it("with-role открывает личную комнату, а не служебный чат", async () => {
    const res = await app.inject({ method: "POST", url: "/api/threads/with-role", headers: ownerAuth, payload: { role_id: "role_builder" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().chat.id).toBe(ensurePersonalRoom("role_builder"));
    expect(res.json().chat.room_kind).toBe("personal");
  });

  it("сессию закрывают и возвращают, постоянную комнату — нет", async () => {
    const personal = ensurePersonalRoom("role_builder")!;
    expect((await app.inject({ method: "POST", url: `/api/threads/${personal}/close`, headers: ownerAuth, payload: {} })).statusCode).toBe(409);
    const created = await app.inject({ method: "POST", url: "/api/threads", headers: ownerAuth, payload: { title: "Разговор", member_ids: ["role_builder", "role_code_orchestrator"] } });
    const id = created.json().chat.id;
    const closed = await app.inject({ method: "POST", url: `/api/threads/${id}/close`, headers: ownerAuth, payload: {} });
    expect(closed.json().chat.closed_at).toBeTruthy();
    const list = (await app.inject({ method: "GET", url: "/api/threads", headers: ownerAuth })).json().chats.map((c: any) => c.id);
    expect(list).not.toContain(id);
    const listed = (await app.inject({ method: "GET", url: "/api/threads?include_closed=1", headers: ownerAuth })).json().chats.find((c: any) => c.id === id);
    expect(listed).toHaveProperty("room_kind", null);
    expect(listed).toHaveProperty("project_name", null);
    const back = await app.inject({ method: "POST", url: `/api/threads/${id}/close`, headers: ownerAuth, payload: { closed: false } });
    expect(back.json().chat.closed_at).toBeNull();
  });

  it("внешний агент без комнаты не в панели, а в кандидатах; с комнатой — в панели", () => {
    db.prepare("INSERT OR IGNORE INTO roles (key, title, summary, enabled, position, runtime) VALUES ('ext_agent','Внешний','внешний',1,20,'claude-code')").run();
    db.prepare(`INSERT OR IGNORE INTO users (id, name, role, role_key, type, email, password_hash, is_system_bot)
      VALUES ('role_ext_agent','Внешний','agent','ext_agent','ai','ext@rooms-test','!test',1)`).run();
    let snap = roomsSnapshot();
    expect(snap.roles.some((r) => r.id === "role_ext_agent")).toBe(false);
    expect(snap.external_candidates.some((r) => r.id === "role_ext_agent")).toBe(true);
    expect(snap.roles.some((r) => r.id === "role_builder")).toBe(true);
    ensurePersonalRoom("role_ext_agent");
    snap = roomsSnapshot();
    expect(snap.roles.some((r) => r.id === "role_ext_agent")).toBe(true);
    expect(snap.external_candidates.some((r) => r.id === "role_ext_agent")).toBe(false);
  });

  it("чек-лист роли в чате: сохраняется, виден участнику, владелец не пишет, новая сессия сбрасывает", async () => {
    const room = ensurePersonalRoom("role_builder")!;
    const plan = saveChatWorkPlan(room, "role_builder", 0, validateWorkPlan([
      { id: "a", title: "Разобрать", state: "pending" }, { id: "b", title: "Сделать", state: "pending" },
      { id: "c", title: "Проверить", state: "pending" },
    ]));
    expect(plan.revision).toBe(1);
    expect(() => saveChatWorkPlan(room, "role_builder", 0, plan.items)).toThrow(/revision/);
    const list = await app.inject({ method: "GET", url: `/api/threads/${room}/work-plans`, headers: ownerAuth });
    expect(list.json().plans[0]).toMatchObject({ role_id: "role_builder", revision: 1 });
    const ownerPut = await app.inject({ method: "PUT", url: `/api/threads/${room}/work-plan`, headers: ownerAuth, payload: { base_revision: 1, items: plan.items } });
    expect(ownerPut.statusCode).toBe(403);
    // Пункт закрывает сервер: пометка done без сдачи не принимается (25.10.2026).
    expect(() => saveChatWorkPlan(room, "role_builder", 1, validateWorkPlan([
      { id: "a", title: "Разобрать", state: "done" }, { id: "b", title: "Сделать", state: "done" },
      { id: "c", title: "Проверить", state: "done" },
    ]))).toThrow(/сервер/);
    // Выполнен целиком — закрыт: в полоске нет, новый план ложится без сверки revision.
    const messageId = liveRun(room);
    for (const [itemId, text] of [["a", "Разобрал."], ["b", "Сделал."], ["c", "Проверил."]] as const)
      submitChatWorkItem({ chatId: room, roleId: "role_builder", itemId, result: text, outcome: "done", messageId });
    const done = readChatWorkPlan(room, "role_builder")!;
    expect((await app.inject({ method: "GET", url: `/api/threads/${room}/work-plans`, headers: ownerAuth })).json().plans).toHaveLength(0);
    // План из одного-двух пунктов роль ведёт, но владельцу он не виден.
    const fresh = saveChatWorkPlan(room, "role_builder", 0, validateWorkPlan([{ id: "d", title: "Новое", state: "in_progress" }]));
    expect(fresh.revision).toBe(done.revision + 1);
    expect((await app.inject({ method: "GET", url: `/api/threads/${room}/work-plans`, headers: ownerAuth })).json().plans).toHaveLength(0);
    expect(readChatWorkPlan(room, "role_builder")!.items).toHaveLength(1);
    const reset = await app.inject({ method: "POST", url: `/api/threads/${room}/new-session`, headers: ownerAuth, payload: { role_id: "role_builder" } });
    expect(reset.statusCode).toBeLessThan(300);
    expect(readChatWorkPlan(room, "role_builder")).toBeNull();
  });
  it("closed role DM is absent from both roles in rooms snapshot", () => {
    const id=ensureDirectRoom("role_builder","role_code_orchestrator");
    db.prepare("UPDATE chats SET closed_at=datetime('now') WHERE id=?").run(id);
    try {
      expect(roomsSnapshot().roles.flatMap(r=>r.dms).some(dm=>dm.chat_id===id)).toBe(false);
    } finally { db.prepare("UPDATE chats SET closed_at=NULL WHERE id=?").run(id); }
  });
  it("new role contact reopens the same closed DM with its history", () => {
    const id=ensureDirectRoom("role_builder","role_code_orchestrator");
    const before=(db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE chat_id=?").get(id) as any).n;
    db.prepare("UPDATE chats SET closed_at=datetime('now') WHERE id=?").run(id);
    expect(ensureDirectRoom("role_builder","role_code_orchestrator")).toBe(id);
    expect(db.prepare("SELECT closed_at FROM chats WHERE id=?").get(id)).toEqual({closed_at:null});
    expect((db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE chat_id=?").get(id) as any).n).toBe(before);
  });

});
