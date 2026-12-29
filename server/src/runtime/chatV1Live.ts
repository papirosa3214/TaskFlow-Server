// Живой поток v1 в сокет: довести события одного сообщения до телефона.
//
// Одна обязанность: завести контроллер `TextMessageStreamV1` на одно сообщение
// чата и разослать отданные им события конвертом
// `{type: "chats:v1:event", chat_id, message_id, event}` через прежний
// ws-хелпер (`broadcastToUsers`). Ничего больше: таймеров нет, состояние —
// только сам поток и авторитетный финальный текст, БД и маршрутов нет,
// из `chatLiveTurn.ts` ничего не импортируется.
//
// Граница формата: старые события `chats:live:start` / `chats:live` /
// `chats:live:patch` / `chats:live:end` по-прежнему рассылает
// `chatLiveTurn.ts`, и этот класс их не трогает — текущая сборка приложения
// живёт на них. Здесь только новый провод v1.
//
// Три вида блоков из markdown. Обычный текст — `text` (markdown как есть) и
// растёт дельтами. Закрытая ограда ```widget / ```tf-widget — отдельный блок
// `widget` (`component` + `props`), закрытая ```html / ```artifact — блок
// `html` (разметка строкой). Оба появляются целиком: `block.start` и сразу
// `block.complete`. Разбирает текст не этот класс, а `markdownSegmentsV1` —
// поверх того же разбора, что и на старом проводе; второй разбор здесь не
// появляется. Незакрытая ограда виджетом и html не становится: она
// остаётся незакрытым текстом.
//
// Шаг инструмента — другая граница того же потока: не отрезок markdown и не
// элемент списка text/widget/html издателя. Его открывает и закрывает
// LiveTurn по tool start/end существующим `type: "step"` (`block.start` с
// устойчивым ID вызова, `block.complete` того же ID с итоговым state/detail).
// Повторное начало того же ID кадров не плодит и новой текстовой границы
// не ставит. Первое начало шага фиксирует offset в сыром live `source`:
// текст после шага — новый блок. `finalText` — текст последнего assistant
// turn, не concat всех дельт: он заменяет последнюю часть целиком, а
// подтверждённый pre-step не режется live-offset'ами.
//
// Конверт роли: live `source` — сырые дельты модели, но на телефон уходит
// только видимый текст. Оболочку снимает существующая грамматика
// `roleContractV1` (`liveRoleEnvelopeText`), второй разбор здесь не
// появляется: части режутся по видимому тексту, поэтому недописанный JSON
// (`{`, `{"ok":`, хвост после шага) не течёт в блоки, а готовые блоки
// (таблица, виджет, html) видны сразу, не дожидаясь `complete()`.
// Карта ответственности — `docs/2026-11-18-chat-v1-live-envelope.md`.
//
// Авторитетный финальный текст приходит отдельно (`replaceText` /
// `complete(finalText)`) и применяется при завершении: контроллер
// финализирует последнюю часть именно по нему, поэтому хвосты и исправления
// не теряются относительно накопленных дельт.
//
// Терминальность: после `complete()` или `fail()` дополняющие и завершающие
// вызовы ничего не рассылают.

import { TextMessageStreamV1 } from "../lib/chatV1/TextMessageStreamV1.js";
import { finalizeLiveParts } from "../lib/chatV1/finalizeLiveParts.js";
import { liveSourceParts } from "../lib/chatV1/liveSourceParts.js";
import { chatBlocksWithTail, openVisualFenceStart } from "../lib/chatBlocks.js";
import { markdownSegmentsV1 } from "../lib/chatV1/markdownSegmentsV1.js";
import { mayPublishPhoneOpenUIPreview } from "../lib/phoneOpenUIReply.js";
import { liveEnvelopeOpen, liveRoleEnvelopeText } from "../lib/roleContractV1.js";

