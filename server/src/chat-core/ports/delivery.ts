/**
 * Порт доставки сообщений ролям (владелец 01.12.2026).
 *
 * Здесь только типы — обещание между тремя частями:
 *   • `context/deliveryDecision.ts` — правило: что делать (решение + план действий);
 *   • `context/applyDelivery.ts` — исполнение плана через порт действий;
 *   • старое дерево (`runtime/deliveryReads.ts`, `runtime/deliverySink.ts`) —
 *     чтения SQL и настоящие побочные эффекты.
 *
 * Правило дерева: внутрь можно, наружу нельзя (`chat-core/README.md`, правило 1).
 * Поэтому порт не знает ни о `db`, ни о живых ходах: он называет только данные.
 */

/** Что стало с сообщением. Значения — те же, что возвращали старые функции. */
export type DeliveryDecision = "idle" | "queued" | "busy" | "working";

/**
 * Откуда пришло сообщение — тема карточки или личный/общий чат.
 *
 * Различие не косметическое, это два разных контракта на одном состоянии:
 * на стартующем слоте тема кладёт сообщение в инбокс слота и отвечает `busy`
 * (без coordination), а чат ещё и ставит coordination и отвечает `queued`.
 * Источник: старый `inProcessRun.ts`, `deliverTopicToWork` против
 * `deliverChatToWork`, ветки «роль ещё не работает» (до правки 01.12.2026).
 */
export type DeliveryEntry = "topic" | "chat";

/** Вход: сообщение и адрес, по которому его несут роли. */
export interface DeliveryTrigger {
  entry: DeliveryEntry;
  messageId: string;
  chatId: string;
  roleId: string;
  text: string;
}

/** Живой ход роли, в который можно подмешать сообщение. */
export interface DeliveryRunRef {
  runId: string;
  taskId: string;
  subtaskId?: string;
}

/** Слот работы, который ждёт сообщение. */
export interface DeliverySlotRef {
  subtaskId: string;
  taskId: string;
}

/**
 * Что известно о роли в момент доставки.
 *
 * Счётчики насыщены: `2` означает «два и больше». Ссылки (`run`, `startingSlot`)
 * заполнены только там, где выбор однозначен; это убирает из правила пары
 * «флаг + отдельная проверка длины», которые раньше дублировали друг друга.
 */
export interface DeliveryFacts {
  runs: 0 | 1 | 2;
  run: DeliveryRunRef | null;
  /** Это сообщение уже подмешано в ход роли (множество `messengerMessages`). */
  alreadyInRun: boolean;
  startingSlots: 0 | 1 | 2;
  startingSlot: DeliverySlotRef | null;
}

/** Действия, которые решение просит выполнить. Закрытый набор, не флаги. */
export type DeliveryEffect =
  | { kind: "retagQueue"; subtaskId: string }
  | { kind: "inbox"; subtaskId: string }
  | { kind: "ack" }
  | { kind: "coordination"; taskId: string; subtaskId?: string }
  | { kind: "steer" }
  | { kind: "log"; taskId: string; runId: string };

export interface DeliveryOutcome {
  decision: DeliveryDecision;
  effects: DeliveryEffect[];
}

/** Исполнитель эффектов. Реализация знает о базе, решение — нет. */
export interface DeliverySink {
  /** Переставить слот в очереди сообщения (`chat_message_queue.payload_json`). */
  retagQueue(subtaskId: string): void;
  /** Положить сообщение в инбокс слота. */
  insertInbox(subtaskId: string): void;
  /** Отметить сообщение принятым ходом (до подтверждения SDK). */
  ack(): void;
  /** Снять отметку принятия — только если `steer` упал. */
  unack(): void;
  /** Записать координацию работы (мягко: сбой не роняет доставку). */
  queueCoordination(taskId: string, subtaskId?: string): void;
  /** Подмешать сообщение в текущий ход роли. Бросает ошибку наружу. */
  steer(text: string): Promise<void>;
  /** Записать событие `topic_message_queued`. */
  logDelivery(taskId: string, runId: string): void;
}

/**
 * Чтения, без которых правило не работает. Все — чистые запросы: ничего не
 * меняют, не решают и не пишут. Реализация — `runtime/deliveryReads.ts`.
 *
 * `runsActive` — не решение, а подсказка «ход роли уже есть»: старый код в этом
 * случае ветку старта слота вообще не читал, и реализация обязана не читать её
 * тоже (лишний запрос в горячем пути доставки никому не нужен).
 */
export interface DeliveryReads {
  /** Сколько слотов роли ждут старта и какой из них единственный. */
  startingSlots(query: {
    roleId: string;
    recipientSubtaskId?: string;
    runsActive: boolean;
  }): { count: 0 | 1 | 2; slot: DeliverySlotRef | null };
  /** Стартует ли роль слот этой темы и в какой слот класть сообщение. */
  topicStart(query: {
    taskId: string;
    roleId: string;
    slotKey?: string;
    runsActive: boolean;
  }): { starting: boolean; slot: DeliverySlotRef | null };
  /** Комната сообщения; у сообщения без комнаты — запасная (сама задача). */
  messageChatId(messageId: string, fallbackChatId: string): string;
}
