import db from "../db.js";

export type ReviewAttempt = {
  attempt: number;
  elapsedMs: number;
  status: "PASS" | "REWORK" | "BLOCKED" | "provider_error" | "incomplete" | "invalid_response" | "cancelled" | "configuration_error";
  code?: string;
  diagnostic?: string;
};
type ErrorFields = { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown; cause?: unknown };

export function safeReviewDiagnostic(raw: unknown, multiline = false): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  // Do not copy response payloads, headers, stack traces or request data.
  const bounded = raw.trim().slice(0, 12000);
  return (multiline ? bounded : bounded.split(/\r?\n/, 1)[0])
    .replace(/https?:\/\/[^\s"'<>,]+/gi, "[URL]")
    .replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [скрыто]")
    .replace(/\b(?:sk|key)-[\w-]{8,}|\bgh[pousr]_[\w]{16,}|\bgithub_pat_[\w]{16,}/gi, "[скрыто]")
    .replace(/((?:api[_ -]?key|token|password|secret|authorization|cookie)\s*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, "$1[скрыто]")
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, " ")
    .slice(0, 600);
}

export function reviewProviderFailure(error: unknown): Pick<ReviewAttempt, "code" | "diagnostic"> {
  const err = error && typeof error === "object" ? error as ErrorFields : undefined;
  const cause = err?.cause && typeof err.cause === "object" ? err.cause as ErrorFields : undefined;
  const code = [err?.status, err?.statusCode, err?.code, cause?.status, cause?.statusCode, cause?.code]
    .map(String).find(v => /^(?:[45]\d{2}|[A-Z][A-Z0-9_]{2,56})$/.test(v));
  const raw = err?.message ?? error;
  let excerpt = raw;
  if (typeof raw === "string") {
    const first = raw.split(/\r?\n/, 1)[0].slice(0, 12000);
    const start = first.indexOf("{");
    if (start >= 0) {
      // Some Pi adapters prefix the whole HTTP JSON body with a status. Keep
      // only the provider's error message, not unrelated JSON fields.
      excerpt = first.slice(0, start).trim();
      try {
        const body = JSON.parse(first.slice(start));
        const message = body?.error?.message ?? body?.message;
        if (typeof message === "string") excerpt += (excerpt ? " " : "") + message;
      } catch { /* malformed or partial body is not safe to persist */ }
    }
  }
  const diagnostic = safeReviewDiagnostic(excerpt);
  const detectedStatus = typeof raw === "string"
    ? raw.match(/(?:^|\b(?:HTTP|status|error|code)\s*[:=]?\s+)([45]\d\d)\b/i)?.[1] : undefined;
  return {code: code ?? detectedStatus, diagnostic};
}

export function writeChatReviewAttempt(
  key: {chatId:string; roleId:string; sourceId:string|null; itemId:string; revision:number; reviewId:string; provider:string|null; model:string|null},
  value: ReviewAttempt,
) {
  db.prepare(`INSERT INTO chat_review_attempts(
    chat_id, role_id, source_message_id, item_id, revision, review_id, provider, model,
    attempt, duration_ms, status, error_code, diagnostic
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    key.chatId,key.roleId,key.sourceId,key.itemId,key.revision,key.reviewId,key.provider,key.model,
    value.attempt,value.elapsedMs,value.status,value.code??null,value.diagnostic??null,
  );
}

export function listChatReviewAttempts(chatId:string) {
  return db.prepare(`SELECT review_id, role_id, source_message_id, item_id, revision, provider, model,
    attempt, duration_ms, status, error_code, diagnostic, created_at
    FROM chat_review_attempts WHERE chat_id=? ORDER BY id DESC LIMIT 100`).all(chatId);
}
