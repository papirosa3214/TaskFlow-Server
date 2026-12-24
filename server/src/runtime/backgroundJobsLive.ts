/**
 * Живой реестр фоновых задач: обычный локальный bash или шлюз хоста, итог в переписку.
 *
 * Здесь только проводка. Вся логика состояний — в backgroundJobs.ts (его
 * проверяют тесты без базы), текст итога — в backgroundJobReport.ts.
 *
 * Две тонкости, за которые этот файл и существует:
 *  - сигнал хода НЕ передаём: у задачи свой AbortController, отмена хода ролью
 *    не должна убивать сборку;
 *  - шлюзу даём времени больше, чем хосту, чтобы первым отказывал хост (у него
 *    есть код выхода), а не транспорт.
 */

import { runOperation } from "../host/gateway.js";
import { LOCAL_MACHINE_ID } from "../host/machines.js";
import { runLocalBackgroundBash } from "./ordinaryBackgroundBash.js";
import { createBackgroundJobs, type BackgroundJob } from "./backgroundJobs.js";
import { reportBackgroundJobEnd } from "./backgroundJobReport.js";
import { loadBackgroundJobs, persistBackgroundJob, pruneBackgroundJobs } from "./backgroundJobStore.js";

const GATEWAY_SLACK_MS = 60_000;
const FINAL_STATES = ["done", "failed", "timeout", "stopped", "lost"];

let activityModule: Promise<{ touchTaskActivity: (taskId: string) => void }> | null = null;

/**
 * Пока задача идёт, ход не считается молчащим (сторож тишины в inProcessRun).
 * Динамический импорт обязателен: inProcessRun тянет каталог ролей, а каталог —
 * этот модуль; статический импорт замкнул бы цикл на загрузке.
 */
function markActivity(job: BackgroundJob): void {
  const taskId = job.taskId;
  if (!taskId) return; // чатовый фон живёт независимо от завершённого модельного хода
  activityModule ??= import("./inProcessRun.js");
  void activityModule.then((module) => module.touchTaskActivity(taskId)).catch(() => {});
}

const lastStatusEmit = new Map<string, number>();
const pendingStatus = new Map<string, NodeJS.Timeout>();
function notifyComposer(job: BackgroundJob): void {
  const chatId = job.chatId;
  if (!chatId) return;
  const now = Date.now();
  const last = lastStatusEmit.get(chatId) ?? 0;
  const send = () => {
    lastStatusEmit.set(chatId, Date.now());
    void import("./chatQueued.js").then((m) => m.emitComposerStatus(chatId)).catch(() => {});
  };
  if (now - last >= 1000) { send(); return; }
  if (pendingStatus.has(chatId)) return;
  const timer = setTimeout(() => { pendingStatus.delete(chatId); send(); }, 1000 - (now - last));
  timer.unref?.();
  pendingStatus.set(chatId, timer);
}

pruneBackgroundJobs();
const restored = loadBackgroundJobs();
const restartNow = Date.now();
const restoredSeeds = restored.map((item) => {
  if (item.job.state === "queued" || item.job.state === "running") {
    const finishedAt = restartNow;
    const durationMs = item.job.startedAt ? finishedAt - item.job.startedAt : 0;
    const lost = { ...item.job, state: "lost" as const, exitCode: null, finishedAt, durationMs };
    persistBackgroundJob(lost, item.buffer);
    return { ...item, job: lost, reportedAt: null };
  }
  return item;
});

const jobs = createBackgroundJobs({
  initial: restoredSeeds.map((item) => ({ ...item.job, buffer: item.buffer, lastOutputAt: item.lastOutputAt })),
  persist: persistBackgroundJob,
  run: (input) => input.machineId === LOCAL_MACHINE_ID ? runLocalBackgroundBash(input) :
    runOperation(
      input.machineId,
      "bash",
      { command: input.command, cwd: input.cwd, timeoutMs: input.timeoutMs },
      { signal: input.signal, onChunk: input.onChunk, timeoutMs: input.timeoutMs + GATEWAY_SLACK_MS },
    ).then((result) => ({
      ok: result.ok,
      exitCode: result.ok ? (result.exitCode ?? 0) : null,
      error: result.ok ? undefined : result.error,
    })),
  onActivity: (job) => { markActivity(job); notifyComposer(job); },
  onStateChange: (job) => {
    if (job.chatId) void import("./chatQueued.js").then(m => m.emitComposerStatus(job.chatId!)).catch(() => {});
    if (FINAL_STATES.includes(job.state)) {
      reportBackgroundJobEnd(job);
      // Завершённая/упавшая задача быстро уходит из пилюли: шлём статус ещё раз,
      // когда истечёт окно DONE_VISIBLE_SEC (5 с), иначе телефон не узнает.
      if (job.chatId) {
        const timer = setTimeout(() => {
          void import("./chatQueued.js").then(m => m.emitComposerStatus(job.chatId!)).catch(() => {});
        }, 5600);
        timer.unref?.();
      }
    }
  },
});

/** Доставить неотправленные итоги прошлого процесса. Вызывается ПОСЛЕ
 *  runMigrations(): до миграций таблица/CHECK могут не соответствовать коду. */
export function deliverRestoredBackgroundReports(): void {
  for (const item of restoredSeeds) {
    const final = ["done", "failed", "timeout", "stopped", "lost"].includes(item.job.state);
    if (final && !item.reportedAt) {
      try { reportBackgroundJobEnd(jobs.status(item.job.id)); } catch { /* доставит следующий старт */ }
    }
  }
}

// Уборка завершённых задач: раз в десять минут, таймер процесс не держит.
const sweeper = setInterval(() => jobs.sweep(), 10 * 60_000);
sweeper.unref?.();

export function backgroundJobs() {
  return jobs;
}
