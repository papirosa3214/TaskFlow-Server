import {localContextFor,localPriorityHeaders} from "../lib/ollamaProfile.js";
import { activityAccepted } from "../lib/activityGate.js";
import { LOCAL_DEFAULT_MODEL, keepAliveFor } from "../lib/localModels.js";
import { taskLiveTurns } from "../runtime/taskLiveTurn.js";
// POST /api/tasks/:id/activity — живой поток действий агента.
//
// Владелец 25.08.2026: «меня раздражает абсолютное непонимание, чем занимается
// в данный момент агент… я должен видеть, куда он полез, что начал делать».
// На доске видно только «работает» и крутилку у шага — этого мало.
//
// ПОЧЕМУ НЕ task_events. Журнал — это факты пути задачи (claimed,
// subtask_done, state_changed), их за месяцы накопилось около полутора
// тысяч. Действий агента будет столько же за час активной работы: лента в
// карточке утонет, а индекс по (task_id, created_at) перестанет спасать.
// AGENT-PROTOCOL.md разделяет комментарий («то, что кто-то решил написать»)
// и журнал («то, что случилось»); телеметрия не является ни тем, ни другим.
// Поэтому здесь СВОЙ канал: кольцевой буфер в памяти + вещание по WS, в базу
// не пишется ничего и миграций нет.
//
// ЧТО ПОКАЗЫВАЕМ. Не сырой вызов инструмента, а намерение, собранное из двух
// слоёв (третий — интерпретация локальной моделью — отдельный шаг):
//   слой 1: название шага, над которым агент работает прямо сейчас;
//   слой 2: типизация глагола по инструменту и по пути/команде.
// «Read JournalScreen.tsx» немо, «Клавиатура в Дневнике · разбирается в
// JournalScreen.tsx» — нет.
import type { FastifyInstance } from "fastify";
import db from "../db.js";
import { authOrApiToken, sessionOf } from "../auth.js";
import { getTaskForWrite } from "../access.js";
import { broadcastTaskEvent } from "../ws.js";
import { hydrateTask, getTaskRow } from "./tasks.js";

/** Telemetry access belongs to the active step executor as well as card owner. */
function getTaskForActivity(taskId: string, userId: string) {
  return getTaskForWrite(taskId, userId) ?? db.prepare(`
    SELECT t.* FROM tasks t WHERE t.id = ? AND EXISTS (
      SELECT 1 FROM subtasks s WHERE s.task_id=t.id AND s.agent_id=?
      AND s.done=0 AND s.agent_state='in_progress'
    )`).get(taskId, userId) as any;
}

export type ActivityKind =
  | "read"
  | "edit"
  | "write"
  | "search"
  | "run"
  | "think"
  | "web"
  | "image"
  | "test"
  | "build"
  | "git"
  | "attach";

const KINDS: ActivityKind[] = [
  "read",
  "edit",
  "write",
  "search",
  "run",
  "think",
  "web",
  "image",
  "test",
  "build",
  "git",
  "attach",
];

/** Сколько действий держим в памяти на задачу. Лимит только от разрастания памяти: владелец
 *  06.10.2026 просил не резать список — по числу действий он видит, жив ли процесс. Сколько всего
 *  действий было, считает отдельный счётчик `total`, он ничем не ограничен. */
const RING = 500;
/** Не чаще одного вещания в это окно: при массовом Read их десятки в секунду. */
const EMIT_THROTTLE_MS = 2000;
/** Буфер брошенной задачи умирает сам, без чьей-либо уборки. */
const TTL_MS = 30 * 60 * 1000;

interface Action {
  actor_id?: string;
  subtask_id?: string;
  kind: ActivityKind;
  target: string;
  detail?: string;
  actor: string;
  at: number;
  /** Кусок правки — материал для модели НА ТЕЛЕФОНЕ, которая объясняет,
   *  что агент делает (25.08.2026: «правит он что, блядь? Файл правит,
   *  какую... что это такое вообще?»). По одному имени файла ответить
   *  нечего, нужен сам текст изменения. Хранится обрезанным и
   *  замаскированным: он уходит в чужой процесс и в промпт модели. */
  diff?: string;
}

interface Entry {
  actions: Action[];
  /** Всего действий с начала работы над задачей (не ограничено кольцом). */
  total?: number;
  subtaskTotals?: Record<string, number>;
  lastEmitAt: number;
  lastText: string;
  /** Сколько действий уже отдавали наблюдателю (тикет ollama-observer) —
   * чтобы не спрашивать модель повторно про тот же хвост буфера. */
  observerSeenCount?: number;
  /** Запрос к Ollama уже летит — второй за тот же тик не запускаем. */
  observerPending?: boolean;
  /** Когда карточку задачи в последний раз ЧИТАЛИ (GET activity). Владелец
   * 26.08.2026: интерпретация моделью нужна, только пока он реально
   * смотрит в карточку — фоном гонять Ollama незачем. Клиент, пока
   * карточка открыта, шлёт GET периодически (useTaskActivity), так что
   * свежесть этой метки и есть «на задачу смотрят». */
  lastWatchedAt?: number;
}

