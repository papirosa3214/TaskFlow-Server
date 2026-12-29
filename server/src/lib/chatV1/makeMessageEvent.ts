// Фабрика события чата v1: проверенный снимок сообщения → одно событие wire.
//
// Одна чистая функция без состояния. Сборки в ленту, порядка, дедупликации,
// сети и таймеров здесь нет — это отдельный reducer позже. Markdown фабрика
// не компилирует и никакой второй формы текста не несёт: блок text уже
// содержит единственное представление — markdown в `content`, а delta —
// приращение текста.
//
// Снимок сообщения проверяется настоящим `validateMessage` из фундамента,
// повторного валидатора формы здесь нет. Блок для блочных событий выбирается
// по `block_id` из уже проверенного снимка, поэтому второго проверяющего у
// блока тоже нет: проверяется только то, что относится к виду события —
// статус сообщения, статус и вид блока.
//
// Идентификаторы и `seq` даёт вызывающая сторона; фабрика их не выдумывает,
// не нумерует и не нормализует. Вход и снимок не мутируются: всё, что уходит
// в событие, копируется. Повторный одинаковый вызов даёт равное по значению
// событие.
//
// Битая форма — TypeError с именем поля в начале сообщения: это ошибка
// вызывающей стороны, а не текста модели. Побочных эффектов у отказа нет.

import { cloneJson as copy } from "./cloneJson.js";

import { validateMessage } from "./validateMessage.js";

import { isPlainObject } from "./jsonValue.js";

import type { ChatBlock } from "../chatBlocks.js";
import type { BlockV1, StepBlockV1 } from "./blockTypes.js";
import type {
  MakeMessageEventInput,
  MessageEventTypeV1,
  MessageEventV1,
} from "./eventTypes.js";
import type { ChatMessageV1, MessageStatus } from "./messageTypes.js";

/** Наибольшее безопасное целое JS (2^53 - 1). */
const MAX_SAFE_INTEGER = 9007199254740991;

const EVENT_TYPES: readonly MessageEventTypeV1[] = [
  "message.start",
  "block.start",
  "block.update",
  "block.delta",
  "block.complete",
  "message.complete",
  "message.error",
];

/** Состояния, в которых сообщение может нести ошибку. */
const ERROR_STATUSES: readonly MessageStatus[] = ["error", "cancelled"];

function fail(field: string, detail: string): never {
  throw new TypeError(`${field}: ${detail}`);
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(field, "must be a non-empty string");
  }
  return value;
}

function requireEventType(value: unknown): MessageEventTypeV1 {
  if (!EVENT_TYPES.includes(value as MessageEventTypeV1)) {
    fail("type", `must be one of ${EVENT_TYPES.join(" | ")}`);
  }
  return value as MessageEventTypeV1;
}

function requireSnapshot(value: unknown): ChatMessageV1 {
  const result = validateMessage(value);
  if (!result.ok) fail("message", result.issues.join("; "));
  return result.value;
}

function requireMessageStatus(message: ChatMessageV1, expected: readonly MessageStatus[]): void {
  if (!expected.includes(message.status)) {
    fail("message.status", `must be one of ${expected.join(" | ")}, got "${message.status}"`);
  }
}

const STREAMING_ONLY: readonly MessageStatus[] = ["streaming"];

/** Блок снимка по block_id; битый или чужой ID — отказ по block_id. */
function requireBlock(message: ChatMessageV1, blockId: unknown): BlockV1 {
  requireMessageStatus(message, STREAMING_ONLY);
  const id = requireNonEmptyString(blockId, "block_id");
  const block = message.blocks.find((candidate) => candidate.block_id === id);
  if (!block) fail("block_id", `block "${id}" is not in the message snapshot`);
  return block;
}

function requireBlockStatus(block: BlockV1, expected: "streaming" | "complete"): void {
  if (block.status !== expected) {
    fail("block.status", `must be "${expected}" for this event, got "${block.status}"`);
  }
}

/** block.delta: streaming-блок text или thinking и добавленный текст. */
/**
 * Готовая разметка блока (владелец 19.11.2026): необязательный список
 * серверных блоков. Проверяется только форма списка объектов — разбор уже
 * сделал `chatBlocks.ts`.
 */
function requireTextBlocks(value: unknown): ChatBlock[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    fail("text_blocks", "must be an array of blocks when present");
  }
  value.forEach((item, index) => {
    if (!isPlainObject(item)) {
      fail(`text_blocks[${index}]`, "must be a JSON object");
    }
  });
  return value as ChatBlock[];
}

