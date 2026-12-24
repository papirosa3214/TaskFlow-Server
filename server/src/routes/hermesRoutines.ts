// Рутины Гермеса: /api/hermes/routines — список, история и управление
// рутинами внешнего агента Hermes, который живёт на этом же хосте.
//
// Почему файлы и CLI, а не HTTP: у Гермеса на .110 не поднят dashboard/API
// (проверено 08.12.2026), а `~/.hermes/cron/jobs.json` и `hermes cron …` —
// тот же машинный интерфейс к рутинам, которым пользуется его планировщик.
// Хост и бинарник подменяются через HERMES_HOME и HERMES_BIN: тесты работают
// на временном каталоге и живого Гермеса не трогают.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import Database from "better-sqlite3";
import { authOrApiToken } from "../auth.js";
import { isOwner } from "../access.js";

const exec = promisify(execFile);

/** Действия, которые можно попросить у Гермеса из клиента. */
export const HERMES_ROUTINE_ACTIONS = ["pause", "resume", "run"] as const;
export type HermesRoutineAction = (typeof HERMES_ROUTINE_ACTIONS)[number];

/** Идентификатор рутины Гермеса — 12 шестнадцатеричных символов. */
const JOB_ID = /^[a-z0-9]{6,32}$/i;

function hermesHome(): string {
  return process.env.HERMES_HOME || path.join(os.homedir(), ".hermes");
}

function hermesBin(): string {
  return process.env.HERMES_BIN || "hermes";
}

function jobsFile(): string {
  return path.join(hermesHome(), "cron", "jobs.json");
}

function executionsFile(): string {
  return path.join(hermesHome(), "cron", "executions.db");
}

const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

export interface HermesRoutine {
  id: string;
  name: string;
  schedule: string;
  schedule_display: string;
  timezone: string | null;
  paused: boolean;
  paused_reason: string | null;
  paused_at: string | null;
  enabled: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
  deliver: string | null;
  repeat: unknown;
  model: string | null;
  provider: string | null;
  /** Есть незавершённый прогон прямо сейчас — клиент показывает «работает». */
  running: boolean;
}

/** Одна рутина Гермеса в виде, который клиент рисует без догадок. */
export function presentHermesRoutine(job: Record<string, unknown>, running = false): HermesRoutine {
  return {
    id: String(job.id ?? ""),
    name: text(job.name) ?? "",
    schedule: text(job.schedule) ?? "",
    schedule_display: text(job.schedule_display) ?? "",
    timezone: text(job.timezone),
    paused: job.state === "paused" || Boolean(job.paused_at) || job.enabled === false,
    paused_reason: text(job.paused_reason),
    paused_at: text(job.paused_at),
    enabled: job.enabled !== false,
    next_run_at: text(job.next_run_at),
    last_run_at: text(job.last_run_at),
    last_status: text(job.last_status),
    last_error: text(job.last_error),
    deliver: text(job.deliver),
    repeat: job.repeat ?? null,
    model: text(job.model),
    provider: text(job.provider),
    running,
  };
}

/**
 * Рутины Гермеса с его машины.
 * `available: false` — файла рутин нет или он не читается: это не ошибка
 * клиента, а состояние «Гермес здесь не настроен».
 */
/** Рутины, у которых прямо сейчас есть незавершённый прогон. */
function runningJobs(): Set<string> {
  const file = executionsFile();
  if (!fs.existsSync(file)) return new Set();
  try {
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
      const rows = db
        .prepare("SELECT DISTINCT job_id FROM executions WHERE status IN ('claimed', 'running')")
        .all() as Array<{ job_id?: string }>;
      return new Set(rows.map((row) => String(row.job_id ?? "")).filter(Boolean));
    } finally {
      db.close();
    }
  } catch {
    return new Set();
  }
}

export function readHermesJobs(): { available: boolean; routines: HermesRoutine[] } {
  try {
    const raw = JSON.parse(fs.readFileSync(jobsFile(), "utf8")) as { jobs?: unknown };
    const jobs = Array.isArray(raw.jobs) ? raw.jobs : [];
    const running = runningJobs();
    return {
      available: true,
      routines: jobs
        .filter((job): job is Record<string, unknown> => Boolean(job) && typeof job === "object")
        .map((job) => presentHermesRoutine(job, running.has(String(job.id ?? ""))))
        .filter((routine) => routine.id !== ""),
    };
  } catch {
    return { available: false, routines: [] };
  }
}

