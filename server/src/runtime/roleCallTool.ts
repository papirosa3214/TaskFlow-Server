import { DELEGATION_GUIDANCE, delegationArbiterEnabled, delegationParameter, delegationPreflight } from "./delegationGuard.js";
/**
 * Оркестрация роли или настроенного внешнего агента в дочернем треде.
 *
 * `taskflow_delegate`: role запускает известную роль в дочернем треде;
 * external переиспользует настроенный T3 и его сохранённую связь с родителем.
 *
 * Правила (все — в коде, а не в промпте):
 *  - role выбирается из ROLE_NAMES, external — из настроенного T3 discovery;
 *    сохраняются roleToolScope и существующая граница доступа Помощника;
 *  - нельзя звать саму себя и нельзя звать роль из роли (вложенный вызов);
 *  - не больше 3 вызовов за ход вызывающей роли;
 *  - ответ длиннее 16 000 символов обрезается;
 *
 * Ход вызванной роли идёт через startChatRun: своя сессия (sessionId не передаём),
 * модель и инструменты роли — по умолчанию, как у ролей.
 *
 * ФОНОВЫЙ РЕЖИМ (владелец 29.10.2026): вызов НЕ ждёт. Ход вызванной роли идёт в
 * фоне, вызывающая роль продолжает работать и отвечать владельцу — её чат не
 * «висит». Когда выжимка готова, она ложится в главную сессию и БУДИТ
 * вызывающую роль (очередь chat_message_queue + recoverAgentDelivery) — та
 * продолжает разговор уже с ответом.
 *
 * КОРРЕКТИРОВКА НА ХОДУ (владелец 29.10.2026): вызывающая роль может
 * докинуть уточнение работающей роли инструментом
 * `taskflow_delegate_steer`. Уточнение прерывает текущий ход роли (граница
 * прерывания), наработка уходит в чекпоинт, и ход перезапускается с новым
 * заданием — роль продолжает ту же работу с учётом правки.
 *
 * Карточка координации живёт в чате ВЫЗЫВАЮЩЕЙ роли (chatId из контекста
 * инструмента) — там, где её и ждёт человек.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { T3_DELEGATE_SELECTION } from "./t3AssistantTools.js";
import db from "../db.js";
import {openQuestionOfChat,payloadOf,validateAnswerPayload} from "../lib/chatQuestions.js";
import { ordinaryRoleThread } from "../lib/threadRoleAccess.js";
import { readChatPreferences } from "../lib/chatSessionPreferences.js";
import { roleToolAllowed } from "../lib/roleToolScope.js";
import { resolveCatalogModel, type CatalogModel } from "./modelCatalog.js";
import { ROLE_NAMES, externalRuntime, loadRoleRouting, providerOfModel, roleTitle, roleUserId, roleCallTargets } from "../roleRouting.js";
import { formatRoleList } from "../lib/addresseeHint.js";
import {
  coordinationActivity,
  coordinationAnswered,
  ensureRoleCallCard,
  updateCoordination,
} from "./chatCoordination.js";
import { applyOwnerBoundary } from "./chatOwnerBoundary.js";
import { bumpChatGeneration, enqueueMessageDelivery, fencePairDeliveries } from "./chatQueue.js";
import { activeVoiceCallId } from "../lib/voiceCallRegistry.js";
import { setPlanLink, clearPlanLink } from "./chatPlanLinks.js";
import { liveDelegatedRoom, openRoleCallRoom, type RoleCallRoom } from "./roleCallRoom.js";
import { isChatRoleLocked } from "./chatSession.js";
import { finishRun, startRun } from "../lib/runRegistry.js";
import type { Context, Tool } from "./universalTaskflow.js";

export const ROLE_CALL_TOOL = "taskflow_delegate";
/** Уточнение работающей роли. */
export const ROLE_CALL_STEER_TOOL = "taskflow_delegate_steer";
/** Не больше трёх вызовов роли за один ход вызывающей роли. */
export const ROLE_CALL_LIMIT = 3;
/** Сколько раз можно перебить вызванную роль за один вызов. */
export const ROLE_CALL_STEER_LIMIT = 3;
/** Ответ длиннее этого обрезается — иначе он съест контекст вызывающей роли. */
export const ROLE_CALL_ANSWER_LIMIT = 16000;
/** Потолок хода вызванной роли. 0 — без потолка: дочерняя сессия живёт, пока
 *  модель не закончит (владелец 11.11.2026: ход в ветке не обрывать). */
export const ROLE_CALL_TIMEOUT_MS = 0;

export type RoleCallRunInput = {
  role: string;
  roleId: string;
  chatId: string;
  prompt: string;
  messageId?: string;
  timeoutMs: number;
  /** Сессия предыдущего attempt'а — ход продолжает ту же сессию. */
  sessionId?: string | null;
  /** Модель на этот вызов (id из каталога). Не задана — модель роли. */
  model?: string | null;
  /** Уровень рассуждений на этот вызов; проверяется по выбранной модели. */
  thinkingLevel?: string | null;
  onEvent?: (event: unknown) => void;
};

export type RoleCallTurnResult = {
  text: string;
  /** id сессии Pi — чтобы следующий attempt продолжил её, а не начал заново. */
  sessionId: string | null;
};

export type RoleCallRunner = (input: RoleCallRunInput) => Promise<RoleCallTurnResult>;

/**
 * Пометка «сейчас идёт ход вызванной роли». Живёт в асинхронном контексте, поэтому
 * каталог инструментов, который собирается внутри хода ребёнка, узнаёт об
 * этом и НЕ показывает ему инструмент вызова роли: иначе цепочки ролей
 * разойдутся (роль → роль → роль).
 */
type RoleCallScope = { requesterRole: string; recipientRole: string };
const roleCallScope = new AsyncLocalStorage<RoleCallScope>();

export function isRoleCallRun(): boolean {
  return roleCallScope.getStore() !== undefined;
}

/** Выполнить fn в контексте хода вызванной роли. */
export function runAsRoleCall<T>(scope: RoleCallScope, fn: () => T): T {
  return roleCallScope.run(scope, fn);
}

