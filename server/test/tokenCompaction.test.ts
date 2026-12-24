// Проводка порогов по токенам (MAK-156, этап 3 плана, 30.11.2026).
//
// Проверяем то, что владелец назвал в приёмке: high запускает обычную
// компакцию, ниже low она не запускается, аварийный режим работает без
// ожидания числа сообщений, а при выключенном флаге не происходит ничего.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import {
  __setTokenThresholdForTests,
  _clearTokenCompactionForTests,
  measureContextParts,
  maybeCompactByTokens,
} from "../src/runtime/tokenCompaction.js";

/** Сессия Pi в минимальном виде: инструкция, схемы, занятое окно. */
function fakeSession(options: { tokens: number | null; window?: number; system?: string } = { tokens: 0 }) {
  const calls = { compacted: 0 };
  // Ветка и appendCompaction как у настоящей сессии: транзакция (MAK-162)
  // читает из ветки ревизию и прежнее представление, без них сжатие не
  // считается применённым.
  const branch: any[] = [{ id: "m1", type: "message" }];
  const session = {
    systemPrompt: options.system ?? "и".repeat(4_000),
    getAllTools: () => [{ name: "taskflow_thread_send", description: "отправить сообщение", parameters: { type: "object", properties: {} } }],
    getActiveToolNames: () => ["taskflow_thread_send"],
    getContextUsage: () => ({ tokens: options.tokens, contextWindow: options.window ?? 200_000 }),
    sessionManager: {
      getBranch: () => branch,
      appendCompaction: (summary: string, firstKeptEntryId: string, tokensBefore: number, details?: any) => {
        const id = `c${branch.length}`;
        branch.push({ id, type: "compaction", summary, firstKeptEntryId, tokensBefore, details });
        return id;
      },
    },
    agent: { state: { messages: [] } },
  };
  return { session, calls, branch };
}

/** Сжатие «движком»: как Pi — само добавляет запись компакции в ветку. */
const compactingSession = (session: any, after: number) => async () => {
  session.sessionManager.appendCompaction(
    "Сжали историю: цель, решения, сделанное, следующий шаг. ".repeat(6),
    "m1",
    after,
  );
  return { mode: "compacted", charsBefore: 800_000, charsAfter: after };
};

const ctx = (compact?: () => Promise<any>) => ({
  key: "chat:1:role",
  label: "проба",
  messageCount: 10,
  now: 1_700_000_000_000,
  compact,
});

const okCompaction = (after: number) => async () => {
  return { mode: "compacted", charsBefore: 800_000, charsAfter: after };
};

