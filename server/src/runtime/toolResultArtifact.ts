// Предел одного результата инструмента (этап 2 плана контекста, владелец
// 30.11.2026: «один toolResult 802k символов»).
//
// Гигиена контекста (contextHygiene) режет только СТАРЫЕ выводы: последние
// шесть результатов и вся свежая часть уходят в модель целиком. Один удачный
// `host_bash` или выгрузка JSON на 802k символов входит в окно в том же ходе,
// и следующий запрос уже не помещается.
//
// Здесь: большой текстовый вывод заменяется короткой сводкой, полный текст
// лежит в контролируемом хранилище с квотой и сроком хранения.
//
// Что намеренно НЕ делаем:
//   • не выдаём обрезанный JSON за валидный: сводка начинается с пометки,
//     поэтому `JSON.parse` на ней падает, а не возвращает половину структуры;
//   • не утверждаем, что полный вывод доступен, если запись не удалась;
//   • не обещаем роли чтение, которого у неё пока нет (инструмент чтения
//     артефакта — отдельный шаг): сводка прямо говорит, что читать нельзя;
//   • не трогаем нетекстовые блоки (картинки, файлы) — и не делаем вид, что
//     считали их объём;
//   • не даём читать произвольный путь: id — только hex, файл берётся из
//     каталога артефактов.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Предел текстовой части одного вывода (символы). Не больше потолка стартового
 * контекста в символах: 16 000 символов кириллицы — это примерно 6–8 тысяч
 * токенов, то есть один прошедший вывод не съедает окно хода сам по себе.
 */
export const TOOL_RESULT_MAX_CHARS = 16_000;

/** Сколько символов начала и конца сохраняем рядом со сводкой. */
export const TOOL_RESULT_EDGE_CHARS = 2_000;

/**
 * Сколько «символов» бюджета стоит одна картинка. 4800 — та же оценка, которой
 * пользуется Pi при подсчёте контекста (core/compaction): провайдер сжимает
 * изображение, и токены считаются за картинку, а не за длину base64. Считать
 * сырые байты base64 значило бы штрафовать нормальную картинку как мегабайт
 * текста.
 */
export const TOOL_RESULT_IMAGE_CHARS = 4_800;

/** Сколько символов отдаём за одно адресное чтение. */
export const TOOL_RESULT_READ_CHARS = 8_000;

/** Больше этого за одно чтение не отдаём, даже если просят. */
export const TOOL_RESULT_READ_MAX = 32_000;

/** Срок хранения артефактов и общая квота каталога. */
export const TOOL_RESULT_TTL_DAYS = 7;
export const TOOL_RESULT_QUOTA_BYTES = 512 * 1024 * 1024;

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastPruneAt = 0;

const ID_PATTERN = /^[0-9a-f]{16,64}$/;

export type SavedArtifact = { id: string; path: string; chars: number };

/**
 * Чья это запись. Артефакт вывода принадлежит сессии, которая его создала:
 * роль, чат, задача, сессия. Чужой артефакт не читается — иначе одна роль
 * увидела бы вывод инструмента другой, включая секреты в ответах моста.
 */
export type ArtifactScope = { role?: string; chatId?: string; taskId?: string; sessionId?: string };

export type ArtifactPart = { text: string; offset: number; chars: number; nextOffset: number | null };

export type ArtifactMatch = { offset: number; snippet: string };

/** Каталог артефактов: `TASKFLOW_TOOL_RESULTS_DIR`, иначе состояние пользователя. */
export function artifactsDir(): string {
  const configured = process.env.TASKFLOW_TOOL_RESULTS_DIR?.trim();
  if (configured) return path.resolve(configured);
  return path.join(os.homedir(), ".local", "state", "taskflow-tool-results");
}

function artifactPath(id: string, dir?: string): string {
  if (!ID_PATTERN.test(id)) throw new Error(`некорректный идентификатор артефакта: ${id}`);
  return path.join(dir ?? artifactsDir(), `${id}.txt`);
}

/** Текстовый блок результата — тот же признак, по которому потом режем. */
function textOfBlock(block: any): string | null {
  if (typeof block === "string") return block;
  if (block && typeof block === "object" && typeof block.text === "string") return block.text;
  return null;
}

