// Разложение накопленного markdown живого ответа на отрезки блоков v1.
//
// Одна обязанность: сказать, из каких блоков сейчас состоит текст, который
// модель уже написала. Своего разбора ограды здесь нет — он берётся у
// существующего `sourcedChatBlocks` из `chatBlocks.ts` (тот же разбор, что и на
// старом проводе): `doc`/`table` и прочее остаются текстом, закрытая ограда
// ```widget / ```tf-widget становится виджетом, закрытая ```html / ```artifact —
// html-страницей, незакрытая — остаётся незакрытым текстом (в
// `sourcedChatBlocks` это `pending`, отдельного блока у неё нет).
//
// Номер виджета. У каждого виджета на проводе есть `widget_index` — серверный
// номер в сообщении, тот же, которым `chatChecklist.ts` адресует виджет
// (`String(position)`): 0-based, каждая ограда занимает номер, композит
// `_composite` — по номеру на часть, неразобранный JSON — тоже номер. Считается
// он здесь, где режется ограда, и один раз на весь провод: живой поток и
// история берут его из этого же отрезка, поэтому на телефоне второго правила
// нет. Раскладку композита задаёт `canonicalizeWidget` — та же функция, по
// которой считает `chatChecklist.ts`; второго правила композита нет.
//
// Границы, которые важны для провода v1:
//   - виджет — не текст: `component` = поле `type` JSON виджета, `props` = сам
//     JSON виджета как объект. Готовой раскладки (`text_blocks`, `render_blocks`)
//     в `props` нет: `jsonWithTextBlocks` из `chatBlocks.ts` здесь не
//     применяется, иначе сервер снова готовил бы разметку для телефона;
//   - виджет без непустого `type` и виджет с битым JSON виджетом не
//     выпускается: ограда остаётся текстом, содержимое владельца не теряется;
//     номер такая ограда всё равно занимает, чтобы адрес следующего виджета
//     не съехал;
//   - композит `_composite` выпускается отдельным виджетом на часть с
//     подряд идущими номерами (в том же порядке, что у `chatChecklist.ts`);
//   - пустой html (только пробелы) страницей не становится: ограда остаётся
//     текстом по той же причине;
//   - соседние текстовые отрезки склеиваются, чтобы «текст, затем незакрытая
//     ограда» оставалось одним текстовым блоком, а не двумя;
//   - функция чистая: вход не мутируется, отрезки — новые объекты.

import { legacyOpenUISlotCount, isOpenUIFence } from "../openUI.js";
import { sourcedChatBlocks } from "../chatBlocks.js";

import { canonicalizeWidget } from "../widgetNormalize.js";

import { isPlainObject } from "./jsonValue.js";

/** Отрезок живого ответа: текст (markdown как есть), виджет или html-страница. */
export type LiveSegmentV1 =
  | { kind: "text"; markdown: string }
  | {
      kind: "widget";
      component: string;
      props: { [key: string]: unknown };
      /** Серверный номер виджета в сообщении: как адресует `chatChecklist.ts`. */
      widget_index: number;
    }
  | { kind: "html"; html: string };

/** Части виджета из ограды: одна часть или раскладка композита. */
interface WidgetPart {
  component: string;
  props: { [key: string]: unknown };
}

/** Тело ограды из её исходного куска: первая и последняя строки — маркеры. */
function fenceBody(source: string): string {
  const lines = source.split("\n");
  const closed = lines.length >= 2 && lines[lines.length - 1].trim().startsWith("```");
  return lines.slice(1, closed ? lines.length - 1 : lines.length).join("\n");
}

/**
 * Части виджета из куска ограды — ровно столько, сколько номеров занимает
 * ограда: одна часть, раскладка `_composite` или одна «битая». Раскладку
 * задаёт `canonicalizeWidget` — по нему же считает `chatChecklist.ts`.
 * `parts` — null, если JSON не разобрался или это не JSON-объект.
 */
function widgetPartsOf(source: string): WidgetPart[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fenceBody(source));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const canonical = canonicalizeWidget(parsed) ?? parsed;
  const composite = (canonical as { _composite?: unknown })._composite;
  const blocks = Array.isArray(composite) ? composite : [parsed];

  const parts: WidgetPart[] = [];
  for (const block of blocks) {
    if (!isPlainObject(block)) return null;
    const component = typeof block.type === "string" ? block.type.trim() : "";
    parts.push({ component, props: block as { [key: string]: unknown } });
  }
  return parts;
}

