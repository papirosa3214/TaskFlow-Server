import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { adoptPiSessionFile } from "../src/runtime/piSessionFile.js";
import { roleHome } from "../src/runtime/roleHome.js";

/** Схема владельца 04.12.2026: файл сессии внешнего Pi-участника лежит в
 *  workspace/threads/<thread-id>/sessions/<id>/messages.jsonl, а карта pi-acp указывает туда же. */
describe("файл сессии Pi по схеме папок роли", () => {
  it("переносит файл в папку сессии и переписывает карту", () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-file-"));
    const before = process.env.TASKFLOW_ROLES_DIR;
    process.env.TASKFLOW_ROLES_DIR = path.join(sandbox, "roles");
    try {
      const source = path.join(sandbox, "agent", "sessions", "--home--", "2026_abc.jsonl");
      fs.mkdirSync(path.dirname(source), { recursive: true });
      fs.writeFileSync(source, '{"type":"session","id":"abc","cwd":"/home"}\n{"type":"message"}\n');
      const map = path.join(sandbox, "pi-acp", "session-map.json");
      fs.mkdirSync(path.dirname(map), { recursive: true });
      fs.writeFileSync(map, JSON.stringify({ version: 1, sessions: { abc: { sessionId: "abc", cwd: "/home", sessionFile: source } } }));

      const target = adoptPiSessionFile("pi_acp", "chat-1", "abc", { mapPath: map, chatId: "chat-1" });
      const home = roleHome("pi_acp");
      expect(target).toBe(path.join(home.workspace,"threads","thread-chat-1","sessions","chat-1","messages.jsonl"));
      expect(fs.existsSync(target!)).toBe(true);
      expect(fs.existsSync(source)).toBe(false);
      const saved = JSON.parse(fs.readFileSync(map, "utf8"));
      expect(saved.sessions.abc.sessionFile).toBe(target);
      expect(saved.sessions.abc.cwd).toBe("/home");
      const context = JSON.parse(fs.readFileSync(path.join(home.workspace,"threads","thread-chat-1","sessions","chat-1","context","snapshot.json"), "utf8"));
      expect(context.chat_id).toBe("chat-1");
      expect(context.layout).toBe("workspace/threads/<thread-id>/sessions/<session-id>");
    } finally {
      if (before === undefined) delete process.env.TASKFLOW_ROLES_DIR;
      else process.env.TASKFLOW_ROLES_DIR = before;
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("повторный вызов не трогает уже перенесённый файл", () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-file-"));
    const before = process.env.TASKFLOW_ROLES_DIR;
    process.env.TASKFLOW_ROLES_DIR = path.join(sandbox, "roles");
    try {
      const map = path.join(sandbox, "session-map.json");
      const source = path.join(sandbox, "a.jsonl");
      fs.writeFileSync(source, '{"type":"session","id":"abc","cwd":"/home"}\n');
      fs.writeFileSync(map, JSON.stringify({ version: 1, sessions: { abc: { sessionId: "abc", cwd: "/home", sessionFile: source } } }));
      const first = adoptPiSessionFile("pi_acp", "chat-2", "abc", { mapPath: map, chatId: "chat-2" });
      fs.appendFileSync(first!, '{"type":"message"}\n');
      expect(adoptPiSessionFile("pi_acp", "chat-2", "abc", { mapPath: map, chatId: "chat-2" })).toBe(first);
      expect(fs.readFileSync(first!, "utf8")).toContain("message");
    } finally {
      if (before === undefined) delete process.env.TASKFLOW_ROLES_DIR;
      else process.env.TASKFLOW_ROLES_DIR = before;
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