/**
 * Уборка хранилища: срок хранения и квота. Прибор, который молча растёт,
 * дороже отсутствующего, поэтому уборка вызывается при записи, но не чаще
 * раза в час. Ошибка уборки не мешает сохранению вывода.
 */
export function pruneArtifacts(options: { days?: number; maxBytes?: number; dir?: string; now?: number } = {}): {
  removed: number;
  bytes: number;
} {
  const dir = options.dir ?? artifactsDir();
  const days = options.days ?? TOOL_RESULT_TTL_DAYS;
  const maxBytes = options.maxBytes ?? TOOL_RESULT_QUOTA_BYTES;
  const now = options.now ?? Date.now();
  let removed = 0;
  let bytes = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { removed: 0, bytes: 0 };
  }
  const files: Array<{ path: string; size: number; mtime: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(dir, entry.name);
    try {
      const stat = fs.statSync(file);
      files.push({ path: file, size: stat.size, mtime: stat.mtimeMs });
    } catch {
      /* файл исчез между листингом и stat — не наша печаль */
    }
  }
  const cutoff = now - days * 24 * 60 * 60 * 1000;
  const keep: Array<{ path: string; size: number; mtime: number }> = [];
  for (const file of files) {
    if (file.mtime < cutoff) {
      try {
        fs.rmSync(file.path, { force: true });
        removed += 1;
      } catch {
        keep.push(file);
      }
      continue;
    }
    keep.push(file);
  }
  keep.sort((a, b) => a.mtime - b.mtime);
  for (let index = 0; index < keep.length; index += 1) bytes += keep[index].size;
  // Сначала убираем самые старые, пока не уложимся в квоту.
  for (let index = 0; index < keep.length && bytes > maxBytes; index += 1) {
    try {
      fs.rmSync(keep[index].path, { force: true });
      bytes -= keep[index].size;
      removed += 1;
    } catch {
      /* не смогли — квота уйдёт в следующий раз */
    }
  }
  return { removed, bytes };
}