/** HTML страницы из разобранной ограды; null — ограда остаётся текстом. */
function htmlOf(block: { html?: unknown }): string | null {
  const html = typeof block.html === "string" ? block.html : "";
  return html.trim().length === 0 ? null : html;
}

/**
 * Кусок текста без открытой на конце ограды.
 *
 * Пока ответ идёт, ограда может быть ещё не закрыта — и её язык может быть
 * не дописан (````htm`). Кроме известной ограды tf-json, такой хвост
 * в ленту не идёт: иначе он стал бы
 * текстовым блоком и остался им навсегда, когда ограда закроется. В
 * завершённом ответе (`final`) хвост не отрезается — он и есть текст.
 */
function withoutOpenFence(text: string): string {
  const lines = text.split("\n");
  let open = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].trim().startsWith("```")) continue;
    open = open < 0 ? index : -1;
  }
  if (open < 0) return text;
  if (open < lines.length - 1 && ["```tf-json", "```openui-swift"].includes(lines[open].trim().toLowerCase())) return text;
  return lines.slice(0, open).join("\n");
}

/** Добавить текст к последнему отрезку, если он тоже текст. */
function isPhoneProgram(text: string): boolean {
  return /^[ \t]*```openui-swift[ \t]*\n/i.test(text);
}

function pushText(segments: LiveSegmentV1[], markdown: string): void {
  const last = segments[segments.length - 1];
  if (last && last.kind === "text" && !isPhoneProgram(last.markdown) && !isPhoneProgram(markdown)) {
    segments[segments.length - 1] = { kind: "text", markdown: `${last.markdown}\n${markdown}` };
    return;
  }
  segments.push({ kind: "text", markdown });
}

/** Ограда виджета, которую ещё не закрыли: номер она занимает, блоком нет. */
function isWidgetFence(block: { type: string; kind?: unknown }): boolean {
  return block.type === "widget" || (block.type === "pending" && block.kind === "widget");
}

/**
 * Отрезки блоков для накопленного markdown.
 *
 * Пока ответ идёт (`final` = false), только известная ограда tf-json
 * получает живую разметку. Остальные не показываются как текст: иначе он останется сырым
 * ```` ```html ```` в ленте, если ограда закрылась в уже открытом текстовом
 * блоке. В завершённом ответе (`final` = true) она остаётся текстом.
 *
 * @throws TypeError — если `text` не строка.
 */
export function markdownSegmentsV1(text: string, final = false): LiveSegmentV1[] {
  if (typeof text !== "string") throw new TypeError("text: must be a string");

  const segments: LiveSegmentV1[] = [];
  /** Сколько номеров виджетов уже заняли предыдущие ограды. */
  let widgetIndex = 0;

  const blocks=sourcedChatBlocks(final ? text : withoutOpenFence(text), true);
  let laterWidget=blocks.length-1;
  while(laterWidget>=0&&!isWidgetFence(blocks[laterWidget]))laterWidget--;
  for (const [index,block] of blocks.entries()) {
    if(isOpenUIFence(block.source)){
      if(index<laterWidget && /\n[ \t]*```[ \t]*$/.test(block.source))
        widgetIndex+=legacyOpenUISlotCount(fenceBody(block.source));
      pushText(segments,block.source.replace(/^[^\n]*/,"```text"));
      continue;
    }
    if (isWidgetFence(block)) {
      // Номера занимает каждая ограда виджета, даже если блоком она не станет:
      // битый JSON и ограда без `type` — тоже номер (так считает chatChecklist).
      const parts = block.type === "widget" ? widgetPartsOf(block.source) : null;
      if (parts && parts.every((part) => part.component)) {
        parts.forEach((part, offset) => {
          segments.push({
            kind: "widget",
            component: part.component,
            props: part.props,
            widget_index: widgetIndex + offset,
          });
        });
        widgetIndex += parts.length;
        continue;
      }
      // Malformed widget JSON still occupies a slot.
      widgetIndex += parts ? parts.length : 1;
      // Дальше — прежний путь: битая ограда и ограда без `type` остаются текстом.
    }

    const html = block.type === "html" ? htmlOf(block) : null;
    if (html !== null) {
      segments.push({ kind: "html", html });
      continue;
    }
    // Ограда, которую ещё дописывают: в ленту её сырой текст не идёт.
    if (block.type === "pending" && !final) continue;
    pushText(segments, block.source);
  }
  return segments;
}
