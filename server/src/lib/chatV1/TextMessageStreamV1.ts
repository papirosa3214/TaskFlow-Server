// Контроллер живого текстового потока v1: одно сообщение чата от start до финала.
//
// Один маленький класс без проводки: он не подключён ни к runtime, ни к
// маршрутам, ни к WS, ни к БД. Его дело — держать последнее состояние одного
// сообщения и выдавать по нему события wire-формата. Сборку событий и проверку
// формы класс не повторяет, а берёт у фундамента:
//   - сообщение проверяет `validateMessage` (контекст в конструкторе и значение
//     снимка), поэтому политика роль/происхождение здесь не выдумывается:
//     пара принимается ровно такая, какую уже признаёт ядро (internal → system
//     допустим, owner требует user и т.д.);
//   - блок текст собирает здесь же, потому что собирать нечего: text-блок —
//     это markdown-текст как есть. Второй формы текста на проводе нет, разметку
//     для телефона сервер не готовит;
//   - блок `widget` приходит готовым отрезком (`startWidget`): имя компонента и
//     JSON виджета уже разобраны один раз снаружи (`markdownSegmentsV1.ts`).
//     Виджет не растёт дельтами — он появляется целиком по закрытой ограде,
//     поэтому у него `block.start` и сразу `block.complete`;
//   - блок `html` — такая же готовая страница (`startHtml`): разметку разобрал
//     `chatBlocks.ts`, здесь она уходит строкой как есть;
//   - блок `step` — типизированный шаг (`startStep` / `updateStep` /
//     `completeStep`), без текстовых дельт; один ID от start до complete;
//   - событие собирает `makeMessageEvent`, который сам проверяет снимок и
//     требует `seq` равным `message.event_seq`;
//   - копии делает `cloneJson`, поэтому наружу не уходят ссылки на состояние,
//     а в состояние — ссылки из входа.
//
// Границы (осознанно узкие):
//   - Семь видов событий, включая новую ревизию открытого step. typed/actions, дочерних задач, полного
//     сообщения в delta и `content` в delta нет.
//   - Идентификатор блока задаёт вызывающая сторона: из текста, типа или хеша
//     он не выводится, один block_id живёт от block.start до финала. Разметки
//     внутри блока нет — её нет и отдельными блоками.
//   - Идентификатор события детерминирован: кортеж из разговора, сообщения и
//     номера события. Ни UUID, ни хеша, ни случайности.
//   - `seq` и `message_revision` растут строго на каждое отданное событие:
//     ревизия сообщения равна номеру события. Ревизия блока растёт на каждое
//     изменение блока (append, финализация), это отдельный счётчик.
//   - Таймеров и часов нет: дельта несёт только приращение текста, а снимок —
//     накопленный markdown. Ни порогов, ни разметки по времени.
//   - История событий и кусков не хранится: только последнее состояние блоков.
//   - `finalContent` строкой авторитетно заменяет накопленный источник — так
//     ловятся хвосты и исправления.
//   - `complete()`/`fail()` финализируют блоки; `fail()` не выдаёт по
//     событию на блок, а только `message.error` с полным снимком.
//   - После терминального состояния (`message.complete` | `message.error`)
//     дополняющие и завершающие методы новых событий не выдают — но битые
//     аргументы всё равно дают `TypeError`, до любых изменений.
//   - Ничего не мутирует аргументы и не отдаёт изменяемых ссылок: снимок и
//     событие всегда копии.

import { cloneJson } from "./cloneJson.js";
import {t3ActionLink} from "./t3ActionLink.js";
import { extractPreview } from "../../runtime/thinkingCompression.js";

import { makeMessageEvent } from "./makeMessageEvent.js";

import { validateMessage } from "./validateMessage.js";

import { isJsonObject } from "./jsonValue.js";

import type { ChatBlock } from "../chatBlocks.js";

import type {
  BlockStatus,
  BlockV1,
  HtmlBlockV1,
  TextBlockV1,
  StepBlockV1,
  ThinkingBlockV1,
  WidgetBlockV1,
} from "./blockTypes.js";
import type { MessageEventTypeV1, MessageEventV1 } from "./eventTypes.js";
import type { ChatMessageV1, MessageRole, MessageStatus } from "./messageTypes.js";
import type { MessageOrigin } from "./originTypes.js";

