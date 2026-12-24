// Единый реестр исполнения (спека v1.2 §8, этап 5).
//
// Зачем: до 30.11.2026 у нас было две несвязанные механики — живой ход в чате
// (LiveTurn, состояние в памяти) и фоновый запуск роли (role_run_jobs). Статус
// «идёт ли работа» нигде не был записан одинаково, поэтому после перезапуска
// сервер не знал, что ход оборвался, а владелец видел тишину.
//
// Теперь у каждого исполнения — чат, межагентный вызов, задача на карточке,
// фоновый запуск по расписанию, вызванная роль — есть строка в `runs` с одним и тем
// же набором статусов: pending → running → (waiting) → completed | failed |
// cancelled. Здесь только запись и чтение реестра, исполнение остаётся в своих
// местах: реестр не заменяет механику, а делает её наблюдаемой и восстановимой.
//
// Инвариант «не дублировать»: частичный уникальный индекс держит не больше
// одного активного запуска на (чат, сообщение-источник, роль). Повторный старт
// с тем же триггером возвращает уже идущий запуск, а не заводит второй.
import crypto from "node:crypto";
import db from "../db.js";

export type RunKind = "chat" | "role_call" | "task" | "background" | "subagent";
export type RunStatus = "pending" | "running" | "waiting" | "completed" | "failed" | "cancelled";

export const ACTIVE_RUN_STATUSES: RunStatus[] = ["pending", "running", "waiting"];

export type Run = {
  id: string;
  kind: RunKind;
  chat_id: string | null;
  session_id: string | null;
  role_id: string | null;
  task_id: string | null;
  attempt_id: string | null;
  discussion_id: string | null;
  trigger_message_id: string | null;
  reply_message_id: string | null;
  status: RunStatus;
  stop_reason: string | null;
  attempts: number;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
};

const COLUMNS =
  "id, kind, chat_id, session_id, role_id, task_id, attempt_id, discussion_id, trigger_message_id, reply_message_id, status, stop_reason, attempts, started_at, finished_at, created_at, updated_at";

/**
 * В рабочем процессе реестр обязателен: исполнение без строки — это тишина
 * для владельца и потеря восстановления. В тестах и на частичной базе таблицы
 * может не быть, и падать из-за этого ход не должен — там пишем предупреждение
 * один раз. `TASKFLOW_RUNS_STRICT=1` включает строгий режим и в тестах.
 */
function strictMode(): boolean {
  return process.env.VITEST !== "true" || process.env.TASKFLOW_RUNS_STRICT === "1";
}

let tableReady: boolean | null = null;
let warned = false;
function hasTable(): boolean {
  if (tableReady === null) {
    try {
      tableReady = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get();
    } catch { tableReady = false; }
  }
  if (tableReady === false && !warned) {
    warned = true;
    const message = "таблицы runs нет — исполнение не записывается в реестр";
    if (strictMode()) throw new Error(message);
    console.warn(`[runs] ${message}`);
  }
  return tableReady;
}

/** Только для тестов: забыть проверку схемы после ручной подготовки базы. */
export function _resetRegistryCacheForTests(): void {
  tableReady = null;
  warned = false;
}

/** Есть ли таблица реестра — по этому признаку API отдаёт health реестра. */
export function registryReady(): boolean {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get();
  } catch {
    return false;
  }
}

export function getRun(id: string): Run | null {
  if (!hasTable()) return null;
  return (db.prepare(`SELECT ${COLUMNS} FROM runs WHERE id = ?`).get(id) as Run | undefined) ?? null;
}

/** Активный запуск по тройке «чат + сообщение-источник + роль». */
export function activeRun(chatId: string, triggerMessageId: string | null, roleId: string | null): Run | null {
  if (!hasTable()) return null;
  return (
    (db
      .prepare(
        `SELECT ${COLUMNS} FROM runs
          WHERE chat_id = ? AND COALESCE(trigger_message_id, '') = ? AND COALESCE(role_id, '') = ?
            AND status IN ('pending','running','waiting')
          ORDER BY created_at DESC LIMIT 1`,
      )
      .get(chatId, triggerMessageId ?? "", roleId ?? "") as Run | undefined) ?? null
  );
}

