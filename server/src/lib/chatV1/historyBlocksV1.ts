// Готовые блоки v1 по сохранённой строке истории чата.
//
// Одна обязанность: взять текст записи из `chat_messages` и отдать такой же
// набор блоков, какой телефон получает в живом потоке v1, — чтобы виджеты и
// html из истории рисовались теми же компонентами, что живой ответ, а не
// оставались сырой оградой в тексте.
//
// Своего разбора здесь нет: раскладка на отрезки — это `markdownSegmentsV1`,
// тот же код, что и в живом потоке (`chatV1Live.ts`). Он разбирает ограду
// существующим `chatBlocks.ts` и отдаёт номер виджета (`widget_index`) тем же
// правилом, что `chatChecklist.ts`, поэтому второго правила нет ни здесь, ни
// на телефоне.
//
// Отличие от живого потока одно: ревизий и дельт у истории нет. Каждый блок
// отдаётся сразу готовым — `status: "complete"`, `revision: 1`.
//
// Идентификаторы блоков детерминированы порядком (`history-1`, `history-2`, …):
// в сохранённой строке журнала блоков нет, а восстанавливать их по содержимому
// незачем — телефону нужен только устойчивый ключ внутри сообщения.
//
// Разметка текста. Текстовый блок несёт те же готовые блоки (`text_blocks`),
// что и живой поток (владелец 19.11.2026, «тонкий клиент без нагрева»):
// текст строки не меняется, поэтому разбор кэшируется в `chatBlocksCached`.
// Без этого восстановленный снимок терял разметку, и текст разбирался на
// телефоне заново — вторым правилом.
//
// Стоимость. Сначала быстрая проверка `includes`: в строке без ограды виджета
// или html разбирать нечего — сразу один текстовый блок. Иначе — один разбор
// текста; `historyBlocksV1Cached` кладёт результат в кэш по тексту, как это
// делает `chatBlocksCached`, чтобы история из сотен строк не переразбиралась
// на каждый запрос.

import { chatBlocksCached } from "../chatBlocks.js";
import { markdownSegmentsV1 } from "./markdownSegmentsV1.js";

import type { BlockV1 } from "./blockTypes.js";

/** Признаки ограды, ради которой вообще стоит разбирать текст. */
const FENCE_HINTS = ["```openui", "```widget", "```tf-widget", "```html", "```artifact"];

/** Есть ли в тексте ограда, которую v1 отдаёт отдельным блоком. */
function hasFence(text: string): boolean {
  return FENCE_HINTS.some((hint) => text.includes(hint));
}

/**
 * Блоки v1 сохранённой строки истории: текст, виджеты и html.
 *
 * Пустой текст — пустой массив блоков. Текст без оград — один текстовый блок
 * без разбора.
 *
 * @throws TypeError — если `text` не строка (проверка в `markdownSegmentsV1`).
 */
export function historyBlocksV1(text: string): BlockV1[] {
  if (typeof text !== "string") throw new TypeError("text: must be a string");
  if (!text.trim()) return [];

  const segments = hasFence(text) ? markdownSegmentsV1(text, true) : [{ kind: "text" as const, markdown: text }];

  return segments.map((segment, index): BlockV1 => {
    const base = {
      block_id: `history-${index + 1}`,
      revision: 1,
      status: "complete" as const,
    };
    if (segment.kind === "widget") {
      return {
        ...base,
        type: "widget",
        component: segment.component,
        props: segment.props,
        widget_index: segment.widget_index,
      };
    }
    if (segment.kind === "html") {
      return { ...base, type: "html", html: segment.html };
    }
    return {
      ...base,
      type: "text",
      format: "markdown",
      content: segment.markdown,
      text_blocks: chatBlocksCached(segment.markdown),
    };
  });
}

const CACHE_LIMIT = 500;

const cache = new Map<string, BlockV1[]>();

/**
 * То же, но с кэшем по тексту записи: у истории одна и та же строка
 * запрашивается на каждый загруз ленты.
 */
export function historyBlocksV1Cached(text: string): BlockV1[] {
  const hit = cache.get(text);
  if (hit) return hit;
  const blocks = historyBlocksV1(text);
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
  cache.set(text, blocks);
  return blocks;
}
