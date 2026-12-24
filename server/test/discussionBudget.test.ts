// Бюджет обсуждения по спеке v1.2 §8 (`RoleCall.max_exchanges`).
// Проверяем то, ради чего он введён: роли не переписываются по кругу
// бесконечно; лимит зависит от режима, принадлежит обсуждению, а не треду,
// и обрыв всегда виден владельцу причиной, а не тишиной.
import { describe, expect, it } from "vitest";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import {
  EXCHANGE_LIMITS, claimExchange, closeDiscussion, exchangeLimit, isDiscussionMode,
  lastDiscussionOf, openDiscussionOf,
} from "../src/lib/discussionBudget.js";

migrate();
runMigrations({ through: "234_shared_thread" });

db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES('u1','Owner','owner@test','!test','owner','human')").run();
for (const key of ["builder", "architect"]) {
  db.prepare(`INSERT OR IGNORE INTO users(id,name,email,password_hash,role,role_key,type,is_system_bot)
    VALUES(?,?,?,?,'agent',?,'ai',1)`).run(`role_${key}`, key, `${key}@test`, "!test", key);
}
runMigrations();

const CHAT = "chat-budget";

withOwnerChatCreation("u1", () => {
  db.prepare("INSERT OR IGNORE INTO chats(id,title,kind,created_by) VALUES(?,?,?,?)").run(CHAT, "Обсуждение", "group", "u1");
});
db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(?,?)").run(CHAT, "u1");

const claim = (mode: Parameters<typeof claimExchange>[1] = "direct") =>
  claimExchange(CHAT, mode, { anchorMessageId: "m1", startedBy: "u1" });

describe("Бюджет обсуждения: лимиты по режимам", () => {
  it("держит лимиты спеки 2/3/5/10 и не знает чужих режимов", () => {
    expect(EXCHANGE_LIMITS).toEqual({ question: 2, direct: 2, broadcast: 3, sequential: 5, automatic: 10 });
    expect(exchangeLimit("automatic")).toBe(10);
    expect(isDiscussionMode("sequential")).toBe(true);
    expect(isDiscussionMode("round-robin")).toBe(false);
  });
});

describe("Бюджет обсуждения: счётчик обменов", () => {
  it("исчерпав лимит, закрывает обсуждение и называет причину", () => {
    closeDiscussion(CHAT);
    const first = claim("broadcast");
    expect(first.allowed).toBe(true);
    expect(first.used).toBe(1);
    expect(claim("broadcast").used).toBe(2);
    const third = claim("broadcast");
    expect(third.allowed).toBe(true);
    expect(third.used).toBe(3);
    const blocked = claim("broadcast");
    expect(blocked.allowed).toBe(false);
    expect(blocked.stopped).toContain("3 обменов");
    // Исчерпанное не открывается само: повторный запрос тоже отказ.
    expect(claim("broadcast").allowed).toBe(false);
    expect(openDiscussionOf(CHAT)?.status).toBe("exhausted");
  });

  it("лимит принадлежит обсуждению: сообщение владельца закрывает его и счёт чист", () => {
    const exhausted = lastDiscussionOf(CHAT);
    expect(exhausted?.status).toBe("exhausted");
    closeDiscussion(CHAT);
    expect(openDiscussionOf(CHAT)).toBeNull();
    // Причина обрыва остаётся: владелец видит, почему роли замолчали.
    expect(lastDiscussionOf(CHAT)).toMatchObject({ status: "closed", stop_reason: exhausted?.stop_reason });
    const fresh = claim("sequential");
    expect(fresh.allowed).toBe(true);
    expect(fresh.used).toBe(1);
    expect(fresh.limit).toBe(5);
    expect(fresh.discussion_id).not.toBe(exhausted?.id);
  });

  it("обращение роли к роли — самый короткий формат: 2 обмена", () => {
    closeDiscussion(CHAT);
    expect(claim("question").limit).toBe(2);
  });
});
