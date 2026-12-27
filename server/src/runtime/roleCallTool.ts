import { DELEGATION_GUIDANCE, delegationParameter, delegationPreflight } from "./delegationGuard.js";
/**
 * Вызов роли как вызванной роли (28.10.2026).
 *
 * Инструмент `taskflow_call_role`: вызывающая роль зовёт другую роль
 * и получает её ответ с серверными данными исполнения.
 *
 * Правила (все — в коде, а не в промпте):
 *  - звать можно только существующую роль (ROLE_NAMES) и только имея право
 *    (roleToolScope);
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
 * `taskflow_call_role_steer`. Уточнение прерывает текущий ход роли (граница
 * прерывания), наработка уходит в чекпоинт, и ход перезапускается с новым
 * заданием — роль продолжает ту же работу с учётом правки.
 *
 * Карточка координации живёт в чате ВЫЗЫВАЮЩЕЙ роли (chatId из контекста
 * инструмента) — там, где её и ждёт человек.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { Type } from "typebox";
import db from "../db.js";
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
import { ensurePersonalRoom } from "../lib/chatRooms.js";
import { finishRun, startRun } from "../lib/runRegistry.js";
import type { Context, Tool } from "./universalTaskflow.js";

export const ROLE_CALL_TOOL = "taskflow_call_role";
/** Уточнение работающей роли. */
export const ROLE_CALL_STEER_TOOL = "taskflow_call_role_steer";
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

/** Бюджет исследования разрешает серверный контекст штатного вызова,
 * а не значение из текста задания, схемы инструмента или запроса модели. */
export function isAssistantResearchCall(input: {role: string; roleCallChild?: boolean}): boolean {
  const scope = roleCallScope.getStore();
  return input.roleCallChild === true && input.role === "researcher"
    && scope?.requesterRole === "secretary" && scope.recipientRole === input.role;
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

/** Счётчик хода: превышение лимита — отказ до запуска роли. */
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
  const original = roleCallPrompt(input.requesterRole, input.role, input.question);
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
    if (activeVoiceCallId(input.callerChatId)) return;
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
export function createRoleCallTool(
  context: Context,
  runner: RoleCallRunner = runRoleCallTurn,
): Tool {
  return {
    name: ROLE_CALL_TOOL,
    description:
      "Вызвать другую роль и получить её ответ текстом (это не отдельная сессия-близнец, а поручение роли). " +
      "Роль работает в одноразовой сессии: сама собирает нужные данные " +
      "и возвращает выжимку — первичные источники перебирать тебе не нужно. " +
      "Вызов не блокирует твой ход: роль работает в фоне, ответ придёт " +
      "в карточку в этом чате и поднимет тебе ход. Не больше 3 вызовов за ход. " +
      "Свою роль звать нельзя. " + DELEGATION_GUIDANCE,
    parameters: Type.Object({
      delegation: delegationParameter,
      role: Type.String({
        description: "Точный role_key из доступные_вызовы инструмента taskflow_agents. Допустимые ключи сейчас: " + roleCallTargets(context.role).map(r=>r.role_key).join(", ") + ". Не придумывай ключи.",
      }),
      question: Type.String({
        description: "Текст вопроса — что именно нужно от роли.",
      }),
      model: Type.Optional(Type.String({
        description: "Модель на этот вызов: id из каталога роли. Не указана — берётся модель роли из профиля маршрутизации (scripts/role-routing.yaml), а не модель вызывающего.",
      })),
      thinkingLevel: Type.Optional(Type.String({
        description: "Уровень рассуждений на этот вызов; должен поддерживаться выбранной моделью.",
      })),
    }),
    execute: async (_id: string, args: any) => {
      const role = String(args?.role ?? "").trim();
      const question = String(args?.question ?? "").trim();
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
            `Допустимые role_key: ${formatRoleList(roleCallTargets(context.role))}. Если нужной роли нет, не подменяй её без согласия владельца.`,
        );
      }
      if (role === context.role) {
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
      const count = countCall(context.role, chatId);
      if (count > ROLE_CALL_LIMIT) {
        throw new Error(
          `ЛИМИТ: не больше ${ROLE_CALL_LIMIT} вызовов роли за ход (уже ${count - 1}). ` +
            "Собери ответ из того, что есть.",
        );
      }

      const preparation = await delegationPreflight(context, args, question);
      if (preparation) return preparation;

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
        const peerRoom = ensurePersonalRoom(peerId);
        return !peerRoom || !isChatRoleLocked(peerRoom, peerId);
      });
      const busyChildRoom = liveDelegatedRoom(chatId, recipientId);
      const busyChatId = busyChildRoom ? null : ensurePersonalRoom(recipientId);
      if (busyChildRoom || (busyChatId && isChatRoleLocked(busyChatId, recipientId))) {
        const free = freeRoles();
        throw new Error(
          `РОЛЬ ЗАНЯТА: «${roleTitle(role) || role}» уже работает по вызову из этого чата. ` +
            (free.length
              ? `Свободны: ${free.map((n) => `«${roleTitle(n) || n}»`).join(", ")}.`
              : "Свободных ролей нет — повтори позже."),
        );
      }
      let room: RoleCallRoom | undefined;
      try {
        room = openRoleCallRoom({
          originChatId: chatId,
          originMessageId: originMessageId(context.messageId),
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
          originMessageId: originMessageId(context.messageId),
          roomChatId: room?.chatId,
        });
      } catch (error) {
        console.warn("[role-call] карточка обращения не создана:", errorText(error));
      }

      // Реестр (§8): вызов роли — своё исполнение вида subagent. Пока
      // фоновый ход идёт, строка есть; исход её закрывает.
      const roleCallRun = startRun({
        kind: "subagent",
        chatId: room?.chatId ?? null,
        roleId: recipientId,
        discussionId: null,
        triggerMessageId: originMessageId(context.messageId),
      }).run;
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
        question,
        questionId,
        model: model || undefined,
        thinkingLevel: thinkingLevel || undefined,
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
      "деталей вызова роли.",
    parameters: Type.Object({
      question_id: Type.String({
        description: "question_id вызова роли — из details ответа taskflow_call_role.",
      }),
      text: Type.String({
        description: "Уточнение или корректировка работы вызванной роли.",
      }),
    }),
    execute: async (_id: string, args: any) => {
      if (!roleToolAllowed(context.role, ROLE_CALL_STEER_TOOL)) {
        throw new Error(
          `УТОЧНЕНИЕ НЕ РАЗРЕШЕНО: операция ${ROLE_CALL_STEER_TOOL} недоступна роли ${context.role}.`,
        );
      }
      const questionId = String(args?.question_id ?? "").trim();
      const text = String(args?.text ?? "").trim();
      if (!questionId) {
        throw new Error(
          "НУЖЕН question_id: возьми его из details ответа taskflow_call_role (текущий вызов роли).",
        );
      }
      if (!text) {
        throw new Error("ПУСТОЕ УТОЧНЕНИЕ: напиши, что поправить.");
      }
      const row = db
        .prepare(
          "SELECT id,steps FROM chat_messages WHERE json_valid(steps) AND json_extract(steps,'$.coordination.question_id')=? LIMIT 1",
        )
        .get(questionId) as { id: string; steps: string } | undefined;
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
