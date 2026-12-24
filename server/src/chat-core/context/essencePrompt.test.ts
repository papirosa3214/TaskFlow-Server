import { describe, it, expect } from "vitest";
import {
  buildEssenceUserPrompt,
  parseEssenceAnswer,
  essenceBatchDue,
} from "./essencePrompt.js";

/**
 * Журнал смысла: задание модели и разбор её ответа (владелец 02.12.2026).
 * Формат проверяем здесь, потому что от него зависит, что попадёт в память.
 */
describe("essencePrompt", () => {
  it("транскрипт помечает автора и обрезает длинные сообщения", () => {
    const prompt = buildEssenceUserPrompt(
      [
        { author: "owner", text: "Переделай доставку" },
        { author: "role", text: "а".repeat(1000) },
      ],
      { messageChars: 50 }
    );
    expect(prompt.prompt).toContain("Владелец: Переделай доставку");
    expect(prompt.prompt).toContain("Роль: " + "а".repeat(50) + "…");
    expect(prompt.prompt).not.toContain("а".repeat(51));
  });

  it("берёт только непрерывное начало пачки и сообщает фактическую границу", () => {
    const turns = [
      { author: "owner" as const, text: "первое " + "а".repeat(90) },
      { author: "role" as const, text: "второе " + "б".repeat(90) },
      { author: "owner" as const, text: "третье" },
    ];
    const first = buildEssenceUserPrompt(turns, { maxChars: 160 });
    expect(first.prompt).toContain("первое");
    expect(first.prompt).not.toContain("второе");
    expect(first.prompt).not.toContain("третье");
    expect(first.coveredMessages).toBe(1);
    const next = buildEssenceUserPrompt(turns.slice(first.coveredMessages), { maxChars: 160 });
    expect(next.prompt).toContain("второе");
    expect(next.prompt).toContain("третье");
    expect(next.coveredMessages).toBe(2);
  });

  it("не отмечает сообщение покрытым, если оно не помещается вовсе", () => {
    const result = buildEssenceUserPrompt([{ author: "owner", text: "не помещается" }], { maxChars: 8 });
    expect(result.coveredMessages).toBe(0);
  });

  it("из ответа берутся только строки с ярлыками", () => {
    const answer = `Конечно, вот журнал:
- **ТЕЗИС**: доставка идёт через decideDelivery
* РЕШЕНИЕ: сжатие убрали с хода — ПРИЧИНА: 19 секунд тишины
ОТКРЫТО: живой сценарий steer не проверен
Вот и всё, удачи!`;
    expect(parseEssenceAnswer(answer)).toBe(
      "ТЕЗИС: доставка идёт через decideDelivery\n" +
        "РЕШЕНИЕ: сжатие убрали с хода — ПРИЧИНА: 19 секунд тишины\n" +
        "ОТКРЫТО: живой сценарий steer не проверен"
    );
  });

  it("слишком длинная строка обрезается, а не ломает запись", () => {
    const out = parseEssenceAnswer(`ТЕЗИС: ${"д".repeat(900)}`)!;
    expect(out.endsWith("…")).toBe(true);
    expect(out.length).toBeLessThan(340);
  });

  it("пустой или болтливый ответ — не запись", () => {
    expect(parseEssenceAnswer("")).toBeNull();
    expect(parseEssenceAnswer("Хорошая работа, всё сделано.")).toBeNull();
    expect(parseEssenceAnswer("ТЕЗИС:")).toBeNull();
  });

  it("порог: мало сообщений — не зовём модель", () => {
    expect(essenceBatchDue({ newMessages: 2, lastRunAt: null, now: 1_000 })).toBe(false);
  });

  it("порог: накопилось и холод прошёл — зовём", () => {
    expect(essenceBatchDue({ newMessages: 7, lastRunAt: null, now: 1_000 })).toBe(true);
    expect(essenceBatchDue({ newMessages: 7, lastRunAt: 0, now: 11 * 60_000 })).toBe(true);
  });

  it("порог: недавно собирали — ждём холод", () => {
    expect(essenceBatchDue({ newMessages: 40, lastRunAt: 1_000_000, now: 1_000_000 + 60_000 })).toBe(false);
  });
});