const buffers = new Map<string, Entry>();
const pendingEmits = new Map<string, {timer: ReturnType<typeof setTimeout>; event: unknown; users: Array<string | null | undefined>}>();

/**
 * Маскирование секретов — ДО того, как строка ляжет в буфер.
 *
 * В Bash регулярно летят ключи и токены. Строка уходит не только в браузер,
 * но и в промпт локальной модели-интерпретатора, поэтому чистим на входе, а
 * не при показе: иначе один забытый путь показа сливает ключ.
 */
export function maskSecrets(text: string): string {
  return text
    .replace(/\b[0-9a-f]{24,}\b/gi, "***")
    .replace(/\b(tf_|sk-|ghp_|gho_)[A-Za-z0-9_-]{8,}/g, "***")
    .replace(/(--?(?:token|key|secret|password|pass)[= ])\S+/gi, "$1***")
    .replace(/(Bearer\s+)\S+/gi, "$1***");
}

/** Команда целиком не нужна: имя и первые аргументы уже говорят, что идёт. */
function shortCommand(cmd: string): string {
  const clean = maskSecrets(cmd.trim().replace(/\s+/g, " "));
  const parts = clean.split(" ");
  const head = parts.slice(0, 3).join(" ");
  return head.length > 48 ? head.slice(0, 47) + "…" : head;
}

/**
 * Кусок правки для модели: маскируем и режем.
 *
 * Предел жёсткий — модель на телефоне работает с коротким контекстом, а
 * длинный дифф её только замедлит и уведёт в пересказ вместо сути. Берём
 * начало: там объявление функции и первые изменённые строки, то есть ровно
 * то, по чему видно, ЧТО меняется.
 */
const DIFF_LIMIT = 400;

function shortDiff(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = maskSecrets(raw).trim();
  if (!clean) return undefined;
  return clean.length > DIFF_LIMIT ? clean.slice(0, DIFF_LIMIT) + "…" : clean;
}

/** Абсолютный путь занимает всю ширину экрана телефона и ничего не добавляет. */
function shortPath(p: string): string {
  const clean = maskSecrets(p.trim());
  const m = clean.match(/(?:^|\/)((?:src|server|ios|scripts)\/.*)$/);
  return m ? m[1] : clean.split("/").slice(-2).join("/");
}

/**
 * Слой 2 — глагол. Детерминированная таблица, никакой модели: инструмент
 * плюс расширение файла уже отвечают на «что он делает», а промах здесь
 * дороже, чем сухость.
 */
function verbFor(a: Action): string {
  const t = a.target.toLowerCase();
  switch (a.kind) {
    case "search":
      return "ищет";
    case "edit":
      return "правит";
    case "write":
      return "создаёт";
    case "think":
      return "обдумывает";
    case "web":
      return "смотрит в сети";
    case "image":
      return "разглядывает картинку";
    case "test":
      return "прогоняет тесты";
    case "build":
      return "собирает";
    case "git":
      return "работает с историей";
    case "attach":
      return "прикладывает";
    case "run": {
      const c = (a.detail || a.target).toLowerCase();
      if (/\b(test|vitest|jest|pytest)\b/.test(c)) return "проверяет";
      if (/^git\b/.test(c)) return "сверяет историю";
      if (/\b(build|tsc|vite)\b/.test(c)) return "собирает";
      return "запускает";
    }
    default:
      break;
  }
  if (/\.test\.[tj]sx?$/.test(t)) return "проверяет поведение";
  if (/\.md$/.test(t)) return "сверяется с документацией";
  return "разбирается в";
}

/** Активный шаг — тот, что сервер СЧИТАЕТ идущим (withSubtaskState). */
function runningStepTitle(task: any): string | null {
  const step = (task?.subtasks || []).find((s: any) => s.state === "running");
  const title = (step?.title || "").trim();
  if (!title) return null;
  return title.length > 40 ? title.slice(0, 39) + "…" : title;
}

/** Русское склонение «файл» — иначе «11 файла» режет глаз в карточке. */
function pluralFiles(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return "файл";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "файла";
  return "файлов";
}

/**
 * Схлопывание: подряд идущие однотипные действия в одной папке — это одно
 * занятие, а не пять. «читает 4 файла в src/api» вместо четырёх строк.
 * Считаем РАЗНЫЕ файлы, не действия: десять Read одного и того же файла —
 * это не «10 файлов», это перечитывание одного.
 */
function collapse(actions: Action[]): string {
  const last = actions[actions.length - 1];
  const dir = last.target.includes("/")
    ? last.target.slice(0, last.target.lastIndexOf("/"))
    : "";
  const targets = new Set<string>();
  for (let i = actions.length - 1; i >= 0; i--) {
    const a = actions[i];
    const aDir = a.target.includes("/")
      ? a.target.slice(0, a.target.lastIndexOf("/"))
      : "";
    if (a.kind !== last.kind || aDir !== dir) break;
    if (last.at - a.at > 30_000) break;
    targets.add(a.target);
  }
  const verb = verbFor(last);
  const same = targets.size;
  if (same >= 3 && dir) return `${verb} ${same} ${pluralFiles(same)} в ${dir}`;
  if (last.kind === "run") return `${verb}: ${last.detail || last.target}`;
  return `${verb} ${last.target}`;
}