/** Вход контроллера: контекст сообщения. */
export interface TextMessageStreamV1Options {
  conversation_id: string;
  message_id: string;
  role: MessageRole;
  origin: MessageOrigin;
}

/** Что класс держит по сообщению: только последнее состояние. */
interface StreamState {
  conversation_id: string;
  message_id: string;
  role: MessageRole;
  origin: MessageOrigin;
  revision: number;
  event_seq: number;
  status: MessageStatus;
  blocks: BlockV1[];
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

/** Идентификатор события: однозначный кортеж, а не UUID и не хеш. */
function eventIdOf(conversationId: string, messageId: string, seq: number): string {
  return JSON.stringify(["chatv1", conversationId, messageId, seq]);
}

/**
 * Текст на проводе: markdown как есть плюс, когда он есть, готовая серверная
 * разметка этого текста (`text_blocks`, владелец 19.11.2026). Второй формы
 * текста нет: `content` остаётся авторитетным markdown.
 */
function textBlock(
  blockId: string,
  revision: number,
  status: BlockStatus,
  content: string,
  textBlocks?: ChatBlock[],
  textTail?: string,
): TextBlockV1 {
  return {
    block_id: blockId,
    type: "text",
    revision,
    status,
    format: "markdown",
    content,
    ...(textBlocks === undefined ? {} : { text_blocks: textBlocks }),
    ...(textTail === undefined ? {} : { text_tail: textTail }),
  };
}

/** Хвост блока: часть текста после готовой разметки. Проверка формы. */
function requireTextTail(value: unknown, field: string): void {
  if (value === undefined) return;
  if (typeof value !== "string") fail(field, "must be a string when present");
}

/** Хвост блока из состояния: без разметки хвоста нет — текст рисуется целиком. */
function textTailOf(block: BlockV1): string | undefined {
  return isTextBlockV1(block) ? block.text_tail : undefined;
}

/**
 * Готовая разметка снаружи: список серверных блоков или ничего. Форму самих
 * блоков проверил `chatBlocks.ts`, здесь только список объектов.
 */
function requireTextBlocks(value: unknown, field: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) fail(field, "must be an array of blocks when present");
  value.forEach((item, index) => {
    if (!isJsonObject(item)) fail(`${field}[${index}]`, "must be a JSON object");
  });
}

/** Готовая разметка: копия списка, чтобы состояние не делило ссылки со входом. */
function textBlocksOf(block: BlockV1): ChatBlock[] | undefined {
  return isTextBlockV1(block) ? block.text_blocks : undefined;
}

/** Второй разобранный вид блока на проводе: компонент и его JSON. */
function widgetBlock(
  blockId: string,
  revision: number,
  status: BlockStatus,
  component: string,
  props: { [key: string]: unknown },
  widgetIndex: number,
): WidgetBlockV1 {
  return {
    block_id: blockId,
    type: "widget",
    revision,
    status,
    component,
    props,
    widget_index: widgetIndex,
  };
}

/** Готовая HTML-страница: разметка строкой, без правок и раскладки. */
function htmlBlock(
  blockId: string,
  revision: number,
  status: BlockStatus,
  html: string,
): HtmlBlockV1 {
  return { block_id: blockId, type: "html", revision, status, html };
}

/** Шаг инструмента: известный блок с title/state/detail на верхнем уровне. */
function stepBlock(
  blockId: string,
  revision: number,
  status: BlockStatus,
  data: { [key: string]: unknown },
): StepBlockV1 {
  return {
    block_id: blockId, type: "step", revision, status,
    title: data.name as string,
    state: data.state as StepBlockV1["state"],
    detail: (data.detail ?? data.description) as string,
    ...(typeof data.output === "string" && data.output ? { output: data.output } : {}),
    ...(t3ActionLink(data.t3_link)?{t3_link:t3ActionLink(data.t3_link)}:{}),
  };
}

/** Размышление роли: живой текст и признак «сразу раскрыт». */
function thinkingBlock(
  blockId: string,
  revision: number,
  status: BlockStatus,
  content: string,
  preview?: string,
): ThinkingBlockV1 {
  return {
    block_id: blockId, type: "thinking", revision, status, content, collapsed: false,
    preview: preview ?? extractPreview(content),
  };
}

