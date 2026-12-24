// Адаптер старой сохранённой истории к сообщению чата v1 (ядро, без проводки).
//
// Чистая функция: на вход приходит запись прежней истории явными полями
// (`conversation_id`, `message_id`, `role`, `text`, при желании `status`
// и `canonical_message`), на выходе — либо `ChatMessageV1`, либо
// `TypeError` с именем поля в начале сообщения. Ни БД, ни runtime, ни маршрутов,
// ни WS здесь нет: запись истории не переписывается, ничего не ищется и не
// досоздаётся.
//
// Два пути, и они не смешиваются:
//
//   1. `canonical_message` передан (не `undefined`). Это уже собранный снимок
//      v1, и адаптер не имеет права его пересобирать: снимок проверяет
//      настоящий `validateMessage`, затем требуется совпадение `conversation_id`
//      и `message_id` с входом, после чего возвращается канонический снимок
//      целиком — со своей ревизией, местом в потоке, происхождением, блоками и
//      состоянием. Markdown не компилируется, второй разметки нет, текст
//      входа не подмешивается. Невалидный или чужой снимок — отказ, а не тихий
//      откат ко второму пути: `canonical_message: null` — тоже ошибка, потому
//      что `null` не бывает «отсутствующим полем».
//
//   2. `canonical_message` отсутствует. Тогда запись проецируется в v1 как
//      старая история: происхождение `legacy` без запуска и без входного
//      сообщения (обе связи неизвестны и не угадываются по тексту), ревизия 1,
//      `event_seq` 0 — журнала событий у прежней истории нет. Всё содержимое
//      живёт в одном text-блоке, `block_id` которого выводится из кортежа
//      разговора и сообщения, а не из текста, времени или хеша: текст может
//      измениться, идентификатор — нет. Ревизия блока 1, состояние `complete`
//      (прежняя запись — законченный текст, даже если само сообщение помечено
//      `error`/`cancelled`), `content` — исходный текст как есть, включая
//      пустую строку.
//
// Разметка прежней записи — серверные данные: сохранённые строки истории могут
// нести собранные `blocks` для Telegram/HTML (`lib/chatBlocks.ts`), но на провод
// v1 они не попадают. Проекция даёт телефону единственное представление текста —
// markdown в `content`; поля `render_blocks` в результате нет, и второй путь
// отрисовки сюда не просачивается.
//
// Чего адаптер не делает осознанно: не разбирает типизированные данные из
// других столбцов (typed/actions — отдельное ядро), не правит `roleContractV1`,
// не читает и не пишет историю, не выводит автора, ссылку или триггер по
// тексту. Роль приходит от вызывающей стороны явно.

import { cloneJson } from "./cloneJson.js";

import { isPlainObject } from "./jsonValue.js";

import { validateMessage } from "./validateMessage.js";

import type { TextBlockV1 } from "./blockTypes.js";
import type { ChatMessageV1, MessageRole, MessageStatus } from "./messageTypes.js";

const ROLES: readonly MessageRole[] = ["user", "assistant", "system", "tool"];

/** Состояния, которые бывают у прежней записи; `streaming` — не история. */
const LEGACY_STATUSES: readonly MessageStatus[] = ["complete", "error", "cancelled"];

/** Вход адаптера: явные поля прежней записи и, при наличии, готовый снимок v1. */
export interface ProjectLegacyMessageInput {
  conversation_id: string;
  message_id: string;
  role: MessageRole;
  /** Текст как он сохранён; пустая строка допустима. */
  text: string;
  /** Состояние сообщения; по умолчанию `complete`. */
  status?: Exclude<MessageStatus, "streaming">;
  /**
   * Уже собранный снимок v1. `undefined` — снимка нет, запись проецируется как
   * старая история. `null` — ошибка, а не «снимка нет».
   */
  canonical_message?: unknown;
}

function fail(field: string, detail: string): never {
  throw new TypeError(`${field}: ${detail}`);
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(field, "must be a non-empty string");
  }
  return value;
}

function requireRole(value: unknown): MessageRole {
  if (typeof value !== "string" || !ROLES.includes(value as MessageRole)) {
    fail("role", `must be one of ${ROLES.join(" | ")}`);
  }
  return value as MessageRole;
}

