// «Файлы» в чате без выбранной рабочей папки (владелец 05.12.2026).
// Было: 409 «Рабочая папка чата ещё не создана», даже в главной комнате.
// Стало: показываем папку сессии роли `workspace/sessions/<chat>/files`.
import { afterAll, beforeAll, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";

const rolesDir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-roles-"));
process.env.TASKFLOW_ROLES_DIR = rolesDir;

let app: FastifyInstance;
let token: string;

beforeAll(async () => {
  const { buildApp } = await import("../src/index.js");
  app = await buildApp();
  token = app.jwt.sign({ id: "u1" });
});

afterAll(async () => {
  await app.close();
  fs.rmSync(rolesDir, { recursive: true, force: true });
});

it("чат без рабочей папки отдаёт файлы своей сессии, а не 409", async () => {
  const chatId = `files-chat-${Date.now()}`;
  const { withOwnerChatCreation } = await import("../src/db.js");
  const db = (await import("../src/db.js")).default;
  withOwnerChatCreation("u1", () => {
    db.prepare("INSERT INTO chats(id,title,kind,created_by,room_kind) VALUES(?,?,'direct','u1','personal')").run(chatId, "Проверка файлов");
    db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,'u-secretary')").run(chatId);
  });
  const res = await app.inject({ method: "GET", url: `/api/threads/${chatId}/files`, headers: { authorization: `Bearer ${token}` } });
  console.log("BODY", res.statusCode, res.body);
  expect(res.statusCode).toBe(200);
  const body = res.json() as { root: string; path: string };
  expect(body.root.endsWith(path.join(chatId, "files"))).toBe(true);
  expect(fs.existsSync(body.root)).toBe(true);
});

it("обычный тред без legacy room_kind открывает собственную папку сессии", async () => {
  const chatId = "ordinary-clean-files";
  const { withOwnerChatCreation } = await import("../src/db.js");
  const db = (await import("../src/db.js")).default;
  withOwnerChatCreation("u1", () => {
    db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES(?,?,'direct','u1')").run(chatId, "Обычный тред");
    for(const id of ["u1","u-secretary"]) db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(chatId,id);
  });
  const result=await app.inject({method:"GET",url:"/api/threads/"+chatId+"/files",headers:{authorization:"Bearer "+token}});
  expect(result.statusCode).toBe(200);
  expect(result.json().root.endsWith(path.join(chatId,"files"))).toBe(true);
});
