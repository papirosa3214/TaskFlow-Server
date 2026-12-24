// Журнал решений о сжатии (MAK-154, этап 0 плана, 30.11.2026).
//
// Проверяем ровно одно обещание владельца: по журналу видно каждое решение о
// сжатии и его исход, при этом содержимое сообщений в журнал не попадает.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import {
  COMPACTION_POLICY_VERSION,
  compactionSummary,
  probeCompactionJournal,
  recordCompactionDecision,
} from "../src/runtime/compactionTelemetry.js";

const rows = () => db.prepare("SELECT * FROM compaction_log ORDER BY created_at").all() as any[];

beforeAll(() => {
  migrate();
  runMigrations();
});

beforeEach(() => {
  db.prepare("DELETE FROM compaction_log").run();
});

describe("журнал сжатия", () => {
  it("записывает решение целиком, без содержимого сообщений", () => {
    const id = recordCompactionDecision({
      sessionId: "sess:chat-1",
      chatId: "chat-1",
      role: "developer",
      model: "claude-sonnet",
      provider: "anthropic",
      mode: "model",
      reason: "high_threshold",
      outcome: "ok",
      tokensBefore: 150_000,
      tokensAfter: 62_000,
      inputChars: 600_000,
      summaryChars: 3_800,
      durationMs: 7_400,
      contextRevision: 42,
    });
    expect(id).toBeTruthy();
    const [row] = rows();
    expect(row.reason).toBe("high_threshold");
    expect(row.mode).toBe("model");
    expect(row.outcome).toBe("ok");
    expect(row.tokens_before).toBe(150_000);
    expect(row.tokens_after).toBe(62_000);
    expect(row.summary_chars).toBe(3_800);
    expect(row.context_revision).toBe(42);
    expect(row.policy_version).toBe(COMPACTION_POLICY_VERSION);
    expect(row.tokens_estimated).toBe(1);
    // Приватность держится схемой, а не обещанием: сверяем точный список
    // колонок. Появится колонка с текстом — тест упадёт.
    expect(Object.keys(row).sort()).toEqual(
      [
        "id", "created_at", "session_id", "chat_id", "task_id", "role", "model", "provider",
        "mode", "reason", "outcome", "error_code", "tokens_before", "tokens_after",
        "input_chars", "summary_chars", "duration_ms", "context_revision",
        "policy_version", "tokens_estimated",
        // Владелец 08.12.2026: видно, что именно резалось и почему решение
        // отменено. Текста сообщений по-прежнему нет — только счётчики и коды.
        "trimmed_tool_results", "trimmed_thinking", "trimmed_tool_args",
        "verdict", "error_detail", "summary_model", "messages_before",
      ].sort(),
    );
  });

  it("различает факт провайдера и оценку сервера", () => {
    recordCompactionDecision({ mode: "pi", reason: "emergency_budget", outcome: "ok", tokensEstimated: false });
    expect(rows()[0].tokens_estimated).toBe(0);
  });

  it("сбой сжатия записывается с кодом ошибки", () => {
    recordCompactionDecision({ mode: "skipped", reason: "compact_failed", outcome: "failed", errorCode: "ETIMEDOUT" });
    const [row] = rows();
    expect(row.outcome).toBe("failed");
    expect(row.error_code).toBe("ETIMEDOUT");
  });

  it("сводка считает экономию и медиану длительности", () => {
    recordCompactionDecision({ mode: "model", reason: "high_threshold", outcome: "ok", tokensBefore: 100, tokensAfter: 40, durationMs: 1_000 });
    recordCompactionDecision({ mode: "local", reason: "fallback", outcome: "ok", tokensBefore: 100, tokensAfter: 60, durationMs: 3_000 });
    recordCompactionDecision({ mode: "skipped", reason: "below_low", outcome: "skipped" });
    const summary = compactionSummary(24);
    expect(summary.rows).toBe(3);
    expect(summary.ok).toBe(2);
    expect(summary.skipped).toBe(1);
    expect(summary.savedTokens).toBe(100);
    expect(summary.medianDurationMs).toBe(3_000);
  });

  it("проба приборa проверяет запись и чтение и не оставляет мусора", () => {
    expect(probeCompactionJournal()).toEqual({ ok: true, reason: "запись и чтение работают" });
    expect(rows().length).toBe(0);
  });

  it("сводка за период не берёт старое", () => {
    recordCompactionDecision({ mode: "model", reason: "high_threshold", outcome: "ok", tokensBefore: 100, tokensAfter: 40 });
    db.prepare("UPDATE compaction_log SET created_at = datetime('now','-48 hours')").run();
    expect(compactionSummary(24).rows).toBe(0);
    expect(compactionSummary(72).rows).toBe(1);
  });
});
