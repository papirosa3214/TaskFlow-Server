// Очередь чистки контекста роли (ревью 19.11.2026).
//
// Удалённое сообщение уходит из контекста роли. Если роль сейчас отвечает,
// правку в журнал не пишем — кладём задание в таблицу `chat_context_deletions`.
// Таблица, а не память процесса: рестарт сервера её не теряет, а строка
// снимается только после успешной записи в журнал.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { ensureRoleHome, prepareChatSessionDirectory } from "../src/runtime/roleHome.js";
import {
  acquireChatRoleLock,
  isChatContextEditInProgress,
  isChatRoleLocked,
  releaseChatRoleLock,
  _resetChatRoleLocksForTests,
} from "../src/runtime/chatSession.js";
import {
  flushPendingChatContextDeletions,
  openChatRoleSession,
  pendingChatContextDeletions,
  scheduleChatContextDeletion,
  startPendingChatContextDeletions,
  withChatContextEditLock,
} from "../src/runtime/chatContextDeletion.js";

const CHAT = "chat-ctx-del-queue";
const ROLE_ID = "u-secretary";
const SESSION = "sess-ctx-del-1";

beforeAll(() => {
  // Схема в тестах не мигрируется сама (это делает старт сервера), а таблица
  // очереди появляется миграцией 230. Папку ролей задаёт test/setup.ts.
  migrate();
  runMigrations();
});

function sessionTexts(session: any): string {
  return session.sessionManager
    .buildSessionContext()
    .messages.map((message: any) =>
      typeof message.content === "string"
        ? message.content
        : (message.content ?? [])
            .filter((block: any) => block?.type === "text")
            .map((block: any) => block.text)
            .join("\n"),
    )
    .join("\n");
}

/** Живой журнал сессии чата: тот же путь, что у настоящего хода роли. */
async function seedChatSession(): Promise<void> {
  const home = ensureRoleHome("secretary");
  const directory = await prepareChatSessionDirectory("secretary", CHAT, SESSION);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const manager = SessionManager.create(home.workspace, directory, { id: SESSION });
  manager.appendMessage({
    role: "user",
    content: "вопрос\nОтвечаешь на сообщение msg-1; сервер свяжет итоговый текст",
    timestamp: 1,
  });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "ответ на msg-1" }],
    timestamp: 2,
  });
  db.prepare(
    "INSERT OR REPLACE INTO chat_sessions(chat_id, role_id, pi_session_id) VALUES (?, ?, ?)",
  ).run(CHAT, ROLE_ID, SESSION);
}

beforeEach(async () => {
  _resetChatRoleLocksForTests();
  db.prepare("DELETE FROM chat_context_deletions WHERE chat_id = ?").run(CHAT);
  db.prepare("DELETE FROM chat_sessions WHERE chat_id = ?").run(CHAT);
  // Чат заводит владелец: у таблицы есть сторож (withOwnerChatCreation).
  withOwnerChatCreation("u1", () => {
    db.prepare("INSERT OR IGNORE INTO chats(id, title, kind, created_by) VALUES (?,?,?,?)").run(
      CHAT,
      "чистка контекста",
      "direct",
      "u1",
    );
  });
  await seedChatSession();
});

afterEach(() => {
  _resetChatRoleLocksForTests();
  db.prepare("DELETE FROM chat_context_deletions WHERE chat_id = ?").run(CHAT);
  db.prepare("DELETE FROM chat_sessions WHERE chat_id = ?").run(CHAT);
});

