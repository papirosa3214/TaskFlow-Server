import {
  VisorRun,
  reviewSnapshot,
  callVisorModel,
  type Snapshot,
  type Review,
  type VisorContext,
  type Requirement,
  type ModelCall,
} from "../lib/visorReview.js";
import { questionById, questionByMessageId } from "../lib/chatQuestions.js";
import {
  ensureVisorSchema,
  storeReview,
  getAlert,
  decideAlert,
  alertByQuestion,
  setAlertQuestion,
  setAlertStatus,
  openAlerts,
  type StoredVisorAlert,
  type VisorDecision,
} from "./visorStore.js";

export type { VisorDecision, StoredVisorAlert };

/** Поставщик доставки вопроса владельцу и прерывания запуска — задаётся
 *  один раз при старте сервера (index.ts). Пока не задан, предупреждения
 *  сохраняются, но не доставляются (статус остаётся open). */
export interface VisorDelivery {
  /** Доставить вопрос владельцу в существующий чат; вернуть id вопроса. */
  deliverQuestion: (review: Review, snapshot: Snapshot) => Promise<string>;
  /** Прервать исходный запуск роли (решение «Стоп»). */
  interruptRun: (runId: string) => Promise<void>;
  /** Сводка по карточке: не спрашивает владельца и не останавливает ход. */
  deliverSummary?: (review: Review, snapshot: Snapshot) => Promise<void>;
}

let delivery: VisorDelivery | null = null;
export function setVisorDelivery(d: VisorDelivery): void { delivery = d; }
export function getVisorDelivery(): VisorDelivery | null { return delivery; }

export interface VisorRunOptions {
  context: VisorContext;
  /** Требования владельца к запуску — основа для находок ревизора. */
  requirements: Requirement[];
  /** Модель-ревизор. По умолчанию локальная qwen3.5:9b через callVisorModel. */
  modelCall?: ModelCall;
  /** task — сводка в карточку без вопроса и без остановки; по умолчанию chat. */
  mode?: "chat" | "task";
}

interface Tracked {
  runId: string;
  visorRun: VisorRun;
  options: VisorRunOptions & { modelCall: ModelCall };
  mode: "chat" | "task";
  decided: boolean;
  questioned: boolean;
  alertId?: string;
}

const runs = new Map<string, Tracked>();

function modelOf(options: VisorRunOptions): ModelCall {
  return options.modelCall ?? callVisorModel;
}

/** Начать наблюдать за запуском роли. Возвращает handle: observe кормит
 *  событиями рантайма, stop снимает наблюдение. */
export function registerRun(options: VisorRunOptions): {
  runId: string;
  observe: (event: unknown) => void;
  stop: () => void;
  pending: () => number;
} {
  const { context } = options;
  const runId = context.runId;
  if (runs.has(runId)) throw new Error(`VISOR: запуск ${runId} уже наблюдается`);
  const visorRun = new VisorRun(context);
  const tracked: Tracked = {
    runId,
    visorRun,
    options: { ...options, modelCall: modelOf(options) },
    mode: options.mode ?? "chat",
    decided: false,
    questioned: false,
  };
  let stopped = false;
  let reviewInFlight = false;
  runs.set(runId, tracked);

  const observe = (event: unknown): void => {
    if (stopped || tracked.decided) return;
    visorRun.observe(event as any);
    const reason = visorRun.reason();
    // Карточка только собирает след и делает один проход в конце хода:
    // промежуточные находки не должны ни будить владельца, ни засорять ленту.
    if (!reason || reviewInFlight || (tracked.mode === "task" && reason !== "final")) return;
    reviewInFlight = true;
    void runReview(tracked, reason).finally(() => { reviewInFlight = false; });
  };

  const stop = (): void => {
    stopped = true;
    runs.delete(runId);
  };

  return { runId, observe, stop, pending: () => visorRun.pending };
}

/** Есть ли активное наблюдение за запуском (для подключения рантайма). */
export function hasVisorRun(runId: string): boolean {
  return runs.has(runId);
}

/** Снять наблюдение за запуском. */
export function stopVisor(runId: string): boolean {
  const tracked = runs.get(runId);
  if (!tracked) return false;
  runs.delete(runId);
  return true;
}

/** Снять наблюдение за всеми запусками (выключение сервера). */
export function stopAllVisor(): void {
  for (const runId of [...runs.keys()]) runs.delete(runId);
}

/** Открытые алерты, ожидающие решения владельца. */
export function openVisorAlerts(): StoredVisorAlert[] {
  return openAlerts();
}

