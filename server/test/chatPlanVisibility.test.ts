// Какие планы роли видит владелец (владелец 01.12.2026).
//
// История решения: 26.10.2026 владелец попросил не показывать план из 1–2 пунктов
// (роль ведёт его у себя), 11.11.2026 — не маячить закрытыми чек-листами.
// 01.12.2026: на живом примере оказалось, что короткий план живёт меньше минуты
// и исчезает совсем — владелец не видит, что роль вообще планировала работу.
// Новое решение: показывать даже план из одного пункта. Закрытые — по-прежнему нет.

import { describe, expect, it } from "vitest";
import { OWNER_VISIBLE_PLAN_MIN_ITEMS, ownerVisiblePlan } from "../src/routes/chats.js";

const plan = (items: number, status = "active") => ({
  items: Array.from({ length: items }, (_, i) => ({ id: `i${i}` })),
  status,
});

describe("видимость чек-листа владельцу", () => {
  it("порог — один пункт: короткий план больше не прячется", () => {
    expect(OWNER_VISIBLE_PLAN_MIN_ITEMS).toBe(1);
    expect(ownerVisiblePlan(plan(1))).toBe(true);
  });

  it("план из одного пункта показывается: ради этого правило и меняли", () => {
    // Живой случай: 01.12.2026 в новом чате Помощник завёл план из одного пункта,
    // закрыл его за 55 секунд — и владелец не увидел ничего.
    expect(ownerVisiblePlan(plan(1, "active"))).toBe(true);
  });

  it("закрытый план не маячит, даже если он из трёх пунктов", () => {
    expect(ownerVisiblePlan(plan(3, "finished"))).toBe(false);
    expect(ownerVisiblePlan(plan(5, "stopped"))).toBe(false);
  });

  it("пустой план показывать нечего", () => {
    expect(ownerVisiblePlan(plan(0))).toBe(false);
  });
});
