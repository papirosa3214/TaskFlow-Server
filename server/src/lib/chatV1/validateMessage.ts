// Проверка wire-сообщения чата v1 (ядро, без проводки).
//
// Чистая функция: на вход приходит unknown (то, что кто-то прочитал из wire),
// на выходе — либо проверенное сообщение, либо список адресных замечаний с
// путём поля. Здесь нет БД, runtime, компилятора и настроек: только форма.
// Смысловую проверку typed/actions и терминальность сообщения со streaming
// блоками это ядро не обещает — это следующий этап.
//
// Идентификаторы не нормализуются: строка проверяется на «не пустая и не из
// одних пробелов» и сохраняется как есть, потому что менять чужие ID нельзя.
// Непустые ID не тримятся и не приводятся к нижнему регистру.
//
// Дополнительные поля сообщения и блока игнорируются и в проверенное значение
// не попадают. Текст на проводе существует одной формой — markdown в
// `content`; поля `render_blocks` в формате нет, и если оно придёт снаружи,
// валидатор его молча отбрасывает: второй путь отрисовки так же не проникает
// дальше. `data` неизвестного блока сохраняется целиком: валидатор его не
// разбирает и не исполняет, только убеждается, что это JSON.
//
// Разобранных видов блока два (ARCHITECTURE-v1 §3): `text` и `widget`. У
// виджета обязательны `component` (непустая строка), `props` (JSON-объект) и
// `widget_index` (номер виджета в сообщении, целое >= 0) — блок без них не
// принимается, чтобы содержимое и адрес не угадывались.

import type { ChatBlock } from "../chatBlocks.js";

import { isPlainObject, isJsonObject } from "./jsonValue.js";
import {t3ActionLink} from "./t3ActionLink.js";

import type {
  BlockStatus,
  BlockV1,
  HtmlBlockV1,
  StepBlockV1,
  TextBlockV1,
  ThinkingBlockV1,
  UnknownBlockV1,
  WidgetBlockV1,
} from "./blockTypes.js";
import type { ChatMessageV1, MessageRole, MessageStatus } from "./messageTypes.js";
import type { MessageOrigin, OriginKind } from "./originTypes.js";

/** Результат проверки: значение либо адресные замечания. */
export type ValidateMessageResult =
  | { ok: true; value: ChatMessageV1 }
  | { ok: false; issues: string[] };

/** Наибольшее безопасное целое JS (2^53 - 1). */
const MAX_SAFE_INTEGER = 9007199254740991;

const ROLES: readonly MessageRole[] = ["user", "assistant", "system", "tool"];
const MESSAGE_STATUSES: readonly MessageStatus[] = ["streaming", "complete", "error", "cancelled"];
const BLOCK_STATUSES: readonly BlockStatus[] = ["streaming", "complete"];
const ORIGIN_KINDS: readonly OriginKind[] = ["owner", "assistant", "internal", "tool", "legacy"];