describe("порог сжатия по токенам", () => {
  beforeAll(() => {
    migrate();
    runMigrations();
  });
  beforeEach(() => {
    _clearTokenCompactionForTests();
    try { db.prepare("DELETE FROM compaction_transactions").run(); } catch { /* миграции не подняты */ }
  });
  afterEach(() => __setTokenThresholdForTests(null));

  it("при выключенном флаге ничего не делает", async () => {
    __setTokenThresholdForTests({ enabled: false });
    let called = false;
    const { session } = fakeSession({ tokens: 190_000 });
    const result = await maybeCompactByTokens(session, ctx(async () => { called = true; return { mode: "compacted", charsBefore: 1, charsAfter: 0 }; }));
    expect(result.action).toBe("disabled");
    expect(called).toBe(false);
  });

  it("ниже порога не сжимает", async () => {
    __setTokenThresholdForTests({ enabled: true });
    const { session } = fakeSession({ tokens: 20_000 });
    let called = false;
    const result = await maybeCompactByTokens(session, ctx(async () => { called = true; return { mode: "compacted", charsBefore: 1, charsAfter: 0 }; }));
    expect(result.action).toBe("skipped");
    expect(called).toBe(false);
  });

  it("на пороге сжимает и запоминает исход", async () => {
    __setTokenThresholdForTests({ enabled: true });
    const { session } = fakeSession({ tokens: 150_000 });
    let called = 0;
    const result = await maybeCompactByTokens(session, ctx(compactingSession(session, 70_000)));
    expect(result.action).toBe("compacted");
    expect(result.reason).toBe("high_threshold");
    expect(result.tokensBefore).toBe(150_000);
    expect(called).toBe(0); // использован переданный compact
  });

  it("сразу после сжатия без роста не сжимает второй раз", async () => {
    __setTokenThresholdForTests({ enabled: true });
    const { session } = fakeSession({ tokens: 150_000 });
    let calls = 0;
    const compact = async () => { calls += 1; return compactingSession(session, 70_000)(); };
    await maybeCompactByTokens(session, { ...ctx(compact) });
    const second = await maybeCompactByTokens(session, { ...ctx(compact), now: 1_700_000_000_000 + 5_000 });
    expect(calls).toBe(1);
    expect(second.reason).toBe("cooldown");
  });

  it("успешное сжатие оставляет запись в журнале смысла (02.12.2026)", async () => {
    __setTokenThresholdForTests({ enabled: true });
    const { session } = fakeSession({ tokens: 150_000 });
    db.prepare("DELETE FROM chat_essence").run();
    const result = await maybeCompactByTokens(session, {
      ...ctx(compactingSession(session, 70_000)),
      chatId: "chat:essence",
      role: "qa",
    });
    expect(result.action).toBe("compacted");
    const rows = db.prepare("SELECT chat_id, role_id, source, reason, summary FROM chat_essence").all() as Array<any>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      chat_id: "chat:essence",
      role_id: "qa",
      source: "compaction",
      reason: "high_threshold",
    });
    // В журнал попадает именно сводка модели, а не наш пересказ.
    expect(rows[0].summary).toContain("Сжали историю");
  });

  it("без измерения не решает: прежнее правило по сообщениям остаётся", async () => {
    __setTokenThresholdForTests({ enabled: true });
    const { session } = fakeSession({ tokens: null });
    const result = await maybeCompactByTokens(session, ctx());
    expect(result.action).toBe("skipped");
    expect(result.reason).toBe("no_measurement");
  });

  it("части контекста измеряются: инструкция и схемы не нулевые", () => {
    const { session } = fakeSession({ tokens: 1 });
    const parts = measureContextParts(session);
    expect(parts.systemTokens).toBeGreaterThan(0);
    expect(parts.toolsTokens).toBeGreaterThan(0);
    expect(parts.windowTokens).toBe(200_000);
  });

  it("знаменатель берётся из каталога маршрутизированной модели, как у шкалы чата", () => {
    const { session } = fakeSession({ tokens: 1, window: 200_000 });
    const parts = measureContextParts({ ...session, routedModel: { model: { contextWindow: 1_000_000 } } });
    expect(parts.windowTokens).toBe(1_000_000);
  });

  it("сбой сжатия не бросает и закрывает ревизию после повторов", async () => {
    __setTokenThresholdForTests({ enabled: true });
    const { session } = fakeSession({ tokens: 190_000 });
    const failing = async () => ({ mode: "failed", charsBefore: 0, charsAfter: 0, error: "таймаут" });
    const first = await maybeCompactByTokens(session, ctx(failing));
    expect(first.action).toBe("skipped");
    expect(first.reason).toBe("compact_failed");
    await maybeCompactByTokens(session, { ...ctx(failing), now: 1_700_000_000_000 + 120_000 });
    const third = await maybeCompactByTokens(session, { ...ctx(failing), now: 1_700_000_000_000 + 240_000 });
    expect(third.reason).toBe("attempts_exhausted");
  });

  // Владелец 02.12.2026: ход чата занимал 15–21 с, из них 12–19 с — выжимка
  // истории перед ответом. Обычную компакцию откладываем на конец хода.
  it("обычную компакцию откладывает вместо выполнения в ходе", async () => {
    __setTokenThresholdForTests({ enabled: true });
    const { session } = fakeSession({ tokens: 150_000 });
    let calls = 0;
    const compact = async () => {
      calls += 1;
      return compactingSession(session, 70_000)();
    };
    let deferred: (() => Promise<void>) | null = null;
    const result = await maybeCompactByTokens(session, {
      ...ctx(compact),
      defer: (run) => {
        deferred = run;
      },
    });

    expect(result.action).toBe("deferred");
    expect(result.reason).toBe("high_threshold");
    expect(calls).toBe(0);
    expect(deferred).not.toBeNull();

    await deferred!();
    expect(calls).toBe(1);
  });

  it("аварийную компакцию не откладывает: без неё запрос не влезет", async () => {
    __setTokenThresholdForTests({ enabled: true });
    // Почти всё окно занято — следующий запрос не поместится.
    const { session } = fakeSession({ tokens: 199_000 });
    let calls = 0;
    const compact = async () => {
      calls += 1;
      return compactingSession(session, 70_000)();
    };
    let deferred: (() => Promise<void>) | null = null;
    const result = await maybeCompactByTokens(session, {
      ...ctx(compact),
      defer: (run) => {
        deferred = run;
      },
    });

    expect(result.action).toBe("compacted");
    expect(result.decision?.reason).toBe("emergency_budget");
    expect(deferred).toBeNull();
    expect(calls).toBe(1);
  });
});