import type { ChatBlock } from "../lib/chatBlocks.js";
import type { MessageEventV1 } from "../lib/chatV1/eventTypes.js";
import type { LiveSegmentV1 } from "../lib/chatV1/markdownSegmentsV1.js";
import type { MessageRole } from "../lib/chatV1/messageTypes.js";
import type { MessageOrigin } from "../lib/chatV1/originTypes.js";

import { broadcastToUsers } from "../ws.js";

/** Конверт v1-события в сокете: одно событие сообщения плюс адреса. */
export interface ChatV1WireEvent {
  type: "chats:v1:event";
  chat_id: string;
  message_id: string;
  event: MessageEventV1;
}

/** Вход издателя: контекст сообщения и адресаты рассылки. */
export interface ChatV1LivePublisherOptions {
  conversation_id: string;
  message_id: string;
  role: MessageRole;
  origin: MessageOrigin;
  /** Кому рассылать — адреса считаются на каждое событие. */
  audience: () => string[];
  /**
   * Часы порога разметки, мс (по умолчанию `Date.now`). Подменяются в тестах:
   * иначе проверка «не чаще раза в 300 мс» зависела бы от загрузки машины.
   */
  now?: () => number;
  /** Порог пересчёта разметки, мс. По решению владельца 19.11.2026 — 300. */
  markupIntervalMs?: number;
}

/** Порог готовой разметки живого хода (владелец 19.11.2026). */
const MARKUP_INTERVAL_MS = 300;

/** Уже выпущенный блок: идентификатор, вид, содержимое и признак закрытия. */
interface EmittedBlockV1 {
  id: string;
  kind: "text" | "widget" | "html";
  /** Накопленный или итоговый markdown; у виджета и html — пустая строка. */
  content: string;
  complete: boolean;
}

/**
 * Издатель живого потока v1: контроллер сообщения плюс рассылка в сокет.
 *
 * Контекст сообщения (идентификаторы, роль, происхождение и их пару)
 * проверяет сам контроллер, поэтому второй проверки здесь нет.
 */
export class ChatV1LivePublisher {
  private readonly stream: TextMessageStreamV1;

  private readonly conversationId: string;

  private readonly messageId: string;

  private readonly audience: () => string[];

  /** Авторитетный финальный текст: применяется при завершении блоков. */
  private finalText: string | null = null;

  private terminal = false;

  /** Накопленный источник ответа: из него считаются отрезки блоков. */
  private source = "";

  /** Выпущенные блоки в порядке появления; индекс совпадает с номером отрезка. */
  private blocks: EmittedBlockV1[] = [];

  /** Счётчик блоков: идентификатор блока не зависит от вида и хеша. */
  private blockSeq = 0;

  /** Часы порога разметки. */
  private readonly now: () => number;

  /** Порог разметки, мс: не чаще раза в него текстовый блок её несёт. */
  private readonly markupIntervalMs: number;

  /**
   * Время последней разметки блока. Обычные обновления ограничены порогом,
   * но первый текст и начало распознанного tf-json разметку несут сразу.
   */
  private readonly markupAt = new Map<string, number>();

  /** Дослать готовую разметку, даже если модель остановилась между дельтами. */
  private readonly pendingMarkup = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Сколько символов текста блока закрыто разметкой, которую телефон уже
   * получил. Из этого считается `text_tail` — часть ответа, которой в блоках
   * ещё нет (владелец 19.11.2026: ход не должен обрываться на разметке).
   */
  private readonly coveredAt = new Map<string, number>();

  /** Открытые шаги инструмента: повторный start того же ID кадров не плодит. */
  private readonly steps = new Set<string>();

  /** Закрытые шаги: повторный complete того же ID кадров не плодит. */
  private readonly completedSteps = new Set<string>();

  /** Открытые размышления: повторный start того же ID кадров не плодит. */
  private readonly startedThinking = new Set<string>();

  /** Закрытые размышления: повторный complete того же ID кадров не плодит. */
  private readonly completedThinking = new Set<string>();