/** Активный запуск карточки: у задачи один исполнитель на слот. */
export function activeTaskRun(taskId: string, roleId: string | null, attemptId: string | null = null): Run | null {
  if (!hasTable()) return null;
  return (
    (db
      .prepare(
        `SELECT ${COLUMNS} FROM runs
          WHERE task_id = ? AND COALESCE(role_id,'') = ? AND COALESCE(attempt_id,'') = ?
            AND status IN ('pending','running','waiting')
          ORDER BY created_at DESC LIMIT 1`,
      )
      .get(taskId, roleId ?? "", attemptId ?? "") as Run | undefined) ?? null
  );
}

export type StartRunInput = {
  kind: RunKind;
  /** Идентификатор исполнения из вызывающего кода (inproc_…, attemptId). */
  id?: string | null;
  chatId?: string | null;
  sessionId?: string | null;
  roleId?: string | null;
  taskId?: string | null;
  attemptId?: string | null;
  discussionId?: string | null;
  triggerMessageId?: string | null;
};

export type StartRunResult = {
  run: Run;
  /** true — этот же запуск уже идёт, второй не создавали. */
  duplicate: boolean;
};

/**
 * Начать исполнение. Идемпотентно по активному запуску: повторный старт с тем
 * же триггером отдаёт существующую строку и duplicate=true — вызывающий код
 * обязан второй ход не запускать.
 */
export function startRun(input: StartRunInput): StartRunResult {
  if (!hasTable()) {
    // Таблицы нет (узкий тест или частичная база) — отдаём заглушку, чтобы
    // вызывающий код не ветвился. В рабочем процессе сюда не попасть:
    // hasTable() там бросает.
    return { run: { id: "run:none", kind: input.kind, chat_id: null, session_id: null, role_id: null,
      task_id: null, attempt_id: null, discussion_id: null, trigger_message_id: null, reply_message_id: null,
      status: "running", stop_reason: null, attempts: 0, started_at: null, finished_at: null,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString() }, duplicate: false };
  }
  // Дедупликация по задаче — только по попытке слота: у фонового запуска и
  // расписания попытки нет, и два законных фоновых хода одной задачи не должны
  // схлопываться в один.
  const running = input.chatId
    ? activeRun(input.chatId, input.triggerMessageId ?? null, input.roleId ?? null)
    : input.taskId && input.attemptId
      ? activeTaskRun(input.taskId, input.roleId ?? null, input.attemptId)
      : null;
  if (running) {
    // Межагентный вызов и живой ход в том же треде — одно исполнение:
    // запись RoleCall (kind='role_call') уже заведена пересылкой вопроса, и
    // ход адресата продолжает именно её, а не создаёт вторую.
    const sameExecution =
      (running.kind === "role_call" && (input.kind === "chat" || input.kind === "subagent"))
      || (running.kind === "chat" && input.kind === "role_call");
    if (sameExecution) {
      if (input.discussionId && !running.discussion_id) {
        db.prepare("UPDATE runs SET discussion_id=?, updated_at=datetime('now') WHERE id=?")
          .run(input.discussionId, running.id);
        return { run: getRun(running.id)!, duplicate: false };
      }
      return { run: running, duplicate: true };
    }
    return { run: running, duplicate: true };
  }
  const id = input.id?.trim() || crypto.randomUUID();
  // Чат может быть ещё не заведён (LiveTurn в тестах и в задачах без треда):
  // реестр не должен падать из-за ссылки, ход важнее записи о нём.
  const chatExists = input.chatId
    ? !!db.prepare("SELECT 1 FROM chats WHERE id=?").get(input.chatId)
    : false;
  // Та же причина, что у чата: триггерное сообщение может быть ещё не
  // сохранено (живой ход в тестах, ход без треда). Ссылка не должна ронять
  // запись о запуске — сам ход важнее.
  const triggerExists = input.triggerMessageId
    ? !!db.prepare("SELECT 1 FROM chat_messages WHERE id=?").get(input.triggerMessageId)
    : false;
  // Роль тоже может быть ещё не заведена (узкий тест, роль нового ключа):
  // та же логика — ссылка на несуществующую строку обнуляется, запуск пишется.
  const roleExists = input.roleId
    ? !!db.prepare("SELECT 1 FROM users WHERE id=?").get(input.roleId)
    : false;
  try {
    db.prepare(
      `INSERT INTO runs(id, kind, chat_id, session_id, role_id, task_id, attempt_id, discussion_id,
                        trigger_message_id, status, attempts, started_at)
       VALUES(?,?,?,?,?,?,?,?,?,'running',1,datetime('now'))`,
    ).run(
      id,
      input.kind,
      chatExists ? input.chatId : null,
      input.sessionId ?? null,
      roleExists ? input.roleId! : null,
      input.taskId ?? null,
      input.attemptId ?? null,
      input.discussionId ?? null,
      triggerExists ? input.triggerMessageId! : null,
    );
  } catch (error) {
    // Гонка двух стартов на один триггер: частичный индекс отклонил второй.
    const again = chatExists
      ? activeRun(input.chatId!, input.triggerMessageId ?? null, input.roleId ?? null)
      : input.taskId
        ? activeTaskRun(input.taskId, input.roleId ?? null, input.attemptId ?? null)
        : null;
    if (again) return { run: again, duplicate: true };
    throw error;
  }
  return { run: getRun(id)!, duplicate: false };
}

