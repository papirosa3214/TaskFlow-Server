// Единый API чата — /api/threads (владелец 18.12.2026): обычный чат создаётся,
// читается и принимает сообщения по единственному адресу; прежний /api/chats
// больше не обслуживается.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { demoteSeededOwner } from "./helpers/seedOwner.js";

describe("Единый API чата /api/threads", () => {
  let app: FastifyInstance;
  let owner: { token: string; id: string };
  let other: { token: string; id: string };
  const register = async (name: string, email: string) => {
    const res = await app.inject({ method: "POST", url: "/api/auth/register", payload: { name, email, password: "password123" } });
    return { token: res.json().token, id: res.json().user.id };
  };
  const as = (token: string, method: any, url: string, payload?: any) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });

  beforeAll(async () => {
    app = await buildApp();
    demoteSeededOwner(db);
    owner = await register("Хозяин", "owner@threads-api.test");
    db.prepare("UPDATE users SET role = 'owner' WHERE id = ?").run(owner.id);
    other = await register("Собеседник", "other@threads-api.test");
  });
  afterAll(async () => { await app.close(); });

  it("создаёт обычный чат и принимает сообщение по /api/threads", async () => {
    const created = await as(owner.token, "POST", "/api/threads", { title: "Единый чат", member_ids: [other.id] });
    expect(created.statusCode).toBe(200);
    const chat = created.json().chat;
    expect(chat.id).toBeTruthy();
    expect(chat.title).toBe("Единый чат");
    expect(chat.kind).toBe("direct"); // derived compatibility field, never an input requirement

    const sent = await as(owner.token, "POST", `/api/threads/${chat.id}/messages`, { text: "Проверка единого API" });
    expect(sent.statusCode).toBeLessThan(300);

    const history = await as(owner.token, "GET", `/api/threads/${chat.id}/messages`);
    expect(history.statusCode).toBe(200);
    const messages = history.json().messages as Array<{ text: string }>;
    expect(messages.some((message) => message.text === "Проверка единого API")).toBe(true);

    const list = await as(owner.token, "GET", "/api/threads");
    expect(list.statusCode).toBe(200);
    expect((list.json().chats as Array<{ id: string }>).some((item) => item.id === chat.id)).toBe(true);
  });

  it("прежний адрес /api/chats больше не обслуживается", async () => {
    const legacy = await as(owner.token, "GET", "/api/chats");
    expect(legacy.statusCode).toBe(404);
  });
});
