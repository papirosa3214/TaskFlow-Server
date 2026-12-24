import { describe, expect, it } from "vitest";
import { parseSnippetsFile } from "./promptSnippets.js";

describe("импорт заготовок из файла", () => {
  it("JSON-массив разбирается по полям", () => {
    const items = parseSnippetsFile(JSON.stringify([
      { title: "Проверь", when_to_use: "нужны источники", body: "Текст один" },
      { title: "Диагностика", when: "без правок", body: "Текст два" },
    ]));
    expect(items).toEqual([
      { title: "Проверь", when: "нужны источники", body: "Текст один" },
      { title: "Диагностика", when: "без правок", body: "Текст два" },
    ]);
  });

  it("текстовый файл: блоки через пустую строку и «---»", () => {
    const text = ["Проверь и докажи :: нужны источники", "Ставь ссылку у каждого факта.", "", "---", "", "Только диагностика", "Ничего не меняй."].join("\n");
    const items = parseSnippetsFile(text);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ title: "Проверь и докажи", body: "Ставь ссылку у каждого факта." });
    expect(items[1]).toMatchObject({ title: "Только диагностика", body: "Ничего не меняй." });
  });

  it("мусор не превращается в заготовки", () => {
    expect(parseSnippetsFile("")).toEqual([]);
    expect(parseSnippetsFile("просто строка без тела")).toEqual([]);
  });
});
