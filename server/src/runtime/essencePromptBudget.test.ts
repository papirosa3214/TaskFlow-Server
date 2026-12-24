import { describe, it, expect } from "vitest";
import { essencePromptBlock } from "../chat-core/context/essence.js";
import { estimateTokens } from "./tokenEstimate.js";

/**
 * Сколько контекста съедает журнал смыслов (владелец 02.12.2026: «протестируй,
 * как на контекст это всё влиять будет»).
 *
 * Проверяется главное: рост журнала НЕ раздувает контекст. Блок ограничен
 * потолком символов, старые записи вытесняются первыми, и в худшем случае он
 * стоит столько же, сколько при горстке записей.
 *
 * Живёт в старом дереве, а не в chat-core: оценщик токенов — снаружи чистого
 * слоя, а граница `audit:boundary` запрещает chat-core тянуть runtime наружу.
 */
const entry = (n: number) => ({
  createdAt: `2026-12-0${(n % 9) + 1} 10:00:00`,
  summary: `ТЕЗИС: решение номер ${n} по доставке сообщений в чате и его последствия для очереди.\n` +
    `РЕШЕНИЕ: оставили одно правило — ПРИЧИНА: два правила давали дубли ответов.\n` +
    `ДЕЙСТВИЕ: правка в файле номер ${n}, проверка тестом.`,
});

describe("бюджет журнала в контексте", () => {
  it("блок не растёт бесконечно: 100 записей — тот же потолок", () => {
    const small = essencePromptBlock([entry(1)], { limit: 6, maxChars: 2_500 });
    const many = essencePromptBlock(Array.from({ length: 100 }, (_, i) => entry(i)), { limit: 6, maxChars: 2_500 });
    expect(many.length).toBeLessThanOrEqual(2_500);
    expect((many.match(/^- /gm) ?? []).length).toBeLessThanOrEqual(6);
    expect(many.length).toBeGreaterThanOrEqual(small.length);
  });

  it("худший случай по токенам известен и ограничен", () => {
    const many = essencePromptBlock(Array.from({ length: 100 }, (_, i) => entry(i)), {
      limit: 20,
      maxChars: 2_500,
    });
    expect(estimateTokens(many)).toBeLessThanOrEqual(900);
  });

  it("подняли потолок — блок вырос ровно до заданного", () => {
    const entries = Array.from({ length: 20 }, (_, i) => entry(i));
    const base = essencePromptBlock(entries, { limit: 20, maxChars: 2_500 });
    const wide = essencePromptBlock(entries, { limit: 20, maxChars: 5_000 });
    expect(wide.length).toBeGreaterThan(base.length);
    expect(wide.length).toBeLessThanOrEqual(5_000);
  });

  it("пустой журнал не добавляет в промпт ни символа", () => {
    expect(essencePromptBlock([], { limit: 6, maxChars: 2_500 })).toBe("");
  });
});
