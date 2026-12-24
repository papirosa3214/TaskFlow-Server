// Политика сжатия по токенам (MAK-156, этап 3 плана, 30.11.2026).
//
// Проверяем ровно то, что владелец назвал в приёмке этапа: high запускает
// обычную компакцию, ниже low она не запускается без причины, аварийный
// режим срабатывает даже на одном большом результате и без числа сообщений,
// и циклического сжатия неизменившегося контекста нет.
import { describe, expect, it } from "vitest";
import {
  EMPTY_COMPACTION_STATE,
  DEFAULT_COOLDOWN_MS,
  decideCompaction,
  piMayCompact,
  recordCompaction,
  type CompactionState,
} from "../src/runtime/compactionPolicy.js";

const window = 200_000;
const base = {
  windowTokens: window,
  highTokens: 120_000, // 60%
  lowTokens: 70_000, // 35%
  safeInputTokens: 186_000,
  messages: 10,
  messageLimit: 50,
  state: EMPTY_COMPACTION_STATE,
  now: 1_000_000,
};

const state = (patch: Partial<CompactionState> = {}): CompactionState => ({ ...EMPTY_COMPACTION_STATE, ...patch });

describe("решение о сжатии", () => {
  it("high запускает обычную компакцию к цели low", () => {
    const d = decideCompaction({ ...base, tokens: 125_000 });
    expect(d.action).toBe("compact");
    expect(d.reason).toBe("high_threshold");
    expect(d.targetTokens).toBe(70_000);
  });

  it("ниже low без другой причины не сжимаем", () => {
    expect(decideCompaction({ ...base, tokens: 20_000 }).reason).toBe("below_low");
    expect(decideCompaction({ ...base, tokens: 70_000 }).reason).toBe("below_low");
  });

  it("между low и high сжимать не за чем", () => {
    expect(decideCompaction({ ...base, tokens: 100_000 }).reason).toBe("within_budget");
  });

  it("аварийный режим обходит и число сообщений, и cooldown", () => {
    const d = decideCompaction({
      ...base,
      tokens: 180_000,
      messages: 2,
      forecastTokens: 10_000,
      state: state({ lastCompactionAt: 999_000, lastCompactionTokens: 180_000 }),
    });
    expect(d.action).toBe("emergency");
    expect(d.reason).toBe("emergency_budget");
  });

  it("авария срабатывает даже на одном большом результате", () => {
    // Один toolResult на пределе: сообщений всего два, но следующий запрос не влезет.
    const d = decideCompaction({ ...base, tokens: 150_000, messages: 2, forecastTokens: 40_000 });
    expect(d.action).toBe("emergency");
  });

  it("сразу после сжатия и без роста — cooldown, а не второй проход", () => {
    const d = decideCompaction({
      ...base,
      tokens: 121_000,
      state: state({ lastCompactionAt: base.now - 10_000, lastCompactionTokens: 121_000 }),
    });
    expect(d.action).toBe("skip");
    expect(d.reason).toBe("cooldown");
  });

  it("после cooldown и с ростом — сжимаем снова", () => {
    const d = decideCompaction({
      ...base,
      tokens: 130_000,
      state: state({ lastCompactionAt: base.now - DEFAULT_COOLDOWN_MS - 1, lastCompactionTokens: 121_000 }),
    });
    expect(d.action).toBe("compact");
  });

  it("число сообщений сверх лимита — ограничитель частоты, но не ради нуля", () => {
    const byMessages = decideCompaction({ ...base, tokens: 100_000, messages: 60 });
    expect(byMessages.reason).toBe("message_limit");
    const tiny = decideCompaction({ ...base, tokens: 40_000, messages: 60 });
    expect(tiny.reason).toBe("below_low");
  });

  it("исчерпанные попытки на той же ревизии дают блокер, а не цикл", () => {
    const d = decideCompaction({
      ...base,
      tokens: 190_000,
      forecastTokens: 20_000,
      state: state({ revision: 7, blockedRevision: 7, failedAttempts: 3 }),
    });
    expect(d.action).toBe("skip");
    expect(d.reason).toBe("attempts_exhausted");
    expect(d.blocker).toMatch(/не помогло/);
  });

  it("попытки считаются: две неудачи на ревизии закрывают её", () => {
    let s = state({ revision: 7 });
    s = recordCompaction(s, { ok: false, tokensAfter: 190_000, now: base.now, revision: 7 });
    expect(s.blockedRevision).toBeNull();
    s = recordCompaction(s, { ok: false, tokensAfter: 190_000, now: base.now, revision: 7 });
    expect(s.blockedRevision).toBe(7);
    expect(decideCompaction({ ...base, tokens: 190_000, state: s }).reason).toBe("attempts_exhausted");
  });

  it("новое сообщение снимает блокировку: ревизия выросла", () => {
    const blocked = state({ revision: 7, blockedRevision: 7, failedAttempts: 2 });
    const afterNewMessage = decideCompaction({ ...base, tokens: 190_000, state: { ...blocked, revision: 8 } });
    expect(afterNewMessage.action).not.toBe("skip");
  });

  it("успешное сжатие снимает блокировку и запоминает размер", () => {
    const s = recordCompaction(state({ revision: 8, blockedRevision: 7, failedAttempts: 3 }), {
      ok: true,
      tokensAfter: 60_000,
      now: base.now,
      revision: 9,
    });
    expect(s.blockedRevision).toBeNull();
    expect(s.failedAttempts).toBe(0);
    expect(s.lastCompactionTokens).toBe(60_000);
    expect(s.lastCompactionAt).toBe(base.now);
  });

  it("владелец операции один: сервер включил пороги — Pi не сжимает", () => {
    expect(piMayCompact(true)).toBe(false);
    expect(piMayCompact(false)).toBe(true);
  });
});