  /**
   * Offset'ы в live `source`, где шаг открыл новый текстовый сегмент.
   * К last-turn `finalText` не применяются. Сырые — источник истины: по ним
   * считается видимая граница (`visibleCuts`), а режется уже видимый текст.
   */
  private readonly cuts: number[] = [];

  /**
   * Те же границы, но в видимом тексте: `liveRoleEnvelopeText(source).length`
   * на момент начала шага. Резать сырой JSON нельзя — суффикс конверта после
   * границы попал бы в блок как JSON.
   */
  private readonly visibleCuts: number[] = [];

  /**
   * Граница стоит между законченными ответами (вне конверта и ограды): текст
   * до и после проецируется отдельно, второй конверт не склеивается с первым.
   * Для такой границы `visibleCuts` не используется; для остальных он считается
   * от начала своей группы.
   */
  private readonly hardCuts: boolean[] = [];

  /**
   * @throws TypeError — если `audience` не функция (остальную форму
   * проверяет контроллер сообщения).
   */
  constructor(options: ChatV1LivePublisherOptions) {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new TypeError("options: must be an object with conversation_id, message_id, role, origin and audience");
    }
    if (typeof options.audience !== "function") {
      throw new TypeError("audience: must be a function returning user ids");
    }

    this.stream = new TextMessageStreamV1({
      conversation_id: options.conversation_id,
      message_id: options.message_id,
      role: options.role,
      origin: options.origin,
    });
    this.conversationId = options.conversation_id;
    this.messageId = options.message_id;
    this.audience = options.audience;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    this.markupIntervalMs =
      typeof options.markupIntervalMs === "number" && options.markupIntervalMs >= 0
        ? options.markupIntervalMs
        : MARKUP_INTERVAL_MS;
  }

  /** Начало потока: `message.start`. Повтор после старта — без событий. */
  start(): void {
    if (this.terminal) return;
    this.emit(this.stream.start());
  }

  /** Кусок текста модели: в текущий сегмент; после границы шага — новый блок. */
  appendText(chunk: string): void {
    if (this.terminal) return;
    if (typeof chunk !== "string") throw new TypeError("chunk: must be a string (empty allowed)");
    if (chunk.length === 0) return;
    this.source += chunk;
    this.emit(this.reconcile());
  }

  /**
   * Комментарий роли по ходу (правило R132, владелец 19.11.2026): отдельный
   * текстовый блок между шагами, не часть накопленного ответа.
   *
   * Граница ставится до и после текста. Вторая нужна на финале: он заменяет
   * только последнюю часть (`finalizeLiveParts`), поэтому с пустым хвостом
   * итог ложится своим блоком, а комментарий остаётся прежним блоком.
   */
  injectStatus(text: string): void {
    if (this.terminal) return;
    if (typeof text !== "string") throw new TypeError("text: must be a string");
    if (text.length === 0) return;
    this.markTextBoundary();
    this.source += text;
    this.markTextBoundary();
    this.emit(this.reconcile());
  }

  /**
   * Начало шага инструмента: `block.start` с устойчивым ID вызова.
   *
   * Не отрезок markdown — в список text/widget/html не попадает. Повтор
   * того же ID кадров не плодит и границу сегмента не дублирует. Первое
   * начало фиксирует offset: дальнейший текст не дописывается в блок до шага.
   */
  startStep(blockId: string, data: { [key: string]: unknown }): void {
    if (this.terminal) return;
    if (this.steps.has(blockId)) return;
    this.steps.add(blockId);
    this.markTextBoundary();
    // The next action must not leave the preceding comment in its first,
    // partially formatted frame. Ordinary mid-comment deltas stay throttled.
    this.flushPendingMarkup();
    this.emit(this.stream.startStep(blockId, data));
  }

  /** Обновление того же открытого шага без новой границы текста. */
  updateStep(blockId: string, data: { [key: string]: unknown }): void {
    if (this.terminal || !this.steps.has(blockId) || this.completedSteps.has(blockId)) return;
    this.emit(this.stream.updateStep(blockId, data));
  }

  /**
   * Конец шага: `block.complete` того же ID с итоговым state/detail.
   *
   * Без предшествующего start или после complete — без кадров.
   */
  completeStep(blockId: string, data: { [key: string]: unknown }): void {
    if (this.terminal) return;
    if (!this.steps.has(blockId) || this.completedSteps.has(blockId)) return;
    this.completedSteps.add(blockId);
    this.emit(this.stream.completeStep(blockId, data));
  }

  /**
   * Начало размышления: отдельный блок, не часть text/widget/html.
   * Текстовую границу не ставит — мысли идут своей полосой действий.
   */
  startThinking(blockId: string): void {
    if (this.terminal) return;
    if (this.startedThinking.has(blockId)) return;
    this.startedThinking.add(blockId);
    this.emit(this.stream.startThinking(blockId));
  }

  /** Живое приращение текста размышления; перед вызовом текст уже очищен. */
  appendThinking(blockId: string, delta: string): void {
    if (this.terminal) return;
    if (!this.startedThinking.has(blockId) || this.completedThinking.has(blockId)) return;
    this.emit(this.stream.appendThinking(blockId, delta));
  }

  /** Закрытие размышления полным текстом. */
  completeThinking(blockId: string, content?: string): void {
    if (this.terminal) return;
    if (!this.startedThinking.has(blockId) || this.completedThinking.has(blockId)) return;
    this.completedThinking.add(blockId);
    this.emit(this.stream.completeThinking(blockId, content));
  }

  /** Замена текста закрытого размышления после перевода. */
  replaceThinking(blockId: string, content: string): void {
    if (this.terminal) return;
    this.emit(this.stream.replaceThinking(blockId, content));
  }

  /**
   * Запомнить авторитетный итоговый текст: блоки получат именно его при
   * завершении, даже если дельты успели накопить другое.
   */
  replaceText(text: string): void {
    if (this.terminal) return;
    if (typeof text !== "string") throw new TypeError("text: must be a string (empty allowed)");
    this.finalText = text;
  }

  /**
   * Конец сообщения: незакрытые блоки финализируются по авторитетному тексту,
   * затем `message.complete`.
   *
   * `finalText` — текст последнего assistant turn; без него берётся
   * текст из `replaceText`. Live source и его cut'ы не подменяются.
   */
  complete(finalText?: string): void {
    if (this.terminal) return;
    if (finalText !== undefined) this.replaceText(finalText);
    // Терминальность ставится до рассылки: сбой доставки не оставит поток живым.
    this.terminal = true;
    this.clearPendingMarkup();

    const events: MessageEventV1[] = [];
    if (this.finalText !== null) {
      events.push(...this.reconcile(true));
      const kept = this.projectedSegments(true).length;
      for (const block of this.blocks.slice(kept)) {
        if (block.complete || block.kind !== "text") continue;
        this.emitCompleteText(events, block.id, "");
        block.content = "";
        block.complete = true;
      }
    }
    // Итог без единого блока (в том числе пустой текст) — один текстовый блок,
    // чтобы подтверждённый сервером текст не потерялся.
    if (this.blocks.length === 0 && this.finalText !== null) {
      const id = this.nextBlockId("text");
      events.push(...this.stream.appendText(id, this.finalText));
      this.blocks.push({ id, kind: "text", content: this.finalText, complete: false });
    }
    for (const block of this.blocks) {
      if (block.complete) continue;
      if (block.kind === "text") this.emitCompleteText(events, block.id, block.content);
      else events.push(...this.stream.completeBlock(block.id));
      block.complete = true;
    }
    events.push(...this.stream.complete());
    this.emit(events);
  }

  /** Конец с ошибкой или отменой: одно `message.error` с причиной. */
  fail(reason: string, retryable = false): void {
    if (this.terminal) return;
    this.flushPendingMarkup();
    this.terminal = true;
    this.clearPendingMarkup();
    this.emit(this.stream.fail(reason, retryable));
  }

  /**
   * Привести выпущенные блоки к текущему разложению текста.
   *
   * Индекс отрезка совпадает с индексом уже выпущенного блока: виджет и
   * html появляются целиком, текст после них — новый блок.
   *
   * Открытая ограда текст не заканчивает. Пока она не закрыта, отрезок
   * короче уже показанного (хвост ограды в ленту не идёт) — это тот же
   * блок, и он снова вырастет, когда ограда закроется внутри текста.
   * Закрытие блока здесь только если следующий отрезок — виджет или html:
   * текст до них уже окончательный. Иначе код и абзацы после ``` навсегда
   * оставались в блоке, который закрыли на третьей кавычке.
   *
   * `final` — ответ закончен: незакрытая ограда считается текстом.
   * Авторитетный итог, который не продолжает дельты, записывается в блок
   * и уходит в `block.complete` снаружи.
   */
  private reconcile(final = false): MessageEventV1[] {
    const events: MessageEventV1[] = [];
    const segments = this.projectedSegments(final);
    segments.forEach((segment, index) => {
      const current = this.blocks[index];
      if (!current) {
        events.push(...this.openSegment(segment));
        return;
      }
      if (final && current.kind === "text" && !current.complete && segment.kind !== "text") {
        this.emitCompleteText(events, current.id, "");
        current.content = "";
        current.complete = true;
        events.push(...this.openSegment(segment));
        return;
      }
      if (current.kind !== "text" || segment.kind !== "text" || current.complete) return;
      const next = segments[index + 1];
      const closedByNext = next !== undefined && next.kind !== "text";
      if (segment.markdown === current.content) {
        if (closedByNext) this.closeText(events, current);
        return;
      }
      if (segment.markdown.startsWith(current.content)) {
        const delta = segment.markdown.slice(current.content.length);
        if (delta.length > 0) {
          const startsStructured = /(?:^|\n)[ \t]*```tf-json[ \t]*\r?\n/i.test(delta);
          const markup = this.textMarkup(current.id, segment.markdown, startsStructured);
          if (markup === undefined && !closedByNext && !final) this.scheduleMarkup(current);
          // Хвост уходит с каждой дельтой: он растёт вместе с текстом, и
          // устаревший хвост потерял бы символы (владелец 19.11.2026).
          events.push(
            ...this.stream.appendText(
              current.id,
              delta,
              markup,
              this.tailOf(current.id, segment.markdown),
            ),
          );
        }
        current.content = segment.markdown;
        if (closedByNext) this.closeText(events, current);
        return;
      }
      // Хвост открытой ограды спрятан. Блок ещё не кончился.
      if (!final && !closedByNext && current.content.startsWith(segment.markdown)) return;
      if (final && !closedByNext) {
        current.content = segment.markdown;
        return;
      }
      this.emitCompleteText(events, current.id, segment.markdown);
      current.content = segment.markdown;
      current.complete = true;
    });
    return events;
  }

  /** Текст до виджета или html уже окончателен: закрыть блок этим текстом. */
  private closeText(events: MessageEventV1[], current: EmittedBlockV1): void {
    this.emitCompleteText(events, current.id, current.content);
    current.complete = true;
  }

  /**
   * Закрыть текстовый блок: разметка на ВЕСЬ текст и хвост, которого в ней нет.
   *
   * Раньше часть путей закрывала блок, не пересчитывая разметку (`completeBlock`
   * с новым текстом и старыми блоками или с пустым текстом): телефон рисовал
   * старую разметку, и ответ оставался обрезанным навсегда. Здесь разметка и
   * хвост всегда относятся к тому тексту, который закрывается.
   */
  private emitCompleteText(events: MessageEventV1[], blockId: string, content: string): void {
    this.cancelPendingMarkup(blockId);
    const markup = chatBlocksWithTail(content, false);
    this.markupAt.set(blockId, this.now());
    this.coveredAt.set(blockId, markup.covered);
    events.push(...this.stream.completeBlock(blockId, content, markup.blocks, markup.tail));
  }

  /**
   * Хвост блока: текст после уже отданной разметки.
   *
   * `undefined` — разметки блоку ещё не отдавали: телефон рисует текст целиком,
   * второй формы ему не нужно.
   */
  private tailOf(blockId: string, content: string): string | undefined {
    const covered = this.coveredAt.get(blockId);
    if (covered === undefined) return undefined;
    // Открытая визуальная ограда: блок pending уже показывает ожидание, а
    // сырые строки ограды текстом ответа не являются (09.12.2026).
    if (openVisualFenceStart(content) !== null) return "";
    return content.length > covered ? content.slice(covered) : "";
  }

  /** Сервер готовит разметку; телефон только рисует её. */
  private textMarkup(blockId: string, content: string, force = false): ChatBlock[] | undefined {
    const now = this.now();
    const previous = this.markupAt.get(blockId);
    if (!force && previous !== undefined && now - previous < this.markupIntervalMs) return undefined;
    this.cancelPendingMarkup(blockId);
    this.markupAt.set(blockId, now);
    const markup = chatBlocksWithTail(content, true);
    this.coveredAt.set(blockId, markup.covered);
    return markup.blocks;
  }

  private scheduleMarkup(block: EmittedBlockV1): void {
    if (this.pendingMarkup.has(block.id)) return;
    const now = this.now();
    const delay = Math.max(0, this.markupIntervalMs - (now - (this.markupAt.get(block.id) ?? now)));
    const timer = setTimeout(() => {
      this.pendingMarkup.delete(block.id);
      this.sendPendingMarkup(block);
    }, delay);
    timer.unref();
    this.pendingMarkup.set(block.id, timer);
  }

  private flushPendingMarkup(): void {
    if (!this.pendingMarkup.size) return;
    for (const block of this.blocks) {
      if (!this.pendingMarkup.has(block.id)) continue;
      this.cancelPendingMarkup(block.id);
      this.sendPendingMarkup(block);
    }
  }

  private sendPendingMarkup(block: EmittedBlockV1): void {
    if (this.terminal || block.complete) return;
    try {
      const markup = this.textMarkup(block.id, block.content, true);
      this.emit(this.stream.appendText(block.id, "", markup, this.tailOf(block.id, block.content)));
    } catch {
      // Asynchronous presentation updates must not take down a live turn.
      console.warn("[chat-v1] could not send deferred markup");
    }
  }

  private cancelPendingMarkup(blockId: string): void {
    const timer = this.pendingMarkup.get(blockId);
    if (timer !== undefined) clearTimeout(timer);
    this.pendingMarkup.delete(blockId);
  }

  private clearPendingMarkup(): void {
    for (const timer of this.pendingMarkup.values()) clearTimeout(timer);
    this.pendingMarkup.clear();
  }

  /** Первое начало шага: дальнейший текст — новый сегмент, не дописка в прежний. */
  private markTextBoundary(): void {
    const offset = this.source.length;
    if (this.cuts[this.cuts.length - 1] === offset) return;
    const group = this.source.slice(this.groupStart(), offset);
    const hard = !liveEnvelopeOpen(group);
    this.cuts.push(offset);
    this.hardCuts.push(hard);
    this.visibleCuts.push(hard ? 0 : liveRoleEnvelopeText(group).length);
  }

  /** Начало текущей группы: последняя граница между законченными ответами. */
  private groupStart(): number {
    for (let index = this.hardCuts.length - 1; index >= 0; index -= 1) {
      if (this.hardCuts[index]) return this.cuts[index];
    }
    return 0;
  }

  /**
   * Живые части; на финале последняя заменяется last-turn `finalText`.
   *
   * Оболочку конверта снимает грамматика `roleContractV1` (та же, что на
   * старом проводе), а не маска по строке. Поэтому части режутся по видимому
   * тексту: недописанный конверт не показывается ни одним куском, а граница
   * шага остаётся там, где владелец видел текст.
   */
  private sourceParts(final = false): string[] {
    const parts: string[] = [];
    let start = 0;
    let soft: number[] = [];
    const flush = (end: number) => {
      parts.push(...liveSourceParts(liveRoleEnvelopeText(this.source.slice(start, end)), soft));
      soft = [];
    };
    this.cuts.forEach((cut, index) => {
      if (!this.hardCuts[index]) {
        soft.push(this.visibleCuts[index]);
        return;
      }
      flush(cut);
      start = cut;
    });
    flush(this.source.length);
    const live = parts.map((part, index) =>
      index === 0 ? part : part.replace(/^\n+/, ""),
    );
    if (final && this.finalText !== null) return finalizeLiveParts(live, this.finalText);
    return live;
  }

  /**
   * Отрезки text/widget/html по частям между шагами.
   *
   * Каждая часть проходит тот же `markdownSegmentsV1`, что и целый ответ:
   * второй формат и разбор на телефоне не появляются. Номер виджета
   * продолжает ряд предыдущих частей.
   */
  private projectedSegments(final: boolean): LiveSegmentV1[] {
    const segments: LiveSegmentV1[] = [];
    let widgetBase = 0;
    for (const part of this.sourceParts(final)) {
      if (part.length === 0) continue;
      let partMax = -1;
      for (const segment of markdownSegmentsV1(part, final)) {
        if (segment.kind === "text" && !mayPublishPhoneOpenUIPreview(segment.markdown)) continue;
        if (segment.kind === "widget") {
          segments.push({ ...segment, widget_index: widgetBase + segment.widget_index });
          partMax = Math.max(partMax, segment.widget_index);
        } else {
          segments.push(segment);
        }
      }
      if (partMax >= 0) widgetBase += partMax + 1;
    }
    return segments;
  }

  /** Открыть новый блок по отрезку: текст растёт дельтами, виджет и html целиком. */
  private openSegment(segment: LiveSegmentV1): MessageEventV1[] {
    const events: MessageEventV1[] = [];
    if (segment.kind === "text") {
      if (segment.markdown.length === 0) return events;
      const id = this.nextBlockId("text");
      const markup = this.textMarkup(id, segment.markdown);
      events.push(...this.stream.appendText(id, segment.markdown, markup, this.tailOf(id, segment.markdown)));
      this.blocks.push({ id, kind: "text", content: segment.markdown, complete: false });
      return events;
    }
    if (segment.kind === "html") {
      const id = this.nextBlockId("html");
      events.push(...this.stream.startHtml(id, segment.html));
      events.push(...this.stream.completeBlock(id));
      this.blocks.push({ id, kind: "html", content: "", complete: true });
      return events;
    }
    const id = this.nextBlockId("widget");
    events.push(
      ...this.stream.startWidget(id, segment.component, segment.props, segment.widget_index),
    );
    events.push(...this.stream.completeBlock(id));
    this.blocks.push({ id, kind: "widget", content: "", complete: true });
    return events;
  }

  private nextBlockId(kind: "text" | "widget" | "html"): string {
    this.blockSeq += 1;
    return `${kind}-${this.blockSeq}`;
  }

  /** Authoritative typed snapshot for a late subscriber, from the same stream. */
  snapshot() { return this.stream.snapshot(); }

  /** Рассылка событий по порядку отдачи: по одному кадру на событие. */
  private emit(events: MessageEventV1[]): void {
    for (const event of events) {
      const envelope: ChatV1WireEvent = {
        type: "chats:v1:event",
        chat_id: this.conversationId,
        message_id: this.messageId,
        event,
      };
      broadcastToUsers(this.audience(), envelope);
    }
  }
}
