/**
 * Журнал смысла чата (владелец 02.12.2026).
 *
 * Зачем: сжатие контекста пересказывает историю «своими словами» и при каждом
 * проходе теряет часть причинно-следственных связей — почему решили так, что
 * отвергли, что осталось открытым. Владелец попросил обратное: вести журнал, в
 * котором остаются основные тезисы и связи решений, чтобы сжатие не съедало
 * суть работы, а сам журнал потом стал сырьём для памяти роли.
 *
 * Здесь только правила формы — без базы и без модели:
 *   • `normalizeEssence` — привести запись к читаемому виду и ограничить длину;
 *   • `essencePromptBlock` — собрать блок для системного промпта: последние
 *     записи, старые выбрасываются первыми, общий размер ограничен.
 *
 * Хранение — `runtime/essenceJournal.ts`, запись — в точке успешного сжатия.
 */

/** Сколько символов одной записи держим: сводка сжатия длиннее не бывает полезной. */
export const ESSENCE_MAX_CHARS = 6_000;
/** Сколько последних записей попадает в промпт и сколько символов на блок. */
export const ESSENCE_PROMPT_LIMIT = 6;
export const ESSENCE_PROMPT_MAX_CHARS = 2_500;

/**
 * Привести сводку к виду записи журнала. `null` — записывать нечего.
 *
 * Начало важнее конца: тезисы и решения обычно в первых строках сводки, поэтому
 * при обрезке хвост уходит, а не голова.
 */
export function normalizeEssence(summary: string, maxChars = ESSENCE_MAX_CHARS): string | null {
  const lines = String(summary ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .filter((line, index, all) => !(line.trim() === "" && (all[index - 1] ?? "").trim() === ""));
  const text = lines.join("\n").trim();
  if (!text) return null;
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars).trimEnd()}\n… (запись обрезана)`;
}

/** Дата записи в коротком виде: `02.12 03:10`. */
function shortStamp(createdAt: string): string {
  const match = String(createdAt ?? "").match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (!match) return "";
  const [, , month, day, hour, minute] = match;
  return `${day}.${month} ${hour}:${minute}`;
}

const ESSENCE_BLOCK_HEADER =
  "## Журнал решений этого чата\n" +
  "Это записи прошлых ходов: принятые решения и их причины. Они старше истории " +
  "выше и переживают сжатие контекста — держись их, если история обрывается.";

/**
 * Какие записи реально попадут в промпт (владелец 02.12.2026: «растёт до
 * потолка, потом вытесняется в память»).
 *
 * Одна функция на два потребителя — промпт и вытеснение: если бы правил было
 * два, «что в контексте» и «что уже в памяти» разъехались бы, и одни и те же
 * тезисы жили бы в обоих местах или пропадали совсем.
 */
export function selectEssenceForPrompt<T extends { createdAt: string; summary: string }>(
  entries: T[],
  options: { limit?: number; maxChars?: number } = {},
): T[] {
  const limit = options.limit ?? ESSENCE_PROMPT_LIMIT;
  const maxChars = options.maxChars ?? ESSENCE_PROMPT_MAX_CHARS;
  const usable = entries
    .map((entry) => ({ entry, at: shortStamp(entry.createdAt), text: normalizeEssence(entry.summary) ?? "" }))
    .filter((row) => row.text)
    .slice(-limit);
  if (!usable.length) return [];
  const render = () => usable.map((row) => `- ${row.at ? `[${row.at}] ` : ""}${row.text}`);
  // Старые записи выбрасываем первыми, если блок не влезает.
  while (usable.length > 1 && ESSENCE_BLOCK_HEADER.length + render().join("\n").length > maxChars) {
    usable.shift();
  }
  return usable.map((row) => row.entry);
}

/**
 * Блок журнала для системного промпта. Пустая строка — если журнала нет:
 * промпт не должен пухнуть от пустых заголовков.
 */
export function essencePromptBlock(
  entries: Array<{ createdAt: string; summary: string }>,
  options: { limit?: number; maxChars?: number } = {},
): string {
  const maxChars = options.maxChars ?? ESSENCE_PROMPT_MAX_CHARS;
  const visible = selectEssenceForPrompt(entries, options);
  if (!visible.length) return "";
  const rendered = visible.map(
    (entry) => `- ${(() => { const at = shortStamp(entry.createdAt); return at ? `[${at}] ` : ""; })()}${normalizeEssence(entry.summary) ?? ""}`,
  );
  const block = [ESSENCE_BLOCK_HEADER, ...rendered].join("\n");
  return block.length > maxChars ? block.slice(0, maxChars).trimEnd() : block;
}
