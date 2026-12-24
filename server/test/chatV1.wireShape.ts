// Страж единственной формы текста на проводе v1 (общий помощник тестов).
//
// Владелец решил: markdown — это и есть представление текста, телефон рисует
// его сам. Значит, на проводе не должно быть второй, заранее разложенной
// сервером разметки: ни в блоках событий, ни в снимках сообщений. Помощник
// обходит значение целиком и находит любой ключ `render_blocks`, где бы он ни
// лежал, — чтобы дуальность не вернулась молча и не проскочила мимо точечного
// теста.

import { expect } from "vitest";

/** Все пути, где встречается ключ `render_blocks`; пустой список — чисто. */
export function renderBlocksPaths(value: unknown): string[] {
  const found: string[] = [];
  const stack: Array<{ node: unknown; path: string }> = [{ node: value, path: "$" }];

  while (stack.length > 0) {
    const { node, path } = stack.pop()!;
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      node.forEach((item, index) => stack.push({ node: item, path: `${path}[${index}]` }));
      continue;
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === "render_blocks") found.push(`${path}.${key}`);
      stack.push({ node: child, path: `${path}.${key}` });
    }
  }

  return found;
}

/** Проверка: нигде в значении нет второй формы текста. */
export function expectNoRenderBlocks(value: unknown, label = "значение v1"): void {
  expect(renderBlocksPaths(value), `${label}: найден render_blocks`).toEqual([]);
}
