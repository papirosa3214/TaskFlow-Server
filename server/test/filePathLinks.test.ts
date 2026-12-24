// Путь к файлу в ответе роли — ссылка на просмотр файла (владелец 01.12.2026).
import { describe, expect, it } from "vitest";
import { chatBlocks } from "../src/lib/chatBlocks.js";
import { parseFileHref, fileHref, pathAndLine } from "../src/lib/filePathLinks.js";

const links = (doc: unknown): Array<{ text: string; href: string }> => {
  const out: Array<{ text: string; href: string }> = [];
  const walk = (n: any) => {
    const link = n?.marks?.find((m: any) => m.type === "link");
    if (link) out.push({ text: n.text, href: link.attrs.href });
    for (const c of n?.content ?? []) walk(c);
  };
  walk(doc);
  return out;
};

const textOf = (doc: any): string => {
  if (typeof doc?.text === "string") return doc.text;
  return (doc?.content ?? []).map(textOf).join("");
};

describe("путь к файлу в ответе роли — ссылка filepath:", () => {
  it("относительный путь со строкой и абсолютный путь становятся ссылками", () => {
    const [b] = chatBlocks("Правлю src/lib/chatBlocks.ts:77 и /home/taskflow/Projects/New-Todoist-live/server/src/index.ts.");
    expect(links((b as any).doc)).toEqual([
      { text: "src/lib/chatBlocks.ts:77", href: "filepath:src/lib/chatBlocks.ts:77" },
      { text: "/home/taskflow/Projects/New-Todoist-live/server/src/index.ts", href: "filepath:/home/taskflow/Projects/New-Todoist-live/server/src/index.ts" },
    ]);
  });

  it("текст не теряется: склейка прогонов даёт исходную строку", () => {
    const source = "Файл src/a/b.md:15 и ещё текст";
    const [b] = chatBlocks(source);
    expect(textOf((b as any).doc)).toBe(source);
  });

  it("готовая ссылка и код в ограде не перебиваются", () => {
    const blocks = chatBlocks("[PR](https://github.com/o/r) и note://abc");
    expect(links((blocks[0] as any).doc)).toEqual([{ text: "PR", href: "https://github.com/o/r" }]);
    const code = chatBlocks("```ts\nconst p = 'src/a.ts';\n```");
    expect(JSON.stringify(code)).not.toContain("filepath:");
  });

  it("ячейка таблицы тоже получает ссылку", () => {
    const [b] = chatBlocks("| файл |\n| --- |\n| src/lib/x.ts |");
    expect(links({ content: (b as any).header[0] })).toEqual([]);
    expect(links({ content: (b as any).rows?.[0]?.[0] ?? [] })).toEqual([{ text: "src/lib/x.ts", href: "filepath:src/lib/x.ts" }]);
  });

  it("путь без папки и не-расширение остаются текстом", () => {
    expect(links(chatBlocks("см. README")[0] as any)).toEqual([]);
    expect(links(chatBlocks("итого 3.5 из 4.0")[0] as any)).toEqual([]);
  });
});

describe("href ссылки на файл", () => {
  it("собирается и разбирается обратно, диапазон схлопывается до первой строки", () => {
    expect(fileHref("src/a.ts", 12)).toBe("filepath:src/a.ts:12");
    expect(parseFileHref("filepath:src/a.ts:12")).toEqual({ path: "src/a.ts", line: 12 });
    expect(parseFileHref("filepath:/abs/b.md")).toEqual({ path: "/abs/b.md", line: null });
    expect(parseFileHref("https://x.dev/a")).toBeNull();
    expect(pathAndLine("a.ts:12-15")).toEqual({ path: "a.ts", line: 12 });
  });

  // Роль пишет путь в бэктиках (`src/a.ts:14`) — так требовал формат ответа.
  // До 01.12.2026 такой путь оставался code-узлом без ссылки, и у владельца не
  // открывался ни один чип.
  it("путь в строчных бэктиках тоже становится ссылкой", () => {
    const blocks = chatBlocks("Правка в `src/runtime/thrashGuard.ts:14` и git log");
    const json = JSON.stringify(blocks);
    expect(json).toContain("filepath:src/runtime/thrashGuard.ts:14");
    // Код без пути в бэктиках остаётся кодом.
    expect(json).toContain('"type":"code"');
  });
});