function deltaPayload(
  block: BlockV1,
  appendText: unknown,
  textBlocks: unknown,
  textTail: unknown,
): {
  block_id: string;
  block_type: "text" | "thinking";
  revision: number;
  append_text: string;
  text_blocks?: ChatBlock[];
  text_tail?: string;
} {
  if (block.type !== "text" && block.type !== "thinking") {
    fail("block.type", `block.delta requires a "text" or "thinking" block, got "${block.type}"`);
  }
  requireBlockStatus(block, "streaming");
  if (typeof appendText !== "string") {
    fail("append_text", "must be a string (empty allowed)");
  }

  if (textTail !== undefined && typeof textTail !== "string") {
    fail("text_tail", "must be a string when present");
  }
  const markup = requireTextBlocks(textBlocks);
  return {
    block_id: block.block_id,
    block_type: block.type,
    revision: block.revision,
    append_text: appendText,
    ...(markup === undefined ? {} : { text_blocks: copy(markup) }),
    ...(textTail === undefined ? {} : { text_tail: textTail }),
  };
}

/** message.error: причина и признак повтора. */
function errorPayload(
  message: ChatMessageV1,
  error: unknown,
): { message: ChatMessageV1; code: string; retryable: boolean } {
  requireMessageStatus(message, ERROR_STATUSES);
  if (typeof error !== "object" || error === null || Array.isArray(error)) {
    fail("error", "must be an object with code and retryable");
  }
  const { code, retryable } = error as { code?: unknown; retryable?: unknown };
  const normalizedCode = requireNonEmptyString(code, "error.code");
  if (typeof retryable !== "boolean") {
    fail("error.retryable", "must be a boolean");
  }
  return { message: copy(message), code: normalizedCode, retryable };
}

/**
 * Собирает одно событие v1 из проверенного снимка сообщения.
 *
 * @throws TypeError — если вход не объект, `type` незнаком, `event_id` пустой,
 * `seq` не безопасное целое >= 1 или не равен `message.event_seq`, снимок не
 * проходит `validateMessage`, состояние снимка/блока не подходит виду события,
 * `block_id` не найден в снимке, либо нагрузка delta/error не в форме.
 */
export function makeMessageEvent(input: MakeMessageEventInput): MessageEventV1 {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    fail("input", "must be an object with message, event_id, seq and type");
  }

  const type = requireEventType(input.type);
  const message = requireSnapshot(input.message);
  const eventId = requireNonEmptyString(input.event_id, "event_id");

  const { seq } = input;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1 || seq > MAX_SAFE_INTEGER) {
    fail(
      "seq",
      `must be a safe integer >= 1 (no fractions, NaN, Infinity or values above ${MAX_SAFE_INTEGER})`,
    );
  }
  if (seq !== message.event_seq) {
    fail("seq", `must equal message.event_seq (${message.event_seq}), got ${seq}`);
  }

  const envelope = {
    schema_version: 1 as const,
    event_id: eventId,
    conversation_id: message.conversation_id,
    message_id: message.message_id,
    seq,
    message_revision: message.revision,
  };

  switch (type) {
    case "message.start": {
      requireMessageStatus(message, STREAMING_ONLY);
      if (message.event_seq !== 1) {
        fail("message.event_seq", `message.start requires event_seq 1, got ${message.event_seq}`);
      }
      return { ...envelope, type, payload: { message: copy(message) } };
    }
    case "block.start": {
      const block = requireBlock(message, input.block_id);
      requireBlockStatus(block, "streaming");
      return { ...envelope, type, payload: { block: copy(block) } };
    }
    case "block.update": {
      const block = requireBlock(message, input.block_id);
      requireBlockStatus(block, "streaming");
      if (block.type !== "step" || (block as StepBlockV1).state !== "running") fail("block.type", "block.update requires a running step");
      return { ...envelope, type, payload: { block: copy(block) } };
    }
    case "block.delta": {
      const block = requireBlock(message, input.block_id);
      return {
        ...envelope,
        type,
        payload: deltaPayload(block, input.append_text, input.text_blocks, input.text_tail),
      };
    }
    case "block.complete": {
      const block = requireBlock(message, input.block_id);
      requireBlockStatus(block, "complete");
      return { ...envelope, type, payload: { block: copy(block) } };
    }
    case "message.complete": {
      requireMessageStatus(message, ["complete"]);
      return { ...envelope, type, payload: { message: copy(message) } };
    }
    case "message.error": {
      return { ...envelope, type, payload: errorPayload(message, input.error) };
    }
  }
}
