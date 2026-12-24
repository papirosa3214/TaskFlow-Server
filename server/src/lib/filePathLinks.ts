// Путь к файлу в ответе роли — нажимаемая ссылка на просмотр файла
// (владелец 01.12.2026: «сделаем как положено»).
//
// Правило одно и на сервере: роль пишет путь обычным текстом (`src/a.ts:12`,
// `/home/taskflow/…/b.md`), сервер в готовых блоках размечает его ссылкой со
// схемой `filepath:`, телефон только рисует готовое и по тапу открывает свой
// экран файла. Телефон не угадывает путь и не решает, что считать файлом.
//
// Почему своя схема, а не `file://`: `file://` система открывает своим
// обработчиком (на телефоне он бесполезен), а путь в ответе бывает
// относительным — его разрешает сервер по известным корням. `filepath:`
// система не перехватывает, поэтому тап по чипу не уходит в Safari.
//
// Вид цели: `filepath:<путь>[:<строка>]`. Диапазон (`a.ts:12-15`) схлопывается
// до первой строки: экран показывает файл целиком, номер нужен подписи.

import type { Node } from "./markdownToTiptap.js";

export const FILE_LINK_SCHEME = "filepath:";

/** Абсолютный путь: `/…/name.ext`, не частица слова и не `//host`. */
const ABSOLUTE = /(?<![\p{L}\p{N}._/-])\/(?!\/)[^\s`"'«»()<>\]*]*\.[\p{L}\p{N}]{1,8}(?::\d+(?:-\d+)?)?/gu;

/** Относительный путь: хотя бы одна папка и расширение (`src/a.ts`). */
const RELATIVE = /(?<![\p{L}\p{N}._/-])(?:[\p{L}\p{N}._@+-]+\/)+[\p{L}\p{N}._@+-]+\.\p{L}{1,8}(?::\d+(?:-\d+)?)?/gu;

/** Путь и первая строка из совпадения: `src/a.ts:12-15` → [путь, 12]. */
export function pathAndLine(token: string): { path: string; line: number | null } {
  const m = /^(.*?)(?::(\d+)(?:-\d+)?)?$/.exec(token);
  const path = (m?.[1] ?? token).trim();
  const line = m?.[2] ? Number(m[2]) : null;
  return { path, line: line && line > 0 ? line : null };
}

/** Href ссылки на файл: `filepath:src/a.ts:12`. */
export function fileHref(path: string, line: number | null): string {
  return FILE_LINK_SCHEME + path + (line ? ":" + line : "");
}

/** Href обратно в путь и строку; не наша схема — null. */
export function parseFileHref(href: string): { path: string; line: number | null } | null {
  if (!href.startsWith(FILE_LINK_SCHEME)) return null;
  const { path, line } = pathAndLine(href.slice(FILE_LINK_SCHEME.length));
  return path ? { path, line } : null;
}

function hasLink(node: Node): boolean {
  return Boolean(node.marks?.some((m) => m.type === "link"));
}

/** Текст с размеченными путями; путей нет — null. */
function markedText(text: string): Node[] | null {
  const hits: Array<{ start: number; end: number; href: string }> = [];
  for (const re of [ABSOLUTE, RELATIVE]) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const start = m.index;
      const end = start + m[0].length;
      if (hits.some((h) => start < h.end && end > h.start)) continue;
      const { path, line } = pathAndLine(m[0]);
      if (!path.includes("/")) continue;
      hits.push({ start, end, href: fileHref(path, line) });
    }
  }
  if (!hits.length) return null;
  hits.sort((a, b) => a.start - b.start);
  const out: Node[] = [];
  let at = 0;
  for (const hit of hits) {
    if (hit.start > at) out.push({ type: "text", text: text.slice(at, hit.start) });
    out.push({ type: "text", text: text.slice(hit.start, hit.end), marks: [{ type: "link", attrs: { href: hit.href } }] });
    at = hit.end;
  }
  if (at < text.length) out.push({ type: "text", text: text.slice(at) });
  return out;
}

/**
 * Разметить пути ссылками по всему документу.
 *
 * Не трогаем: код в ограде (внутри `codeBlock` ссылок не бывает), готовую
 * ссылку (`https://…`, `note://…`, наш же `filepath:`) и текст без путей.
 * А вот путь в строчных бэктиках размечаем: роль пишет путь как `src/a.ts:14`,
 * и без этого правила не открывался ни один чип — весь текст был в code-узле
 * (разбор 01.12.2026, владелец: «ни одна не открывается»).
 * Начертание родителя (жирный, курсив) переходит на куски пути.
 */
export function withFileLinks(doc: Node): Node {
  const walk = (node: Node): Node[] => {
    if (node.type === "codeBlock") return [node];
    if (node.type === "text") {
      if (!node.text || hasLink(node)) return [node];
      const parts = markedText(node.text);
      if (!parts) return [node];
      // `code` в родителе не мешает: путь остаётся кодом и получает ссылку.
      const parentMarks = (node.marks ?? []).filter((m) => m.type !== "link");
      if (!parentMarks.length) return parts;
      return parts.map((part) => ({ ...part, marks: [...(part.marks ?? []), ...parentMarks] }));
    }
    if (!node.content?.length) return [node];
    const content = node.content.flatMap(walk);
    return [{ ...node, content }];
  };
  const [root] = walk(doc);
  return root;
}

/** То же для готового набора прогонов (ячейка таблицы, строка списка). */
export function withFileLinksInRuns(nodes: Node[]): Node[] {
  const content = withFileLinks({ type: "doc", content: nodes }).content ?? nodes;
  return content;
}
