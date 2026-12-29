// События чата v1 (ядро wire-формата событий).
//
// Одно событие — одно изменение состояния разговора. Событие не собирается в
// ленту и не применяется здесь: это отдельный reducer позже. Здесь только
// форма записи и типы полезных нагрузок.
//
// Конверт у всех видов одинаковый: версия схемы, идентификаторы события
// и разговора, ревизия сообщения, место в потоке (`seq`) и вид события.
// Идентификаторы не нормализуются: строка проверяется на непустоту и
// сохраняется как есть. `seq` и `message_revision` — безопасные целые JS
// (seq >= 1, revision >= 1).
//
// Полная нагрузка сообщения (`message`) у message.start/message.complete и у
// message.error несёт проверенный снимок целиком; его conversation_id,
// message_id, revision и event_seq совпадают с конвертом. Блочные события
// несут один блок из снимка: start/update/complete — блок целиком, delta — только
// идентификатор блока, его ревизию и добавленный текст. Полного сообщения,
// `content` и `render_blocks` в delta нет: текст на проводе существует одной
// формой — markdown в блоке, и второй разметки события не несут.

import type { ChatBlock } from "../chatBlocks.js";
import type { BlockV1 } from "./blockTypes.js";
import type { ChatMessageV1 } from "./messageTypes.js";

/** Вид события сообщения v1. */
export type MessageEventTypeV1 =
  | "message.start"
  | "block.start"
  | "block.update"
  | "block.delta"
  | "block.complete"
  | "message.complete"
  | "message.error";

/** Нагрузка message.start: проверенный снимок сообщения. */
export interface MessageStartPayloadV1 {
  message: ChatMessageV1;
}

/** Нагрузка block.start: блок снимка как есть. */
export interface BlockStartPayloadV1 {
  block: BlockV1;
}

/** Нагрузка block.delta: кусок текста блока и, на пороге, его разметка. */
export interface BlockDeltaPayloadV1 {
  block_id: string;
  /** Explicit type, also when the consumer missed block.start. */
  block_type: "text" | "thinking";
  /** Ревизия блока, к которому относится кусок. */
  revision: number;
  /** Добавленный текст; пустая строка допустима. */
  append_text: string;
  /**
   * Готовая серверная разметка блока на этот момент (владелец 19.11.2026):
   * весь накопленный текст в `ChatBlock[]`, а не кусок. Приходит не чаще
   * раза в 300 мс; без неё дельта выглядит ровно как раньше.
   */
  text_blocks?: ChatBlock[];
  /**
   * Хвост блока после `text_blocks` — часть накопленного текста, которой в
   * разметке нет. Приходит с каждой дельтой: хвост растёт вместе с текстом,
   * поэтому устаревший хвост теряет символы. Пустая строка — покрыт весь.
   */
  text_tail?: string;
}

/** Нагрузка block.complete: готовый блок целиком. */
export interface BlockCompletePayloadV1 {
  block: BlockV1;
}

/** Нагрузка message.complete: проверенный снимок сообщения. */
export interface MessageCompletePayloadV1 {
  message: ChatMessageV1;
}

/** Нагрузка message.error: снимок в состоянии error|cancelled, код и повтор. */
export interface MessageErrorPayloadV1 {
  message: ChatMessageV1;
  /** Код причины; непустая строка, без нормализации. */
  code: string;
  /** Можно ли повторить ход. */
  retryable: boolean;
}

/** Общий конверт события v1. */
interface MessageEventEnvelopeV1 {
  schema_version: 1;
  event_id: string;
  conversation_id: string;
  message_id: string;
  /** Место в потоке событий, целое >= 1. */
  seq: number;
  /** Ревизия сообщения, о котором событие, целое >= 1. */
  message_revision: number;
}

/** Событие message.start. */
export interface MessageStartEventV1 extends MessageEventEnvelopeV1 {
  type: "message.start";
  payload: MessageStartPayloadV1;
}

/** Событие block.start. */
export interface BlockStartEventV1 extends MessageEventEnvelopeV1 {
  type: "block.start";
  payload: BlockStartPayloadV1;
}

/** Полная новая ревизия ещё открытого step, без текстовой дельты. */
export interface BlockUpdateEventV1 extends MessageEventEnvelopeV1 {
  type: "block.update";
  payload: BlockStartPayloadV1;
}

/** Событие block.delta. */
export interface BlockDeltaEventV1 extends MessageEventEnvelopeV1 {
  type: "block.delta";
  payload: BlockDeltaPayloadV1;
}

/** Событие block.complete. */
export interface BlockCompleteEventV1 extends MessageEventEnvelopeV1 {
  type: "block.complete";
  payload: BlockCompletePayloadV1;
}

/** Событие message.complete. */
export interface MessageCompleteEventV1 extends MessageEventEnvelopeV1 {
  type: "message.complete";
  payload: MessageCompletePayloadV1;
}

/** Событие message.error. */
export interface MessageErrorEventV1 extends MessageEventEnvelopeV1 {
  type: "message.error";
  payload: MessageErrorPayloadV1;
}

/** Событие сообщения v1; вид различается по полю `type`. */
export type MessageEventV1 =
  | MessageStartEventV1
  | BlockStartEventV1
  | BlockUpdateEventV1
  | BlockDeltaEventV1
  | BlockCompleteEventV1
  | MessageCompleteEventV1
  | MessageErrorEventV1;

/**
 * Вход фабрики события: проверенный снимок сообщения и поля, которые даёт
 * вызывающая сторона. Идентификаторы и `seq` фабрика не выдумывает.
 */
export interface MakeMessageEventInput {
  message: ChatMessageV1;
  event_id: string;
  /** Должен совпадать с `message.event_seq`. */
  seq: number;
  type: MessageEventTypeV1;
  /** Только для block.start | block.delta | block.complete. */
  block_id?: string;
  /** Только для block.delta: готовая разметка блока (не чаще раза в 300 мс). */
  text_blocks?: ChatBlock[];
  /** Только для block.delta: обязательный текст добавления. */
  append_text?: string;
  /** Только для block.delta: хвост текста после готовой разметки. */
  text_tail?: string;
  /** Только для message.error. */
  error?: {
    code: string;
    retryable: boolean;
  };
}
