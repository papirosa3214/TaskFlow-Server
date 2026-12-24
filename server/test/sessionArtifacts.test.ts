// Артефакты сессии (§7): у архивной сессии остаётся не только название —
// роль может перечислить файлы своей рабочей папки и прочитать их, в том
// числе после того, как тред закрыт и сессия ушла в архив.
//
// Что проверяем:
//  1) список файлов и материалы сессии отдаются для архивной сессии;
//  2) файл читается, длинный текст режется с offset;
//  3) выход за папку сессии запрещён (абсолютный путь, «..», соседняя папка);
//  4) чужая сессия и несуществующий файл — честная ошибка, а не пустой ответ.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import {
  listSessionArtifacts,
  readSessionArtifact,
  sessionWorkspaceDir,
} from "../src/lib/sessionArtifacts.js";
import { sessionIdOfChat } from "../src/lib/chatSessionModel.js";

migrate();
runMigrations();

const ROLE = "role_builder";
const ROLE_KEY = "builder";
db.prepare(
  "INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES('u1','Owner','owner@test','!test','owner','human')",
).run();
db.prepare(`INSERT OR IGNORE INTO users(id,name,email,password_hash,role,role_key,type,is_system_bot)
  VALUES(?,'Builder','b@test','!test','agent',?,'ai',1)`).run(ROLE, ROLE_KEY);

const CHAT = "chat-artifacts-archived";
withOwnerChatCreation("u1", () => {
  db.prepare("INSERT INTO chats(id,title,kind,created_by,closed_at,archived_at) VALUES(?,?,'direct','u1',datetime('now'),datetime('now'))")
    .run(CHAT, "Архивная переписка");
  db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(?,?)").run(CHAT, ROLE);
});

const SESSION = sessionIdOfChat(CHAT);

function writeArtifact(relative: string, content: string): string {
  const dir = sessionWorkspaceDir(ROLE_KEY, CHAT, SESSION);
  const full = path.join(dir, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

describe("артефакты архивной сессии", () => {
  it("перечисляет файлы рабочей папки архивной сессии", () => {
    writeArtifact("report.md", "# Отчёт\n");
    writeArtifact("notes/deep.md", "заметка");
    const listed = listSessionArtifacts(ROLE, ROLE_KEY, SESSION);
    expect("error" in listed).toBe(false);
    if ("error" in listed) return;
    expect(listed.session.status).toBeTruthy();
    expect(listed.files.map((f) => f.path).sort()).toEqual(["notes/deep.md", "report.md"]);
    expect(listed.files.find((f) => f.path === "report.md")!.bytes).toBeGreaterThan(0);
  });

  it("читает файл и режет длинный текст по offset", () => {
    writeArtifact("long.txt", "a".repeat(50));
    const first = readSessionArtifact(ROLE, ROLE_KEY, SESSION, "long.txt");
    expect("error" in first).toBe(false);
    if ("error" in first) return;
    expect(first.content).toBe("a".repeat(50));
    expect(first.truncated).toBe(false);

    const chunked = readSessionArtifact(ROLE, ROLE_KEY, SESSION, "long.txt", { offset: 40 });
    if ("error" in chunked) throw new Error(chunked.error);
    expect(chunked.content).toBe("a".repeat(10));
    expect(chunked.next_offset).toBeNull();
  });

  it("не выпускает за папку сессии", () => {
    expect(readSessionArtifact(ROLE, ROLE_KEY, SESSION, "../секрет.txt")).toHaveProperty("error");
    expect(readSessionArtifact(ROLE, ROLE_KEY, SESSION, "/etc/passwd")).toHaveProperty("error");
    // Соседняя папка с общим префиксом — тот же запрет, а не «повезло со строкой».
    const sibling = `${path.basename(sessionWorkspaceDir(ROLE_KEY, CHAT, SESSION))}X/file.txt`;
    expect(readSessionArtifact(ROLE, ROLE_KEY, SESSION, sibling)).toHaveProperty("error");
  });

  it("чужая сессия и несуществующий файл — ошибка, а не пусто", () => {
    expect(readSessionArtifact("role_architect", ROLE_KEY, SESSION, "report.md")).toHaveProperty("error");
    expect(readSessionArtifact(ROLE, ROLE_KEY, "sess:нет-такой", "report.md")).toHaveProperty("error");
    expect(readSessionArtifact(ROLE, ROLE_KEY, SESSION, "нет.md")).toHaveProperty("error");
  });
});