/** Какую роль требует вид происхождения; null — legacy, роль любая. */
const ROLE_BY_ORIGIN: Record<OriginKind, MessageRole | null> = {
  owner: "user",
  assistant: "assistant",
  internal: "system",
  tool: "tool",
  legacy: null,
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSafeIntegerAtLeast(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function checkNonEmptyString(value: unknown, path: string, issues: string[]): void {
  if (!isNonEmptyString(value)) issues.push(`${path}: must be a non-empty string`);
}

function checkInteger(value: unknown, min: number, path: string, issues: string[]): void {
  if (!isSafeIntegerAtLeast(value, min)) {
    const minText = min === 0 ? ">= 0" : `>= ${min}`;
    issues.push(
      `${path}: must be a safe integer ${minText} (no fractions, NaN, Infinity or values above ${MAX_SAFE_INTEGER})`,
    );
  }
}

function checkOrigin(value: unknown, issues: string[]): void {
  if (!isPlainObject(value)) {
    issues.push("origin: must be a JSON object");
    return;
  }
  if (!isOneOf(value.kind, ORIGIN_KINDS)) {
    issues.push(`origin.kind: must be one of ${ORIGIN_KINDS.join(" | ")}`);
  }
  for (const field of ["run_id", "input_message_id"] as const) {
    const id = value[field];
    const present = Object.prototype.hasOwnProperty.call(value, field);
    if (!present) {
      issues.push(`origin.${field}: field is required (string or null)`);
    } else if (id !== null && !isNonEmptyString(id)) {
      issues.push(`origin.${field}: must be a non-empty string or null`);
    }
  }
}

function checkTextBlock(block: Record<string, unknown>, path: string, issues: string[]): void {
  if (block.format !== "markdown") {
    issues.push(`${path}.format: text block requires format "markdown"`);
  }
  if (typeof block.content !== "string") {
    issues.push(`${path}.content: must be a string (empty allowed)`);
  }
  checkTextMarkup(block, path, issues);
}

function checkWidgetBlock(block: Record<string, unknown>, path: string, issues: string[]): void {
  checkNonEmptyString(block.component, `${path}.component`, issues);
  if (!isJsonObject(block.props)) {
    issues.push(`${path}.props: widget block requires a JSON object payload`);
  }
  // Номер виджета в сообщении: им адресует виджет `chatChecklist.ts`
  // (`String(position)`, 0-based). Необязательным он быть не может: иначе
  // телефону пришлось бы выводить номер самому — вторым правилом.
  checkInteger(block.widget_index, 0, `${path}.widget_index`, issues);
}

function checkTextMarkup(
  block: Record<string, unknown>,
  path: string,
  issues: string[],
): void {
  // Готовая разметка текста (владелец 19.11.2026): серверный `ChatBlock[]`.
  // Проверяется только форма списка объектов — содержательный разбор уже
  // сделал `chatBlocks.ts`, второго здесь нет.
  const blocks = block.text_blocks;
  if (blocks === undefined) return;
  if (!Array.isArray(blocks)) {
    issues.push(`${path}.text_blocks: must be an array of blocks when present`);
    return;
  }
  blocks.forEach((item, index) => {
    if (!isPlainObject(item)) {
      issues.push(`${path}.text_blocks[${index}]: must be a JSON object`);
    }
  });
  // Хвост текста после разметки (владелец 19.11.2026): строка, чаще пустая.
  const tail = block.text_tail;
  if (tail !== undefined && typeof tail !== "string") {
    issues.push(`${path}.text_tail: must be a string when present`);
  }
}

function checkHtmlBlock(block: Record<string, unknown>, path: string, issues: string[]): void {
  // Пустая страница ничего не показывает: `html` обязателен и не пробельный.
  checkNonEmptyString(block.html, `${path}.html`, issues);
}

function checkStepBlock(block: Record<string, unknown>, path: string, issues: string[]): void {
  checkNonEmptyString(block.title, `${path}.title`, issues);
  if (!isOneOf(block.state, ["running", "done", "error"])) {
    issues.push(`${path}.state: must be running, done or error`);
  }
  if (block.detail !== undefined && typeof block.detail !== "string") {
    issues.push(`${path}.detail: must be a string when present`);
  }
}

function checkThinkingBlock(block: Record<string, unknown>, path: string, issues: string[]): void {
  // Пустой текст допустим: запущенный блок без дельт — это «Думает…».
  if (typeof block.content !== "string") {
    issues.push(`${path}.content: must be a string`);
  }
  if (typeof block.collapsed !== "boolean") {
    issues.push(`${path}.collapsed: must be a boolean`);
  }
  if (block.preview !== undefined && typeof block.preview !== "string") {
    issues.push(`${path}.preview: must be a string when present`);
  }
}

function checkUnknownBlock(block: Record<string, unknown>, path: string, issues: string[]): void {
  const data = block.data;
  if (!isJsonObject(data)) {
    issues.push(`${path}.data: unknown block type requires a JSON object payload`);
  }
}

function checkBlocks(value: unknown, issues: string[]): void {
  if (!Array.isArray(value)) {
    issues.push("blocks: must be an array of blocks");
    return;
  }
  const seen = new Map<string, number>();
  value.forEach((raw, index) => {
    const path = `blocks[${index}]`;
    if (!isPlainObject(raw)) {
      issues.push(`${path}: must be a JSON object`);
      return;
    }

    const blockId = raw.block_id;
    if (!isNonEmptyString(blockId)) {
      issues.push(`${path}.block_id: must be a non-empty string`);
    } else if (seen.has(blockId)) {
      issues.push(
        `${path}.block_id: duplicate block_id (first seen at blocks[${seen.get(blockId)}])`,
      );
    } else {
      seen.set(blockId, index);
    }

    checkInteger(raw.revision, 1, `${path}.revision`, issues);
    if (!isOneOf(raw.status, BLOCK_STATUSES)) {
      issues.push(`${path}.status: must be one of ${BLOCK_STATUSES.join(" | ")}`);
    }

    if (!isNonEmptyString(raw.type)) {
      issues.push(`${path}.type: must be a non-empty string`);
    } else if (raw.type === "text") {
      checkTextBlock(raw, path, issues);
    } else if (raw.type === "widget") {
      checkWidgetBlock(raw, path, issues);
    } else if (raw.type === "html") {
      checkHtmlBlock(raw, path, issues);
    } else if (raw.type === "step") {
      checkStepBlock(raw, path, issues);
    } else if (raw.type === "thinking") {
      checkThinkingBlock(raw, path, issues);
    } else {
      checkUnknownBlock(raw, path, issues);
    }
  });
}

/** Приводит проверенные поля к ChatMessageV1, отбрасывая лишнее. */
function buildMessage(input: Record<string, unknown>): ChatMessageV1 {
  const origin = input.origin as Record<string, unknown>;
  const blocks = (input.blocks as Array<Record<string, unknown>>).map((raw): BlockV1 => {
    const base = {
      block_id: raw.block_id as string,
      revision: raw.revision as number,
      status: raw.status as BlockStatus,
    };
    if (raw.type === "text") {
      return {
        ...base,
        type: "text",
        format: "markdown",
        content: raw.content as string,
        ...(Array.isArray(raw.text_blocks)
          ? { text_blocks: raw.text_blocks as ChatBlock[] }
          : {}),
        ...(typeof raw.text_tail === "string" ? { text_tail: raw.text_tail } : {}),
      } satisfies TextBlockV1;
    }
    if (raw.type === "widget") {
      return {
        ...base,
        type: "widget",
        component: raw.component as string,
        props: raw.props as { [key: string]: unknown },
        widget_index: raw.widget_index as number,
      } satisfies WidgetBlockV1;
    }
    if (raw.type === "html") {
      return {
        ...base,
        type: "html",
        html: raw.html as string,
      } satisfies HtmlBlockV1;
    }
    if (raw.type === "step") {
      return {
        ...base, type: "step", title: raw.title as string,
        state: raw.state as StepBlockV1["state"],
        ...(raw.detail === undefined ? {} : { detail: raw.detail as string }),
        // Начало ответа инструмента (MAK-160): без него до клиента не доходит
        // ссылка на артефакт и владельцу нечем открыть полный вывод.
        ...(typeof raw.output === "string" ? { output: raw.output } : {}),
        ...(t3ActionLink(raw.t3_link)?{t3_link:t3ActionLink(raw.t3_link)}:{}),
      } satisfies StepBlockV1;
    }
    if (raw.type === "thinking") {
      return {
        ...base,
        type: "thinking",
        content: raw.content as string,
        collapsed: raw.collapsed as boolean,
        ...(typeof raw.preview === "string" ? { preview: raw.preview } : {}),
      } satisfies ThinkingBlockV1;
    }
    return {
      ...base,
      type: raw.type as string,
      data: raw.data as { [key: string]: unknown },
    } satisfies UnknownBlockV1;
  });

  const value: ChatMessageV1 = {
    schema_version: 1,
    conversation_id: input.conversation_id as string,
    message_id: input.message_id as string,
    revision: input.revision as number,
    event_seq: input.event_seq as number,
    role: input.role as MessageRole,
    status: input.status as MessageStatus,
    origin: {
      kind: origin.kind as OriginKind,
      run_id: origin.run_id as string | null,
      input_message_id: origin.input_message_id as string | null,
    } satisfies MessageOrigin,
    blocks,
  };
  return value;
}

/**
 * Проверяет значение wire-сообщения чата v1.
 *
 * Возвращает проверенное сообщение либо список замечаний; каждое замечание
 * начинается с пути поля (`origin.run_id`, `blocks[1].revision`), чтобы было
 * видно, что именно не так.
 */
export function validateMessage(input: unknown): ValidateMessageResult {
  if (!isPlainObject(input)) {
    return { ok: false, issues: ["message: must be a JSON object"] };
  }

  const issues: string[] = [];

  if (input.schema_version !== 1) {
    issues.push("schema_version: must be 1");
  }
  checkNonEmptyString(input.conversation_id, "conversation_id", issues);
  checkNonEmptyString(input.message_id, "message_id", issues);
  checkInteger(input.revision, 1, "revision", issues);
  checkInteger(input.event_seq, 0, "event_seq", issues);

  if (!isOneOf(input.role, ROLES)) {
    issues.push(`role: must be one of ${ROLES.join(" | ")}`);
  }
  if (!isOneOf(input.status, MESSAGE_STATUSES)) {
    issues.push(`status: must be one of ${MESSAGE_STATUSES.join(" | ")}`);
  }

  checkOrigin(input.origin, issues);
  if (
    isPlainObject(input.origin) &&
    isOneOf(input.origin.kind, ORIGIN_KINDS) &&
    isOneOf(input.role, ROLES)
  ) {
    const expected = ROLE_BY_ORIGIN[input.origin.kind];
    if (expected !== null && input.role !== expected) {
      issues.push(
        `origin.kind: kind "${input.origin.kind}" requires role "${expected}", got "${input.role}"`,
      );
    }
  }

  checkBlocks(input.blocks, issues);

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: buildMessage(input) };
}
