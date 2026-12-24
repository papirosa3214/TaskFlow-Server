// Журнал решений о сжатии контекста (MAK-154, этап 0 плана, 30.11.2026).
//
// Зачем: сжатие не оставляло следа. Нельзя было ответить на простые вопросы —
// почему оно случилось, сколько токенов сэкономило, чем закончилось, сколько
// заняло. Без этого любой следующий шаг плана (пороги, выжимка, политики
// ролей) настраивается на глазок.
//
// Правило приватности: сюда идут только числа, коды и идентификаторы. Текст
// сообщений, выжимка и аргументы инструментов в журнал не пишутся никогда —
// иначе журнал станет второй копией переписки со своими сроками хранения.
//
// Оценка и факт различаются: `tokens_estimated=1` значит, что числа посчитаны
// консервативной оценкой сервера, а не пришли от провайдера.
import crypto from "node:crypto";
import db from "../db.js";

export type CompactionMode = "pi" | "model" | "local" | "skipped";
export type CompactionOutcome = "ok" | "failed" | "skipped";

export type CompactionRecord = {
  sessionId?: string | null;
  chatId?: string | null;
  taskId?: string | null;
  role?: string | null;
  model?: string | null;
  provider?: string | null;
  mode: CompactionMode;
  reason: string;
  outcome: CompactionOutcome;
  errorCode?: string | null;
  tokensBefore?: number | null;
  tokensAfter?: number | null;
  inputChars?: number | null;
  summaryChars?: number | null;
  durationMs?: number | null;
  contextRevision?: number | null;
  policyVersion?: string | null;
  /** 1 — числа посчитаны оценкой сервера, 0 — данные провайдера. */
  tokensEstimated?: boolean;
  /** Что именно чистили перед выжимкой (счётчики гигиены). */
  trimmedToolResults?: number | null;
  trimmedThinking?: number | null;
  trimmedToolArgs?: number | null;
  /** Почему решение отменено: validation_failed / rollback / conflict / timeout. */
  verdict?: string | null;
  /** Человеческая причина провала — одна строка, без текста сообщений. */
  errorDetail?: string | null;
  /** Модель, которая реально писала выжимку (может отличаться от модели роли). */
  summaryModel?: string | null;
  /** Сколько сообщений было в контексте до сжатия. */
  messagesBefore?: number | null;
};

/** Версия политики: по ней видно, с какими правилами принималось решение. */
export const COMPACTION_POLICY_VERSION = "context-minimum-2026-11-30";

const numberOrNull = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;

/**
 * Записать решение о сжатии. Сбой журнала не ломает ход роли: журнал —
 * прибор, а не условие работы.
 */
export function recordCompactionDecision(record: CompactionRecord): string | null {
  try {
    const id = crypto.randomUUID();
    db.prepare(
      `INSERT INTO compaction_log(
        id, session_id, chat_id, task_id, role, model, provider, mode, reason, outcome,
        error_code, tokens_before, tokens_after, input_chars, summary_chars, duration_ms,
        context_revision, policy_version, tokens_estimated,
        trimmed_tool_results, trimmed_thinking, trimmed_tool_args,
        verdict, error_detail, summary_model, messages_before)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      record.sessionId ?? null,
      record.chatId ?? null,
      record.taskId ?? null,
      record.role ?? null,
      record.model ?? null,
      record.provider ?? null,
      record.mode,
      String(record.reason ?? "unknown").slice(0, 120),
      record.outcome,
      record.errorCode ? String(record.errorCode).slice(0, 120) : null,
      numberOrNull(record.tokensBefore),
      numberOrNull(record.tokensAfter),
      numberOrNull(record.inputChars),
      numberOrNull(record.summaryChars),
      numberOrNull(record.durationMs),
      numberOrNull(record.contextRevision),
      record.policyVersion ?? COMPACTION_POLICY_VERSION,
      record.tokensEstimated === false ? 0 : 1,
      numberOrNull(record.trimmedToolResults),
      numberOrNull(record.trimmedThinking),
      numberOrNull(record.trimmedToolArgs),
      record.verdict ? String(record.verdict).slice(0, 60) : null,
      record.errorDetail ? String(record.errorDetail).slice(0, 300) : null,
      record.summaryModel ? String(record.summaryModel).slice(0, 120) : null,
      numberOrNull(record.messagesBefore),
    );
    return id;
  } catch (error) {
    console.warn("[compaction-log] запись не удалась:", error instanceof Error ? error.message : error);
    return null;
  }
}

export type CompactionSummary = {
  rows: number;
  ok: number;
  failed: number;
  skipped: number;
  tokensBefore: number;
  tokensAfter: number;
  /** Экономия в токенах; отрицательная — сжатие сделало хуже. */
  savedTokens: number;
  medianDurationMs: number | null;
};

/** Сводка за период: по ней видно, работает ли политика вообще. */
export function compactionSummary(sinceHours = 24): CompactionSummary {
  const rows = db
    .prepare(
      `SELECT outcome, tokens_before, tokens_after, duration_ms FROM compaction_log
        WHERE created_at >= datetime('now', ?)`,
    )
    .all(`-${Math.max(1, Math.floor(sinceHours))} hours`) as Array<{
    outcome: string;
    tokens_before: number | null;
    tokens_after: number | null;
    duration_ms: number | null;
  }>;
  let tokensBefore = 0;
  let tokensAfter = 0;
  const durations: number[] = [];
  const counts = { ok: 0, failed: 0, skipped: 0 };
  for (const row of rows) {
    if (row.outcome === "ok") counts.ok += 1;
    else if (row.outcome === "failed") counts.failed += 1;
    else counts.skipped += 1;
    if (typeof row.tokens_before === "number") tokensBefore += row.tokens_before;
    if (typeof row.tokens_after === "number") tokensAfter += row.tokens_after;
    if (typeof row.duration_ms === "number") durations.push(row.duration_ms);
  }
  durations.sort((a, b) => a - b);
  return {
    rows: rows.length,
    ok: counts.ok,
    failed: counts.failed,
    skipped: counts.skipped,
    tokensBefore,
    tokensAfter,
    savedTokens: tokensBefore - tokensAfter,
    medianDurationMs: durations.length ? durations[Math.floor(durations.length / 2)] : null,
  };
}

/**
 * Проба приборa пробным ходом (правило владельца 10.10.2026): записать
 * настоящую строку журнала, прочитать её и убрать за собой. «Таблица
 * существует» ничего не доказывает — доказать может только запись.
 */
export function probeCompactionJournal(): { ok: boolean; reason: string } {
  const probeReason = `probe:${Date.now()}`;
  try {
    const id = recordCompactionDecision({ mode: "skipped", reason: probeReason, outcome: "skipped" });
    if (!id) return { ok: false, reason: "запись в журнал не подтвердилась" };
    const row = db.prepare("SELECT reason FROM compaction_log WHERE id = ?").get(id) as { reason?: string } | undefined;
    db.prepare("DELETE FROM compaction_log WHERE id = ?").run(id);
    if (row?.reason !== probeReason) return { ok: false, reason: "прочитано не то, что записано" };
    return { ok: true, reason: "запись и чтение работают" };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