/** Счётчик вызовов: ключ — роль и её чат. */
const callCounters = new Map<string, number>();

function callKey(role: string, chatId: string): string {
  return `${role}|${chatId}`;
}

/**
 * Начало хода роли: счётчик вызовов роли обнуляется. Каталог роли
 * собирается один раз на ход — значит «3 вызова» считаются за ход.
 */
export function resetRoleCallCounters(role: string, chatId: string): void {
  callCounters.delete(callKey(role, chatId));
}

/** Сброс всех счётчиков — тестам. */
export function resetAllRoleCallCounters(): void {
  callCounters.clear();
}

/** Проверка отдельно от списания: отказ или занятая роль не расходуют запуск. */
function assertRoleCallBudget(role: string, chatId: string): void {
  const used = callCounters.get(callKey(role, chatId)) ?? 0;
  if (used >= ROLE_CALL_LIMIT) throw new Error(
    `ЛИМИТ: не больше ${ROLE_CALL_LIMIT} вызовов роли за ход (уже ${used}). Собери ответ из того, что есть.`,
  );
}

/** Считаем только созданный запуск. */
function countCall(role: string, chatId: string): number {
  const key = callKey(role, chatId);
  const next = (callCounters.get(key) ?? 0) + 1;
  callCounters.set(key, next);
  // Карта не должна расти бесконечно: чистим самые старые записи.
  while (callCounters.size > 500) {
    const oldest = callCounters.keys().next().value;
    if (oldest === undefined) break;
    callCounters.delete(oldest);
  }
  return next;
}

