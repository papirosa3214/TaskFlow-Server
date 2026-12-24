import { describe, it, expect } from "vitest";
import { essenceMemoryText, essenceMemoryIdentity } from "./essenceMemory.js";

/**
 * В память уходит смысл, а не архив (владелец 02.12.2026): тезисы + ссылка на
 * чат, где сырой текст ищется инструментом.
 */
describe("essenceMemory", () => {
  it("запись содержит чат, дату, тезисы и путь к сырому тексту", () => {
    const text = essenceMemoryText({
      chatTitle: "Секретарь",
      chatId: "chat-secretary",
      role: "secretary",
      createdAt: "2026-12-02 00:35:31",
      summary: "ТЕЗИС: доставка идёт через decideDelivery\nРЕШЕНИЕ: сжатие убрали с хода — ПРИЧИНА: 19 секунд тишины",
    });
    expect(text).toContain("«Секретарь»");
    expect(text).toContain("2026-12-02");
    expect(text).toContain("ПРИЧИНА: 19 секунд тишины");
    expect(text).toContain("поиском по сообщениям чата chat-secretary");
  });

  it("без названия чата подставляется id, а не пустые кавычки", () => {
    const text = essenceMemoryText({
      chatTitle: null,
      chatId: "personal:role_qa",
      role: "qa",
      createdAt: "2026-12-02",
      summary: "ТЕЗИС: x",
    });
    expect(text).toContain("«personal:role_qa»");
    expect(text).not.toContain("«»");
  });

  it("идентичность записи стабильна: роль + чат", () => {
    expect(essenceMemoryIdentity("qa", "c1")).toBe("taskflow:chat-essence:qa:c1");
  });
});
