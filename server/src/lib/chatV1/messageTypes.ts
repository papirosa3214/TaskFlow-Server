// Сообщение чата v1 (ядро wire-формата).
//
// Форма записи, которую сервер отдаёт и принимает на границе: одно сообщение
// одной ревизии, со своим местом в потоке событий (`event_seq`) и списком
// блоков. Текст модели — markdown внутри text-блока; ручной JSON от модели
// этот wire не требует, его создаёт сервер.
//
// Все поля обязательны. Идентификаторы — непустые строки, которые валидатор
// не нормализует; числа — безопасные целые JS.

import type { BlockV1 } from "./blockTypes.js";
import type { MessageOrigin } from "./originTypes.js";

/** Роль автора сообщения в разговоре. */
export type MessageRole = "user" | "assistant" | "system" | "tool";

/** Состояние сообщения целиком. */
export type MessageStatus = "streaming" | "complete" | "error" | "cancelled";

/** Сообщение чата v1. */
export interface ChatMessageV1 {
  schema_version: 1;
  conversation_id: string;
  message_id: string;
  /** Ревизия сообщения, целое >= 1. */
  revision: number;
  /** Место в потоке событий, целое >= 0. */
  event_seq: number;
  role: MessageRole;
  status: MessageStatus;
  origin: MessageOrigin;
  blocks: BlockV1[];
}
