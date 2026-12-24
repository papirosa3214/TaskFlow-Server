// ═══ Текст для показа ═══
//
// Перенесено из runtime/ownerSessionEvents.ts 19.11.2026, когда функция
// «новая сессия» ушла в архив: показ ответа нужен и комнатам ролей
// (runtime/chatLiveActivity.ts), поэтому живёт в общем lib.

import { BROKEN_ENVELOPE_DISPLAY, structuredOutputText, unwrapRoleEnvelopeText } from "./roleContractV1.js";
import { extractQuickReplies } from "./quickReplies.js";

/** Упоминание файла в обратных кавычках (`путь/файл.ts:42`, `deploy.sh`) —
 *  ссылкой на этот файл: клиент рисует ссылку на файл ярлычком с иконкой
 *  типа (владелец 13.11.2026: «ссылки в тексте не отрисовываются ярлыками»).
 *  Внутри блоков кода ``` ничего не трогаем. */
const FILE_REF = /`((?:~|\.{1,2})?\/?[\w.@-]+(?:\/[\w.@-]+)*\.(?:ts|tsx|js|mjs|cjs|jsx|swift|py|sh|zsh|md|json|ya?ml|toml|txt|sql|css|scss|html|plist|xml|rb|go|rs|kt|java|c|h|m|mm|cpp|ini|conf|log|db|csv)(?::\d+(?:-\d+)?)?)`/g;
export function linkifyFileRefs(text: string): string {
  return text.split(/(```[\s\S]*?```)/).map((part, index) =>
    index % 2 === 1 ? part : part.replace(FILE_REF, (_match, ref: string) => `[${ref}](${ref})`),
  ).join("");
}

export function sessionDisplayText(raw: string): string {
  return linkifyFileRefs(sessionDisplayTextInner(raw));
}

/** Начало служебного конверта v1 — целого или оборванного посреди потока:
 *  проверка по началу, а не по закрывающей скобке (владелец 13.11.2026). */
const ENVELOPE_START = /^\s*(?:```[a-z0-9]*\s*)?\{\s*"schema_version"/i;
const ENVELOPE_FENCED_COMPLETE = /^```json\s*\{[\s\S]*"schema_version"[\s\S]*\}\s*```$/;
const ENVELOPE_BARE_COMPLETE = /^\{[\s\S]*"schema_version"[\s\S]*\}$/;

/** Текст — служебный конверт (в том числе недописанный): сырым его не показывают. */
export function isRawEnvelopeText(text: string): boolean {
  return ENVELOPE_START.test(text.trim());
}

/** Разметка целого конверта своей сборкой (статусы, артефакты, next_hint).
 *  null — конверт не разобрался: дальше мягкая сборка следующей строкой. */
function renderCompleteEnvelope(body: string): string | null {
  try {
    const json = JSON.parse(body.replace(/^```json\s*/, "").replace(/\s*```$/, ""));
    const output = Array.isArray(json?.output) ? json.output : null;
    if (!output) return null;
    const parts: string[] = [];
    for (const block of output) {
      const type = String(block?.type ?? "");
      if (type === "heading" && block.text) parts.push(`${"#".repeat(Math.min(3, Math.max(1, Number(block.level) || 2)))} ${block.text}`);
      else if ((type === "text" || type === "markdown") && block.text) parts.push(String(block.text));
      else if (type === "table") {
        // Та же сборка, что у истории: markdown, из которого chatBlocks
        // делает блок type table, не виджет (владелец 17.11.2026).
        const rendered = structuredOutputText([block]).trim();
        if (rendered) parts.push(rendered);
      } else if ((type === "status" || type === "callout") && (block.label || block.text)) parts.push(`**${block.label ?? block.text}**${block.detail ? " — " + block.detail : ""}`);
      else if (typeof block?.text === "string") parts.push(block.text);
    }
    const artifacts = Array.isArray(json?.artifacts) ? json.artifacts : [];
    for (const a of artifacts) if (a?.title) parts.push(a.ref ? `[${a.title}](${a.ref})` : String(a.title));
    if (typeof json?.next_hint === "string" && json.next_hint.trim()) parts.push(json.next_hint.trim());
    return parts.join("\n\n").trim();
  } catch {
    return null;
  }
}

/**
 * Текст для показа: ответ, написанный служебным конвертом JSON v1 (целиком
 * ```json {"schema_version":…}```), раскладывается так же, как готовый ответ
 * роли — заголовки, таблицы, текст; сырой JSON на экран не идёт (владелец
 * 13.11.2026, скриншот). Оборванный конверт — тот же путь, только сборка
 * мягкая: владелец жмёт «Стоп» посреди ответа, и в историю/живой ход приходит
 * недописанный JSON (владелец 13.11.2026: «обрезанный конверт после
 * остановки»). Сборка одна — из lib/roleContractV1, что и у ответа роли;
 * если собрать нечего — честная строка о формате, никогда не JSON.
 */
function sessionDisplayTextInner(raw: string): string {
  const body = raw.trim();
  const complete = ENVELOPE_FENCED_COMPLETE.test(body) || ENVELOPE_BARE_COMPLETE.test(body);
  if (!ENVELOPE_START.test(body) && !complete) return extractQuickReplies(raw).clean;
  // Целый конверт — своей разметкой; пустой результат (одни неизвестные блоки
  // вроде widget) тоже не повод показать JSON — идём дальше по той же лестнице.
  const own = (renderCompleteEnvelope(body) ?? "").trim();
  if (own && !ENVELOPE_START.test(own)) return extractQuickReplies(own).clean;
  // Оборванный конверт: та же мягкая сборка, что у ответа роли, — без неё
  // после «Стоп» владельцу уходил недописанный JSON.
  const salvaged = unwrapRoleEnvelopeText(body).trim();
  if (salvaged && !ENVELOPE_START.test(salvaged)) return extractQuickReplies(salvaged).clean;
  return BROKEN_ENVELOPE_DISPLAY;
}
