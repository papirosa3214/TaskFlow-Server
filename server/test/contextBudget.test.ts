// Бюджет истории (этап 1 плана, MAK-155, 30.11.2026).
//
// Зачем: сейчас потолок есть только у стартового набора (16 000 токенов на
// первый запрос), а дальше история растёт без счёта, и единственный
// ограничитель — число сообщений. Бюджет считает, сколько токенов остаётся
// собственно истории после системных инструкций, схем инструментов,
// обязательного состояния и резервов.
//
// Договор, который здесь держится тестом:
//   • один компонент считается один раз (сумма частей равна окну);
//   • обязательные слои не режутся: не влезли — это диагностируемый блокер;
//   • эффективный порог high не выше безопасного входного бюджета;
//   • low — цель, а не гарантия: если обязательное её перекрыло, это видно;
//   • смена модели на меньшее окно пересчитывает всё без остатка.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_RESERVE_OUTPUT_TOKENS,
  DEFAULT_RESERVE_TOOL_CALL_TOKENS,
  computeContextBudget,
} from "../src/runtime/contextBudget.js";

const window = 200_000;

describe("бюджет истории", () => {
  const base = { windowTokens: window, systemTokens: 9_000, toolsTokens: 8_000 };

  it("сумма частей равна окну: ничего не посчитано дважды", () => {
    const budget = computeContextBudget(base);
    const total =
      budget.mandatoryTokens + budget.reserveOutputTokens + budget.reserveToolCallTokens + budget.safetyTokens + budget.historyBudgetTokens;
    expect(total).toBe(window);
    expect(budget.mandatoryTokens).toBe(17_000);
    expect(budget.fits).toBe(true);
  });

  it("память входит в обязательное ровно один раз", () => {
    const withoutMemory = computeContextBudget(base);
    const withMemory = computeContextBudget({ ...base, memoryTokens: 2_000 });
    expect(withMemory.mandatoryTokens - withoutMemory.mandatoryTokens).toBe(2_000);
    expect(withoutMemory.historyBudgetTokens - withMemory.historyBudgetTokens).toBe(2_000);
  });

  it("обязательное больше окна — блокер, а не тихая отправка", () => {
    const budget = computeContextBudget({ windowTokens: 16_000, systemTokens: 9_000, toolsTokens: 8_000, safetyRatio: 0 });
    expect(budget.fits).toBe(false);
    expect(budget.historyBudgetTokens).toBe(0);
    expect(budget.reason).toMatch(/обязательные/i);
  });

  it("high не выше безопасного входного бюджета", () => {
    // Малое окно: резервы съедают долю окна, и 60% становятся недостижимы.
    // Высокий порог здесь сработал бы, когда уже поздно — он упирается в
    // безопасный вход, а не в процент.
    const budget = computeContextBudget({ windowTokens: 32_000, systemTokens: 9_000, toolsTokens: 8_000 });
    expect(budget.fits).toBe(true);
    expect(budget.highTokens).toBeLessThanOrEqual(budget.safeInputTokens);
    expect(budget.highTokens).toBeLessThan(Math.floor(32_000 * 0.6));
  });

  it("low не бывает выше high, даже если проценты перепутаны", () => {
    const budget = computeContextBudget({ ...base, highPct: 30, lowPct: 80 });
    expect(budget.lowTokens).toBeLessThanOrEqual(budget.highTokens);
  });

  it("обязательное перекрыло цель low — это видно, а не замалчивается", () => {
    const budget = computeContextBudget({ ...base, systemTokens: 70_000, toolsTokens: 10_000 });
    expect(budget.lowTargetTokens).toBe(Math.floor(window * 0.35));
    expect(budget.lowReachable).toBe(false);
  });

  it("меньшее окно модели даёт меньший бюджет при том же контексте", () => {
    const big = computeContextBudget(base);
    const small = computeContextBudget({ ...base, windowTokens: 64_000 });
    expect(small.historyBudgetTokens).toBeLessThan(big.historyBudgetTokens);
    expect(small.fits).toBe(true);
  });

  it("проценты вне диапазона ограничиваются, резервы не отрицательные", () => {
    const budget = computeContextBudget({ ...base, highPct: 140, lowPct: -10, reserveOutputTokens: -5 });
    expect(budget.highTokens).toBeLessThanOrEqual(budget.mandatoryTokens + budget.historyBudgetTokens);
    expect(budget.lowTokens).toBeGreaterThanOrEqual(0);
    expect(budget.reserveOutputTokens).toBeGreaterThanOrEqual(0);
  });

  it("резервы по умолчанию не нулевые: генерация и следующий вызов инструмента", () => {
    const budget = computeContextBudget(base);
    expect(budget.reserveOutputTokens).toBe(DEFAULT_RESERVE_OUTPUT_TOKENS);
    expect(budget.reserveToolCallTokens).toBe(DEFAULT_RESERVE_TOOL_CALL_TOKENS);
    expect(budget.safetyTokens).toBeGreaterThan(0);
  });
});