/** Слой 1 + слой 2 вместе: контекст шага впереди, действие следом. */
export function buildText(task: any, actions: Action[]): string {
  const body = collapse(actions);
  const step = runningStepTitle(task);
  return step ? `${step} · ${body}` : body;
}

/**
 * Человеческая формулировка ОДНОГО действия: глагол слоя 2 плюс цель.
 * «разбирается в src/lib/search.ts», а не «src/lib/search.ts».
 */
export function describeAction(a: Action): string {
  const verb = verbFor(a);
  if (a.kind === "run") return `${verb}: ${a.detail || a.target}`;
  return `${verb} ${a.target}`;
}

/** Последние действия задачи — для раскрывающегося списка в карточке. */
/**
 * Статистика действий роли по журналу `role_tool_audit`.
 *
 * Журнал копится всегда и живёт вместе с задачей — это и есть «вся эта
 * статистика должна копиться в журналах» (владелец 02.11.2026): сколько
 * операций, сколько успешных, сколько ошибок и по каким операциям.
 *
 * Буфер в памяти для этого не годится: он живёт 30 минут и гаснет, а
 * разбираться «почему оно падало» нужно спустя время.
 */
export function roleActionStats(taskId: string, subtaskId?: string | null) {
  const rows = db.prepare(
    `SELECT operation, outcome, error_message, error_code, created_at
       FROM role_tool_audit
      WHERE task_id = ?${subtaskId ? " AND subtask_id = ?" : ""}
      ORDER BY created_at, rowid`,
  ).all(...(subtaskId ? [taskId, subtaskId] : [taskId])) as Array<{
    operation: string | null;
    outcome: string;
    error_message: string | null;
    error_code: string | null;
    created_at: string;
  }>;
  const byOperation = new Map<string, { operation: string; total: number; failed: number }>();
  let ok = 0;
  let failed = 0;
  for (const row of rows) {
    const operation = row.operation || "—";
    const item = byOperation.get(operation) ?? { operation, total: 0, failed: 0 };
    item.total += 1;
    if (row.outcome === "error") {
      item.failed += 1;
      failed += 1;
    } else {
      ok += 1;
    }
    byOperation.set(operation, item);
  }
  const errors = rows
    .filter((r) => r.outcome === "error")
    .slice(-20)
    .map((r) => ({
      operation: r.operation || "—",
      message: (r.error_message || r.error_code || "").slice(0, 300),
      at: r.created_at,
    }));
  // На какой модели реально работала роль — владелец спрашивает об этом
  // прямо: «на какой модели работает та или иная роль в конкретном слоте».
  // Берём из журнала: модель фактическая, а не заявленная (фолбэк мог
  // переключиться на другую).
  const modelRow = db.prepare(
    `SELECT model, provider FROM role_tool_audit
      WHERE task_id = ?${subtaskId ? " AND subtask_id = ?" : ""}
        AND model IS NOT NULL AND model != ''
      ORDER BY created_at DESC LIMIT 1`,
  ).get(...(subtaskId ? [taskId, subtaskId] : [taskId])) as
    { model: string | null; provider: string | null } | undefined;
  return {
    total: rows.length,
    ok,
    failed,
    model: modelRow?.model ?? null,
    provider: modelRow?.provider ?? null,
    by_operation: [...byOperation.values()].sort((a, b) => b.failed - a.failed || b.total - a.total),
    errors,
  };
}

/**
 * Слоты (шаги) задачи: и из буфера, и из журнала.
 *
 * Буфер знает только те шаги, где роль что-то постила; журнал — все. После
 * остановки роли буфер пуст, а статистика по шагу нужна владельцу именно по
 * шагу (владелец 02.11.2026).
 */
function slotIds(taskId: string, entry?: Entry): string[] {
  const ids = new Set<string>(Object.keys(entry?.subtaskTotals ?? {}));
  const rows = db.prepare(
    "SELECT DISTINCT subtask_id FROM role_tool_audit WHERE task_id = ? AND subtask_id IS NOT NULL",
  ).all(taskId) as Array<{ subtask_id: string }>;
  for (const row of rows) ids.add(row.subtask_id);
  return [...ids];
}

