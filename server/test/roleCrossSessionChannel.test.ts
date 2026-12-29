// Канал «роль → роль» для роли, работающей на задаче (владелец 02.11.2026:
// роль звала исследователя, которого не было в плане, и получила «Нет сессии
// отправителя для обращения»).
//
// Причина: набор инструментов роли на задаче собирается без чата, и
// `roleToolCatalog.ts` кладёт туда `chatId: ""`. Обращение искало сессию
// отправителя через `??` — пустая строка проходила вместо отсутствия, и роль
// выглядела «без сессии».
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import db from "../src/db.js";
import { buildApp } from "../src/index.js";
import { roomsSnapshot } from "../src/lib/chatRooms.js";
import { agentMessagingTools } from "../src/runtime/agentMessaging.js";
import { roleUserId } from "../src/roleRouting.js";

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
});

afterAll(async () => {
  await app?.close();
});

describe("явный тред вызова роли", () => {
  it("чтение каталога ролей не создаёт комнаты",()=>{
    const before=(db.prepare("SELECT count(*) n FROM chats").get() as {n:number}).n;
    roomsSnapshot();
    expect((db.prepare("SELECT count(*) n FROM chats").get() as {n:number}).n).toBe(before);
  });
  it("пустой исходный chatId не подбирает комнату по роли",async()=>{
    const tool=agentMessagingTools("qa",{chatId:""}).find(t=>t.name==="taskflow_thread_send")!;
    const before=(db.prepare("SELECT count(*) n FROM chats").get() as {n:number}).n;
    await expect(tool.execute("test",{to:"Researcher",text:"Synthetic"})).rejects.toThrow("Нет сессии отправителя");
    expect((db.prepare("SELECT count(*) n FROM chats").get() as {n:number}).n).toBe(before);
  });
});