/** Решение владельца по вопросу Visor: «Пропустить» или «Стоп и разобрать».
 *  Повторное решение ignored. При «Стоп» прерывает исходный запуск. */
export async function answerVisorQuestion(
  questionId: string,
  decision: VisorDecision,
): Promise<StoredVisorAlert | undefined> {
  ensureVisorSchema();
  const alert = alertByQuestion(questionId);
  if (!alert) return undefined;
  const tracked = runs.get(alert.run_id);
  if (tracked?.decided) return getAlert(alert.id);
  const decided = decideAlert(alert.id, decision);
  if (tracked) tracked.decided = true;
  if (decision === "stop") {
    await delivery?.interruptRun(alert.run_id).catch(() => {
      /* прерывание по решению владельца не должно ронять ответ */
    });
  }
  return decided;
}

/** Сделать проверку снимка: ревизор → хранение → доставка вопроса владельцу. */
async function runReview(tracked: Tracked, reason: string): Promise<void> {
  const current = runs.get(tracked.runId);
  if (!current || current.decided) return;
  const snapshot = current.visorRun.snapshot(reason, current.options.requirements);

  let report: Review;
  try {
    report = await reviewSnapshot(snapshot, current.options.modelCall);
  } catch {
    // Ошибка модели — отдельное состояние, не «проверка чистая».
    try {
      const stored = storeReview({
        runId: current.options.context.runId,
        chatId: current.options.context.chatId,
        roleId: current.options.context.roleId,
        taskId: current.options.context.taskId,
        subtaskId: current.options.context.subtaskId,
        review: { summary: "проверка не удалась: ошибка модели", findings: [], rejected: [] },
        reason,
        at_run_end: snapshot.at_run_end,
        sequence: snapshot.sequence,
      });
      setAlertStatus(stored.id, "review_failed");
    } catch {}
    return;
  }

  const stored = storeReview({
    runId: current.options.context.runId,
    chatId: current.options.context.chatId,
    roleId: current.options.context.roleId,
    taskId: current.options.context.taskId,
    subtaskId: current.options.context.subtaskId,
    review: report,
    reason,
    at_run_end: snapshot.at_run_end,
    sequence: snapshot.sequence,
  });
  tracked.alertId = stored.id;

  // Карточки не спрашивают владельца и не останавливают ход: туда уходит
  // только сводка, а полный след проверки остаётся в журнале.
  if (current.mode === "task") {
    if (delivery?.deliverSummary) {
      try {
        await delivery.deliverSummary(report, snapshot);
        setAlertStatus(stored.id, "delivered");
      } catch {
        try {
          setAlertStatus(stored.id, "delivery_failed");
        } catch (statusError) {
          console.warn("[visor] статус delivery_failed не сохранён:", stored.id, statusError);
        }
      }
    }
    return;
  }

  // Чистая проверка и повторный повод в том же запуске не будят владельца:
  // след остаётся в журнале, а вопрос уходит только по подтверждённой находке
  // и только один раз за запуск.
  if (!report.findings.length || current.questioned) {
    try {
      setAlertStatus(stored.id, "delivered");
    } catch (error) {
      // Статус — не косметика: без него карточка выглядит «не доставленной».
      console.warn("[visor] статус delivered не сохранён:", stored.id, error);
    }
    return;
  }
  let questionId: string | null = null;
  if (delivery) {
    try {
      questionId = await delivery.deliverQuestion(report, snapshot);
    } catch (error) {
      // Без вопроса доставка не состоялась: ниже статус станет delivery_failed,
      // а не «отправлено» — ошибку видно в логе сервера.
      console.warn("[visor] вопрос владельцу не доставлен:", stored.id, current.options.context.runId, error);
    }
  }
  if (questionId) {
    current.questioned = true;
    // Ответ владельца приходит с chat_questions.id. Доставка может вернуть
    // и message_id карточки вопроса — приводим к id строки, чтобы alert
    // находился по тому же id, по которому answer API ищет вопрос.
    let alertQuestionId = questionId;
    try {
      const question = questionById(questionId) ?? questionByMessageId(questionId);
      if (question) alertQuestionId = question.id;
    } catch {
      // В части изолированных тестов таблица вопросов не создана; тогда
      // id доставки используется как есть, как и до этой правки.
    }
    try { setAlertQuestion(stored.id, alertQuestionId); } catch {}
  } else if (delivery) {
    try {
      setAlertStatus(stored.id, "delivery_failed");
    } catch (error) {
      console.warn("[visor] статус delivery_failed не сохранён:", stored.id, error);
    }
  }
}
