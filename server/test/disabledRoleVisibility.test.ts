// Выключенная роль: исчезает из рабочих списков и не предлагается к запуску,
// история остаётся. Владелец 15.11.2026.
//
// Диагностика (подтверждена): roomsSnapshot фильтровал users.archived, но не
// roles.enabled; activeRole тоже пропускал enabled; обнаружение внешних
// агентов включало обратно роль, выключенную владельцем руками.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { testRoleThread } from "./helpers/ordinaryThread.js";
import { roomsSnapshot } from "../src/lib/chatRooms.js";
import { syncExternalAgents } from "../src/lib/externalAgents.js";
import { registerChatsRoutes } from "../src/routes/chats.js";
import { registerRoleRoutes } from "../src/routes/roles.js";

vi.mock("../src/auth.js", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  authOrApiToken: async (req: any) => {
    req.userId = req.headers["x-test-user"];
  },
  ownerOrApiToken: async (req: any) => {
    req.userId = req.headers["x-test-user"];
  },
}));

const OWNER = "u1";
const app = Fastify();
let binDir = "";

function addRole(key: string, runtime: string, enabled: boolean, disabledSource: string | null = null) {
  db.prepare(
    "INSERT OR IGNORE INTO roles (key, title, summary, enabled, position, runtime) VALUES (?, ?, '', ?, 50, ?)",
  ).run(key, key, enabled ? 1 : 0, runtime);
  db.prepare("UPDATE roles SET enabled = ?, disabled_source = ?, runtime = ? WHERE key = ?").run(
    enabled ? 1 : 0,
    disabledSource,
    runtime,
    key,
  );
  db.prepare(
    "INSERT OR IGNORE INTO users (id, name, email, password_hash, role, type, role_key, is_system_bot) VALUES (?, ?, ?, '!test', 'agent', 'ai', ?, 1)",
  ).run(`role_${key}`, key, `${key}@disabled-test`, key);
}

function setRoleEnabled(key: string, enabled: boolean, disabledSource: string | null) {
  db.prepare("UPDATE roles SET enabled = ?, disabled_source = ? WHERE key = ?").run(
    enabled ? 1 : 0,
    disabledSource,
    key,
  );
}

beforeAll(async () => {
  migrate();
  runMigrations();
  db.prepare("INSERT OR IGNORE INTO users (id, name, email, password_hash, role, type) VALUES ('u1','Owner','owner@test','!test','owner','human')").run();
  db.prepare("UPDATE users SET role='owner' WHERE id='u1'").run();
  // Внутренние роли: включённая и выключенная.
  addRole("builder", "pi", true);
  addRole("architect", "pi", false, "owner");
  addRole("qa", "pi", true);
  // Внешние агенты: opencode — включён и без комнаты (кандидат), codex —
  // выключен владельцем.
  addRole("opencode", "opencode", true);
  addRole("codex", "codex", false, "owner");
  // Фальшивые бинарники: обнаружение видит агента «установленным».
  binDir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-agent-bin-"));
  for (const name of ["codex-acp", "opencode"]) {
    const full = path.join(binDir, name);
    fs.writeFileSync(full, "#!/bin/sh\necho '" + name + " 1.0.0'\n", { mode: 0o755 });
  }
  process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
  await registerChatsRoutes(app);
  registerRoleRoutes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  fs.rmSync(binDir, { recursive: true, force: true });
});

describe("выключенная роль не видна и не предлагается к запуску", () => {
  it("каталог комнат не содержит выключенную роль ни в ролях, ни в кандидатах", () => {
    const snapshot = roomsSnapshot();
    const roleIds = snapshot.roles.map((r: any) => r.id);
    expect(roleIds).toContain("role_builder");
    expect(roleIds).not.toContain("role_architect");
    const candidateIds = snapshot.external_candidates.map((r: any) => r.id);
    expect(roleIds).toContain("role_opencode");
    expect(candidateIds).toEqual([]);
    expect(candidateIds).not.toContain("role_codex");
  });

  it("чтение каталога не создаёт тред выключенной роли", () => {
    const before=(db.prepare("SELECT count(*) n FROM chats").get() as any).n;
    roomsSnapshot();
    expect((db.prepare("SELECT count(*) n FROM chats").get() as any).n).toBe(before);
    expect(db.prepare("SELECT 1 FROM chat_members WHERE member_id='role_architect'").get()).toBeFalsy();
  });

  it("обычный тред выключенной роли сохраняется в списке вместе с историей", async () => {
    const roomId = testRoleThread("role_qa", OWNER)!;
    expect(roomId).toBeTruthy();
    db.prepare(
      "INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id) VALUES ('qa-history','u1','былая переписка','chat',?)",
    ).run(roomId);
    withOwnerChatCreation(OWNER, () => {
      db.prepare("INSERT INTO chats (id,title,kind,created_by) VALUES ('grp-with-disabled','Команда','group','u1')").run();
      db.prepare("INSERT INTO chat_members (chat_id,member_id) VALUES ('grp-with-disabled','u1')").run();
      db.prepare("INSERT INTO chat_members (chat_id,member_id) VALUES ('grp-with-disabled','role_qa')").run();
    });
    setRoleEnabled("qa", false, "owner");

    const list = await app.inject({ method: "GET", url: "/api/threads", headers: { "x-test-user": OWNER } });
    expect(list.statusCode).toBe(200);
    const ids = (list.json().chats as any[]).map((c) => c.id);
    expect(ids).toContain(roomId);
    // Групповой чат не прячем из-за одного выключенного участника.
    expect(ids).toContain("grp-with-disabled");
    // История не удалена и чат открывается по id.
    expect(db.prepare("SELECT 1 FROM chat_messages WHERE id='qa-history'").get()).toBeTruthy();
    const one = await app.inject({ method: "GET", url: `/api/threads/${roomId}`, headers: { "x-test-user": OWNER } });
    expect(one.statusCode).toBe(200);
  });

  it("выключение роли не меняет тип и ID обычного треда", () => {
    const id=testRoleThread("role_qa",OWNER);
    expect(db.prepare("SELECT room_kind FROM chats WHERE id=?").get(id)).toEqual({room_kind:null});
    expect(roomsSnapshot().roles.some(r=>r.id==="role_qa")).toBe(false);
  });

  it("обнаружение внешних агентов не включает обратно роль, выключенную владельцем", async () => {
    await syncExternalAgents();
    const codex = db.prepare("SELECT enabled, disabled_source FROM roles WHERE key='codex'").get() as any;
    expect(codex.enabled).toBe(0);
    expect(codex.disabled_source).toBe("owner");
    // Автоматически выключенную (пропал бинарник) — возвращает, когда агент снова на месте.
    setRoleEnabled("opencode", false, "discovery");
    await syncExternalAgents();
    const opencode = db.prepare("SELECT enabled, disabled_source FROM roles WHERE key='opencode'").get() as any;
    expect(opencode.enabled).toBe(1);
    expect(opencode.disabled_source).toBeNull();
  });
});