/** Перевести запуск в ожидание ответа (межагентный вызов, вопрос роли). */
export function waitRun(id: string, reason: string): Run | null {
  if (!hasTable()) return null;
  db.prepare(
    `UPDATE runs SET status='waiting', stop_reason=?, updated_at=datetime('now')
      WHERE id=? AND status IN ('pending','running','waiting')`,
  ).run(reason, id);
  return getRun(id);
}

/** Ожидание кончилось: ответ пришёл, ход снова пошёл. */
export function resumeRun(id: string, note?: string | null): Run | null {
  if (!hasTable() || id === "run:none") return getRun(id);
  db.prepare(
    `UPDATE runs SET status='running', stop_reason=?, updated_at=datetime('now')
      WHERE id=? AND status IN ('pending','waiting')`,
  ).run(note ?? null, id);
  return getRun(id);
}

/** Завершить запуск. Повторный вызов по уже закрытому ничего не меняет. */
export function finishRun(
  id: string,
  outcome: { status: Exclude<RunStatus, "pending" | "running" | "waiting">; stopReason?: string | null; replyMessageId?: string | null },
): Run | null {
  // Хода нет в реестре (таблицы нет или запуск был заглушкой) — нечего закрывать.
  if (!hasTable() || id === "run:none") return getRun(id);
  db.prepare(
    `UPDATE runs SET status=?, stop_reason=COALESCE(?, stop_reason),
            reply_message_id=COALESCE(?, reply_message_id),
            finished_at=datetime('now'), updated_at=datetime('now')
      WHERE id=? AND status IN ('pending','running','waiting')`,
  ).run(outcome.status, outcome.stopReason ?? null, outcome.replyMessageId ?? null, id);
  return getRun(id);
}

/** Привязать к запуску номер ответа. Номер выдан ДО хода и попадает в
 *  `chat_messages` уже после закрытия хода, поэтому связь ставится отдельно и
 *  только по существующей строке: FK `runs.reply_message_id →
 *  chat_messages(id)` иначе валит завершение (30.11.2026). */
export function attachRunReply(id: string, messageId: string | null): void {
  if (!hasTable() || id === "run:none" || !messageId) return;
  if (!db.prepare("SELECT 1 FROM chat_messages WHERE id = ?").get(messageId)) return;
  db.prepare("UPDATE runs SET reply_message_id = ?, updated_at = datetime('now') WHERE id = ?").run(messageId, id);
}

/** Запуски, которые считаются идущими: для панели и восстановления. */
export function activeRuns(limit = 100): Run[] {
  if (!hasTable()) return [];
  return db
    .prepare(`SELECT ${COLUMNS} FROM runs WHERE status IN ('pending','running','waiting') ORDER BY created_at DESC LIMIT ?`)
    .all(limit) as Run[];
}

/** Все запуски обсуждения — RoleCall связан с discussion_id (§8). */
export function runsOfDiscussion(discussionId: string): Run[] {
  if (!hasTable()) return [];
  return db
    .prepare(`SELECT ${COLUMNS} FROM runs WHERE discussion_id=? ORDER BY created_at`)
    .all(discussionId) as Run[];
}

