// Удаление чата насовсем (владелец 08.11.2026): в меню чата есть «В архив» и
// «Удалить». Архив не обязателен; удалённое не возвращается.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db, { withOwnerChatCreation } from "../src/db.js";
import { ensureDirectRoom, ensurePersonalRoom } from "../src/lib/chatRooms.js";
import { demoteSeededOwner, seedRoleAccounts } from "./helpers/seedOwner.js";

vi.mock("../src/lib/embeddingClient.js", () => ({
  getEmbeddings: vi.fn(async () => ({ embeddings: [], dim: 0, durationMs: 0 })),
}));
vi.mock("../src/ws.js", () => ({
  resetAllOffline: vi.fn(), addClient: vi.fn(), removeClient: vi.fn(), onUserGone: vi.fn(),
  broadcast: vi.fn(), broadcastTaskEvent: vi.fn(), broadcastToUsers: vi.fn(),
}));

describe("Удаление чата насовсем", () => {
  let app: FastifyInstance;
  let ownerAuth: { authorization: string };
  let otherAuth: { authorization: string };
  let otherId: string;
  let ownerId: string;

  async function reg(name: string, role?: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { name, email: `${name}-${Date.now()}-${Math.random()}@test`, password: "password123" },
    });
    const body = res.json();
    if (role) db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, body.user.id);
    return { id: body.user.id as string, auth: { authorization: `Bearer ${body.token}` } };
  }

  async function newChat(title: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/threads",
      headers: ownerAuth,
      payload: { title, member_ids: [otherId] },
    });
    expect(res.statusCode).toBe(200);
    return res.json().chat as { id: string };
  }

  const post = (url: string, headers: any, payload: any = {}) =>
    app.inject({ method: "POST", url, headers, payload });

  beforeAll(async () => {
    app = await buildApp();
    demoteSeededOwner(db);
    seedRoleAccounts(db);
    const owner = await reg("PurgeOwner", "owner");
    ownerAuth = owner.auth;
    ownerId = owner.id;
    const other = await reg("PurgeOther");
    otherAuth = other.auth;
    otherId = other.id;
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  it("удаляет сразу, без «В архив»: как в GPT — архив или насовсем", async () => {
    const chat = await newChat("Удаляю сразу");
    const res = await post(`/api/threads/${chat.id}/purge`, ownerAuth);
    expect(res.statusCode).toBe(200);
    expect(db.prepare("SELECT 1 FROM chats WHERE id = ?").get(chat.id)).toBeFalsy();
  });

  it("из архива возвращается: снимаются уборка и закрытие", async () => {
    const chat = await newChat("Вернуть из архива");
    const archived = await post(`/api/threads/${chat.id}/archive`, ownerAuth);
    expect(archived.statusCode).toBe(200);
    let row = db.prepare("SELECT archived_at, closed_at FROM chats WHERE id = ?").get(chat.id) as
      | { archived_at: string | null; closed_at: string | null }
      | undefined;
    expect(row?.archived_at).toBeTruthy();

    const back = await post(`/api/threads/${chat.id}/unarchive`, ownerAuth);
    expect(back.statusCode).toBe(200);
    row = db.prepare("SELECT archived_at, closed_at FROM chats WHERE id = ?").get(chat.id) as
      | { archived_at: string | null; closed_at: string | null }
      | undefined;
    expect(row?.archived_at).toBeFalsy();
    expect(row?.closed_at).toBeFalsy();
    // Вернувшийся чат снова принимает сообщения.
    const sent = await post(`/api/threads/${chat.id}/messages`, ownerAuth, { text: "снова на связи" });
    expect(sent.statusCode).toBe(200);
  });

  it("из архива удаляет комнату, переписку, очередь и вопросы", async () => {
    const chat = await newChat("Удаляемая");
    await post(`/api/threads/${chat.id}/messages`, ownerAuth, { text: "тут была переписка" });
    // Очередь доставки и открытый вопрос — обе строки должны уйти вместе с чатом.
    db.prepare(
      `INSERT INTO chat_message_queue(id, chat_id, role_id, delivery_id, message_id, session_generation, payload_json, status, updated_at)
       VALUES ('purge-q1', ?, 'role_builder', 'purge-q1', NULL, 1, '{}', 'pending', datetime('now'))`,
    ).run(chat.id);
    db.prepare(
      "INSERT INTO chat_questions(id, chat_id, role_id, payload_json, status, created_at) VALUES ('purge-question', ?, 'role_builder', '{}', 'open', datetime('now'))",
    ).run(chat.id);

    expect((await post(`/api/threads/${chat.id}/archive`, ownerAuth)).statusCode).toBe(200);
    const res = await post(`/api/threads/${chat.id}/purge`, ownerAuth);
    expect(res.statusCode).toBe(200);
    expect(res.json().deleted).toBe(true);
    expect(res.json().messages).toBeGreaterThan(0);

    expect(db.prepare("SELECT 1 FROM chats WHERE id = ?").get(chat.id)).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id = ?").get(chat.id)).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_members WHERE chat_id = ?").get(chat.id)).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_message_queue WHERE chat_id = ?").get(chat.id)).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_questions WHERE chat_id = ?").get(chat.id)).toEqual({ n: 0 });
    expect((await app.inject({ method: "GET", url: `/api/threads/${chat.id}`, headers: ownerAuth })).statusCode).toBe(404);
  });

  it("удаление не задевает соседний чат", async () => {
    const doomed = await newChat("Уходит");
    const alive = await newChat("Остаётся");
    await post(`/api/threads/${alive.id}/messages`, ownerAuth, { text: "не трогать" });
    await post(`/api/threads/${doomed.id}/archive`, ownerAuth);
    expect((await post(`/api/threads/${doomed.id}/purge`, ownerAuth)).statusCode).toBe(200);
    expect(db.prepare("SELECT 1 FROM chats WHERE id = ?").get(alive.id)).toBeTruthy();
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id = ?").get(alive.id) as { n: number }).n,
    ).toBe(1);
    await post(`/api/threads/${alive.id}/archive`, ownerAuth);
  });

  it("чужой участник удалить не может, автор — может", async () => {
    const chat = await newChat("Чужая переписка");
    await post(`/api/threads/${chat.id}/archive`, ownerAuth);
    const foreign = await post(`/api/threads/${chat.id}/purge`, otherAuth);
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().error).toBe("удалить чат может только его создатель");
    const own = await post(`/api/threads/${chat.id}/purge`, ownerAuth);
    expect(own.statusCode).toBe(200);
  });

  it("владелец удаляет главный чат роли, не удаляя саму роль и не восстанавливая архив", async () => {
    const personal = ensurePersonalRoom("role_builder")!;
    expect((await post(`/api/threads/${personal}/purge`, ownerAuth)).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/threads/${personal}`, headers: ownerAuth })).statusCode).toBe(404);
    const rooms = await app.inject({method:"GET", url:"/api/threads/rooms", headers:ownerAuth});
    expect(rooms.json().roles).toContainEqual(expect.objectContaining({id:"role_builder", personal_chat_id:null}));
    expect(db.prepare("SELECT 1 FROM chats WHERE id = ?").get(personal)).toBeUndefined();
  });

  it("архив главного чата не убирает роль из каталога", async () => {
    const personal = ensurePersonalRoom("role_qa")!;
    expect((await post(`/api/threads/${personal}/archive`, ownerAuth)).statusCode).toBe(200);
    const rooms = await app.inject({method:"GET", url:"/api/threads/rooms", headers:ownerAuth});
    expect(rooms.json().roles).toContainEqual(expect.objectContaining({id:"role_qa", personal_chat_id:null}));
    expect(db.prepare("SELECT archived_at FROM chats WHERE id=?").get(personal)).toEqual({archived_at:expect.any(String)});
  });

  it("удаляет пользовательскую группу, оставляя соседнюю", async () => {
    const group = await post("/api/threads", ownerAuth, {title:"Моя группа",kind:"group",member_ids:["role_builder","role_architect"]});
    expect(group.statusCode).toBe(200);
    const id = group.json().chat.id;
    const other = await newChat("Соседняя переписка");
    expect((await post(`/api/threads/${id}/purge`, ownerAuth)).statusCode).toBe(200);
    expect(db.prepare("SELECT 1 FROM chats WHERE id=?").get(id)).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM chats WHERE id=?").get(other.id)).toBeTruthy();
  });

  it("удаляет личку двух ролей даже без членства владельца; другая личка остаётся", async () => {
    const dm = ensureDirectRoom("role_builder", "role_qa");
    const other = ensureDirectRoom("role_builder", "role_designer");
    expect(db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id=?").get(dm, ownerId)).toBeUndefined();
    expect((await post(`/api/threads/${dm}/purge`, otherAuth)).statusCode).toBe(404);
    expect((await post(`/api/threads/${dm}/purge`, ownerAuth)).statusCode).toBe(200);
    expect(db.prepare("SELECT 1 FROM chats WHERE id=?").get(dm)).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM chats WHERE id=?").get(other)).toBeTruthy();
  });

  it("удаляет дочерний вызов роли, не затрагивая родителя и соседнюю ветку", async () => {
    const parent = await newChat("Родитель");
    const child = await newChat("Вызов роли");
    const sibling = await newChat("Соседняя ветка");
    db.prepare("UPDATE chats SET branch_of_chat_id=?, call_role_id='role_builder' WHERE id=?").run(parent.id, child.id);
    db.prepare("UPDATE chats SET branch_of_chat_id=? WHERE id=?").run(parent.id, sibling.id);
    expect((await post(`/api/threads/${child.id}/purge`, ownerAuth)).statusCode).toBe(200);
    expect(db.prepare("SELECT 1 FROM chats WHERE id=?").get(child.id)).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM chats WHERE id=?").get(parent.id)).toBeTruthy();
    expect(db.prepare("SELECT branch_of_chat_id FROM chats WHERE id=?").get(sibling.id)).toEqual({branch_of_chat_id:parent.id});
  });

  it("при удалении родителя сохраняет обе разновидности дочерних чатов и их историю", async () => {
    const parent = await newChat("Родитель для удаления");
    const child = await newChat("Дочерний с CASCADE");
    const fork = await newChat("Дочерний с SET NULL");
    await post(`/api/threads/${parent.id}/messages`, ownerAuth, {text:"источник ветки"});
    await post(`/api/threads/${child.id}/messages`, ownerAuth, {text:"дочерняя переписка"});
    const source = db.prepare("SELECT id FROM chat_messages WHERE chat_id=?").get(parent.id) as {id:string};
    db.prepare("UPDATE chats SET parent_chat_id=?, call_role_id='role_builder' WHERE id=?").run(parent.id,child.id);
    db.prepare("UPDATE chats SET branch_of_chat_id=?, branch_of_message_id=? WHERE id=?").run(parent.id,source.id,fork.id);
    expect((await post(`/api/threads/${parent.id}/purge`, ownerAuth)).statusCode).toBe(200);
    expect(db.prepare("SELECT 1 FROM chats WHERE id=?").get(parent.id)).toBeUndefined();
    expect(db.prepare("SELECT parent_chat_id FROM chats WHERE id=?").get(child.id)).toEqual({parent_chat_id:null});
    expect(db.prepare("SELECT branch_of_chat_id,branch_of_message_id FROM chats WHERE id=?").get(fork.id)).toEqual({branch_of_chat_id:null,branch_of_message_id:null});
    expect(db.prepare("SELECT text FROM chat_messages WHERE chat_id=?").get(child.id)).toEqual({text:"дочерняя переписка"});
  });

  it("владелец может явно удалить архивную системную группу; она не возвращается", async () => {
    withOwnerChatCreation(ownerId, () => {
      db.prepare("INSERT OR IGNORE INTO chats(id,kind,created_by,room_kind,archived_at,closed_at) VALUES('chat-shared','group',?,'common',datetime('now'),datetime('now'))").run(ownerId);
    });
    expect((await post("/api/threads/chat-shared/purge", ownerAuth)).statusCode).toBe(200);
    expect(db.prepare("SELECT 1 FROM chats WHERE id='chat-shared'").get()).toBeUndefined();
  });
});
