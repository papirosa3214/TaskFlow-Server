// Перечисления в инструментах чата: неверное значение отбивается до вызова
// API — со списком допустимых значений и без сырого 400 от сервера.
import { describe, expect, it } from "vitest";
import { chatTools } from "../src/runtime/chatTools.js";

const tool = (name: string) => chatTools("secretary").find((t) => t.name === name)!;

describe("перечисления инструментов чата", () => {
  it("taskflow_remember: неверный scope перечисляет допустимые значения", async () => {
    await expect(tool("taskflow_remember").execute("c1", { text: "факт", scope: "world" })).rejects.toThrow(
      /scope.*role \| team \| project.*Что делать/,
    );
  });

  it("taskflow_remember: неверный kind перечисляет допустимые значения", async () => {
    await expect(tool("taskflow_remember").execute("c1", { text: "факт", kind: "note" })).rejects.toThrow(
      /kind.*lesson \| fact \| preference/,
    );
  });

  it("taskflow_remember: пустой text объясняет, что передать", async () => {
    await expect(tool("taskflow_remember").execute("c1", { text: "   " })).rejects.toThrow(
      /не передано поле text.*Пример/,
    );
  });

  it("taskflow_recall: неверный mode перечисляет допустимые значения", async () => {
    await expect(tool("taskflow_recall").execute("c1", { query: "деплой", mode: "fuzzy" })).rejects.toThrow(
      /mode.*full \| index \| detail \| smart/,
    );
  });

  it("taskflow_recall: пустой query и mode=detail без ids — подсказка с примером", async () => {
    await expect(tool("taskflow_recall").execute("c1", {})).rejects.toThrow(/не передано поле query.*Пример/);
    await expect(tool("taskflow_recall").execute("c1", { mode: "detail" })).rejects.toThrow(/нужен ids.*Пример/);
  });

  it("taskflow_chat_history: неверный mode и пустой запрос", async () => {
    await expect(tool("taskflow_chat_history").execute("c1", { mode: "find" })).rejects.toThrow(
      /mode.*search \| open/,
    );
    await expect(tool("taskflow_chat_history").execute("c1", { mode: "open" })).rejects.toThrow(/нужен message_id/);
    await expect(tool("taskflow_chat_history").execute("c1", {})).rejects.toThrow(/не передан query.*Пример/);
  });
});