export function recentActivity(taskId: string) {
  const metrics = taskStopMetrics(taskId);
  const e = buffers.get(taskId);
  // Буфера нет (роль остановилась, сервер перезапустился) — но журнал
  // `role_tool_audit` живёт вместе с задачей: статистика по нему всё равно
  // есть, и она нужнее пустоты (владелец 02.11.2026).
  if (!e) {
    return {
      text: null,
      actions: [] as Action[],
      total: 0,
      by_subtask: Object.fromEntries(slotIds(taskId).map((id) => [id, {
        total: 0, text: null, actions: [] as Action[], stats: roleActionStats(taskId, id) }])),
      stats: roleActionStats(taskId),
      metrics,
    };
  }
  // Каждому действию — ГОТОВАЯ формулировка, а не голый путь. Владелец
  // 25.08.2026, увидев раскрытый список на телефоне: «нахуя мне вот эта
  // сырая хуета». Он прав: наверху строка шла с глаголом, а внутри сыпались
  // `src/lib/search.ts` и `npm test` — тот самый перечень вызовов, вместо
  // которого всё и затевалось. Клиент печатает text как есть.
  return {
    text: e.lastText,
    total: Math.max(e.total ?? 0, e.actions.length),
    actions: e.actions.map((a) => ({ ...a, text: describeAction(a) })),
    by_subtask: Object.fromEntries(slotIds(taskId, e).map((id) => {
      const actions = e.actions.filter(a => a.subtask_id === id);
      const total = e.subtaskTotals?.[id] ?? actions.length;
      return [id, { total, text: actions.length ? describeAction(actions[actions.length - 1]) : null,
        actions: actions.map(a => ({ ...a, text: describeAction(a) })),
        stats: roleActionStats(taskId, id) }];
    })),
    // Статистика по журналу: она переживает и буфер, и перезапуск сервера.
    stats: roleActionStats(taskId),
    metrics,
  };
}

/**
 * Сводка контура для владельца. Это агрегаты по задаче, а не телеметрия
 * каждого shell-вызова: очередь считается от создания до первого claim,
 * содержательные попытки — строками attempts, технические повторы — своей
 * таблицей, потери аренды — структурированным исходом, возвраты — review с
 * verdict=changes_requested.
 */
export function taskStopMetrics(taskId: string) {
  const task = db
    .prepare("SELECT created_at FROM tasks WHERE id = ?")
    .get(taskId) as { created_at?: string } | undefined;
  const firstClaim = db
    .prepare(
      `SELECT created_at FROM task_events
        WHERE task_id = ? AND kind = 'claimed'
        ORDER BY created_at, rowid LIMIT 1`,
    )
    .get(taskId) as { created_at?: string } | undefined;
  const attempts = db
    .prepare(
      "SELECT COUNT(*) AS n FROM attempts WHERE task_id = ? AND subtask_id IS NULL",
    )
    .get(taskId) as { n: number };
  const retries = db
    .prepare(
      `SELECT COUNT(*) AS n FROM attempt_retries r
         JOIN attempts a ON a.id = r.attempt_id
        WHERE a.task_id = ? AND a.subtask_id IS NULL`,
    )
    .get(taskId) as { n: number };
  const leaseLosses = db
    .prepare(
      `SELECT COUNT(*) AS n FROM attempts
        WHERE task_id = ? AND subtask_id IS NULL
          AND (reason_code = 'lease_expired' OR outcome = 'lease_expired')`,
    )
    .get(taskId) as { n: number };
  const versionReturns = db
    .prepare(
      `SELECT COUNT(*) AS n FROM reviews
        WHERE task_id = ? AND verdict = 'changes_requested'`,
    )
    .get(taskId) as { n: number };
  const queueDelta =
    task?.created_at && firstClaim?.created_at
      ? (db
          .prepare("SELECT strftime('%s', ?) - strftime('%s', ?) AS n")
          .get(firstClaim.created_at, task.created_at) as { n: number })
      : undefined;
  const queueSeconds = queueDelta ? Math.max(0, Number(queueDelta.n)) : null;
  const substantiveAttempts = Number(attempts.n || 0);
  const repeatedAttempts = Math.max(0, substantiveAttempts - 1);
  return {
    queue_time_seconds: queueSeconds,
    substantive_attempts: substantiveAttempts,
    repeated_substantive_attempts: repeatedAttempts,
    repeated_attempt_rate:
      substantiveAttempts > 0 ? repeatedAttempts / substantiveAttempts : 0,
    technical_retries: Number(retries.n || 0),
    lease_losses: Number(leaseLosses.n || 0),
    result_version_returns: Number(versionReturns.n || 0),
  };
}

/** Задачу отдали или аренда протухла — строка должна погаснуть. */
export function clearActivity(taskId: string) {
  const pending = pendingEmits.get(taskId);
  if (pending) clearTimeout(pending.timer);
  pendingEmits.delete(taskId);
  buffers.delete(taskId);
}

/** Задача ушла в архив (выполнена или отменена) — её историю можно гасить. */
function isArchivedTask(taskId: string): boolean {
  const row = db.prepare(
    "SELECT archived_at, status, completed_at FROM tasks WHERE id = ?",
  ).get(taskId) as { archived_at?: string | null; status?: string | null; completed_at?: string | null } | undefined;
  if (!row) return true;
  return Boolean(row.archived_at) || row.status === "completed" || Boolean(row.completed_at);
}

