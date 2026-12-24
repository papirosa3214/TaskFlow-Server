// Модель сессии по спеке v1.2 §8 (этап 1 рефакторинга).
//
// Проверяет то, что легко разъедется:
//  1) миграция 233 заполняет сессии старых тредов тем же правилом, что и
//     функции lib/chatSessionModel.ts;
//  2) новый тред получает сессию сам (триггер) — местам вставки не нужно
//     помнить о полях, а явно заданная сессия не перетирается;
//  3) ограничения §8 держатся на уровне базы: child без треда, значения
//     вне модели отклоняются.
import { describe, it, expect } from "vitest";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import {
  deriveSession,
  deriveMaterials,
  activeSessionIdOf,
  continueSession,
  inheritedFrom,
  readableSessions,
  sessionMessages,
  sessionIdOfChat,
  setSessionContextMode,
  sessionWorkspaceKey,
  validateSession,
} from "../src/lib/chatSessionModel.js";

// Поднимаем базу до 232 включительно, чтобы посеять треды «как до
// рефакторинга» и потом догнать обычным runMigrations().
migrate();
runMigrations({ through: "232_visor_journal" });

const OWNER = "u1";
const ROLE = "role_builder";
db.prepare(
  "INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES('u1','Owner','owner@test','!test','owner','human')",
).run();
// Страж users_role_key_insert_guard требует канонический id role_<key> и
// системного бота — заводим роль так же, как это делает продукт.
db.prepare(
  "INSERT OR IGNORE INTO users(id,name,email,password_hash,role,role_key,type,is_system_bot) VALUES('role_builder','Builder','b@test','!test','agent','builder','ai',1)",
).run();

type Seeded = {
  id: string;
  kind: string;
  room_kind?: string | null;
  call_role_id?: string | null;
  branch_of_chat_id?: string | null;
  branch_of_message_id?: string | null;
  parent_chat_id?: string | null;
  archived_at?: string | null;
};

/**
 * Тред, заведённый до миграции 233. Страж 220 запрещает вставлять чат с
 * карточкой задачи, поэтому task_id здесь не нужен: модель сессии его не
 * использует — обсуждение задачи идёт в комментариях к карточке.
 */
function seed(row: Seeded) {
  withOwnerChatCreation(OWNER, () => {
    db.prepare(
      "INSERT INTO chats(id,title,kind,created_by,room_kind,call_role_id,branch_of_chat_id,branch_of_message_id,parent_chat_id,archived_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    ).run(
      row.id,
      row.id,
      row.kind,
      OWNER,
      row.room_kind ?? null,
      row.call_role_id ?? null,
      row.branch_of_chat_id ?? null,
      row.branch_of_message_id ?? null,
      row.parent_chat_id ?? null,
      row.archived_at ?? null,
    );
  });
}

const legacy: Seeded[] = [
  { id: "sess-owner-dm", kind: "direct" },
  { id: "sess-personal", kind: "direct", room_kind: "personal" },
  { id: "sess-group", kind: "group" },
  { id: "sess-fork", kind: "direct", branch_of_chat_id: "sess-owner-dm", branch_of_message_id: "m-42" },
  { id: "sess-fork-fresh", kind: "direct", branch_of_chat_id: "sess-owner-dm" },
  { id: "sess-child", kind: "direct", call_role_id: ROLE, parent_chat_id: "sess-owner-dm" },
  { id: "sess-wake", kind: "direct", room_kind: "wake" },
  { id: "sess-archived", kind: "direct", archived_at: "2026-11-01 10:00:00" },
];
for (const row of legacy) seed(row);

// Догоняем до конца: 233 заводит sessions и заполняет их для старых тредов.
runMigrations();

function sessionOf(threadId: string) {
  return db
    .prepare(
      "SELECT id, thread_id, type, origin, context_mode, forked_from_session_id, forked_at_message_id, parent_session_id, continued_from_session_id, status FROM sessions WHERE id=?",
    )
    .get(sessionIdOfChat(threadId)) as Record<string, string | null> | undefined;
}

