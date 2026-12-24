// Единый реестр исполнения (спека v1.2 §8, этап 5).
// Проверяем не наличие таблицы, а сценарии: один активный запуск на триггер,
// закрытие по факту завершения, восстановление после «перезапуска» и связь
// запуска с обсуждением.
import { describe, expect, it } from "vitest";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import {
  activeRun, activeRuns, finishRun, getRun, recoverInterruptedRuns,
  runsOfDiscussion, startRun, waitRun,
} from "../src/lib/runRegistry.js";
import { recordTurnUsage } from "../src/lib/modelUsage.js";

migrate();
runMigrations();

db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES('u1','Owner','owner@test','!test','owner','human')").run();
for (const key of ["builder", "architect"]) {
  db.prepare(`INSERT OR IGNORE INTO users(id,name,email,password_hash,role,role_key,type,is_system_bot)
    VALUES(?,?,?,?,'agent',?,'ai',1)`).run(`role_${key}`, key, `${key}@test`, "!test", key);
}

const CHAT = "chat-runs";
let messageId = "";

withOwnerChatCreation("u1", () => {
  db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES(?,'Реестр','direct','u1')").run(CHAT);
  messageId = "msg-runs-1";
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text) VALUES(?,?,'u1','сделай')").run(messageId, CHAT);
});

describe("реестр исполнения", () => {
  it("второй запуск на тот же триггер не заводится", () => {
    const first = startRun({ kind: "chat", chatId: CHAT, roleId: "role_builder", triggerMessageId: messageId });
    expect(first.duplicate).toBe(false);
    const second = startRun({ kind: "chat", chatId: CHAT, roleId: "role_builder", triggerMessageId: messageId });
    expect(second.duplicate).toBe(true);
    expect(second.run.id).toBe(first.run.id);
    expect(activeRun(CHAT, messageId, "role_builder")!.status).toBe("running");
  });

  it("после завершения тот же триггер запускается снова", () => {
    const run = activeRun(CHAT, messageId, "role_builder")!;
    finishRun(run.id, { status: "completed", replyMessageId: null });
    expect(getRun(run.id)!.status).toBe("completed");
    // Повторная финализация не переписывает исход (завершённый ход не «падает»).
    finishRun(run.id, { status: "failed", stopReason: "поздно" });
    expect(getRun(run.id)!.status).toBe("completed");
    const next = startRun({ kind: "chat", chatId: CHAT, roleId: "role_builder", triggerMessageId: messageId });
    expect(next.duplicate).toBe(false);
    expect(next.run.id).not.toBe(run.id);
  });

  it("ожидание ответа не считается завершением", () => {
    const run = activeRun(CHAT, messageId, "role_builder")!;
    waitRun(run.id, "ждём ответа архитектора");
    expect(getRun(run.id)!.status).toBe("waiting");
    expect(activeRuns().some((r) => r.id === run.id)).toBe(true);
  });

  it("после перезапуска осиротевшие запуски закрываются, повтор не дублирует", () => {
    const orphans = recoverInterruptedRuns();
    expect(orphans.length).toBeGreaterThan(0);
    const closed = orphans.find((o) => o.run.chat_id === CHAT);
    expect(closed?.run.status).toBe("failed");
    expect(getRun(closed!.run.id)!.stop_reason).toContain("перезапуск");
    expect(recoverInterruptedRuns()).toHaveLength(0);
    // Ход можно возобновить: активной строки больше нет.
    const resumed = startRun({ kind: "chat", chatId: CHAT, roleId: "role_builder", triggerMessageId: messageId });
    expect(resumed.duplicate).toBe(false);
  });

  it("разные роли на одном сообщении — разные запуски", () => {
    db.prepare("INSERT OR IGNORE INTO chat_messages(id,chat_id,from_user_id,text) VALUES('msg-runs-2',?,'u1','обсудите')").run(CHAT);
    const builder = startRun({ kind: "chat", chatId: CHAT, roleId: "role_builder", triggerMessageId: "msg-runs-2" });
    const architect = startRun({ kind: "role_call", chatId: CHAT, roleId: "role_architect", triggerMessageId: "msg-runs-2" });
    const builderAgain = startRun({ kind: "chat", chatId: CHAT, roleId: "role_builder", triggerMessageId: "msg-runs-2" });
    expect(architect.run.id).not.toBe(builder.run.id);
    expect(builderAgain.run.id).toBe(builder.run.id);
  });

  it("RoleCall привязан к обсуждению", () => {
    db.prepare("INSERT OR IGNORE INTO chat_messages(id,chat_id,from_user_id,text) VALUES('msg-runs-3',?,'u1','вызов')").run(CHAT);
    const discussionId = "disc-runs-1";
    db.prepare(`INSERT INTO thread_discussions(id,chat_id,mode,max_exchanges) VALUES(?,?,'direct',2)`).run(discussionId, CHAT);
    const run = startRun({ kind: "role_call", chatId: CHAT, roleId: "role_architect", discussionId, triggerMessageId: "msg-runs-3" });
    expect(run.duplicate).toBe(false);
    expect(run.run.discussion_id).toBe(discussionId);
    expect(runsOfDiscussion(discussionId).map((r) => r.id)).toEqual([run.run.id]);
  });
});

describe("фактический token usage", () => {
  it("ход внешнего агента попадает в отчёт и не задваивается", () => {
    const first = recordTurnUsage({
      input: 1200, output: 300, cache_read: 400, provider: "anthropic", model: "claude",
      source: "chat", chatId: CHAT, roleId: "role_builder", turnId: "turn-usage-1",
    });
    expect(first).toBe(true);
    const again = recordTurnUsage({
      input: 1200, output: 300, cache_read: 400, provider: "anthropic", model: "claude",
      source: "chat", chatId: CHAT, roleId: "role_builder", turnId: "turn-usage-1",
    });
    expect(again).toBe(false);
    const row = db.prepare("SELECT input_tokens, output_tokens, source FROM model_usage WHERE cache_read=400").get() as
      { input_tokens: number; output_tokens: number; source: string };
    expect(row).toMatchObject({ input_tokens: 1200, output_tokens: 300, source: "chat" });
  });

  it("пустой расход не пишется", () => {
    expect(recordTurnUsage({ input: 0, output: 0, source: "chat", turnId: "turn-usage-0" })).toBe(false);
  });
});
