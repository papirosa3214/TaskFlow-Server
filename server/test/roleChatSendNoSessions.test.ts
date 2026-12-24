import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
vi.mock("../src/runtime/PiRuntimeAdapter.js", async original => ({
  ...await original<any>(),
  startChatRun: async () => ({ sessionId: "s", text: "ok" }),
}));
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { taskflowTools } from "../src/runtime/inProcessRun.js";
import { ensurePersonalRoom } from "../src/lib/chatRooms.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";

let app: FastifyInstance;
beforeAll(async () => { app = await buildApp(); seedRoleAccounts(db);
  const owner = "u1";
  for (const role of ["role_architect", "role_researcher"]) ensurePersonalRoom(role, owner);
});
afterAll(async () => { await app.close(); });

// Владелец 20.11.2026: роль → роль идёт в личку адресата, новых сессий не заводит.
// Отмена решения владельца: обращение роли к роли через новую сессию (15.11.2026) — по слову владельца 20.11.2026.
it("thread_send коллеге пишет в его личку и не заводит новых чатов", async () => {
  const send = taskflowTools("architect", "test").find(t => t.name === "taskflow_thread_send")!;
  const call = async (text: string) => JSON.parse(((await send.execute("t", { to: "Researcher", text })) as any).content[0].text);
  const first = await call("Первый вопрос");
  const chats = (db.prepare("SELECT count(*) n FROM chats").get() as { n: number }).n;
  const second = await call("Второй вопрос");
  expect(second.chat_id).toBe(first.chat_id);
  expect((db.prepare("SELECT count(*) n FROM chats").get() as { n: number }).n).toBe(chats);
  expect(db.prepare("SELECT call_role_id FROM chats WHERE id=?").get(first.chat_id)).toMatchObject({ call_role_id: null });
});
