import { describe, expect, it } from "vitest";
import { chatBlocks } from "../src/lib/chatBlocks.js";
import { markdownToTiptap } from "../src/lib/markdownToTiptap.js";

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

// Владелец 20.11.2026: «ссылки пропали» — голые адреса в ответе роли должны быть ссылками.
describe("ответ роли в чате: голые адреса — нажимаемые ссылки", () => {
  it("адрес посреди предложения и в списке; точка и скобка в конце остаются текстом", () => {
    const [b] = chatBlocks("ECSA 2024 — https://rebekkaa.github.io/files/2024_ECSA.pdf. Решает проблемы.\n\n- см. (https://example.com/a_b_c) тут");
    expect(links((b as any).doc)).toEqual([
      { text: "https://rebekkaa.github.io/files/2024_ECSA.pdf", href: "https://rebekkaa.github.io/files/2024_ECSA.pdf" },
      { text: "https://example.com/a_b_c", href: "https://example.com/a_b_c" },
    ]);
  });

  it("скобочная ссылка и код не удваиваются", () => {
    const [b] = chatBlocks("[PR #12](https://github.com/o/r/pull/12) и `https://x.dev/y`");
    expect(links((b as any).doc)).toEqual([{ text: "PR #12", href: "https://github.com/o/r/pull/12" }]);
  });

  it("заметки и отчёты читаются как раньше: адрес остаётся текстом", () => {
    expect(links(JSON.parse(markdownToTiptap("см. https://example.com/a")))).toEqual([]);
  });
});