/** Одна рутина целиком — для формы правки (в списке промпт не нужен). */
export function readHermesJob(id: string): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(fs.readFileSync(jobsFile(), "utf8")) as { jobs?: unknown };
    const jobs = Array.isArray(raw.jobs) ? raw.jobs : [];
    for (const job of jobs) {
      if (job && typeof job === "object" && (job as Record<string, unknown>).id === id) {
        return job as Record<string, unknown>;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export interface HermesRoutineRun {
  /** Идентификатор прогона — строка (в журнале Гермеса это hex-идентификатор). */
  id: string;
  job_id: string;
  source: string | null;
  status: string;
  claimed_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  error: string | null;
  scheduled_instant: string | null;
}

/** История прогонов одной рутины — из durable-журнала Гермеса. */
export function listHermesRuns(jobId: string, limit: number): HermesRoutineRun[] {
  const file = executionsFile();
  if (!fs.existsSync(file)) return [];
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const rows = db
      .prepare(
        `SELECT id, job_id, source, status, claimed_at, started_at, finished_at, error, scheduled_instant
         FROM executions WHERE job_id = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(jobId, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id ?? ""),
      job_id: String(row.job_id ?? jobId),
      source: text(row.source),
      status: String(row.status ?? ""),
      claimed_at: text(row.claimed_at),
      started_at: text(row.started_at),
      finished_at: text(row.finished_at),
      error: text(row.error),
      scheduled_instant: text(row.scheduled_instant),
    }));
  } finally {
    db.close();
  }
}

/** Поля рутины, которые клиент может изменить. */
export interface HermesRoutinePatch {
  name?: string;
  schedule?: string;
  prompt?: string;
  timezone?: string;
}

const PATCH_LIMITS: Record<keyof HermesRoutinePatch, number> = {
  name: 200,
  schedule: 120,
  prompt: 20_000,
  timezone: 64,
};

/** Разбор тела PATCH: только известные строки, с длиной и без пустых. */
export function parseHermesRoutinePatch(
  body: unknown,
): { patch: HermesRoutinePatch } | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "тело должно быть объектом" };
  }
  const patch: HermesRoutinePatch = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (!(key in PATCH_LIMITS)) return { error: `неизвестное поле «${key}»` };
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") return { error: `поле «${key}» должно быть строкой` };
    const trimmed = value.trim();
    if (!trimmed) return { error: `поле «${key}» не может быть пустым` };
    if (trimmed.length > PATCH_LIMITS[key as keyof HermesRoutinePatch]) {
      return { error: `поле «${key}» длиннее ${PATCH_LIMITS[key as keyof HermesRoutinePatch]} символов` };
    }
    patch[key as keyof HermesRoutinePatch] = trimmed;
  }
  return { patch };
}

/** Аргументы `hermes cron edit` — в том же порядке, что у CLI. */
export function hermesEditArgs(jobId: string, patch: HermesRoutinePatch): string[] {
  const args = ["cron", "edit", jobId];
  if (patch.name !== undefined) args.push("--name", patch.name);
  if (patch.schedule !== undefined) args.push("--schedule", patch.schedule);
  if (patch.prompt !== undefined) args.push("--prompt", patch.prompt);
  if (patch.timezone !== undefined) args.push("--timezone", patch.timezone);
  return args;
}

/** Правка рутины: расписание, имя, промпт и зона — через его же CLI. */
export async function runHermesRoutineEdit(jobId: string, patch: HermesRoutinePatch): Promise<void> {
  await exec(hermesBin(), hermesEditArgs(jobId, patch), {
    timeout: 20_000,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, HERMES_HOME: hermesHome() },
  });
}


// ─── Вхождения для календаря ────────────────────────────────────────────────
//
// Календарь TaskFlow рисует вхождения рутин; рутины Гермеса показываются там
// же, поэтому сервер считает их сам. Поддержаны две формы расписания, которые
// реально пишет Гермес: интервал («15m», «every 2h») и cron из пяти полей с
// звёздочкой в дне месяца. Незнакомое расписание просто не даёт вхождений —
// выдумывать слоты нельзя.

export interface HermesOccurrence {
  id: string;
  schedule_id: string;
  title: string;
  timezone: string;
  project_id: null;
  run_at: string;
  task_id: null;
  status: "scheduled";
  detail: string | null;
}

/** «15m», «2h», «every 90m» → минуты; иначе null. */
export function hermesIntervalMinutes(schedule: string): number | null {
  const value = schedule.trim().toLowerCase().replace(/^every\s+/, "");
  const match = /^(\d+)\s*(m|h|d)$/.exec(value);
  if (!match) return null;
  const number = Number(match[1]);
  if (!Number.isFinite(number) || number <= 0) return null;
  const unit = match[2];
  return unit === "m" ? number : unit === "h" ? number * 60 : number * 1440;
}

/** «0 8 * * 1-5» → минута, часы, дни недели (0=Вс); иначе null. */
export function hermesCronRule(
  schedule: string,
): { minute: number; hours: number[]; weekdays: number[] | null } | null {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minuteRaw, hourRaw, dom, month, dowRaw] = parts;
  if (dom !== "*" || month !== "*") return null;
  const minute = Number(minuteRaw);
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  const hours = hourRaw === "*" ? Array.from({ length: 24 }, (_, i) => i) : hourRaw.split(",").map(Number);
  if (hours.some((hour) => !Number.isInteger(hour) || hour < 0 || hour > 23)) return null;
  if (dowRaw === "*") return { minute, hours, weekdays: null };
  const weekdays = new Set<number>();
  for (const chunk of dowRaw.split(",")) {
    const [startRaw, endRaw] = chunk.split("-");
    const start = Number(startRaw);
    const end = endRaw === undefined ? start : Number(endRaw);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) return null;
    for (let day = start; day <= end; day += 1) weekdays.add(day % 7);
  }
  if (weekdays.size === 0) return null;
  return { minute, hours, weekdays: [...weekdays] };
}

/** Смещение зоны в минутах на конкретный момент. */
function tzOffsetMinutes(timezone: string, at: Date): number {
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const parts: Record<string, number> = {};
  for (const part of formatted) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute, parts.second);
  return (asUtc - at.getTime()) / 60_000;
}

/** Местные дата и время в зоне → момент времени (UTC). */
function zonedInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): Date {
  const local = Date.UTC(year, month - 1, day, hour, minute);
  let guess = local;
  for (let pass = 0; pass < 2; pass += 1) {
    const offset = tzOffsetMinutes(timezone, new Date(guess));
    guess = local - offset * 60_000;
  }
  return new Date(guess);
}

function localDateParts(timezone: string, at: Date): { year: number; month: number; day: number; weekday: number } {
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  }).formatToParts(at);
  const parts: Record<string, string> = {};
  for (const part of formatted) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    weekday: Math.max(0, weekdays.indexOf(parts.weekday)),
  };
}

/** Вхождения активных рутин Гермеса на отрезке [from, until). */
export function hermesOccurrences(from: Date, until: Date, routines: HermesRoutine[]): HermesOccurrence[] {
  // Потолок на рутину: пятнадцатиминутная рутина за месяц дала бы тысячи
  // вхождений и утянула бы календарь. Показываем первые 100 по времени.
  const PER_ROUTINE_LIMIT = 100;
  const result: HermesOccurrence[] = [];
  const counts = new Map<string, number>();
  const push = (routine: HermesRoutine, instant: Date) => {
    if (instant < from || instant >= until) return;
    const used = counts.get(routine.id) ?? 0;
    if (used >= PER_ROUTINE_LIMIT) return;
    counts.set(routine.id, used + 1);
    result.push({
      id: `hermes:${routine.id}:${instant.toISOString()}`,
      schedule_id: `hermes:${routine.id}`,
      title: routine.name || "Рутина Гермеса",
      timezone: routine.timezone ?? "Europe/Moscow",
      project_id: null,
      run_at: instant.toISOString(),
      task_id: null,
      status: "scheduled",
      detail: "рутина Гермеса",
    });
  };

  for (const routine of routines) {
    if (routine.paused) continue;
    const timezone = routine.timezone ?? "Europe/Moscow";
    const interval = hermesIntervalMinutes(routine.schedule || routine.schedule_display);
    if (interval) {
      const anchorRaw = routine.next_run_at ?? routine.last_run_at;
      const anchor = anchorRaw ? Date.parse(anchorRaw) : NaN;
      const step = interval * 60_000;
      if (!Number.isFinite(anchor) || step <= 0) continue;
      let instant = anchor;
      // Если якорь уже позади — шагаем вперёд до начала отрезка.
      if (instant < from.getTime()) {
        const steps = Math.ceil((from.getTime() - instant) / step);
        instant += steps * step;
      }
      for (; instant < until.getTime(); instant += step) push(routine, new Date(instant));
      continue;
    }

    const rule = hermesCronRule(routine.schedule || routine.schedule_display);
    if (!rule) continue;
    let cursor = new Date(from.getTime());
    for (let guard = 0; guard < 400; guard += 1) {
      const { year, month, day, weekday } = localDateParts(timezone, cursor);
      const dayStart = zonedInstant(year, month, day, 0, 0, timezone);
      if (dayStart >= until) break;
      if (rule.weekdays === null || rule.weekdays.includes(weekday)) {
        for (const hour of rule.hours) {
          push(routine, zonedInstant(year, month, day, hour, rule.minute, timezone));
        }
      }
      cursor = new Date(dayStart.getTime() + 24 * 3600_000);
    }
  }

  return result.sort((a, b) => a.run_at.localeCompare(b.run_at));
}

/** Пауза, возобновление и «запустить сейчас» — теми же средствами, что CLI. */
export async function runHermesRoutineAction(
  jobId: string,
  action: HermesRoutineAction,
): Promise<void> {
  await exec(hermesBin(), ["cron", action, jobId], {
    timeout: 20_000,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, HERMES_HOME: hermesHome() },
  });
}

export function registerHermesRoutineRoutes(app: FastifyInstance) {
  app.get("/api/hermes/routines", { preHandler: authOrApiToken }, async () => {
    const { available, routines } = readHermesJobs();
    return { available, routines };
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/api/hermes/routines/:id/runs",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      const id = String(req.params.id ?? "");
      if (!JOB_ID.test(id)) {
        return reply.code(400).send({ error: "неверный идентификатор рутины" });
      }
      const requested = Number(req.query?.limit ?? 50);
      const limit = Number.isFinite(requested) ? Math.min(200, Math.max(1, Math.trunc(requested))) : 50;
      return { runs: listHermesRuns(id, limit) };
    },
  );

  app.get<{ Querystring: { from?: string; until?: string } }>(
    "/api/hermes/occurrences",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      const from = new Date(String(req.query?.from ?? ""));
      const until = new Date(String(req.query?.until ?? ""));
      if (Number.isNaN(from.getTime()) || Number.isNaN(until.getTime()) || until <= from) {
        return reply.code(400).send({ error: "нужны from и until в ISO-формате, until позже from" });
      }
      if (until.getTime() - from.getTime() > 120 * 24 * 3600_000) {
        return reply.code(400).send({ error: "диапазон больше 120 дней" });
      }
      const { routines } = readHermesJobs();
      return { occurrences: hermesOccurrences(from, until, routines) };
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/hermes/routines/:id",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      const id = String(req.params.id ?? "");
      if (!JOB_ID.test(id)) {
        return reply.code(400).send({ error: "неверный идентификатор рутины" });
      }
      const job = readHermesJob(id);
      if (!job) return reply.code(404).send({ error: "рутина не найдена" });
      return {
        routine: presentHermesRoutine(job),
        prompt: typeof job.prompt === "string" ? job.prompt : "",
      };
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/api/hermes/routines/:id",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!isOwner(req.userId)) {
        return reply.code(403).send({ error: "менять рутины Гермеса может владелец" });
      }
      const id = String(req.params.id ?? "");
      if (!JOB_ID.test(id)) {
        return reply.code(400).send({ error: "неверный идентификатор рутины" });
      }
      const parsed = parseHermesRoutinePatch(req.body);
      if ("error" in parsed) return reply.code(400).send({ error: parsed.error });
      if (Object.keys(parsed.patch).length === 0) {
        return reply.code(400).send({ error: "нечего менять" });
      }
      if (!readHermesJobs().routines.some((routine) => routine.id === id)) {
        return reply.code(404).send({ error: "рутина не найдена" });
      }
      try {
        await runHermesRoutineEdit(id, parsed.patch);
      } catch (error) {
        return reply.code(502).send({
          error: `Гермес не принял правку: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      const fresh = readHermesJobs().routines.find((routine) => routine.id === id) ?? null;
      return { ok: true, routine: fresh };
    },
  );

  app.post<{ Params: { id: string; action: string } }>(
    "/api/hermes/routines/:id/:action",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      // Рутины Гермеса исполняет агент владельца: менять их может только он.
      if (!isOwner(req.userId)) {
        return reply.code(403).send({ error: "управлять рутинами Гермеса может владелец" });
      }
      const id = String(req.params.id ?? "");
      const action = String(req.params.action ?? "");
      if (!JOB_ID.test(id)) {
        return reply.code(400).send({ error: "неверный идентификатор рутины" });
      }
      if (!HERMES_ROUTINE_ACTIONS.includes(action as HermesRoutineAction)) {
        return reply
          .code(400)
          .send({ error: `действие должно быть одним из: ${HERMES_ROUTINE_ACTIONS.join(", ")}` });
      }
      if (!readHermesJobs().routines.some((routine) => routine.id === id)) {
        return reply.code(404).send({ error: "рутина не найдена" });
      }
      try {
        await runHermesRoutineAction(id, action as HermesRoutineAction);
      } catch (error) {
        return reply.code(502).send({
          error: `Гермес не принял действие: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      const fresh = readHermesJobs().routines.find((routine) => routine.id === id) ?? null;
      return { ok: true, routine: fresh };
    },
  );
}