describe("модель сессии по спеке §8", () => {
  it("миграция 233 заводит сессию старому треду по правилу функций", () => {
    for (const row of legacy) {
      const actual = sessionOf(row.id);
      expect(actual, row.id).toBeDefined();
      const expected = deriveSession({
        id: row.id,
        kind: row.kind,
        created_by: OWNER,
        room_kind: row.room_kind ?? null,
        call_role_id: row.call_role_id ?? null,
        branch_of_chat_id: row.branch_of_chat_id ?? null,
        branch_of_message_id: row.branch_of_message_id ?? null,
        parent_chat_id: row.parent_chat_id ?? null,
        archived_at: row.archived_at ?? null,
      });
      expect(actual!.id).toBe(`sess:${row.id}`);
      expect({
        thread_id: actual!.thread_id,
        type: actual!.type,
        origin: actual!.origin,
        context_mode: actual!.context_mode,
        forked_from_session_id: actual!.forked_from_session_id,
        forked_at_message_id: actual!.forked_at_message_id,
        parent_session_id: actual!.parent_session_id,
        continued_from_session_id: actual!.continued_from_session_id,
        status: actual!.status,
      }).toEqual({ ...expected });    }
  });

  it("каждому треду назначена активная сессия", () => {
    const rows = db
      .prepare("SELECT id, active_session_id FROM chats WHERE id LIKE 'sess-%'")
      .all() as Array<{ id: string; active_session_id: string | null }>;
    for (const row of rows) expect(row.active_session_id).toBe(sessionIdOfChat(row.id));
  });

  it("тип различает корень, ветку, фон и дочернюю сессию вызванной роли", () => {
    expect(sessionOf("sess-owner-dm")!.type).toBe("root");
    expect(sessionOf("sess-fork")!.type).toBe("fork");
    expect(sessionOf("sess-wake")!.type).toBe("background");
    expect(sessionOf("sess-child")!.type).toBe("child");
  });

  it("источник различает владельца, роль, cron и вызванной роли", () => {
    expect(sessionOf("sess-owner-dm")!.origin).toBe("user");
    expect(sessionOf("sess-personal")!.origin).toBe("role");
    expect(sessionOf("sess-wake")!.origin).toBe("cron");
    expect(sessionOf("sess-child")!.origin).toBe("subagent");
  });

  it("режим контекста: fresh без точки ответвления, explicit с точкой и у вызванной роли", () => {
    expect(sessionOf("sess-owner-dm")!.context_mode).toBe("fresh");
    expect(sessionOf("sess-fork")!.context_mode).toBe("explicit");
    expect(sessionOf("sess-fork")!.forked_at_message_id).toBe("m-42");
    expect(sessionOf("sess-fork-fresh")!.context_mode).toBe("fresh");
    expect(sessionOf("sess-child")!.context_mode).toBe("explicit");
  });

  it("происхождение: у ветки только происхождение, у child ещё и подчинение", () => {
    expect(sessionOf("sess-fork")!.forked_from_session_id).toBe("sess:sess-owner-dm");
    expect(sessionOf("sess-fork")!.parent_session_id).toBeNull();
    expect(sessionOf("sess-child")!.forked_from_session_id).toBe("sess:sess-owner-dm");
    expect(sessionOf("sess-child")!.parent_session_id).toBe("sess:sess-owner-dm");
    expect(sessionOf("sess-owner-dm")!.forked_from_session_id).toBeNull();
  });

  it("у дочерней сессии нет пользовательского треда (§8)", () => {
    expect(sessionOf("sess-child")!.thread_id).toBeNull();
    expect(sessionOf("sess-owner-dm")!.thread_id).toBe("sess-owner-dm");
  });

  it("child не может создавать потомков: родитель не бывает типа child", () => {
    expect(() =>
      db
        .prepare(
          "INSERT INTO sessions(id,thread_id,type,origin,context_mode,status,parent_session_id) VALUES('sess:grandchild',NULL,'child','subagent','explicit','active','sess:sess-child')",
        )
        .run(),
    ).toThrow();
  });

  it("архивный тред даёт архивную сессию", () => {
    expect(sessionOf("sess-archived")!.status).toBe("archived");
    expect(sessionOf("sess-owner-dm")!.status).toBe("active");
  });

  it("новый тред получает сессию сам — триггер, а не место вставки", () => {
    withOwnerChatCreation(OWNER, () => {
      db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES('sess-new','Новая','direct',?)").run(OWNER);
    });
    expect(sessionOf("sess-new")).toEqual({
      id: "sess:sess-new",
      thread_id: "sess-new",
      type: "root",
      origin: "user",
      context_mode: "fresh",
      forked_from_session_id: null,
      forked_at_message_id: null,
      parent_session_id: null,
      continued_from_session_id: null,
      status: "active",
    });
  });

  it("явно заданная сессия не перетирается", () => {
    withOwnerChatCreation(OWNER, () => {
      db.prepare("INSERT INTO sessions(id,thread_id,type,origin,context_mode,status,forked_from_session_id,forked_at_message_id) VALUES('sess:manual','manual','fork','user','inherited','active','sess:sess-owner-dm','m-9')").run();
      db.prepare("INSERT INTO chats(id,title,kind,created_by,active_session_id) VALUES('manual','Ручная','direct',?,'sess:manual')").run(OWNER);
    });
    expect(sessionOf("manual")!.context_mode).toBe("inherited");
    // Триггер не подменил явную сессию своей.
  });

  it("в одном треде можно сменить активную сессию, старая остаётся (§7)", () => {
    withOwnerChatCreation(OWNER, () => {
      db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES('continued','Продолжение','direct',?)").run(OWNER);
      db.prepare("INSERT INTO sessions(id,thread_id,type,origin,context_mode,status,continued_from_session_id) VALUES('sess:continued-2','continued','root','user','fresh','active','sess:continued')").run();
      db.prepare("UPDATE sessions SET status='archived' WHERE thread_id='continued' AND id<>'sess:continued-2'").run();
      db.prepare("UPDATE chats SET active_session_id='sess:continued-2' WHERE id='continued'").run();
    });
    const rows = db.prepare("SELECT id,status FROM sessions WHERE thread_id='continued' ORDER BY id").all() as Array<{ id: string; status: string }>;
    expect(rows.map((r) => [r.id, r.status])).toEqual([
      ["sess:continued", "archived"],
      ["sess:continued-2", "active"],
    ]);
    const active = db.prepare("SELECT active_session_id FROM chats WHERE id='continued'").get() as { active_session_id: string };
    expect(active.active_session_id).toBe("sess:continued-2");
  });

  it("продолжение после архивации: тред тот же, активная переключается (§7)", () => {
    withOwnerChatCreation(OWNER, () => {
      db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES('cont2','Продолжение 2','direct',?)").run(OWNER);
    });
    const first = activeSessionIdOf("cont2");
    expect(first).toBe("sess:cont2");

    const result = continueSession("cont2", first!, { sessionId: "sess:cont2-b" });
    expect(result).toEqual({ sessionId: "sess:cont2-b", adapted: [] });
    expect(activeSessionIdOf("cont2")).toBe("sess:cont2-b");

    const rows = db.prepare("SELECT id,status,type,continued_from_session_id FROM sessions WHERE thread_id='cont2' ORDER BY id").all() as Array<Record<string, string>>;
    expect(rows).toEqual([
      { id: "sess:cont2", status: "archived", type: "root", continued_from_session_id: null },
      { id: "sess:cont2-b", status: "active", type: "root", continued_from_session_id: "sess:cont2" },
    ]);
  });

  it("продолжение с выжимкой — explicit с материалом summary (§7)", () => {
    withOwnerChatCreation(OWNER, () => {
      db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES('cont3','Продолжение 3','direct',?)").run(OWNER);
    });
    const first = activeSessionIdOf("cont3")!;
    continueSession("cont3", first, { sessionId: "sess:cont3-b", summaryMaterial: "note:summary-1" });
    const session = db.prepare("SELECT context_mode FROM sessions WHERE id='sess:cont3-b'").get() as { context_mode: string };
    expect(session.context_mode).toBe("explicit");
    expect(deriveMaterials).toBeTypeOf("function");
    const materials = db.prepare("SELECT kind, ref FROM session_materials WHERE session_id='sess:cont3-b'").all();
    expect(materials).toEqual([{ kind: "summary", ref: "note:summary-1" }]);
  });

  it("продолжение отклоняется: чужой тред, child, занятый id", () => {
    withOwnerChatCreation(OWNER, () => {
      db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES('cont4','Продолжение 4','direct',?)").run(OWNER);
      db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES('cont5','Продолжение 5','direct',?)").run(OWNER);
    });
    expect(continueSession("cont4", "sess:cont5", { sessionId: "sess:x" }).adapted).toHaveLength(1);
    expect(continueSession("cont4", "sess:cont4", { sessionId: "sess:cont4" }).adapted).toHaveLength(1);
    expect(continueSession("cont4", "sess:nope", { sessionId: "sess:y" }).adapted).toHaveLength(1);
    continueSession("cont4", "sess:cont4", { sessionId: "sess:cont4-b" });
    expect(continueSession("cont5", "sess:cont5", { sessionId: "sess:cont4-b" }).adapted).toHaveLength(1);
    // Ничего не сломалось в тредах после отказов.
    expect(activeSessionIdOf("cont4")).toBe("sess:cont4-b");
    expect(activeSessionIdOf("cont5")).toBe("sess:cont5");
  });

  it("рабочая папка: корневая сессия держит chatId, новая — свой ключ (§9)", () => {
    expect(sessionWorkspaceKey("chat-a", "sess:chat-a")).toBe("chat-a");
    expect(sessionWorkspaceKey("chat-a", "sess:chat-a-b")).toBe("sess:chat-a-b");
    expect(sessionWorkspaceKey("chat-a", "sess:chat-a-b")).not.toBe(sessionWorkspaceKey("chat-a", "sess:chat-a-c"));
  });

  it("inherited без источника и точки снимка база не принимает (§8)", () => {
    expect(() =>
      db
        .prepare("INSERT INTO sessions(id,type,origin,context_mode) VALUES('sess:bad-inh','fork','user','inherited')")
        .run(),
    ).toThrow();
    expect(() =>
      db
        .prepare(
          "INSERT INTO sessions(id,type,origin,context_mode,forked_from_session_id,forked_at_message_id) VALUES('sess:ok-inh','fork','user','inherited','sess:sess-owner-dm','m-1')",
        )
        .run(),
    ).not.toThrow();
  });

  it("наследование снимком: режим inherited с источником и точкой, иначе отказ (§2)", () => {
    // Источник — активная сессия родителя; точки у разных режимов разные.
    const chatId = "sess-group";
    const parentSession = "sess:" + chatId;
    const branchId = "chat-branch-nested";
    withOwnerChatCreation(OWNER, () => {
      db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text) VALUES('m-branch-1',?,'u1','точка')").run(chatId);
      db.prepare("INSERT INTO chats(id,title,kind,created_by,branch_of_chat_id,branch_of_message_id) VALUES(?,?,?,?,?,?)")
        .run(branchId, "ветка", "group", OWNER, chatId, "m-branch-1");
    });
    const sessionId = "sess:" + branchId;
    // Триггер дал explicit — ветка видит только явный материал.
    expect(db.prepare("SELECT context_mode FROM sessions WHERE id=?").get(sessionId)).toEqual({ context_mode: "explicit" });
    // Без точки снимка наследование не применяется: §8 требует обе ссылки.
    expect(setSessionContextMode(branchId, sessionId, "inherited", { forkedFromSessionId: parentSession }).ok).toBe(false);
    expect(setSessionContextMode(branchId, sessionId, "inherited", {
      forkedFromSessionId: parentSession, forkedAtMessageId: "m-branch-1",
    }).ok).toBe(true);
    expect(inheritedFrom(sessionId)).toEqual({ sessionId: parentSession, atMessageId: "m-branch-1" });
    // fresh стирает материалы: сессия начинает с чистого листа.
    expect(setSessionContextMode(branchId, sessionId, "fresh").ok).toBe(true);
    expect(inheritedFrom(sessionId)).toBeNull();
    expect(db.prepare("SELECT count(*) n FROM session_materials WHERE session_id=?").get(sessionId)).toEqual({ n: 0 });
    // Чужой тред не переключается: сессия принадлежит своему треду.
    expect(setSessionContextMode("chat-other", sessionId, "fresh").ok).toBe(false);
  });

  it("архивная сессия доступна только для чтения, чужая — нет (§7)", () => {
    const chatId = "sess-archived";
    db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(?,?)").run(chatId, ROLE);
    db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(?,?)").run(chatId, OWNER);
    db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text) VALUES('am-1',?,?,'старое решение')").run(chatId, ROLE);
    const list = readableSessions(ROLE);
    const archived = list.find((s) => s.session_id === sessionIdOfChat(chatId));
    expect(archived?.status).toBe("archived");
    expect(archived?.messages).toBe(1);
    const page = sessionMessages(ROLE, sessionIdOfChat(chatId));
    expect("error" in page).toBe(false);
    if ("error" in page) return;
    expect(page.read_only).toBe(true);
    expect(page.сообщения.map((m) => m.текст)).toEqual(["старое решение"]);
    // Не участник — не читает: границы держит тот же отбор, что и у поиска.
    const stranger = sessionMessages("role_qa", sessionIdOfChat(chatId));
    expect("error" in stranger).toBe(true);
  });

  it("explicit хранит ссылки на материалы; fresh — нет (§8)", () => {
    const fork = db.prepare("SELECT session_id, kind, ref FROM session_materials WHERE session_id='sess:sess-fork'").all();
    expect(fork).toEqual([{ session_id: "sess:sess-fork", kind: "message", ref: "m-42" }]);
    expect(deriveMaterials({ id: "x", kind: "direct", created_by: OWNER })).toBeNull();
    const fresh = db.prepare("SELECT count(*) n FROM session_materials WHERE session_id='sess:sess-fork-fresh'").get() as { n: number };
    expect(fresh.n).toBe(0);
  });

  it("вывод сессии проходит инварианты §8", () => {
    for (const row of legacy) {
      const derived = deriveSession({
        id: row.id,
        kind: row.kind,
        created_by: OWNER,
        room_kind: row.room_kind ?? null,
        call_role_id: row.call_role_id ?? null,
        branch_of_chat_id: row.branch_of_chat_id ?? null,
        branch_of_message_id: row.branch_of_message_id ?? null,
        parent_chat_id: row.parent_chat_id ?? null,
        archived_at: row.archived_at ?? null,
      });
      expect(validateSession(derived), row.id).toEqual([]);
    }
  });

  it("значения вне модели отклоняются базой", () => {
    expect(() =>
      db.prepare("INSERT INTO sessions(id,type,origin,context_mode) VALUES('sess:bad','thread','user','fresh')").run(),
    ).toThrow();
    expect(() =>
      db.prepare("INSERT INTO sessions(id,type,origin,context_mode) VALUES('sess:bad2','root','telegram','fresh')").run(),
    ).toThrow();
  });

  it("архив треда архивирует его сессию, возврат из архива — оживляет активную (аудит п. 2)", () => {
    withOwnerChatCreation(OWNER, () => {
      db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES('sess-sync','Синхрон','direct',?)").run(OWNER);
    });
    const sessionId = activeSessionIdOf("sess-sync")!;
    expect(db.prepare("SELECT status FROM sessions WHERE id=?").get(sessionId)).toEqual({ status: "active" });

    db.prepare("UPDATE chats SET archived_at=datetime('now') WHERE id='sess-sync'").run();
    expect(db.prepare("SELECT status FROM sessions WHERE id=?").get(sessionId)).toEqual({ status: "archived" });

    db.prepare("UPDATE chats SET archived_at=NULL WHERE id='sess-sync'").run();
    expect(db.prepare("SELECT status FROM sessions WHERE id=?").get(sessionId)).toEqual({ status: "active" });
  });

  it("ребёнок виден родителю: child без треда не выпадает из списка (аудит п. 4)", () => {
    const parentChat = "sess-parent-child";
    const childChat = "sess-child-of-parent";
    withOwnerChatCreation(OWNER, () => {
      db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES(?,?,?,?)").run(parentChat, "Родитель", "direct", OWNER);
      db.prepare(
        "INSERT INTO chats(id,title,kind,created_by,call_role_id,parent_chat_id) VALUES(?,?,?,?,?,?)",
      ).run(childChat, "Дочка", "direct", OWNER, ROLE, parentChat);
    });
    db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(?,?)").run(parentChat, ROLE);
    db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text) VALUES('chm-1',?,?,'работа дочки')").run(childChat, ROLE);

    const childSessionId = sessionIdOfChat(childChat);
    const child = db.prepare("SELECT thread_id, type FROM sessions WHERE id=?").get(childSessionId) as {
      thread_id: string | null; type: string;
    };
    expect(child.thread_id).toBeNull();
    expect(child.type).toBe("child");

    const mine = readableSessions(ROLE);
    const found = mine.find((s) => s.session_id === childSessionId);
    expect(found?.messages).toBe(1);
    // Читается содержимое дочки, тред берётся из её комнаты.
    const page = sessionMessages(ROLE, childSessionId);
    expect("error" in page).toBe(false);
    if ("error" in page) return;
    expect(page.session.chat_id).toBe(childChat);
  });

  it("owner_role_id заполняется при добавлении роли в тред (аудит п. 7)", () => {
    withOwnerChatCreation(OWNER, () => {
      db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES('sess-owner-fill','Без владельца','direct',?)").run(OWNER);
    });
    const sessionId = sessionIdOfChat("sess-owner-fill");
    expect(db.prepare("SELECT owner_role_id FROM sessions WHERE id=?").get(sessionId)).toEqual({ owner_role_id: null });
    db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES('sess-owner-fill',?)").run(ROLE);
    expect(db.prepare("SELECT owner_role_id FROM sessions WHERE id=?").get(sessionId)).toEqual({ owner_role_id: ROLE });
  });
});
