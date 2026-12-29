import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
vi.mock("../src/runtime/PiRuntimeAdapter.js", async original => ({
  ...await original<any>(),
  startChatRun: async () => ({ sessionId: "s", text: "ok" }),
}));
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { taskflowTools } from "../src/runtime/inProcessRun.js";
import { testRoleThread } from "./helpers/ordinaryThread.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";

let app: FastifyInstance;
beforeAll(async () => { app = await buildApp(); seedRoleAccounts(db);
  const owner = "u1";
  for (const role of ["role_architect", "role_researcher"]) testRoleThread(role, owner);
});
afterAll(async () => { await app.close(); });

it("thread_send без исходного chat_id не создаёт постоянную комнату роли", async () => {
  const send=taskflowTools("architect","test").find(t=>t.name==="taskflow_thread_send")!;
  const before=(db.prepare("SELECT count(*) n FROM chats").get() as {n:number}).n;
  await expect(send.execute("t",{to:"Researcher",text:"Synthetic question"})).rejects.toThrow("Нет сессии отправителя");
  expect((db.prepare("SELECT count(*) n FROM chats").get() as {n:number}).n).toBe(before);
});