function requireText(value: unknown): string {
  if (typeof value !== "string") fail("text", "must be a string (empty allowed)");
  return value;
}

function requireStatus(value: unknown): MessageStatus {
  if (value === undefined) return "complete";
  if (typeof value !== "string" || !LEGACY_STATUSES.includes(value as MessageStatus)) {
    fail("status", `must be one of ${LEGACY_STATUSES.join(" | ")} when present`);
  }
  return value as MessageStatus;
}

/** Устойчивый идентификатор единственного блока старой записи: кортеж, не текст. */
function legacyBlockId(conversationId: string, messageId: string): string {
  return JSON.stringify(["chatv1", conversationId, messageId, "legacy-text", 0]);
}

/**
 * Проецирует прежнюю запись истории в `ChatMessageV1`.
 *
 * @throws TypeError — с именем поля в начале сообщения: битые скаляры входа
 * (и при переданном снимке тоже), снимок, не проходящий `validateMessage`,
 * или снимок с чужими `conversation_id`/`message_id`. Побочных эффектов нет.
 */
export function projectLegacyMessage(input: ProjectLegacyMessageInput): ChatMessageV1 {
  if (!isPlainObject(input)) {
    fail("input", "must be an object with conversation_id, message_id, role and text");
  }

  // Скаляры проверяются всегда, даже когда снимок уже несёт свои значения:
  // вызов с битыми полями — ошибка вызывающей стороны, а не повод молча взять
  // снимок.
  const conversationId = requireNonEmptyString(input.conversation_id, "conversation_id");
  const messageId = requireNonEmptyString(input.message_id, "message_id");
  const role = requireRole(input.role);
  const text = requireText(input.text);
  const status = requireStatus(input.status);

  if (input.canonical_message !== undefined) {
    return projectCanonical(input.canonical_message, conversationId, messageId);
  }
  return projectHistory({ conversationId, messageId, role, text, status });
}

/** Путь со снимком: настоящая проверка, совпадение ID, возврат снимка целиком. */
function projectCanonical(canonical: unknown, conversationId: string, messageId: string): ChatMessageV1 {
  const checked = validateMessage(canonical);
  if (!checked.ok) fail("canonical_message", checked.issues.join("; "));

  const message = checked.value;
  if (message.conversation_id !== conversationId) {
    fail(
      "canonical_message.conversation_id",
      `must equal input.conversation_id ("${conversationId}"), got "${message.conversation_id}"`,
    );
  }
  if (message.message_id !== messageId) {
    fail(
      "canonical_message.message_id",
      `must equal input.message_id ("${messageId}"), got "${message.message_id}"`,
    );
  }

  // Снимок не пересобирается: отдаём ровно его, но копией, чтобы ни вход, ни
  // кэш компилятора не делили с результатом изменяемые объекты.
  return cloneJson(message);
}

/** Путь старой истории: один text-блок в v1, без выдуманных связей и ID. */
function projectHistory(fields: {
  conversationId: string;
  messageId: string;
  role: MessageRole;
  text: string;
  status: MessageStatus;
}): ChatMessageV1 {
  const { conversationId, messageId, role, text, status } = fields;
  const blockId = legacyBlockId(conversationId, messageId);

  // Единственная форма текста на проводе — markdown как есть. Серверные
  // `blocks` прежней записи (для Telegram/HTML) сюда не переносятся.
  const blocks: TextBlockV1[] = [
    { block_id: blockId, type: "text", revision: 1, status: "complete", format: "markdown", content: text },
  ];

  const checked = validateMessage({
    schema_version: 1,
    conversation_id: conversationId,
    message_id: messageId,
    // Журнала событий у прежней истории нет: одна ревизия, нулевое место.
    revision: 1,
    event_seq: 0,
    role,
    status,
    // Запуск и входное сообщение у прежней записи неизвестны, но поля
    // присутствуют всегда: пропуск был бы неполной записью, а не «нет связи».
    origin: { kind: "legacy", run_id: null, input_message_id: null },
    blocks,
  });
  if (!checked.ok) {
    // Скаляры проверены выше; остаток замечаний — про собранный блок.
    fail("legacy_message", checked.issues.join("; "));
  }

  return cloneJson(checked.value);
}