/**
 * Текстовый ли это блок.
 *
 * Проверка отдельной функцией, а не голым сравнением `type`: у незнакомого
 * блока `type` — просто строка, и отрицательное сравнение его из объединения
 * не убирает (TypeScript не умеет «строка, но не "text"»). Положение
 * спасает положительное сужение.
 */
function isTextBlockV1(block: BlockV1): block is TextBlockV1 {
  return block.type === "text";
}

/** Размышление не текстовый блок: текстовые дельты в него не идут. */
function isThinkingBlockV1(block: BlockV1): block is ThinkingBlockV1 {
  return block.type === "thinking";
}

/** Содержимое блока при финализации: текст заменяется, виджет остаётся как есть. */
function finalized(block: BlockV1): BlockV1 {
  if (isTextBlockV1(block)) {
    // Хвост переезжает в готовый блок как есть: разметку на полный текст
    // ставит тот, кто закрывает блок (reconcile/complete), а при обрыве
    // (fail) хвост — единственное, чем текст ещё можно дорисовать.
    return textBlock(
      block.block_id,
      block.revision + 1,
      "complete",
      block.content,
      block.text_blocks,
      block.text_tail,
    );
  }
  if (block.type === "step" && (block as StepBlockV1).state === "running") {
    return { ...(block as StepBlockV1), revision: block.revision + 1, status: "complete", state: "error" };
  }
  return { ...block, revision: block.revision + 1, status: "complete" };
}

/**
 * Живой текстовый поток одного сообщения чата v1.
 *
 * Класс ничего не запускает и никуда не отправляет: вызывающая сторона берёт
 * отданные события и решает сама. Все методы возвращают события в порядке
 * применения; пустой массив означает «изменений нет».
 */
export class TextMessageStreamV1 {
  private readonly state: StreamState;

  private started = false;

  private terminal = false;

  /**
   * @throws TypeError — если контекст не проходит `validateMessage`
   * (идентификаторы, роль, происхождение и их пара).
   */
  constructor(options: TextMessageStreamV1Options) {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      fail("options", "must be an object with conversation_id, message_id, role and origin");
    }

    // Контекст проверяется тем же ядром, что и снимок: начальный снимок
    // (revision 1, event_seq 0, streaming, без блоков) — валидное сообщение.
    const initial = {
      schema_version: 1 as const,
      conversation_id: options.conversation_id,
      message_id: options.message_id,
      revision: 1,
      event_seq: 0,
      role: options.role,
      status: "streaming" as MessageStatus,
      origin: options.origin,
      blocks: [],
    };
    const checked = validateMessage(initial);
    if (!checked.ok) fail("options", checked.issues.join("; "));