/** Запуски конкретного треда с фильтром по виду — для чтения владельцем. */
export function runsOfChat(chatId: string, kind?: RunKind): Run[] {
  if (!hasTable()) return [];
  return (
    kind
      ? db.prepare(`SELECT ${COLUMNS} FROM runs WHERE chat_id=? AND kind=? ORDER BY created_at DESC`).all(chatId, kind)
      : db.prepare(`SELECT ${COLUMNS} FROM runs WHERE chat_id=? ORDER BY created_at DESC`).all(chatId)
  ) as Run[];
}

/** Запуски карточки — история исполнений, в том числе закрытых. */
export function runsOfTask(taskId: string, kind?: RunKind): Run[] {
  if (!hasTable()) return [];
  return (
    kind
      ? db.prepare(`SELECT ${COLUMNS} FROM runs WHERE task_id=? AND kind=? ORDER BY created_at DESC`).all(taskId, kind)
      : db.prepare(`SELECT ${COLUMNS} FROM runs WHERE task_id=? ORDER BY created_at DESC`).all(taskId)
  ) as Run[];
}

export type RunsQuery = {
  /** active — pending/running/waiting, finished — закрытые. */
  state?: "active" | "finished" | "all";
  kind?: RunKind;
  chatId?: string | null;
  taskId?: string | null;
  roleId?: string | null;
  limit?: number;
};

/** Выборка запусков для API владельца: активные и завершённые (§8). */
export function queryRuns(query: RunsQuery = {}): Run[] {
  if (!hasTable()) return [];
  const where: string[] = [];
  const params: unknown[] = [];
  const state = query.state ?? "all";
  if (state === "active") where.push("status IN ('pending','running','waiting')");
  if (state === "finished") where.push("status IN ('completed','failed','cancelled')");
  if (query.kind) { where.push("kind=?"); params.push(query.kind); }
  if (query.chatId) { where.push("chat_id=?"); params.push(query.chatId); }
  if (query.taskId) { where.push("task_id=?"); params.push(query.taskId); }
  if (query.roleId) { where.push("role_id=?"); params.push(query.roleId); }
  const limit = Math.min(Math.max(Number(query.limit) || 100, 1), 500);
  const sql = `SELECT ${COLUMNS} FROM runs ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY created_at DESC LIMIT ?`;
  return db.prepare(sql).all(...params, limit) as Run[];
}

export type RecoveredRun = {
  run: Run;
  /** Строка очереди, которую можно довезти заново; null — довозить нечего. */
  resume_queue_row_id: string | null;
};

/**
 * Восстановление после перезапуска (§8).
 *
 * Всё, что в базе осталось идущим или ждущим ответа, принадлежит прежнему
 * процессу и уже не вернётся: строку закрываем с причиной, чтобы владелец
 * видел обрыв, а не мнимую работу. Заодно ищем недоставленное сообщение: если
 * строка очереди ещё `pending`, ход можно довести заново — новый запуск
 * заведётся уже с чистым реестром.
 *
 * Запуск карточки не возобновляем здесь: за него отвечает лизинг
 * `role_run_jobs` (recoverExpiredRoleRunJobs вернёт задание в очередь).
 * Повторный вызов ничего не меняет: закрытые запуски не выбираются.
 */
export function recoverInterruptedRuns(): RecoveredRun[] {
  const stuck = activeRuns(500);
  const out: RecoveredRun[] = [];
  for (const run of stuck) {
    const queueRow = run.chat_id && run.role_id
      ? (db
          .prepare(
            `SELECT id FROM chat_message_queue
              WHERE chat_id=? AND role_id=? AND status='pending'
                AND (? IS NULL OR message_id=?)
              ORDER BY created_at LIMIT 1`,
          )
          .get(run.chat_id, run.role_id, run.trigger_message_id, run.trigger_message_id) as { id: string } | undefined)
      : undefined;
    const reason = run.status === "waiting"
      ? "restart: ожидание ответа прервано перезапуском сервера"
      : "restart: прервано перезапуском сервера";
    finishRun(run.id, { status: "failed", stopReason: reason });
    out.push({ run: { ...run, status: "failed", stop_reason: reason }, resume_queue_row_id: queueRow?.id ?? null });
  }
  return out;
}
