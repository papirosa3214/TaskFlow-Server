import { describe, it, expect } from "vitest";
import { activityAccepted } from "./activityGate.js";

// Владелец 15.11.2026: «пока я нихуя не вижу, я буду продолжать их убивать
// просто так». Тест держит два состояния, из-за которых лента молчала.
describe("приём действий роли в ленту карточки", () => {
  it("работа по карточке: in_progress принимается", () => {
    expect(activityAccepted("in_progress", false)).toBe(true);
  });

  it("проверка: карточка в review — действия Критика принимаются", () => {
    expect(activityAccepted("review", false)).toBe(true);
  });

  it("роль держит шаг на проверке, карточка в другом состоянии — принимается", () => {
    expect(activityAccepted("blocked", true)).toBe(true);
  });

  it("ни работы, ни шага — не принимается", () => {
    expect(activityAccepted("blocked", false)).toBe(false);
    expect(activityAccepted(null, false)).toBe(false);
    expect(activityAccepted(undefined, false)).toBe(false);
  });
});