describe("отложенная чистка контекста роли", () => {
  it("занятая роль: «удалить всё» остаётся null, а не пустым списком", async () => {
    acquireChatRoleLock(CHAT, ROLE_ID);
    const result = await scheduleChatContextDeletion(CHAT, null);
    expect(result.queued).toBe(1);
    expect(result.edits).toBe(0);
    expect(pendingChatContextDeletions()).toBe(1);
    const row = db
      .prepare("SELECT payload FROM chat_context_deletions WHERE chat_id = ?")
      .get(CHAT) as { payload: string };
    expect(JSON.parse(row.payload).deletions).toBeNull();
    // Роль занята — в журнал ничего не пишем.
    const session = await openChatRoleSession(CHAT, ROLE_ID, SESSION);
    expect(sessionTexts(session)).toContain("ответ на msg-1");
    releaseChatRoleLock(CHAT, ROLE_ID);
  });

  it("занятая роль: правка ждёт конца хода, потом применяется и строка снимается", async () => {
    acquireChatRoleLock(CHAT, ROLE_ID);
    await scheduleChatContextDeletion(CHAT, [{ id: "msg-1", role: "owner" }]);
    expect(await flushPendingChatContextDeletions()).toBe(0);
    expect(pendingChatContextDeletions()).toBe(1);
    releaseChatRoleLock(CHAT, ROLE_ID);
    expect(await flushPendingChatContextDeletions()).toBeGreaterThan(0);
    expect(pendingChatContextDeletions()).toBe(0);
    const session = await openChatRoleSession(CHAT, ROLE_ID, SESSION);
    const text = sessionTexts(session);
    expect(text).not.toContain("вопрос");
    expect(text).not.toContain("ответ на msg-1");
  });

  it("очередь переживает рестарт: догон идёт по таблице, а не по памяти", async () => {
    acquireChatRoleLock(CHAT, ROLE_ID);
    await scheduleChatContextDeletion(CHAT, null);
    // Рестарт — это новый процесс: в памяти ничего нет, задача лежит в базе.
    expect(pendingChatContextDeletions()).toBe(1);
    releaseChatRoleLock(CHAT, ROLE_ID);
    // Догон идёт под замком: два одновременных догона (таймер и явный вызов)
    // больше не пишут в журнал параллельно, поэтому строку снимает тот, кто
    // успел первым, а второй её просто пропускает.
    startPendingChatContextDeletions();
    await vi.waitFor(() => expect(pendingChatContextDeletions()).toBe(0), { timeout: 10_000 });
    const session = await openChatRoleSession(CHAT, ROLE_ID, SESSION);
    expect(sessionTexts(session)).toBe("");
  });

  it("правка держит тот же замок, что и ход: во время записи пара занята", async () => {
    // Иначе ход поднимался между проверкой isChatRoleLocked и записью в журнал
    // и писал в тот же лист параллельно — правка уходила в ветку-сестру.
    let lockedInside: boolean | null = null;
    let editInside: boolean | null = null;
    const result = await withChatContextEditLock(CHAT, ROLE_ID, async () => {
      lockedInside = isChatRoleLocked(CHAT, ROLE_ID);
      editInside = isChatContextEditInProgress(CHAT, ROLE_ID);
      return 7;
    });
    expect(result).toEqual({ taken: true, value: 7 });
    expect(lockedInside).toBe(true);
    expect(editInside).toBe(true);
    expect(isChatRoleLocked(CHAT, ROLE_ID)).toBe(false);
    expect(isChatContextEditInProgress(CHAT, ROLE_ID)).toBe(false);
  });

  it("роль занята ходом: правка не берётся и журнал не трогает", async () => {
    acquireChatRoleLock(CHAT, ROLE_ID);
    let called = false;
    const result = await withChatContextEditLock(CHAT, ROLE_ID, async () => {
      called = true;
      return 1;
    });
    expect(result).toEqual({ taken: false });
    expect(called).toBe(false);
    expect(isChatContextEditInProgress(CHAT, ROLE_ID)).toBe(false);
    releaseChatRoleLock(CHAT, ROLE_ID);
  });

  it("свободная роль: правка применяется сразу, очередь пуста", async () => {
    const result = await scheduleChatContextDeletion(CHAT, [{ id: "msg-1", role: "owner" }]);
    expect(result.queued).toBe(0);
    expect(result.edits).toBeGreaterThan(0);
    expect(pendingChatContextDeletions()).toBe(0);
  });
});