    const message = checked.value;
    this.state = {
      conversation_id: message.conversation_id,
      message_id: message.message_id,
      role: message.role,
      // origin копируется: подмена объекта вызывающей стороной состояние не меняет.
      origin: cloneJson(message.origin),
      revision: 1,
      event_seq: 0,
      status: "streaming",
      blocks: [],
    };
  }

  /** Начало потока: `message.start`, seq 1, revision 1. Повтор — без событий. */
  start(): MessageEventV1[] {
    if (this.started) return [];
    this.started = true;
    return [this.nextEvent("message.start")];
  }

  /**
   * Кусок текста в блок.
   *
   * Блока ещё нет — приходит `block.start` (пустой streaming-блок, revision 1)
   * и следом `block.delta` (revision 2, `append_text` = кусок). Снимок несёт
   * накопленный markdown; разметки и её порогов нет.
   *
   * @throws TypeError — до `start`, при пустом `block_id`, не строке `delta`
   * или попытке дописать уже завершённый блок; состояние при отказе не меняется.
   */
  appendText(
    blockId: string,
    delta: string,
    textBlocks?: ChatBlock[],
    textTail?: string,
  ): MessageEventV1[] {
    requireNonEmptyString(blockId, "block_id");
    if (typeof delta !== "string") fail("delta", "must be a string (empty allowed)");
    requireTextBlocks(textBlocks, "textBlocks");
    requireTextTail(textTail, "textTail");
    if (!this.started) fail("start", "must call start() before appendText()");
    if (this.terminal) return [];

    const events: MessageEventV1[] = [];
    let index = this.indexOf(blockId);
    let previous: TextBlockV1;
    if (index < 0) {
      previous = textBlock(blockId, 1, "streaming", "");
      this.state.blocks.push(previous);
      index = this.state.blocks.length - 1;
      events.push(this.nextEvent("block.start", { block_id: blockId }));
    } else {
      const existing = this.state.blocks[index];
      if (!isTextBlockV1(existing)) {
        fail("block_id", `block "${blockId}" is not a text block, text deltas are not accepted`);
      }
      previous = existing;
      if (previous.status !== "streaming") {
        fail("block_id", `block "${blockId}" is already complete`);
      }
    }

    const content = previous.content + delta;
    // Разметка приходит готовой снаружи и относится ко всему накопленному
    // тексту блока; без неё блок остаётся прежним (только markdown).
    const markup = textBlocks === undefined ? textBlocksOf(previous) : [...textBlocks];
    // Хвост по умолчанию остаётся прежним: без него дельта не меняет картину.
    const tail = textTail === undefined ? textTailOf(previous) : textTail;
    this.state.blocks[index] = textBlock(
      blockId,
      previous.revision + 1,
      "streaming",
      content,
      markup,
      tail,
    );
    events.push(
      this.nextEvent("block.delta", {
        block_id: blockId,
        append_text: delta,
        ...(textBlocks === undefined ? {} : { text_blocks: [...textBlocks] }),
        ...(textTail === undefined ? {} : { text_tail: textTail }),
      }),
    );
    return events;
  }

  /**
   * HTML-страница целиком: `block.start` (streaming, revision 1) без дельт.
   *
   * Разметка известна сразу по закрытой ограде, поэтому блока нет до
   * `startHtml` и после него он не растёт. Завершает его `completeBlock`.
   *
   * @throws TypeError — до `start`, при пустом/пробельном `block_id` или
   * `html`, или уже занятом `block_id`; состояние при отказе не меняется.
   */
  startHtml(blockId: string, html: string): MessageEventV1[] {
    requireNonEmptyString(blockId, "block_id");
    requireNonEmptyString(html, "html");
    if (!this.started) fail("start", "must call start() before startHtml()");
    if (this.terminal) return [];
    if (this.indexOf(blockId) >= 0) {
      fail("block_id", `block "${blockId}" is already in the message`);
    }

    this.state.blocks.push(htmlBlock(blockId, 1, "streaming", html));
    return [this.nextEvent("block.start", { block_id: blockId })];
  }

  /**
   * Виджет целиком: `block.start` (streaming, revision 1) без дельт.
   *
   * Виджет не растёт по кускам: он приходит по уже закрытой ограде, поэтому
   * его содержимое известно сразу. Завершает его `completeBlock` (без
   * `finalContent`, у виджета заменять содержимое нечем).
   *
   * @throws TypeError — до `start`, при пустом `block_id`/`component`, не
   * JSON-объекте `props`, номере виджета не целым >= 0 или уже занятом
   * `block_id`; состояние при отказе не меняется.
   */
  startWidget(
    blockId: string,
    component: string,
    props: { [key: string]: unknown },
    widgetIndex: number,
  ): MessageEventV1[] {
    requireNonEmptyString(blockId, "block_id");
    requireNonEmptyString(component, "component");
    if (!isJsonObject(props)) fail("props", "must be a JSON object");
    // Номер виджета задаёт сервер при разборе ограды (`markdownSegmentsV1`):
    // блок приходит с ним и в дельте не появляется, поэтому номер неизменен.
    if (typeof widgetIndex !== "number" || !Number.isSafeInteger(widgetIndex) || widgetIndex < 0) {
      fail("widget_index", "must be a safe integer >= 0");
    }
    if (!this.started) fail("start", "must call start() before startWidget()");
    if (this.terminal) return [];
    if (this.indexOf(blockId) >= 0) {
      fail("block_id", `block "${blockId}" is already in the message`);
    }

    this.state.blocks.push(widgetBlock(blockId, 1, "streaming", component, props, widgetIndex));
    return [this.nextEvent("block.start", { block_id: blockId })];
  }

  /**
   * Шаг инструмента: `block.start` (streaming, revision 1) без дельт.
   *
   * ID задаёт вызывающая сторона и живёт до `completeStep`. Повтор того же
   * ID кадров не плодит. `data` копируется: снаружи объект потом меняют.
   *
   * @throws TypeError — до `start`, при пустом `block_id` или не JSON-объекте
   * `data`; состояние при отказе не меняется.
   */
  startStep(blockId: string, data: { [key: string]: unknown }): MessageEventV1[] {
    requireNonEmptyString(blockId, "block_id");
    if (!isJsonObject(data)) fail("data", "must be a JSON object");
    if (!this.started) fail("start", "must call start() before startStep()");
    if (this.terminal) return [];
    if (this.indexOf(blockId) >= 0) return [];

    this.state.blocks.push(stepBlock(blockId, 1, "streaming", data));
    return [this.nextEvent("block.start", { block_id: blockId })];
  }

  /** Новая ревизия открытого шага, не меняющая его позицию или границу текста. */
  updateStep(blockId: string, data: { [key: string]: unknown }): MessageEventV1[] {
    if (this.terminal) return [];
    const index = this.indexOf(blockId);
    if (index < 0) return [];
    const block = this.state.blocks[index];
    if (block.type !== "step" || block.status !== "streaming") return [];
    const current = block as StepBlockV1;
    if (current.state !== "running") return [];
    const link = t3ActionLink(data.t3_link);
    if (!link || JSON.stringify(current.t3_link) === JSON.stringify(link)) return [];
    this.state.blocks[index] = { ...current, t3_link: link, revision: current.revision + 1 };
    return [this.nextEvent("block.update", { block_id: blockId })];
  }

  /**
   * Конец шага: `block.complete` того же ID с итоговым `data`.
   *
   * @throws TypeError — при пустом `block_id`, не JSON-объекте `data`,
   * неизвестном блоке или блоке не `step`; завершённый шаг и терминальное
   * сообщение дают пустой массив.
   */
  completeStep(blockId: string, data: { [key: string]: unknown }): MessageEventV1[] {
    requireNonEmptyString(blockId, "block_id");
    if (!isJsonObject(data)) fail("data", "must be a JSON object");
    if (this.terminal) return [];

    const index = this.indexOf(blockId);
    if (index < 0) fail("block_id", `block "${blockId}" is not in the message`);
    const block = this.state.blocks[index];
    if (block.type !== "step") fail("block_id", `block "${blockId}" is not a step block`);
    if (block.status === "complete") return [];

    this.state.blocks[index] = stepBlock(blockId, block.revision + 1, "complete", data);
    return [this.nextEvent("block.complete", { block_id: blockId })];
  }

  /**
   * Начало размышления: `block.start` streaming-блока с пустым текстом.
   *
   * Как и шаг, не отрезок markdown и не часть текстового блока. Повтор того же
   * ID кадров не плодит и текстовую границу не ставит.
   *
   * @throws TypeError — до `start` или при пустом `block_id`.
   */
  startThinking(blockId: string): MessageEventV1[] {
    requireNonEmptyString(blockId, "block_id");
    if (!this.started) fail("start", "must call start() before startThinking()");
    if (this.terminal) return [];
    if (this.indexOf(blockId) >= 0) return [];

    this.state.blocks.push(thinkingBlock(blockId, 1, "streaming", ""));
    return [this.nextEvent("block.start", { block_id: blockId })];
  }

  /**
   * Приращение текста размышления: `block.delta` с `append_text`, без разметки.
   *
   * @throws TypeError — до `start`, при пустом `block_id`, не строке `delta`,
   * неизвестном блоке или блоке не `thinking`; попытка дописать в закрытый блок
   * тоже ошибка. Состояние при отказе не меняется.
   */
  appendThinking(blockId: string, delta: string): MessageEventV1[] {
    requireNonEmptyString(blockId, "block_id");
    if (typeof delta !== "string") fail("delta", "must be a string (empty allowed)");
    if (!this.started) fail("start", "must call start() before appendThinking()");
    if (this.terminal) return [];

    const index = this.indexOf(blockId);
    if (index < 0) fail("block_id", `block "${blockId}" is not in the message`);
    const block = this.state.blocks[index];
    if (!isThinkingBlockV1(block)) fail("block_id", `block "${blockId}" is not a thinking block`);
    if (block.status !== "streaming") fail("block_id", `block "${blockId}" is already complete`);

    this.state.blocks[index] = thinkingBlock(
      blockId, block.revision + 1, "streaming", block.content + delta,
    );
    return [this.nextEvent("block.delta", { block_id: blockId, append_text: delta })];
  }

  /**
   * Конец размышления: `block.complete` с полным текстом (или накопленным).
   *
   * @throws TypeError — при пустом `block_id`, не строке `content`, неизвестном
   * блоке или блоке не `thinking`; уже закрытый блок и терминальное сообщение
   * дают пустой массив.
   */
  completeThinking(blockId: string, content?: string): MessageEventV1[] {
    requireNonEmptyString(blockId, "block_id");
    if (content !== undefined && typeof content !== "string") {
      fail("content", "must be a string when present");
    }
    if (this.terminal) return [];

    const index = this.indexOf(blockId);
    if (index < 0) fail("block_id", `block "${blockId}" is not in the message`);
    const block = this.state.blocks[index];
    if (!isThinkingBlockV1(block)) fail("block_id", `block "${blockId}" is not a thinking block`);
    if (block.status === "complete") return [];

    this.state.blocks[index] = thinkingBlock(
      blockId, block.revision + 1, "complete", content ?? block.content,
    );
    return [this.nextEvent("block.complete", { block_id: blockId })];
  }

  /**
   * Замена текста уже закрытого размышления (пришёл перевод).
   *
   * Reducer телефона принимает `block.complete` с большей ревизией, поэтому
   * новый кадр заменяет прежний текст без нового блока и без дельты.
   *
   * @throws TypeError — при пустом `block_id`, не строке `content`, неизвестном
   * блоке или блоке не `thinking`; терминальное сообщение даёт пустой массив.
   */
  replaceThinking(blockId: string, content: string): MessageEventV1[] {
    requireNonEmptyString(blockId, "block_id");
    if (typeof content !== "string") fail("content", "must be a string");
    if (this.terminal) return [];

    const index = this.indexOf(blockId);
    if (index < 0) fail("block_id", `block "${blockId}" is not in the message`);
    const block = this.state.blocks[index];
    if (!isThinkingBlockV1(block)) fail("block_id", `block "${blockId}" is not a thinking block`);

    this.state.blocks[index] = thinkingBlock(blockId, block.revision + 1, "complete", content);
    return [this.nextEvent("block.complete", { block_id: blockId })];
  }

  /**
   * Конец блока: `block.complete` с финальным markdown-текстом.
   *
   * `finalContent` строкой авторитетно заменяет накопленный источник (в том
   * числе пустой строкой), без него берётся накопленный текст. У виджета
   * заменять нечего: содержимое фиксируется при появлении, поэтому
   * `finalContent` для него — ошибка вызывающей стороны.
   *
   * @throws TypeError — при пустом `block_id`, не строке `finalContent`,
   * `finalContent` у виджета или неизвестном блоке; завершённый блок и
   * терминальное сообщение дают пустой массив.
   */
  completeBlock(
    blockId: string,
    finalContent?: string,
    textBlocks?: ChatBlock[],
    textTail?: string,
  ): MessageEventV1[] {
    requireNonEmptyString(blockId, "block_id");
    if (finalContent !== undefined && typeof finalContent !== "string") {
      fail("finalContent", "must be a string when present");
    }
    requireTextBlocks(textBlocks, "textBlocks");
    requireTextTail(textTail, "textTail");
    if (this.terminal) return [];

    const index = this.indexOf(blockId);
    if (index < 0) fail("block_id", `block "${blockId}" is not in the message`);
    const block = this.state.blocks[index];
    if (block.status === "complete") return [];
    if (isTextBlockV1(block)) {
      const content = finalContent === undefined ? block.content : finalContent;
      // Готовый блок несёт полный текст ответа: по умолчанию хвоста нет.
      const tail = textTail === undefined ? "" : textTail;
      this.state.blocks[index] = textBlock(
        blockId,
        block.revision + 1,
        "complete",
        content,
        textBlocks === undefined ? block.text_blocks : [...textBlocks],
        tail,
      );
    } else {
      if (finalContent !== undefined) {
        fail("finalContent", `block "${blockId}" is not a text block: its content is fixed at start`);
      }
      this.state.blocks[index] = { ...block, revision: block.revision + 1, status: "complete" };
    }
    return [this.nextEvent("block.complete", { block_id: blockId })];
  }

  /**
   * Конец сообщения: по одному `block.complete` на каждый живой блок в порядке
   * появления, затем `message.complete`. Повтор — без событий.
   */
  complete(): MessageEventV1[] {
    if (this.terminal) return [];
    if (!this.started) fail("complete", "must call start() before complete()");

    const events: MessageEventV1[] = [];
    this.state.blocks.forEach((block, index) => {
      if (block.status !== "streaming") return;
      this.state.blocks[index] = finalized(block);
      events.push(this.nextEvent("block.complete", { block_id: block.block_id }));
    });

    this.state.status = "complete";
    events.push(this.nextEvent("message.complete"));
    this.terminal = true;
    return events;
  }

  /**
   * Конец с ошибкой или отменой: частичные блоки финализируются (текст как
   * есть, status complete), затем одно событие `message.error`.
   *
   * @throws TypeError — при пустом `code`, не булевом `retryable`/`cancelled`;
   * повтор и терминальное состояние дают пустой массив.
   */
  fail(code: string, retryable: boolean, cancelled?: boolean): MessageEventV1[] {
    requireNonEmptyString(code, "code");
    if (typeof retryable !== "boolean") fail("retryable", "must be a boolean");
    if (cancelled !== undefined && typeof cancelled !== "boolean") {
      fail("cancelled", "must be a boolean when present");
    }
    if (this.terminal) return [];
    if (!this.started) fail("start", "must call start() before fail()");

    this.state.blocks.forEach((block, index) => {
      if (block.status === "complete") return;
      this.state.blocks[index] = finalized(block);
    });

    this.state.status = cancelled === true ? "cancelled" : "error";
    const event = this.nextEvent("message.error", { error: { code, retryable } });
    this.terminal = true;
    return [event];
  }

  /**
   * Последнее состояние сообщения — валидный снимок v1.
   *
   * Всегда копия: ни блоки, ни происхождение не связаны с состоянием класса.
   */
  snapshot(): ChatMessageV1 {
    const checked = validateMessage(this.rawSnapshot());
    if (!checked.ok) {
      throw new TypeError(`state: ${checked.issues.join("; ")}`);
    }
    return cloneJson(checked.value);
  }

  private indexOf(blockId: string): number {
    return this.state.blocks.findIndex((block) => block.block_id === blockId);
  }

  /** Снимок из состояния; блоки не копируются — копирует тот, кому отдаём. */
  private rawSnapshot(): ChatMessageV1 {
    return {
      schema_version: 1,
      conversation_id: this.state.conversation_id,
      message_id: this.state.message_id,
      revision: this.state.revision,
      event_seq: this.state.event_seq,
      role: this.state.role,
      status: this.state.status,
      origin: this.state.origin,
      blocks: this.state.blocks,
    };
  }

  /**
   * Собирает следующее событие и сдвигает метаданные.
   *
   * Ревизия сообщения равна номеру события, поэтому `seq` и `message_revision`
   * растут строго на каждое отданное событие, а снимок события совпадает с
   * конвертом (это и требует `makeMessageEvent`).
   */
  private nextEvent(
    type: MessageEventTypeV1,
    extra: {
      block_id?: string;
      append_text?: string;
      text_blocks?: ChatBlock[];
      text_tail?: string;
      error?: { code: string; retryable: boolean };
    } = {},
  ): MessageEventV1 {
    const seq = this.state.event_seq + 1;
    const message: ChatMessageV1 = { ...this.rawSnapshot(), revision: seq, event_seq: seq };

    const event = makeMessageEvent({
      message,
      event_id: eventIdOf(this.state.conversation_id, this.state.message_id, seq),
      seq,
      type,
      block_id: extra.block_id,
      append_text: extra.append_text,
      text_blocks: extra.text_blocks,
      text_tail: extra.text_tail,
      error: extra.error,
    });

    this.state.event_seq = seq;
    this.state.revision = seq;
    return event;
  }
}
