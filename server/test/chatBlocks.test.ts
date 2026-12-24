import { describe, expect, it } from "vitest";
import { chatBlocks, chatBlocksCached, jsonWithTextBlocks, ownerText, preparationWithBlocks, weeklySummaryWithBlocks, sourcedChatBlocks, withTextBlocks } from "../src/lib/chatBlocks.js";

describe("chatBlocks: ответ готовыми блоками (правило ChatRichContent из iOS)", () => {
  it("обычный текст — один документ TipTap с разметкой", () => {
    const [b] = chatBlocks("Привет, **мир**\n\n- раз\n- два");
    expect(b.type).toBe("doc");
    const doc = (b as any).doc;
    expect(doc.type).toBe("doc");
    expect(JSON.stringify(doc)).toContain('"bold"');
    expect(JSON.stringify(doc)).toContain("bulletList");
  });

  it("таблица — отдельным блоком с выравниванием и ячейками-строками TipTap", () => {
    const blocks = chatBlocks("До\n\n| a | b |\n|:--|--:|\n| **x** | y |\n\nПосле");
    expect(blocks.map((b) => b.type)).toEqual(["doc", "table", "doc"]);
    const t = blocks[1] as any;
    expect(t.align).toEqual(["leading", "trailing"]);
    expect(t.header[0][0].text).toBe("a");
    expect(t.rows[0][0][0]).toMatchObject({ text: "x", marks: [{ type: "bold" }] });
  });

  it("виджет, tf-json и html — своими блоками; код остаётся текстом", () => {
    const text = "```widget\n{\"type\":\"metrics\"}\n```\n```tf-json\n{\"ok\":true}\n```\n```html\n<b>1</b>\n```\n```bash\nls\n```";
    expect(chatBlocks(text)).toMatchObject([
      { type: "widget", json: '{"type":"metrics"}' },
      { type: "structured_json", json: '{"ok":true}' },
      { type: "html", html: "<b>1</b>" },
      { type: "doc" },
    ]);
  });

  it("command-panel: сервер сам собирает html-панель из команды и подписи", () => {
    const [b] = chatBlocks("```command-panel\n{\"command\":\"sudo pacman -S xorg-server-xvfb\",\"label\":\"Установить\"}\n```") as any[];
    expect(b.type).toBe("html");
    expect(b.html).toContain("sudo pacman -S xorg-server-xvfb");
    expect(b.html).toContain("TaskFlow.runCommand");
    expect(b.html).toContain("Установить");
    const [plain] = chatBlocks("```command-panel\nls -la\n```") as any[];
    expect(plain.html).toContain("ls -la");
    expect(plain.html).toContain("<!--tf-flat-->");
    expect(plain.html).toContain("Вывод появится здесь");
  });

  it("command-panel: пачка через && разбивается на кнопки, конвейер отклоняется", () => {
    const [split] = chatBlocks("```command-panel\n{\"command\":\"git add a && git commit -m x\",\"label\":\"Коммит\"}\n```") as any[];
    expect(split.html.match(/data-c=/g)).toHaveLength(2);
    expect(split.html).not.toContain("Одна команда за раз");
    const [bad] = chatBlocks("```command-panel\n{\"command\":\"ls | head\",\"label\":\"Конвейер\"}\n```") as any[];
    expect(bad.html).not.toContain("data-c=");
    expect(bad.html).toContain("Одна команда за раз");
  });

  it("command-panel: quoted grep pattern is one command, invalid JSON never executes", () => {
    const src = "Проверяем журнал.\n\n```command-panel\n" + JSON.stringify({command:"grep -Hn -E '21st|fetch failed' log.txt",label:"Поиск ошибок"}) + "\n```";
    const panel = chatBlocks(src).find(b=>b.type==="html") as any;
    expect(panel.html).toContain("data-c=");
    const split = chatBlocks("```command-panel\n" + JSON.stringify({command:"printf '%s' 'a;b' && pwd"}) + "\n```")[0] as any;
    expect(split.html.match(/data-c=/g)).toHaveLength(2);
    const invalid = chatBlocks("```command-panel\n{bad json\n```")[0] as any;
    expect(invalid.html).not.toContain('data-c=');
    const plainChain = chatBlocks("```command-panel\nls | head\n```")[0] as any;
    expect(plainChain.html).not.toContain('data-c=');
  });

  it("command-panel: массив команд — ряд кнопок и одно окно вывода", () => {
    const [b] = chatBlocks("```command-panel\n[{\"command\":\"ls\",\"label\":\"Первый\"},{\"command\":\"pwd\",\"label\":\"Второй\"}]\n```") as any[];
    expect(b.type).toBe("html");
    expect(b.html.match(/data-c=/g)).toHaveLength(2);
    expect(b.html.match(/id="out"/g)).toHaveLength(1);
  });

  it("незакрытый блок в идущем ответе — заглушка, в готовом — блок как есть", () => {
    expect(chatBlocks("```widget\n{\"type\"", true)).toEqual([{ type: "pending", kind: "widget" }]);
    expect(chatBlocks("```tf-json\n{\"output\"", true)).toEqual([{ type: "structured_json_streaming", json: '{"output"' }]);
    expect(chatBlocks("```widget\n{\"type\"", false)).toEqual([{ type: "widget", json: '{"type"' }]);
  });

  it("пустой текст — нет блоков; кэш отдаёт тот же результат", () => {
    expect(chatBlocks("  \n ")).toEqual([]);
    expect(chatBlocksCached("Текст")).toEqual(chatBlocks("Текст"));
  });

  it("в живом ходе у блока — исходный кусок; готовые сообщения его не несут", () => {
    const text = "Итог:\n```widget\n{\"type\":\"metrics\"}\n```\n| a | b |\n|---|---|\n| 1 | 2 |\nконец";
    const blocks = sourcedChatBlocks(text, true);
    expect(blocks.map((b) => b.type)).toEqual(["doc", "widget", "table", "doc"]);
    expect(blocks.map((b) => b.source)).toEqual(["Итог:", "```widget\n{\"type\":\"metrics\"}\n```", "| a | b |\n|---|---|\n| 1 | 2 |", "конец"]);
    expect(chatBlocks(text).some((b) => "source" in b)).toBe(false);
  });

  it("размеченный текст внутри JSON получает готовые блоки, исходные поля не меняются", () => {
    const envelope = { output: [{ type: "text", text: "**да**" }, { type: "list", items: ["a"] }] };
    const out = withTextBlocks(envelope) as any;
    expect(out.output[0].text).toBe("**да**");
    expect(out.output[0].text_blocks[0].type).toBe("doc");
    expect(out.output[1].text_blocks).toBeUndefined();
    expect((withTextBlocks({ summary: "итог", note_id: "n" }, ["summary"]) as any).summary_blocks[0].type).toBe("doc");
    expect((withTextBlocks({ summary: "итог" }) as any).summary_blocks).toBeUndefined();
    expect(withTextBlocks(null)).toBeNull();
    expect(envelope.output[0]).not.toHaveProperty("text_blocks");
  });

  it("виджет и tf-json в ответе несут блоки для body и текстовых блоков", () => {
    const [w] = chatBlocks("```widget\n{\"type\":\"card\",\"body\":\"**жирно**\"}\n```");
    expect(JSON.parse((w as any).json).body_blocks[0].type).toBe("doc");
    expect(jsonWithTextBlocks("{не json")).toBe("{не json");
  });

  it("текст роли для владельца — как AgentTextSanitizer в iOS", () => {
    expect(ownerText("changes_requested:  D1 нужен taskflow_plan_request")).toBe("D1 нужен команда добавить слот в план");
    expect(ownerText("обычный текст")).toBe("обычный текст");
  });

  it("подготовка: вопрос и результаты направлений получают блоки", () => {
    const out = preparationWithBlocks({ question: "Что **важнее**?", card: { preparation: { question: "q", workstreams: [{ key: "a", result: "- пункт" }] } } });
    expect(out.question_blocks[0].type).toBe("doc");
    expect(out.card.preparation.question_blocks[0].type).toBe("doc");
    expect(out.card.preparation.workstreams[0].result_blocks[0].type).toBe("doc");
    expect(preparationWithBlocks(null)).toBeNull();
  });

  it("недельная сводка: приветствие и пункты списков — с блоками", () => {
    const out = weeklySummaryWithBlocks({ greeting: "**Привет**", accomplishments: ["a", "b"], next_week_focus: [], productivity_score: 50 }) as any;
    expect(out.greeting_blocks[0].type).toBe("doc");
    expect(out.accomplishments_blocks).toHaveLength(2);
    expect(out.next_week_focus_blocks).toEqual([]);
    expect(out.productivity_score).toBe(50);
  });
});

// Thin client: task text is prepared on the server, including the editor document.
import * as chatBlockModule from "../src/lib/chatBlocks.js";
describe("taskTextWithBlocks", () => {
  it("prepares task description, marks and tables without changing source fields", () => {
    const task = { title: "**Title**", description: "**Done**\n\n| A | B |\n|---|---|\n| 1 | 2 |" };
    const result = (chatBlockModule as any).taskTextWithBlocks?.(task);
    expect(result?.description_blocks?.map((block: any) => block.type)).toEqual(["doc", "table"]);
    expect(result?.title_document?.content?.[0]?.content?.[0]?.marks).toEqual([{ type: "bold" }]);
    expect(result?.description_document?.content?.some((node: any) => node.type === "table")).toBe(true);
    expect(result?.title).toBe(task.title);
    expect(result?.description).toBe(task.description);
  });
  it("prepares an empty description without inventing text", () => {
    const result = (chatBlockModule as any).taskTextWithBlocks?.({ title: "A", description: null });
    expect(result?.description_blocks).toEqual([]);
    expect(result?.description_document?.type).toBe("doc");
  });
});