/** Гасит буферы задач, ушедших в архив. Экспортировано — проверяется тестом. */
export function sweepActivityBuffers(now: number) {
  for (const [id, e] of buffers) {
    const last = e.actions[e.actions.length - 1];
    if (!last) { clearActivity(id); continue; }
    // Пока задача ЖИВА, её историю не трогаем: роль может думать дольше TTL
    // (а ворд-операция ждёт ответа), и владельцу нужно видеть, что она уже
    // сделала. Владелец 02.11.2026: «почему пока задача ещё в работе что-то
    // по ней удаляется» — не должно.
    if (now - last.at <= TTL_MS) continue;
    // Гасим только у задачи, ушедшей в архив: выполнена или отменена.
    if (isArchivedTask(id)) clearActivity(id);
  }
}

// ═══════════ Слой 3 (тикет ollama-observer) — намерение, а не перечень ═══════
//
// Улучшение поверх слоёв 1-2, не замена: если модель не ответила, ответила
// ошибкой, простынёй или её выключили — buildText() слоёв 1-2 остаётся как
// ни в чём не бывало. Инвариант из тикета: наблюдатель никогда не является
// условием того, что строка вообще существует.
//
// Раз в OBSERVER_INTERVAL_MS сервер сам смотрит, у каких задач в буфере
// появились НОВЫЕ действия с прошлого раза, и спрашивает у локальной
// модели одну короткую фразу вместо них — «читает JournalScreen.tsx» →
// «разбирается, почему тап не попадает в contenteditable».
// MAK-95: bool приходит из реестра. Включение через веб подхватывается
// следующим тиком без перезапуска.
import { getSetting, onChange } from "../lib/serverSettings.js";
let OBSERVER_ENABLED = getSetting("activity_observer_enabled");
onChange("activity_observer_enabled", (v) => {
  OBSERVER_ENABLED = v;
});
// Свой URL/модель, не общие с server/src/routes/ai.ts (там свой сценарий —
// разбивка задачи на подзадачи): наблюдателя должно быть можно выключить
// или переключить на другую модель одной строкой конфига, не трогая тот
// путь. База совпадает по умолчанию — тот же домашний Ollama на .110.
const OBSERVER_BASE_URL = (
  process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11500"
).replace(/\/+$/, "");
// 25.08.2026: дефолт был coder30b-abl:latest — роняет llama-server на любом
// не-тривиальном промпте (CUDA illegal memory access, похоже битый GGUF —
// см. комментарий в routes/ai.ts, тот же день). qwen3.6-27b-iq4-16k — уже
// принятая в проекте замена; think:false обязателен, иначе «думающая»
// модель тратит 60-70с на один ответ вместо ~10с (тот же комментарий).
const OBSERVER_MODEL =
  process.env.ACTIVITY_OBSERVER_MODEL || LOCAL_DEFAULT_MODEL;
const OBSERVER_INTERVAL_MS = 5_000;
const OBSERVER_TIMEOUT_MS = 25_000;
/** Сколько живёт метка «на задачу смотрят» после последнего GET. Клиент
 * при открытой карточке перечитывает activity раз в WATCH_HEARTBEAT
 * (15 с, см. useTaskActivity) — 45 с покрывают два пропущенных стука. */
const WATCH_TTL_MS = 45_000;
/** «Простыня» — сигнал отклонить ответ целиком, а не обрезать (тикет:
 * обрезанный мусор хуже, чем строка слоёв 1-2). Заметно выше целевых ~60
 * символов из тикета, чтобы не резать честный ответ впритык. */
const OBSERVER_MAX_CHARS = 70;

export const OBSERVER_SYSTEM_PROMPT =
  "Ты наблюдаешь за работой ИИ-агента над задачей в трекере. По названию " +
  "задачи, текущему шагу и списку последних технических действий выдай " +
  "ОДНУ короткую фразу по-русски (до 60 символов) о том, ЗАЧЕМ агент это " +
  "делает — намерение, а не пересказ вызовов. Без кавычек, без markdown, " +
  "без пояснений — только сама фраза.";

/** Технический факт для промпта модели — не для показа человеку, поэтому
 * годится тот же глагол слоя 2, просто разложенный подробнее. */
function describeForPrompt(a: Action): string {
  const verb = verbFor(a);
  return a.detail ? `${verb} ${a.target}: ${a.detail}` : `${verb} ${a.target}`;
}

/** Первая задача с необсмотренным хвостом буфера — не занятая прошлым
 * запросом и (26.08.2026) ТОЛЬКО та, на которую сейчас смотрят: карточка
 * открыта — клиент недавно стучался GET'ом (lastWatchedAt свежий). Фоном
 * модель не гоняем — некому показывать. Один кандидат за тик: локальная
 * модель на .110 общая, гонять её параллельно на несколько задач разом —
 * тратить чужую видеопамять ради строки, которую никто не видит. */