function truncateAnswer(text: string): string {
  const value = (text ?? "").trim();
  if (value.length <= ROLE_CALL_ANSWER_LIMIT) return value;
  return (
    value.slice(0, ROLE_CALL_ANSWER_LIMIT) +
    `\n… (ответ роли обрезан: ${value.length} символов, показаны первые ${ROLE_CALL_ANSWER_LIMIT})`
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Сессия роли в чате: ход вызванной роли не должен hijack'ить сессию роли. */
type SessionRow = { pi_session_id: string; generation: number } | undefined;

/**
 * Сообщение-источник обращения: в карточку идёт ссылка на реальную строку
 * чата (FK). В ходе карточки messageId может быть пустым или устаревшим —
 * тогда источником считаем сам вопрос, и карточка обходится без ссылки.
 */
function originMessageId(messageId?: string): string | undefined {
  if (!messageId) return undefined;
  const row = db.prepare("SELECT 1 FROM chat_messages WHERE id=?").get(messageId);
  return row ? messageId : undefined;
}

function readSession(chatId: string, roleId: string): SessionRow {
  const row = db
    .prepare("SELECT pi_session_id, generation FROM chat_sessions WHERE chat_id=? AND role_id=?")
    .get(chatId, roleId) as { pi_session_id: string; generation: number } | undefined;
  return row;
}

function restoreSession(chatId: string, roleId: string, prior: SessionRow): void {
  try {
    if (prior) {
      db.prepare(
        "UPDATE chat_sessions SET pi_session_id=?, generation=? WHERE chat_id=? AND role_id=?",
      ).run(prior.pi_session_id, prior.generation, chatId, roleId);
    } else {
      db.prepare("DELETE FROM chat_sessions WHERE chat_id=? AND role_id=?").run(chatId, roleId);
    }
  } catch {
    /* сессия — служебное; ход вызванной роли от неё не зависит */
  }
}

/** Отказ по модели и уровню — ДО старта хода. Тихая подмена запрещена:
 *  ход ищет модель цепочкой [выбранная, модель роли, запасные]
 *  (`PiRuntimeAdapter.ts:1688-1702`), поэтому неизвестный id молча поехал бы
 *  на модели роли, а вызывающий считал бы, что выбрал свою. */
export function callModelIssue(
  catalog: CatalogModel[],
  model: string | null | undefined,
  thinkingLevel: string | null | undefined,
  preferProvider?: string | null,
): string | null {
  const wanted = (model ?? "").trim();
  if (!wanted) return null;
  const match = resolveCatalogModel(catalog, wanted, preferProvider);
  if (!match) {
    return `MODEL_UNAVAILABLE: модели «${wanted}» нет в каталоге. Возьми id из каталога роли или не передавай model.`;
  }
  const effort = (thinkingLevel ?? "").trim();
  if (effort && !(match.thinkingLevels ?? []).includes(effort)) {
    return `EFFORT_UNSUPPORTED: модель «${match.id}» не поддерживает уровень «${effort}». Доступны: ${(match.thinkingLevels ?? []).join(", ") || "—"}.`;
  }
  return null;
}

/**
 * Ход вызванной роли по умолчанию: живая сессия Pi в комнате вызова.
 *
 * Сессия передаётся из attempt'а в attempt: при корректировке ход
 * прерывается, но следующий attempt продолжает ТУ ЖЕ сессию — в ней вся
 * собранная работа (файлы, команды, выводы). Без этого роль начинала бы
 * заново, а правка приходила бы «в пустоту»: наработка вызванной роли живёт в
 * сессии Pi, а не в сообщениях чата, поэтому чекпоинт её не заменяет.
 */
async function runRoleCallTurn(input: RoleCallRunInput): Promise<RoleCallTurnResult> {
  // Динамический импорт: PiRuntimeAdapter сам строит каталог ролей —
  // статический импорт дал бы цикл модулей.
  const { startChatRun, piRuntime } = await import("./PiRuntimeAdapter.js");
  // Модель на вызов: проверяем по каталогу того рантайма, который реально
  // поедет. У внешних агентов (ACP) свои id моделей — каталог Pi их не знает,
  // и отказ пришёл бы до старта хода (ревью 02.12.2026).
  if (!externalRuntime(input.role) && (input.model?.trim() || input.thinkingLevel?.trim())) {
    const catalog = await piRuntime.listModels();
    // Провайдера считаем тем же способом, что и ход (providerOfModel):
    // иначе проверяем thinkingLevels не той записи каталога (ревью 02.12.2026).
    const roleModel = (loadRoleRouting().models as Record<string, string>)[input.role];
    const preferred = roleModel ? providerOfModel(roleModel) : null;
    const issue = callModelIssue(catalog, input.model, input.thinkingLevel, preferred);
    if (issue) throw new Error(issue);
  }
  const result = await startChatRun({
    chatId: input.chatId,
    role: input.role,
    roleId: input.roleId,
    prompt: input.prompt,
    timeoutMs: input.timeoutMs,
    // Продолжить прежнюю сессию, если она есть (корректировка на ходу).
    sessionId: input.sessionId ?? undefined,
    // Модель по умолчанию — из профиля роли (scripts/role-routing.yaml:
    // loadRoleRouting().models), а не «как у вызывающего». Явно переданные
    // model/thinkingLevel остаются исключением на этот вызов (владелец 02.12.2026).
    model: input.model?.trim() || undefined,
    thinkingLevel: input.thinkingLevel?.trim() || undefined,
    // Глубина вызова — единица: ребёнок не получает инструментов вызова роли.
    roleCallChild: true,
    messageId: input.messageId,
    onEvent: input.onEvent,
  });
  return { text: result?.text ?? "", sessionId: result?.sessionId ?? null };
}

function roleCallPrompt(requesterRole: string, role: string, question: string): string {
  return [
    `Вопрос от роли «${roleTitle(requesterRole) || requesterRole}»:`,
    "",
    question,
    "",
    "Собери нужные данные сам: вызывающая роль первичные источники перебирать не будет — это твоя работа.",
    "Верни выжимку: что важно, выводы, числа, ссылки на источники. Если запрошен подробный отчёт, сначала выполни исследование и сохрани полный материал, затем дай выжимку со ссылкой из успешного результата записи.",
    "Краткость выжимки не ограничивает объём исследования. Укажи, что реально проверено, ограничения и ошибки. Не называй документ сохранённым после ошибки инструмента; не выдумывай ссылку и не подменяй результат старым документом.",
    "Выжимку прочитает вызывающая роль.",
  ].join("\n");
}

/* ── Уточнения вызванной роли на ходу ────────────────────────────────────────── */

/** Записать уточнение для работающей роли. */
export function recordRoleCallSteer(input: {
  roomChatId: string;
  questionId: string;
  text: string;
}): void {
  db.prepare("INSERT INTO role_call_steers(id,room_chat_id,question_id,text) VALUES(?,?,?,?)").run(
    crypto.randomUUID(),
    input.roomChatId,
    input.questionId,
    input.text,
  );
}

/**
 * Забрать непрочитанное уточнение комнаты (самое раннее) и отметить его
 * прочитанным: ход вызванной роли после прерывания подхватит ровно одно.
 */
function takeRoleCallSteer(roomChatId: string): { text: string } | undefined {
  const row = db
    .prepare(
      "SELECT id,text FROM role_call_steers WHERE room_chat_id=? AND consumed_at IS NULL ORDER BY created_at,rowid LIMIT 1",
    )
    .get(roomChatId) as { id: string; text: string } | undefined;
  if (!row) return undefined;
  db.prepare("UPDATE role_call_steers SET consumed_at=datetime('now') WHERE id=?").run(row.id);
  return { text: row.text };
}

/** Прямой родитель чата (для чекпоинта: кто заберёт наработку). */
function rootChatIdOf(chatId: string): string {
  const row = db.prepare("SELECT COALESCE(branch_of_chat_id, parent_chat_id) AS parent FROM chats WHERE id=?").get(chatId) as
    | { parent: string | null }
    | undefined;
  return row?.parent ?? chatId;
}

/* ── Фоновый ход вызванной роли ─────────────────────────────────────────────── */

type BackgroundInput = {
  room?: RoleCallRoom;
  /** Строка реестра исполнения: исход фонового хода её закрывает. */
  runId?: string;
  /** Комната, где идёт ход вызванной роли. */
  runChatId: string;
  /** Чат вызывающей роли — туда приходит выжимка. */
  callerChatId: string;
  role: string;
  roleId: string;
  requesterRole: string;
  requesterId: string;
  ownerRequest?: boolean;
  question: string;
  questionId?: string;
  /** Модель и уровень этого вызова (не роли): доезжают до хода вызванной роли. */
  model?: string;
  thinkingLevel?: string;
  runner: RoleCallRunner;
};

/** Фоновые ходы вызванных ролей — чтобы тесты дождались их. */
const backgroundRuns = new Set<Promise<void>>();

/** Дождаться всех фоновых ходов вызванных ролей (тесты). */
export async function pendingRoleCallRuns(): Promise<void> {
  while (backgroundRuns.size) {
    await Promise.allSettled([...backgroundRuns]);
  }
}

/** Only a pure acknowledgement counts, never a short substantive result. */
function isSteerAcknowledgement(text: string): boolean {
  const clean = text.trim().toLowerCase().replace(/ё/g, "е");
  if (!clean || clean.length > 200) return false;
  const clauses = clean.split(/[.!?,;:…—–\n]+/).map(x => x.trim()).filter(Boolean);
  return clauses.some(x => !/^(?:да|yes|все)$/.test(x)) && clauses.every(x =>
    /^(?:да|все|ок(?:ей)?|хорошо|(?:я )?(?:понял[аи]?|принял[аи]?)(?: уточнение| правку)?|принято|(?:я )?(?:продолжаю|продолжу)(?: работу| выполнение| выполнение задачи)?(?: с учетом (?:правки|уточнения))?|учту(?: правку| уточнение)?|yes|ok(?:ay)?|understood|got it|acknowledged|(?:i(?:'ll| will) )?continue(?: working)?|continuing(?: the work)?)$/u.test(x),
  );
}

function continuationPrompt(original: string, steers: readonly string[], retry = false): string {
  return [
    original,
    "",
    "Уточнения к тому же поручению, по порядку:",
    ...steers.map((text, i) => `${i + 1}. ${text}`),
    "",
    retry ? "Предыдущий ответ только подтвердил уточнение, результата ещё нет." : "",
    "Продолжи выполнение сейчас в этой же сессии, опираясь на уже сделанное.",
    "Не повторяй выполненные действия вслепую: сначала проверь текущие наработки.",
    "Не заканчивай ход подтверждением. Верни фактический результат или конкретный блокер. Если тебя явно попросили остановиться, ничего больше не делай и сообщи об остановке.",
  ].join("\n");
}

/**
 * Довести ход вызванной роли до конца: комната закрывается, карточка закрывается
 * ответом, выжимка уходит в главную сессию и будит вызывающую роль.
 *
 * Перебивка (уточнение) не считается провалом: ход прерывается, наработка
 * уходит в чекпоинт, а роль перезапускается с новым заданием.
 */
async function runRoleCallInBackground(input: BackgroundInput): Promise<void> {
  const priorSession = readSession(input.runChatId, input.roleId);
  const linkRoot = rootChatIdOf(input.runChatId);
  setPlanLink(linkRoot, input.roleId, { parentRoleId: input.requesterId, questionId: input.questionId ?? null });
  const original = input.ownerRequest ? input.question : roleCallPrompt(input.requesterRole, input.role, input.question);
  let prompt = original;
  const steers: string[] = [];
  let retriedAcknowledgement = false;
  // Сессия хода: при корректировке она продолжается, а не начинается заново.
  let sessionId: string | null = null;
  try {
    for (;;) {
      let text = "";
      let failure: string | undefined;
      try {
        const turn = await runAsRoleCall(
          { requesterRole: input.requesterRole, recipientRole: input.role },
          () =>
            input.runner({
              role: input.role,
              roleId: input.roleId,
              chatId: input.runChatId,
              prompt,
              messageId: input.ownerRequest ? input.room?.questionMessageId : undefined,
              timeoutMs: ROLE_CALL_TIMEOUT_MS,
              sessionId,
              // Модель вызова, а не роли: доезжает до startChatRun.
              model: input.model,
              thinkingLevel: input.thinkingLevel,
              onEvent: (event: unknown) => {
                try {
                  input.room?.onEvent(event);
                } catch {
                  /* живая лента — украшение */
                }
                try {
                  coordinationActivity(input.questionId, input.roleId, event);
                } catch {
                  /* живая лента — украшение */
                }
              },
            }),
        );
        text = turn.text;
        if (turn.sessionId) sessionId = turn.sessionId;
      } catch (error) {
        failure = errorText(error);
      }

      // Нас перебили уточнением? Тогда ход не провален — продолжаем с правкой.
      const steer = takeRoleCallSteer(input.runChatId);
      if (steer) {
        if (steers.length >= ROLE_CALL_STEER_LIMIT) {
          finishRoleCallFailed(input, `Лимит уточнений (${ROLE_CALL_STEER_LIMIT}) исчерпан`);
          return;
        }
        steers.push(steer.text);
        retriedAcknowledgement = false;
        // Interrupted Pi turns throw; the live session ID was saved before
        // prompting even if the runner never returned its result.
        sessionId = readSession(input.runChatId, input.roleId)?.pi_session_id ?? sessionId;
        prompt = continuationPrompt(original, steers);
        try {
          if (input.questionId) {
            updateCoordination(input.questionId, input.roleId, {
              activity: `Уточнение от вызывающей роли: ${steer.text.slice(0, 120)}`,
              last_activity_at: new Date().toISOString(),
            });
          }
        } catch {
          /* карточка — украшение */
        }
        continue;
      }

      if (failure) {
        finishRoleCallFailed(input, failure);
        return;
      }
      if (!text.trim()) {
        finishRoleCallFailed(input, "Роль не ответила");
        return;
      }
      if (steers.length && isSteerAcknowledgement(text)) {
        if (retriedAcknowledgement) {
          finishRoleCallFailed(input, "Роль повторно подтвердила уточнение, но не вернула результат");
          return;
        }
        retriedAcknowledgement = true;
        prompt = continuationPrompt(original, steers, true);
        try {
          if (input.questionId) updateCoordination(input.questionId, input.roleId, {
            status: "working",
            activity: "Уточнение принято; роль продолжает работу",
            last_activity_at: new Date().toISOString(),
          });
        } catch {
          /* ошибка публикации карточки не должна закрывать ход */
        }
        continue;
      }
      finishRoleCallWithAnswer(input, text.trim());
      return;
    }
  } finally {
    clearPlanLink(linkRoot, input.roleId);
    restoreSession(input.runChatId, input.roleId, priorSession);
  }
}

function finishRoleCallWithAnswer(input: BackgroundInput, answer: string): void {
  if (input.runId) finishRun(input.runId, { status: "completed" });
  try {
    input.room?.finish(answer, false);
  } catch {
    /* комната — украшение */
  }
  try {
    input.room?.close("finished");
  } catch {
    /* статус комнаты — украшение */
  }
  const digestId=storeDigest(input,answer);
  if (input.questionId) {
    try {
      // Ответ лёг в дочернюю комнату вызова, а карточка живёт в чате
      // вызывающей роли: комнаты разные, поэтому текст ответа кладём в
      // карточку. Передать сюда callerChatId значит сказать «ответ рядом» —
      // и карточка оставалась с пустым ответом (09.12.2026).
      coordinationAnswered(input.questionId, input.roleId, answer, false, input.runChatId);
    } catch {
      /* карточка — украшение */
    }
  }
  if(digestId)deliverDigest(input,digestId);
}

function finishRoleCallFailed(input: BackgroundInput, reason: string): void {
  if (input.runId) finishRun(input.runId, { status: "failed", stopReason: reason.slice(0, 300) });
  try {
    input.room?.finish(`Ход роли не состоялся: ${reason}`, true);
  } catch {
    /* комната — украшение */
  }
  try {
    input.room?.close("failed");
  } catch {
    /* статус комнаты — украшение */
  }
  const digestId=storeDigest(input,`Ход роли не состоялся: ${reason}`);
  if (input.questionId) {
    try {
      coordinationAnswered(input.questionId, input.roleId, `Ход роли не состоялся: ${reason}`, true);
    } catch {
      /* карточка — украшение */
    }
  }
  if(digestId)deliverDigest(input,digestId);
}

/**
 * Выжимка в главной сессии + будилка вызывающей роли.
 *
 * Сообщение ложится в чат вызывающей роли (её собственная нить — там
 * владелец её видит), а строка очереди отдаёт его в СЕССИЮ роли: доставка
 * поднимает ей ход, и она продолжает разговор уже с ответом.
 */
/** Факты исполнения берём из журналов данного child, не из самооценки модели. */
export function readRoleCallEvidence(chatId: string, role: string) {
  const calls = db.prepare(`SELECT COALESCE(operation,tool) AS tool, outcome, error_message FROM role_tool_audit
    WHERE item_id=? AND role=? AND action='invoke' ORDER BY created_at,rowid`)
    .all(chatId, role) as Array<{tool:string;outcome:string;error_message:string|null}>;
  const tools: Record<string,{ok:number;error:number}> = {};
  for (const call of calls) {
    const count = tools[call.tool] ??= {ok:0,error:0};
    if (call.outcome === "ok" || call.outcome === "repaired") count.ok++; else if (call.outcome === "error") count.error++;
  }
  // Квитанции — только успешные операции записи этой роли в этой сессии.
  const receipts = db.prepare(`SELECT result FROM role_tool_requests WHERE actor=?
    AND operation='taskflow_doc_write' AND state='succeeded'
    AND CASE WHEN json_valid(scope) THEN json_extract(scope,'$.chatId') END=?`).all(roleUserId(role),chatId) as Array<{result:string}>;
  const documents: Array<{id:string;title:string;ref:string}> = [];
  for (const receipt of receipts) {
    try {
      const result = JSON.parse(receipt.result);
      if (result.isError) continue;
      const blocks = [...(Array.isArray(result.content) ? result.content : [])];
      for (let index=0; index<blocks.length && index<50; index++) {
        const block=blocks[index];
        if (block.type !== "text") continue;
        let payload: any;
        try { payload = JSON.parse(block.text); } catch { continue; }
        if (payload?.ok === true && payload.data?.state === "succeeded" && Array.isArray(payload.data.content)) {
          blocks.push(...payload.data.content);
          continue;
        }
        if (!payload?.id || payload.material?.ref !== `note://${payload.id}`) continue;
        const note=db.prepare("SELECT id,title FROM user_notes WHERE id=?").get(payload.id) as {id:string;title:string}|undefined;
        if (note && !documents.some(doc=>doc.id===note.id)) documents.push({...note,ref:`note://${note.id}`});
      }
    } catch { /* повреждённая квитанция не подтверждает сохранение */ }
  }
  const writes=tools.taskflow_doc_write;
  return {
    room_chat_id:chatId,
    session_id:`sess:${chatId}`,
    tools,
    document_write_status:documents.length ? "saved" : writes?.error ? "failed" : writes?.ok ? "unverified" : "not_attempted",
    documents,
    errors:calls.filter(call=>call.outcome==="error").slice(-8).map(call=>({tool:call.tool,error:call.error_message?.slice(0,400)??"Ошибка без текста"})),
  };
}

function storeDigest(input: BackgroundInput, answer: string): string | undefined {
  try {
    const messageId = crypto.randomUUID();
    const roleName = roleTitle(input.role) || input.role;
    let evidence: unknown;
    try { evidence = readRoleCallEvidence(input.runChatId,input.role); }
    catch {
      evidence = {room_chat_id:input.runChatId,session_id:`sess:${input.runChatId}`,document_write_status:"unavailable",evidence_error:"Журнал исполнения недоступен; сохранение и использованные инструменты не подтверждены"};
    }
    const text = [
      `Ответ роли «${roleName}» на вопрос «${input.question.slice(0, 160)}»:`,
      `Дочерняя сессия: ${input.runChatId}. Прочитать исходный ответ: taskflow_chat_read(chat_id="${input.runChatId}").`,
      "Проверяемые данные сервера (конец хода не доказывает выполнение задачи; качество исследования отдельно не проверено):",
      JSON.stringify(evidence),
      "Текст ответа роли (её утверждения сверяй с данными сервера):",
      truncateAnswer(answer),
    ].join("\n");
    // Владелец 20.11.2026: выжимка — служебная строка от «Системы», а не речь
    // вызывающей роли (иначе в ленте солянка из «её» сообщений). Ход роли
    // поднимает строка очереди, как и раньше.
    db.prepare(
      "INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id,message_type) VALUES(?,'taskflow_system',?,'chat',?,'system')",
    ).run(messageId, text, input.callerChatId);
    return messageId;
  } catch (error) {
    console.warn("[role-call] выжимку не сохранить:", errorText(error));
    return undefined;
  }
}
function deliverDigest(input: BackgroundInput, messageId: string): void {
  try {
    // В звонке итог уже есть в карточке и сохранённой выжимке; voice watcher
    // его озвучит. Не оставляем второй текстовый ход pending после звонка.
    if (input.ownerRequest || activeVoiceCallId(input.callerChatId)) return;
    const deliveryId = `subagent:${input.questionId ?? messageId}`;
    const queued = enqueueMessageDelivery({
      chatId: input.callerChatId,
      roleId: input.requesterId,
      deliveryId,
      messageId,
      payload: { mode: "work", hop: 0 },
    });
    // queueRowId — id СТРОКИ очереди (queued.id), а не delivery_id:
    // recoverAgentDelivery ищет именно по колонке id. С delivery_id
    // выжимка молча оставалась в очереди и роль не просыпалась.
    void import("../routes/chats.js")
      .then(({ recoverAgentDelivery }) =>
        recoverAgentDelivery({
          chatId: input.callerChatId,
          roleId: input.requesterId,
          queueRowId: queued.id,
        }),
      )
      .catch((error) => console.warn("[role-call] доставка выжимки отложена:", errorText(error)));
  } catch (error) {
    console.warn("[role-call] выжимку не доставить:", errorText(error));
  }
}

/**
 * Инструмент вызова роли. runner подменяется в тестах (реальный ход роли
 * там не нужен), в каталоге ролей — обычный.
 */
function directOwnerCall(context: Context): boolean {
  return context.role==="secretary" && !!context.chatId && ordinaryRoleThread(context.chatId, roleUserId(context.role), context.actor);
}

export function createRoleCallTool(
  context: Context,
  runner: RoleCallRunner = runRoleCallTurn,
): Tool {
  const ownerRequest = directOwnerCall(context);
  const targets = roleCallTargets(ownerRequest ? "" : context.role);
  return {
    name: ROLE_CALL_TOOL,
    description:
      "Оркестрация роли или настроенного внешнего агента в отдельном дочернем треде с явной связью с родителем. " +
      "Укажи ровно одно: role — существующий role_key, либо external — точные hostId/projectId/providerInstanceId/model/title из taskflow_t3_discover. " +
      "question — поручение. Ролевой вызов работает в фоне, ответ возвращается в карточку родителя; не больше 3 ролевых вызовов за ход. " +
      "Внешний вызов использует существующие права и подтверждения T3, возвращает parentChatId и childThreadId; доступ T3 другим ролям не расширяется. " +
      "История дочернего треда сохраняется после завершения. " + (ownerRequest ? "Выбери ровно роль, названную владельцем; если роль не названа, вызывай secretary. " : "Свою роль звать нельзя. ") + (delegationArbiterEnabled() ? DELEGATION_GUIDANCE : ""),
    parameters: Type.Object({
      ...(delegationArbiterEnabled() ? {delegation:delegationParameter} : {}),
      role: Type.Optional(Type.String({

        description: "Точный role_key из доступные_вызовы инструмента taskflow_agents. Допустимые ключи сейчас: " + targets.map(r=>r.role_key).join(", ") + ". Не придумывай ключи.",
      })),
      external: Type.Optional(T3_DELEGATE_SELECTION),
      question: Type.String({
        description: "Поручение роли или внешнему агенту.",
      }),
      model: Type.Optional(Type.String({
        description: "Модель на этот вызов: id из каталога роли. Не указана — берётся модель роли из профиля маршрутизации (scripts/role-routing.yaml), а не модель вызывающего.",
      })),
      thinkingLevel: Type.Optional(Type.String({
        description: "Уровень рассуждений на этот вызов; должен поддерживаться выбранной моделью.",
      })),
    }),
    execute: async (_id: string, args: any, signal?: AbortSignal, onUpdate?: any) => {
      const role = String(args?.role ?? "").trim();
      const question = String(args?.question ?? "").trim();
      if(args?.external!==undefined){
        if(role || args?.model || args?.thinkingLevel) throw new Error("Укажи ровно role либо external; модель внешнего агента задаётся внутри external.");
        if(!roleToolAllowed(context.role,ROLE_CALL_TOOL)) throw new Error("Оркестрация недоступна этой роли.");
        if(isRoleCallRun()) throw new Error("Вложенная оркестрация из дочернего треда запрещена.");
        const {t3DelegationTool}=await import("./t3AssistantTools.js");
        const delegate=t3DelegationTool({actor:context.actor,role:context.role,mode:context.mode,
          chatId:context.chatId??"",messageId:context.messageId??"",
          continuation:(context as Context&{continuation?:boolean}).continuation});
        if(!delegate) throw new Error("Внешняя оркестрация недоступна: нужны настроенный T3 и исходное поручение владельца в обычном треде Помощника.");
        const input={...args.external,text:question};
        if(!Check(delegate.parameters,input)) throw new Error("Нужны точные параметры external из taskflow_t3_discover и непустое question до 4000 символов.");
        const result=await delegate.execute(_id,input,signal,onUpdate);
        return {...result,details:{...result.details,operation:ROLE_CALL_TOOL}};
      }

      // Модель и уровень — этого вызова, а не роли (владелец 02.12.2026).
      const model = String(args?.model ?? "").trim();
      const thinkingLevel = String(args?.thinkingLevel ?? "").trim();
      if (!role) {
        throw new Error(
          "НЕ УКАЗАНА РОЛЬ: передай role — ключ роли, которую зовёшь (например researcher).",
        );
      }
      if (!question) {
        throw new Error("ПУСТОЙ ВОПРОС: передай question — что именно нужно от роли.");
      }
      if (!roleToolAllowed(context.role, ROLE_CALL_TOOL)) {
        throw new Error(
          `ВЫЗОВ РОЛИ НЕ РАЗРЕШЁН: операция ${ROLE_CALL_TOOL} недоступна роли ${context.role}.`,
        );
      }
      if (!ROLE_NAMES.includes(role)) {
        throw new Error(
          `НЕИЗВЕСТНАЯ РОЛЬ «${role}». ` +
            (context.authorize?.("taskflow_agents") === false ? "" : "Вызови taskflow_agents({}) и возьми точный role_key из доступные_вызовы. ") +
            `Допустимые role_key: ${formatRoleList(targets)}. Если нужной роли нет, не подменяй её без согласия владельца.`,
        );
      }
      if (role === context.role && !ownerRequest) {
        throw new Error(
          `ВЫЗВАТЬ САМОЙ СЕБЯ НЕЛЬЗЯ: ты уже «${roleTitle(role) || role}». Зови другую роль.`,
        );
      }
      if (isRoleCallRun()) {
        throw new Error(
          "ВЛОЖЕННЫЙ ВЫЗОВ РОЛИ ЗАПРЕЩЁН: из роли роль не зовут — доведи работу сам.",
        );
      }
      const chatId = context.chatId ?? "";
      if (!chatId) {
        throw new Error(
          "НУЖЕН ЧАТ: вызов роли работает в чате. Позови коллегу в чате или оформи задачу.",
        );
      }
      assertRoleCallBudget(context.role, chatId);
      if (ownerRequest && (model || thinkingLevel)) throw new Error("Используй выбранную владельцем модель роли; параметры модели не переопределяй.");
      const preparation = await delegationPreflight(context, args, question);
      if (preparation) return preparation;
      // Другой параллельный вызов мог запуститься, пока арбитр отвечал.
      assertRoleCallBudget(context.role, chatId);

      const requesterId = context.actor || roleUserId(context.role);
      const recipientId = roleUserId(role);
      // Своя комната-ветка: там видно, как роль работает (владелец 28.10.2026).
      // Владелец 15.11.2026: выполнять в исходном чате при сбое запрещено.
      // Владелец 07.12.2026: вызов снова идёт дочерней сессией этого чата, но
      // вторая живая ветка на ту же пару «чат → роль» не заводится.
      // Адресат занят — честный отказ сразу, а не ожидание в очереди:
      // вызывающая роль выбирает другую роль или повторяет позже.
      const freeRoles = () => ROLE_NAMES.filter((name) => {
        if (name === role || name === context.role) return false;
        const peerId = roleUserId(name);
        if (liveDelegatedRoom(chatId, peerId)) return false;
        return !isChatRoleLocked(chatId, peerId);
      });
      const busyChildRoom = liveDelegatedRoom(chatId, recipientId);
      const busyChatId = chatId;
      if (busyChildRoom || (busyChatId && isChatRoleLocked(busyChatId, recipientId))) {
        const free = freeRoles();
        throw new Error(
          `РОЛЬ ЗАНЯТА: «${roleTitle(role) || role}» уже работает по вызову из этого чата. ` +
            (free.length
              ? `Свободны: ${free.map((n) => `«${roleTitle(n) || n}»`).join(", ")}.`
              : "Свободных ролей нет — повтори позже."),
        );
      }
      let sourceId=originMessageId(context.messageId);
      if(ownerRequest){
        sourceId=crypto.randomUUID();
        db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES(?,?,?,'chat',?)").run(sourceId,requesterId,question,chatId);
      }
      let room: RoleCallRoom | undefined;
      try {
        room = openRoleCallRoom({
          originChatId: chatId,
          originMessageId: sourceId,
          requesterId,
          recipientId,
          question,
        });
      } catch (error) {
        console.warn("[role-call] комната вызова роли не заведена:", errorText(error));
      }
      if(!room)throw new Error("Не удалось создать независимую сессию вызова роли");
      const runChatId = room.chatId;

      let questionId: string | undefined;
      try {
        questionId = ensureRoleCallCard({
          chatId,
          requesterId,
          recipientId,
          question,
          originMessageId: sourceId,
          roomChatId: room?.chatId,
        });
      } catch (error) {
        console.warn("[role-call] карточка обращения не создана:", errorText(error));
      }

      // Legacy enum сохраняется для совместимости истории реестра.
      // Исполнение идёт в отдельном дочернем треде оркестрации.
      const roleCallRun = startRun({
        kind: "subagent",
        chatId: room?.chatId ?? null,
        roleId: recipientId,
        discussionId: null,
        triggerMessageId: sourceId,
      }).run;
      countCall(context.role, chatId);
      // Ход — в фоне: ход вызывающей роли не занимаем (владелец 29.10.2026).
      const input: BackgroundInput = {
        room,
        runId: roleCallRun.id,
        runChatId,
        callerChatId: chatId,
        role,
        roleId: recipientId,
        requesterRole: context.role,
        requesterId,
        ownerRequest,
        question,
        questionId,
        model: model || (ownerRequest && role==="secretary" ? readChatPreferences(chatId).model ?? undefined : undefined),
        thinkingLevel: thinkingLevel || (ownerRequest && role==="secretary" ? readChatPreferences(chatId).thinkingLevel ?? undefined : undefined),
        runner,
      };
      const background = runRoleCallInBackground(input).catch((error) => {
        const reason = errorText(error);
        console.warn("[role-call] фоновый ход не состоялся:", reason);
        // Do not turn a successfully closed call into a failure if only its
        // later cleanup threw. The failure path must still close orphan rooms.
        const roomState = db.prepare("SELECT call_state FROM chats WHERE id=?").get(input.runChatId) as {call_state:string|null}|undefined;
        if (roomState?.call_state !== "finished" && roomState?.call_state !== "failed")
          finishRoleCallFailed(input,reason);
      });
      backgroundRuns.add(background);
      void background.finally(() => backgroundRuns.delete(background));

      const roleName = roleTitle(role) || role;
      return {
        content: [
          {
            type: "text",
            text:
              `Роль «${roleName}» вызвана и работает в фоне. Ответ придёт в карточку в этом чате ` +
              `и поднимет тебе ход — продолжай свои дела, а уточнить работу роли можно ` +
              `инструментом ${ROLE_CALL_STEER_TOOL} (question_id=${questionId}). ` +
              `Дочерняя сессия: ${runChatId}; читать результат и состояние — taskflow_chat_read(chat_id="${runChatId}"). ` +
              "Запуск не означает готовность результата или сохранение документа.",
          },
        ],
        details: {
          operation: ROLE_CALL_TOOL,
          role,
          question_id: questionId,
          room_chat_id: room?.chatId,
          parent_chat_id: chatId,
          child_thread_id: runChatId,
          started: true,
        },
      };
    },
  };
}

/**
 * Инструмент уточнения работающей роли.
 *
 * Уточнение пишется в комнату (видно в переписке), текущий ход роли
 * прерывается границей прерывания, наработка уходит в чекпоинт — и ход
 * перезапускается с новым заданием. Роль продолжает ту же работу с учётом
 * правки.
 */
export function createRoleCallSteerTool(context: Context): Tool {
  return {
    name: ROLE_CALL_STEER_TOOL,
    description:
      "Докинуть уточнение роли, которая сейчас работает. Работа прервётся, " +
      "подхватит наработку и продолжит с учётом правки. question_id — из " +
      "деталей вызова роли; для T3 передай delegationId в question_id: уточнение идёт в тот же внешний тред.",
    parameters: Type.Object({
      question_id: Type.String({
        description: "question_id внутренней роли или delegationId T3 — из details ответа taskflow_delegate.",
      }),
      text: Type.String({
        description: "Уточнение или корректировка работы вызванной роли.",
      }),
      answers: Type.Optional(Type.Array(Type.Object({questionIndex:Type.Integer(),selected:Type.Array(Type.String()),custom:Type.Optional(Type.String())}),{description:"Ответы на несколько открытых вопросов владельцу, не разрешения на операции."})),
    }),
    execute: async (_id: string, args: any, signal?:AbortSignal) => {
      if (!roleToolAllowed(context.role, ROLE_CALL_STEER_TOOL)) {
        throw new Error(
          `УТОЧНЕНИЕ НЕ РАЗРЕШЕНО: операция ${ROLE_CALL_STEER_TOOL} недоступна роли ${context.role}.`,
        );
      }
      const questionId = String(args?.question_id ?? "").trim();
      const text = String(args?.text ?? "").trim();
      if (!questionId) {
        throw new Error(
          "НУЖЕН question_id: возьми его из details ответа taskflow_delegate (текущий вызов роли).",
        );
      }
      if (!text) {
        throw new Error("ПУСТОЕ УТОЧНЕНИЕ: напиши, что поправить.");
      }
      if(questionId.startsWith("t3:")){
        const {steerT3Delegation}=await import("./t3AssistantTools.js");
        return steerT3Delegation({actor:context.actor,role:context.role,mode:context.mode,chatId:context.chatId??"",messageId:context.messageId??"",continuation:(context as Context&{continuation?:boolean}).continuation},questionId,text,signal);
      }
      const row = db
        .prepare(
          "SELECT id,steps FROM chat_messages WHERE chat_id=? AND from_user_id=? AND json_valid(steps) AND json_extract(steps,'$.coordination.question_id')=? LIMIT 1",
        )
        .get(context.chatId,context.actor,questionId) as { id: string; steps: string } | undefined;
      if (!row) throw new Error("ОБРАЩЕНИЕ НЕ НАЙДЕНО: нет карточки с таким question_id.");
      const card = (JSON.parse(row.steps) as any)?.coordination;
      if (!card) throw new Error("ОБРАЩЕНИЕ НЕ НАЙДЕНО: у сообщения нет coordination-карточки.");
      if (card.terminal) {
        return {
          content: [{ type: "text", text: "Обращение уже закрыто — уточнять нечего." }],
          details: { operation: ROLE_CALL_STEER_TOOL, question_id: questionId, applied: false },
        };
      }
      const roomChatId = String(card.child_chat_id ?? "");
      const recipientId = String(card.recipient_id ?? "");
      if (!roomChatId || !recipientId) {
        throw new Error("У ОБРАЩЕНИЯ НЕТ КОМНАТЫ: уточнить нечем.");
      }
      const requesterId = context.actor || roleUserId(context.role);
      // The owner answers a real pending clarification through the same HTTP
      // endpoint as the text UI, without restarting the current Pi turn.
      if(directOwnerCall(context)){
        const pending=openQuestionOfChat(roomChatId);
        if(pending&&pending.role_id===recipientId){
          const payload=payloadOf(pending);
          if(payload.ownerOperation||payload.externalApproval)throw Error("Это запрос разрешения. Подтверди его в интерфейсе.");
          const answers=args?.answers??(payload.questions.length===1?[{questionIndex:0,selected:payload.questions[0].options.some(option=>option.label===text)?[text]:[],...(payload.questions[0].options.some(option=>option.label===text)?{}:{custom:text})}]:undefined);
          if(!answers)throw Error("У роли несколько вопросов. Передай ответы отдельно по каждому questionIndex.");
          const answer=validateAnswerPayload(payload,answers);
          const {asControlActor}=await import("./inProcessRun.js");
          await asControlActor(requesterId,"POST",`/api/threads/${roomChatId}/questions/${pending.id}/answer`,answer);
          return {content:[{type:"text",text:"Ответ владельца доставлен в ожидающее поручение."}],details:{operation:ROLE_CALL_STEER_TOOL,question_id:questionId,applied:true,clarification_id:pending.id}};
        }
      }

      // 1. Уточнение записано — фоновая ветка хода подхватит его после
      //    прерывания и перезапустит роль с новым заданием.
      recordRoleCallSteer({ roomChatId, questionId, text });

      // 2. Гасим текущий ход роли в комнате. Наработка уходит в чекпоинт,
      //    чтобы следующий ход её увидел.
      const { cancelChatRunsFor, waitChatRunsIdle } = await import("./PiRuntimeAdapter.js");
      const boundary = await applyOwnerBoundary(
        { chatId: roomChatId, roleId: recipientId, reason: "role_call_steer" },
        {
          bumpGeneration: ({ chatId: c, roleId: r, reason }) =>
            bumpChatGeneration({ chatId: c, roleId: r, reason }).generation,
          cancelRuns: (c, r) => cancelChatRunsFor(c, r),
          waitIdle: (c, r, timeoutMs) => waitChatRunsIdle(c, r, timeoutMs).then(() => undefined),
        },
      );
      // Наработку несёт ПРОДОЛЖЕНИЕ СЕССИИ: следующий attempt открывает тот же
      // файл сессии Pi (startChatRun ищет файл по sessionId и открывает его).
      // Чекпоинт здесь не нужен: он собирается из сообщений чата, а работа
      // вызванной роли живёт в сессии — и незакрытый указатель на перенос утек бы
      // в обычный ход чата.
      // Доставки прежнего поколения — не доставлять: ход уже перезапущен.
      try {
        fencePairDeliveries({
          chatId: roomChatId,
          roleId: recipientId,
          generation: boundary.generation,
        });
      } catch {
        /* доставки старого поколения — не критично */
      }

      // 3. Уточнение видно в переписке комнаты.
      try {
        db.prepare(
          "INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES(?,?,?,'chat',?)",
        ).run(crypto.randomUUID(), requesterId, `Уточнение от вызывающей роли: ${text}`, roomChatId);
      } catch (error) {
        console.warn("[role-call] уточнение в комнату не легло:", errorText(error));
      }

      return {
        content: [
          { type: "text", text: "Уточнение отправлено роли: она продолжит работу с учётом правки." },
        ],
        details: {
          operation: ROLE_CALL_STEER_TOOL,
          question_id: questionId,
          room_chat_id: roomChatId,
          applied: true,
        },
      };
    },
  };
}