function pruneIfDue(dir: string): void {
  if (Date.now() - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = Date.now();
  try {
    pruneArtifacts({ dir });
  } catch {
    /* уборка — улучшение, не условие */
  }
}

/**
 * Сохранить полный вывод. Ошибку записи пробрасываем наверх: вызывающий
 * обязан показать её роли, а не молчать про недоступный артефакт.
 */
export function saveToolResult(input: {
  text: string;
  tool?: string;
  operation?: string;
  dir?: string;
  scope?: ArtifactScope;
}): SavedArtifact {
  const dir = input.dir ?? artifactsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = crypto.randomBytes(12).toString("hex");
  const file = path.join(dir, `${id}.txt`);
  fs.writeFileSync(file, input.text, { mode: 0o600 });
  if (input.tool || input.scope) {
    // Служебная карточка рядом: чем вывод сделан (инструмент и операция) и
    // чей он, без содержимого. Без операции 802k по артефакту почти
    // бесполезны, а без области артефакт стал бы читаемым всем.
    try {
      fs.writeFileSync(
        path.join(dir, `${id}.meta.json`),
        JSON.stringify({
          tool: input.tool,
          operation: input.operation ?? null,
          chars: input.text.length,
          saved_at: new Date().toISOString(),
          ...(input.scope ? { scope: input.scope } : {}),
        }),
        { mode: 0o600 },
      );
    } catch {
      /* карточка — удобство, не условие чтения */
    }
  }
  pruneIfDue(dir);
  return { id, path: file, chars: input.text.length };
}

function readFull(id: string, dir?: string): string {
  return fs.readFileSync(artifactPath(id, dir), "utf8");
}

/** Область видимости из служебной карточки; нет карточки — нет и области. */
function scopeOf(id: string, dir?: string): ArtifactScope | null {
  try {
    const raw = fs.readFileSync(artifactPath(id, dir).replace(/\.txt$/, ".meta.json"), "utf8");
    const meta = JSON.parse(raw) as { scope?: ArtifactScope };
    return meta?.scope ?? null;
  } catch {
    return null;
  }
}

/**
 * Доступ к артефакту. Правило простое и закрытое по умолчанию: если у записи
 * есть область, читатель обязан совпасть по всем её полям. Нет области (старый
 * артефакт без карточки) — читаем, как раньше.
 */
/** Scoped chat tools never expose legacy artifacts that lack ownership metadata. */
export function artifactOwnedBy(id:string,scope:ArtifactScope,dir?:string):boolean {
 const owner=scopeOf(id,dir);
 return Boolean(owner?.role && owner.chatId && owner.sessionId &&
  owner.role===scope.role && owner.chatId===scope.chatId && owner.sessionId===scope.sessionId &&
  artifactAccessible(id,scope,dir));
}

export function artifactAccessible(id: string, scope: ArtifactScope | undefined, dir?: string): boolean {
  const owner = scopeOf(id, dir);
  if (!owner) return true;
  if (!scope) return false;
  for (const [key, value] of Object.entries(owner)) {
    if (value === undefined || value === null) continue;
    if ((scope as Record<string, unknown>)[key] !== value) return false;
  }
  return true;
}

/** Кусок вывода по смещению. `nextOffset` — куда идти дальше, `null` — конец. */
export function readArtifact(input: {
  id: string;
  dir?: string;
  offset?: number;
  limit?: number;
  /** Чей читатель: без совпадения с областью записи доступ закрыт. */
  scope?: ArtifactScope;
}): ArtifactPart {
  if (!artifactAccessible(input.id, input.scope, input.dir)) throw new Error("артефакт чужой сессии");
  const text = readFull(input.id, input.dir);
  const offset = Math.max(0, Math.min(input.offset ?? 0, text.length));
  const limit = Math.max(1, Math.min(input.limit ?? TOOL_RESULT_READ_CHARS, TOOL_RESULT_READ_MAX));
  const part = text.slice(offset, offset + limit);
  const end = offset + part.length;
  return { text: part, offset, chars: text.length, nextOffset: end >= text.length ? null : end };
}

/** Поиск по полному выводу: смещение и окно вокруг совпадения. */
export function searchArtifact(input: {
  id: string;
  dir?: string;
  query: string;
  limit?: number;
  scope?: ArtifactScope;
}): {
  chars: number;
  matches: ArtifactMatch[];
} {
  if (!artifactAccessible(input.id, input.scope, input.dir)) throw new Error("артефакт чужой сессии");
  const text = readFull(input.id, input.dir);
  const query = String(input.query ?? "");
  if (!query) return { chars: text.length, matches: [] };
  const limit = Math.max(1, Math.min(input.limit ?? 5, 20));
  const matches: ArtifactMatch[] = [];
  let from = 0;
  while (matches.length < limit) {
    const at = text.indexOf(query, from);
    if (at < 0) break;
    const start = Math.max(0, at - 120);
    const end = Math.min(text.length, at + query.length + 120);
    matches.push({ offset: at, snippet: text.slice(start, end) });
    from = at + query.length;
  }
  return { chars: text.length, matches };
}

/** Блоки, из которых собирается текст: и для счёта, и для резки — одно правило. */
export function textBlocks(content: any[]): Array<{ index: number; text: string }> {
  const out: Array<{ index: number; text: string }> = [];
  content.forEach((block, index) => {
    const text = textOfBlock(block);
    if (text !== null) out.push({ index, text });
  });
  return out;
}

/** Сколько символов несёт результат: текст плюс картинки по оценке Pi. */
export function toolResultChars(result: any): number {
  if (!result || typeof result !== "object") return 0;
  const content = (result as any).content;
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  const text = textBlocks(content).reduce((sum, block) => sum + block.text.length, 0);
  const images = content.filter((block: any) => block?.type === "image").length;
  return text + images * TOOL_RESULT_IMAGE_CHARS;
}

const isJson = (text: string): boolean => {
  const head = text.slice(0, 4_096).trimStart();
  if (!head.startsWith("{") && !head.startsWith("[")) return false;
  if (text.trim().length > 4_096) return true; // длинный JSON и так не разберём: не тратим поток
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** Чем сделан вывод: имя инструмента и операция, если она есть в аргументах. */
export function describeToolCall(tool: string, args?: any): { tool: string; operation?: string } {
  const raw = args && typeof args === "object" ? (args as any).operation ?? (args as any).action : undefined;
  const operation = typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 80) : undefined;
  return operation ? { tool, operation } : { tool };
}

/** Сводка вместо полного вывода. */
function buildCappedText(input: {
  text: string;
  tool: string;
  operation?: string;
  maxChars: number;
  edgeChars: number;
  othersCount: number;
  saved: SavedArtifact | null;
  saveError?: string;
}): string {
  const { text, tool, operation, edgeChars, saved, saveError, othersCount } = input;
  const chars = text.length;
  const label = operation ? `${tool}/${operation}` : tool;
  const lines = [
    `[вывод ${label}: текстовая часть ${chars} символов, в контекст отданы начало и конец]`,
    saved
      ? `Полный текст сохранён на сервере: артефакт ${saved.id} (${chars} симв.), срок хранения ${TOOL_RESULT_TTL_DAYS} дней. Нужна середина или конкретное место — зови taskflow_tool_result с этим id: query ищет по всему выводу, offset и limit читают кусок.`
      : `Полный вывод НЕ сохранён (${saveError || "ошибка записи"}): доступен только показанный фрагмент. Сузь запрос и повтори вызов, если нужна середина.`,
    isJson(text)
      ? "Полный вывод — JSON. Показанный ниже фрагмент не валидный JSON, разбирать его нельзя."
      : "",
    othersCount > 0 ? `Нетекстовых блоков в результате: ${othersCount} (переданы как есть, в счёт не входят).` : "",
  ];
  // Сначала резервируем фактическое место для пометки и ссылки на артефакт.
  // Остаток делим между краями; прежний максимум одного края не увеличиваем.
  const prefix = lines.filter(Boolean).join("\n") + "\n";
  const markerLength = `\n…[пропущено ${chars} символов]…\n`.length;
  const edge = Math.max(1, Math.min(edgeChars, Math.floor((input.maxChars - prefix.length - markerLength) / 2)));
  const head = text.slice(0, edge);
  const tail = edge * 2 < chars ? text.slice(chars - edge) : "";
  const skipped = Math.max(0, chars - head.length - tail.length);
  const body = tail ? `${head}\n…[пропущено ${skipped} символов]…\n${tail}` : head;
  // Пометка перед обрезанным JSON не даёт принять фрагмент за документ.
  return prefix + body;
}

/** Обрезка одного блока: начало, пометка, конец. */
function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = `\n…[сокращено ${text.length - max} симв.]…\n`;
  const room = Math.max(0, max - marker.length);
  const head = Math.max(1, Math.ceil(room * 0.6));
  const tail = Math.max(0, room - head);
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(text.length - tail) : ""}`;
}

/**
 * Структурное сокращение: несколько блоков (батч из десяти операций) режем
 * каждый отдельно, а не склеиваем в один текст.
 *
 * Почему так: склейка и обрезка головы с хвостом оставляла от батча первую и
 * последнюю операцию, а середину выбрасывала — роль молча теряла половину
 * результатов (ревью 30.11.2026, B2/батч). Здесь каждый блок получает свою
 * долю бюджета, и все операции остаются видимы.
 */
function capMultipleBlocks(
  blocks: Array<{ index: number; text: string }>,
  others: any[],
  options: { maxChars: number; edgeChars: number; tool: string; operation?: string; dir?: string; scope?: ArtifactScope },
): any {
  const share = Math.max(400, Math.floor(options.maxChars / Math.max(1, blocks.length)));
  const capped = blocks.map((block) => cutText(block.text, share));
  const totalChars = blocks.reduce((sum, block) => sum + block.text.length, 0);
  let saved: SavedArtifact | null = null;
  let saveError: string | undefined;
  try {
    saved = saveToolResult({
      text: blocks.map((block) => block.text).join("\n"),
      tool: options.tool,
      operation: options.operation,
      dir: options.dir,
      scope: options.scope,
    });
  } catch (error) {
    saveError = errorText(error);
  }
  const label = options.operation ? `${options.tool}/${options.operation}` : options.tool;
  const header = [
    `[вывод ${label}: ${blocks.length} блоков, текстовая часть ${totalChars} символов, каждый блок сокращён отдельно]`,
    saved
      ? `Полный текст сохранён на сервере: артефакт ${saved.id} (${totalChars} симв.), срок хранения ${TOOL_RESULT_TTL_DAYS} дней. Нужна середина — зови taskflow_tool_result: query ищет по всему выводу, offset и limit читают кусок.`
      : `Полный вывод НЕ сохранён (${saveError || "ошибка записи"}): доступны только показанные фрагменты.`,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    content: [{ type: "text", text: header }, ...capped.map((text) => ({ type: "text", text })), ...others],
    isError: false,
  };
}

/**
 * Предел свежего результата инструмента. Маленький вывод возвращается тем же
 * объектом: лишней работы и лишних изменений в истории не появляется.
 *
 * Функция не бросает: предел контекста — улучшение, а не условие вызова.
 * Любой сбой внутри возвращает исходный результат.
 */
export function capToolResult(
  result: any,
  options: {
    maxChars?: number;
    edgeChars?: number;
    dir?: string;
    tool?: string;
    operation?: string;
    scope?: ArtifactScope;
  } = {},
): any {
  const maxChars = options.maxChars ?? TOOL_RESULT_MAX_CHARS;
  if (!result || typeof result !== "object" || maxChars <= 0) return result;
  try {
    const content = (result as any).content;
    if (typeof content === "string") {
      if (content.length <= maxChars) return result;
      let saved: SavedArtifact | null = null;
      let saveError: string | undefined;
      try {
        saved = saveToolResult({ text: content, tool: options.tool, operation: options.operation, dir: options.dir, scope: options.scope });
      } catch (error) {
        saveError = errorText(error);
      }
      const text = buildCappedText({
        text: content,
        tool: options.tool || "инструмента",
        operation: options.operation,
        maxChars,
        edgeChars: options.edgeChars ?? TOOL_RESULT_EDGE_CHARS,
        othersCount: 0,
        saved,
        saveError,
      });
      return { ...result, content: [{ type: "text", text }] };
    }
    if (!Array.isArray(content)) return result;
    const chars = toolResultChars(result);
    if (chars <= maxChars) return result;

    const blocks = textBlocks(content);
    // Нетекстовые блоки (картинки из read) входят в счёт по оценке Pi, но
    // резать их посередине нельзя: битые байты хуже отсутствия. Поэтому
    // картинки получают приоритет в бюджете (их дорого пересоздавать), а текст
    // забирает остаток; лишние картинки заменяются пометкой — файл-источник
    // на месте (ревью 30.11.2026, M7: мегабайт base64 проходил мимо предела).
    const images = content.filter((block: any) => block?.type === "image");
    if (images.length) {
      // Хотя бы одна картинка проходит всегда: при пределе меньше оценки Pi
      // (по умолчанию 4 800 при пределе 4 000 — владелец 06.12.2026) keep
      // получался 0, и скриншот из чата не доходил до чтения вовсе. Лишний
      // текст при этом уходит в артефакт, а не теряется (см. ниже).
      const fit = Math.floor(maxChars / TOOL_RESULT_IMAGE_CHARS);
      const keep = Math.min(images.length, fit > 0 ? fit : 1);
      const textBudget = Math.max(0, maxChars - keep * TOOL_RESULT_IMAGE_CHARS);
      const textChars = blocks.reduce((sum, block) => sum + block.text.length, 0);
      let textOut: any[] = blocks.map((block) => ({ type: "text", text: block.text }));
      if (textChars > textBudget) {
        // Текст всё равно режется — значит полный его текст сохраняем, иначе
        // роль потеряет его совсем (картинки забрали бюджет).
        const text = blocks.map((block) => block.text).join("\n");
        let savedText: SavedArtifact | null = null;
        let saveTextError: string | undefined;
        try {
          savedText = saveToolResult({
            text,
            tool: options.tool,
            operation: options.operation,
            dir: options.dir,
            scope: options.scope,
          });
        } catch (error) {
          saveTextError = errorText(error);
        }
        textOut = [
          {
            type: "text",
            text: buildCappedText({
              text,
              tool: options.tool || "инструмента",
              operation: options.operation,
              maxChars: textBudget,
              edgeChars: options.edgeChars ?? TOOL_RESULT_EDGE_CHARS,
              othersCount: images.length - keep,
              saved: savedText,
              saveError: saveTextError,
            }),
          },
        ];
      }
      const out: any[] = [...textOut];
      let index = 0;
      for (const block of content) {
        if (block?.type === "image") {
          index += 1;
          if (index <= keep) out.push(block);
          else
            out.push({
              type: "text",
              text: `[изображение ${index} из ${images.length} не передано: бюджет вывода исчерпан. Источник на месте — прочитай его заново.]`,
            });
          continue;
        }
        if (textOfBlock(block) === null) out.push(block);
      }
      return { ...result, content: out, isError: Boolean((result as any).isError) };
    }
    // Несколько самостоятельных блоков (батч, пачка операций) — режем каждый,
    // а не склеиваем: иначе середина пропадает целиком.
    if (blocks.length > 1) {
      const othersMulti = content.filter((block: any) => textOfBlock(block) === null);
      const cappedMulti = capMultipleBlocks(blocks, othersMulti, {
        maxChars,
        edgeChars: options.edgeChars ?? TOOL_RESULT_EDGE_CHARS,
        tool: options.tool || "инструмента",
        operation: options.operation,
        dir: options.dir,
        scope: options.scope,
      });
      return { ...result, content: cappedMulti.content, isError: Boolean((result as any).isError) };
    }

    const text = blocks
      .map((block) => block.text)
      .join("\n");
    const others = content.filter((block: any) => textOfBlock(block) === null);
    let saved: SavedArtifact | null = null;
    let saveError: string | undefined;
    try {
      saved = saveToolResult({ text, tool: options.tool, operation: options.operation, dir: options.dir, scope: options.scope });
    } catch (error) {
      saveError = errorText(error);
    }
    const summary = buildCappedText({
      text,
      tool: options.tool || "инструмента",
      operation: options.operation,
      maxChars,
      edgeChars: options.edgeChars ?? TOOL_RESULT_EDGE_CHARS,
      othersCount: others.length,
      saved,
      saveError,
    });
    return { ...result, content: [{ type: "text", text: summary }, ...others] };
  } catch {
    // Предел не должен валить отработавший инструмент: отдаём как есть.
    return result;
  }
}

/** Текст ошибки для контекста: без абсолютных путей хоста. */
function errorText(error: unknown): string {
  const code = (error as any)?.code;
  if (typeof code === "string" && code) return `ошибка записи, код ${code}`;
  return "ошибка записи";
}

/**
 * Проба прибора пробным ходом (правило владельца 10.10.2026): записать
 * маленький артефакт, прочитать его обратно, поискать по нему и убрать за
 * собой. Молчащий Side-эффект — запись, чтение и поиск — проверяется целиком,
 * а не «каталог существует».
 */
export function probeToolResultStore(dir?: string): { ok: boolean; reason: string } {
  const probe = `проба ${Date.now()}`;
  try {
    const saved = saveToolResult({ text: probe, tool: "probe", dir });
    const back = readArtifact({ id: saved.id, dir });
    if (back.text !== probe) return { ok: false, reason: "прочитано не то, что записано" };
    const found = searchArtifact({ id: saved.id, dir, query: "проба" });
    if (!found.matches.length) return { ok: false, reason: "поиск по артефакту не работает" };
    fs.rmSync(saved.path, { force: true });
    fs.rmSync(`${saved.path.replace(/\.txt$/, "")}.meta.json`, { force: true });
    return { ok: true, reason: "запись, чтение и поиск работают" };
  } catch (error) {
    return { ok: false, reason: errorText(error) };
  }
}

/** Служебная карточка артефакта — для маршрута владельца и для диагностики. */
export function artifactMeta(id: string, dir?: string): {
  tool?: string;
  operation?: string | null;
  chars: number;
  saved_at?: string;
  scope?: ArtifactScope;
} | null {
  if (!ID_PATTERN.test(id)) return null;
  try {
    const raw = fs.readFileSync(artifactPath(id, dir).replace(/\.txt$/, ".meta.json"), "utf8");
    const meta = JSON.parse(raw) as { tool?: string; operation?: string | null; chars?: number; saved_at?: string; scope?: ArtifactScope };
    return {
      tool: meta.tool,
      operation: meta.operation ?? null,
      chars: typeof meta.chars === "number" ? meta.chars : 0,
      saved_at: meta.saved_at,
      scope: meta.scope,
    };
  } catch {
    return null;
  }
}

/**
 * Чтение без проверки области — только для владельца (MAK-160): он должен
 * видеть полный вывод, который роль получила сводкой, иначе предел прячет от
 * него то, что он раньше видел в ленте. Маршрут проверяет права сам.
 */
export function readArtifactForOwner(input: { id: string; dir?: string; offset?: number; limit?: number }): ArtifactPart {
  const meta = artifactMeta(input.id, input.dir);
  return readArtifact({ id: input.id, dir: input.dir, offset: input.offset, limit: input.limit, scope: meta?.scope });
}