function pickObserverCandidate(): [string, Entry] | null {
  const now = Date.now();
  for (const [taskId, entry] of buffers) {
    if (entry.observerPending) continue;
    if (entry.actions.length === 0) continue;
    if (entry.actions.length <= (entry.observerSeenCount ?? 0)) continue;
    if (!entry.lastWatchedAt || now - entry.lastWatchedAt > WATCH_TTL_MS)
      continue;
    return [taskId, entry];
  }
  return null;
}

async function interpretOnce(): Promise<void> {
  if (!OBSERVER_ENABLED) return;
  const picked = pickObserverCandidate();
  if (!picked) return;
  const [taskId, entry] = picked;
  const consumedCount = entry.actions.length;
  entry.observerPending = true;
  try {
    const task = hydrateTask(getTaskRow(taskId));
    // Задачу отдали или аренда протухла, пока фраза летела, — брифинг для
    // никого. Буфер при этом НЕ гасим: в нём последние действия роли, и
    // владельцу нужно понять, что она делала и почему встала (владелец
    // 02.11.2026). Погаснет он сам — когда задача уйдёт в архив.
    if (!task || task.agent_state !== "in_progress" || task.agent_stale) {
      return;
    }

    const recent = entry.actions.slice(-8);
    const step = runningStepTitle(task);

    // Пользовательский промпт владельца для расшифровки (scope 'activity').
    // Пусто/нет строки — работаем штатным серверным, как раньше. Смысл
    // промпта — стиль и акцент фразы; решение «что делать» он не меняет.
    let observerSystem = OBSERVER_SYSTEM_PROMPT;
    try {
      const row = db
        .prepare(
          "SELECT prompt FROM user_ai_prompts WHERE user_id = ? AND scope = 'activity'",
        )
        .get(task.creator_id) as { prompt?: string } | undefined;
      const custom = (row?.prompt || "").trim();
      if (custom) observerSystem = custom;
    } catch {
      // нет таблицы/строки — не повод терять расшифровку, остаёмся на штатном
    }

    const userPrompt =
      `Задача: ${task.title}\n` +
      (step ? `Текущий шаг: ${step}\n` : "") +
      `Последние действия агента:\n${recent.map(describeForPrompt).join("\n")}`;

    const res = await fetch(`${OBSERVER_BASE_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" ,...localPriorityHeaders("background")},
      body: JSON.stringify({
        model: OBSERVER_MODEL,
        messages: [
          { role: "system", content: observerSystem },
          { role: "user", content: userPrompt },
        ],
        stream: false,
        ...keepAliveFor(OBSERVER_MODEL),
        think: false,
        options: { num_ctx: localContextFor(OBSERVER_MODEL,4096), num_predict: 64, temperature: 0.2 },
      }),
      signal: AbortSignal.timeout(OBSERVER_TIMEOUT_MS),
    });

    // С этой точки запрос состоялся (пусть и с ошибкой ответа) — повторно
    // спрашивать про ТЕ ЖЕ действия смысла нет, помечаем спрошенными и ждём
    // новых. Сетевой сбой/таймаут до этой строки НЕ помечает — как только
    // Ollama вернётся, тот же хвост стоит попробовать снова (см. catch).
    entry.observerSeenCount = consumedCount;

    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data: any = await res.json();
    let phrase = String(data?.message?.content || "").trim();
    phrase = phrase
      .replace(/^[\s"'«»]+|[\s"'«»]+$/g, "")
      .split("\n")[0]
      .trim();
    // Пусто или простыня — оставляем buildText() слоёв 1-2, НЕ обрезаем
    // (обрезанная посреди слова фраза — тот самый «мусор» из тикета).
    if (!phrase || phrase.length > OBSERVER_MAX_CHARS) return;

    entry.lastText = phrase;
    broadcastTaskEvent([task.creator_id, task.assignee_id], {
      type: "task:activity",
      task_id: taskId,
      text: phrase,
      actor_name:
        recent[recent.length - 1]?.actor || task.assignee_name || "агент",
      session_id: null,
      at: Date.now(),
    });
  } catch (e: any) {
    // Ollama лежит, таймаут, не тот JSON — строка слоёв 1-2 просто остаётся
    // висеть, карточка не ломается. Одна строка в лог, не крик на каждый тик.
    console.warn(`[activity-observer] ${taskId}: ${e?.message || e}`);
  } finally {
    entry.observerPending = false;
  }
}

let observerTimer: ReturnType<typeof setInterval> | null = null;

/** Поднимает таймер слоя 3. Отдельно от registerActivityRoutes: регистрация
 * роутов не должна зависеть от того, включён ли наблюдатель. */
export function startActivityObserver(): void {
  if (observerTimer) return;
  observerTimer = setInterval(() => {
    interpretOnce().catch((e) => console.warn("[activity-observer]", e));
  }, OBSERVER_INTERVAL_MS);
  // Таймер не должен сам по себе держать процесс живым.
  observerTimer.unref?.();
}

export function registerActivityRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>("/api/tasks/:id/live", {
    preHandler: async (req, reply) => authOrApiToken(req, reply),
    handler: async (req: any, reply) => {
      if (!getTaskForActivity(req.params.id, req.userId))
        return reply.code(404).send({ error: "Задача не найдена" });
      return { turns: taskLiveTurns(req.params.id) };
    },
  });

  const authPre = authOrApiToken;

  app.get<{ Params: { id: string } }>("/api/tasks/:id/activity/metrics", {
    preHandler: authPre,
    handler: async (req: any, reply) => {
      const row = getTaskForActivity(req.params.id, req.userId);
      if (!row) return reply.code(404).send({ error: "Задача не найдена" });
      return { metrics: taskStopMetrics(row.id) };
    },
  });

  app.post<{
    Params: { id: string };
    Body: { kind?: string; target?: string; detail?: string };
  }>("/api/tasks/:id/activity", {
    preHandler: authPre,
    handler: async (req: any, reply) => {
      // Та же дверь, что у остальных data-роутов: писать активность может
      // только тот, кто может писать в задачу.
      const row = getTaskForActivity(req.params.id, req.userId);
      if (!row) return reply.code(404).send({ error: "Задача не найдена" });

      const kind = String(req.body?.kind || "") as ActivityKind;
      if (!KINDS.includes(kind)) {
        return reply.code(400).send({ error: `kind: ${KINDS.join("|")}` });
      }
      const rawTarget = String(req.body?.target || "").trim();
      if (!rawTarget)
        return reply.code(400).send({ error: "target обязателен" });

      // Не угадываем слот по роли: два builder могут работать одновременно.
      let subtaskId: string | undefined;
      if (req.body?.subtask_id) {
        const slot = db.prepare("SELECT id FROM subtasks WHERE id=? AND task_id=? AND (agent_id=? OR id IN (SELECT subtask_id FROM attempts WHERE executor_id=?))")
          .get(String(req.body.subtask_id), row.id, req.userId, req.userId) as {id: string} | undefined;
        if (!slot) return reply.code(400).send({error: "Шаг активности не принадлежит исполнителю задачи"});
        subtaskId = slot.id;
      } else {
        const slots = db.prepare("SELECT id FROM subtasks WHERE task_id=? AND agent_id=? AND done=0 AND agent_state='in_progress'")
          .all(row.id, req.userId) as {id: string}[];
        if (slots.length === 1) subtaskId = slots[0].id;
      }

      const task = hydrateTask(getTaskRow(row.id));
      // Показывать нечего, если над задачей никто не работает: строка в
      // карточке — про «сейчас», а не про историю. Действие не принимаем.
      //
      // Буфер при этом НЕ стираем: в нём последние действия роли до её
      // остановки, и именно их владелец смотрит, когда разбирается, почему
      // роль встала (владелец 02.11.2026). Погаснет буфер по TTL — через
      // 30 минут после последнего действия.
      // «В работе» — не только agent_state=in_progress: пока идёт проверка,
      // карточка стоит в review, и раньше КАЖДОЕ действие Критика
      // отбрасывалось здесь («задача не в работе»), хотя он работал. Владелец
      // 15.11.2026 видел живой портрет с «0 действий» и убивал роль наугад.
      // Решающий признак — исполнитель работает: его шаг в работе или на
      // проверке, либо он держит аренду задачи.
      const holdsSlot = !!db
        .prepare("SELECT 1 FROM subtasks WHERE task_id=? AND agent_id=? AND done=0 AND agent_state IN ('in_progress','review') LIMIT 1")
        .get(row.id, req.userId);
      if (!activityAccepted(task.agent_state, holdsSlot)) {
        return { accepted: false, reason: "задача не в работе" };
      }

      // РАБОТА САМА ПОДТВЕРЖДАЕТ, ЧТО АГЕНТ ЖИВ (09.09.2026, решение
      // владельца). Раньше аренду держал только пинг: его слал хук внутри
      // Claude Code и системная автоматика. У остальных исполнителей хука нет
      // вовсе, а с выключенной Системой пинга не было ни у кого — и
      // работающий агент числился пропавшим через пять минут. При этом он
      // всё это время слал сюда «правлю такой-то файл»: самый прямой признак
      // работы сервер принимал, показывал владельцу и тут же считал автора
      // мёртвым.
      //
      // Теперь отметка живости обновляется по самому факту действия. Пинг
      // остаётся страховкой на случай, когда агент долго думает и ничего не
      // трогает, но больше не является единственным доказательством.
      //
      // Обновляем ДО проверки на протухшую аренду — иначе замкнутый круг:
      // аренда истекла, агент вернулся и работает, а его действия не
      // принимают, потому что аренда истекла. Забрать задачу у молчавшего
      // может владелец или сторож, сменив состояние; пока она числится за
      // ним и он работает — это и есть работа.
      if (task.assignee_id === req.userId) {
        db.prepare(
          "UPDATE tasks SET agent_heartbeat_at = datetime('now') WHERE id = ?",
        ).run(row.id);
      }

      db.prepare("UPDATE subtasks SET agent_heartbeat_at=datetime('now') WHERE task_id=? AND agent_id=? AND done=0 AND agent_state='in_progress'").run(row.id,req.userId);
      db.prepare("UPDATE attempts SET heartbeat_at=datetime('now') WHERE task_id=? AND executor_id=? AND ended_at IS NULL AND subtask_id IN (SELECT id FROM subtasks WHERE task_id=? AND agent_id=? AND done=0 AND agent_state='in_progress')").run(row.id,req.userId,row.id,req.userId);

      const now = Date.now();
      sweepActivityBuffers(now);

      const action: Action = {
        kind,
        target: kind === "run" ? shortCommand(rawTarget) : shortPath(rawTarget),
        detail: req.body?.detail
          ? shortCommand(String(req.body.detail))
          : undefined,
        diff: shortDiff(req.body?.diff),
        actor: (db.prepare("SELECT name FROM users WHERE id=?").get(req.userId) as {name: string} | undefined)?.name || "агент",
        actor_id: req.userId,
        subtask_id: subtaskId,
        at: now,
      };

      const entry = buffers.get(row.id) || {
        actions: [],
        lastEmitAt: 0,
        lastText: "",
      };
      if (subtaskId) {
        entry.subtaskTotals ??= {};
        entry.subtaskTotals[subtaskId] = (entry.subtaskTotals[subtaskId] ?? 0) + 1;
      }
      entry.actions.push(action);
      entry.total = (entry.total ?? entry.actions.length - 1) + 1;
      if (entry.actions.length > RING)
        entry.actions.splice(0, entry.actions.length - RING);

      const text = buildText(task, entry.actions);
      entry.lastText = text;

      // Троттлинг только на ВЕЩАНИЕ: буфер всегда актуален, а в браузер
      // уходит не чаще раза в EMIT_THROTTLE_MS. Последнее действие серии
      // обязательно уходит отдельным trailing-событием: клиент больше не опрашивает буфер.
      const event = {
        type: "task:activity", task_id: row.id, text,
        diff: action.diff, kind: action.kind, target: action.target,
        actor_name: action.actor, session_id: sessionOf(req),
        total: entry.total, at: now,
      };
      const users = [task.creator_id, task.assignee_id];
      const due = now - entry.lastEmitAt >= EMIT_THROTTLE_MS;
      const pending = pendingEmits.get(row.id);
      if (due) {
        if (pending) { clearTimeout(pending.timer); pendingEmits.delete(row.id); }
        entry.lastEmitAt = now;
        broadcastTaskEvent(users, event);
      } else if (pending) {
        pending.event = event;
        pending.users = users;
      } else {
        const timer = setTimeout(() => {
          const latest = pendingEmits.get(row.id);
          pendingEmits.delete(row.id);
          if (!latest || buffers.get(row.id) !== entry) return;
          entry.lastEmitAt = Date.now();
          broadcastTaskEvent(latest.users, latest.event);
        }, Math.max(1, EMIT_THROTTLE_MS - (now - entry.lastEmitAt)));
        timer.unref();
        pendingEmits.set(row.id, { timer, event, users });
      }
      buffers.set(row.id, entry);

      return { accepted: true, text, emitted: due };
    },
  });

  // Чтение буфера — чтобы карточка, открытая посреди работы агента, сразу
  // показала текущую строку, не дожидаясь следующего действия.
  app.get<{ Params: { id: string } }>("/api/tasks/:id/activity", {
    preHandler: authPre,
    handler: async (req: any, reply) => {
      const row = getTaskForActivity(req.params.id, req.userId);
      if (!row) return reply.code(404).send({ error: "Задача не найдена" });

      // Задача больше не «в работе» (роль отдала, заблокирована, аренда
      // протухла). Буфер НЕ стираем: в нём последние действия роли, и
      // владельцу нужно понять, ЧТО она делала и на чём встала — иначе
      // «у меня нет информации, почему оно падает» (владелец 02.11.2026).
      //
      // Раньше здесь стояло clearActivity(): первое же чтение стирало историю
      // ровно тогда, когда она нужнее всего. Погаснет буфер и без этого — по
      // TTL (30 минут после последнего действия, см. sweep()), чтение срок
      // жизни не продлевает.
      //
      // Наблюдатель (слой 3) для таких задач не запускается: его сигнал
      // «на задачу смотрят» ниже остаётся только для «в работе».
      const task = hydrateTask(getTaskRow(row.id));
      if (task.agent_state !== "in_progress" || task.agent_stale) {
        return recentActivity(row.id);
      }

      // Карточка открыта — этот GET и есть сигнал «на задачу смотрят»
      // (клиент стучится при открытии и дальше раз в 15 с). Наблюдатель
      // (слой 3) интерпретирует только такие задачи.
      const watched = buffers.get(row.id);
      if (watched) watched.lastWatchedAt = Date.now();

      return recentActivity(row.id);
    },
  });
}
