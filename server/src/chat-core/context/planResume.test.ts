import { describe, expect, it } from "vitest";
import { planResume } from "./planResume.js";

const turn = (over: Record<string, unknown> = {}) => ({
  turnId: "t1",
  chatId: "c1",
  roleId: "u-secretary",
  triggerMessageId: "m1",
  startedAt: "2026-11-15 15:04:14",
  ...over,
});

describe("planResume — возобновление оборванных ходов чата", () => {
  it("берёт последнюю неотвеченную реплику владельца, а не повод хода", () => {
    // Владелец 15.11.2026: реплика 18:05:13 пришла в живой ход и после
    // перезапуска не получила ответа вовсе. Продолжать надо с неё.
    const plan = planResume([turn()], { c1: [{ id: "m1" }, { id: "m2" }] });
    expect(plan).toEqual([
      { chatId: "c1", roleId: "u-secretary", messageId: "m2", deliveryId: "resume:m2" },
    ]);
  });

  it("без неотвеченных реплик продолжает с повода хода", () => {
    const plan = planResume([turn()], { c1: [] });
    expect(plan).toEqual([
      { chatId: "c1", roleId: "u-secretary", messageId: "m1", deliveryId: "resume:m1" },
    ]);
  });

  it("одна доставка на сообщение, даже если ходов было несколько", () => {
    const plan = planResume([turn(), turn({ turnId: "t2" })], { c1: [{ id: "m9" }] });
    expect(plan).toHaveLength(1);
    expect(plan[0].deliveryId).toBe("resume:m9");
  });

  it("ход без повода и без реплик не возобновляется", () => {
    const plan = planResume([turn({ triggerMessageId: null })], { c1: [] });
    expect(plan).toEqual([]);
  });
});
