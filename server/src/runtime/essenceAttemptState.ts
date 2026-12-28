import db from "../db.js";

export type EssenceErrorCode = "rate_limit" | "unavailable" | "timeout" | "model_error" | "empty_answer" | "journal_write" | "interrupted";
export interface EssenceAttempt {
  model: string;
  attempted_at: string;
  outcome: "running" | "success" | "error";
  error_code: EssenceErrorCode | null;
}

const active = new Map<string, EssenceAttempt>();
const key = (chatId: string, role: string) => JSON.stringify([chatId, role]);

export function essenceAttemptError(error: unknown): EssenceErrorCode {
  const name = error instanceof Error ? error.name : "";
  const msg = error instanceof Error ? error.message : "";
  // Только конечный код: ответ провайдера может содержать контекст/секреты.
  if (name === "TimeoutError" || name === "AbortError" || /timeout|timed out/i.test(msg)) return "timeout";
  if (/\b429\b|rate.limit/i.test(msg)) return "rate_limit";
  if (name === "ModelNotAvailableError" || /model_not_available|недоступна|\b410\b|\b404\b/i.test(msg)) return "unavailable";
  return "model_error";
}

function persist(chatId: string, role: string, attempt: EssenceAttempt): void {
  try {
    db.prepare(`INSERT INTO chat_essence_attempts(chat_id,role_id,model,attempted_at,outcome,error_code)
      VALUES (?,?,?,?,?,?) ON CONFLICT(chat_id,role_id) DO UPDATE SET
      model=excluded.model,attempted_at=excluded.attempted_at,outcome=excluded.outcome,error_code=excluded.error_code`)
      .run(chatId, role, attempt.model, attempt.attempted_at, attempt.outcome, attempt.error_code);
  } catch { console.warn("[essence] не удалось сохранить состояние попытки"); }
}

export function startEssenceAttempt(chatId: string, role: string, model: string): void {
  const attempt: EssenceAttempt = { model, attempted_at: new Date().toISOString(), outcome: "running", error_code: null };
  active.set(key(chatId, role), attempt);
  persist(chatId, role, attempt);
}

export function finishEssenceAttempt(chatId: string, role: string, error: EssenceErrorCode | null): void {
  const id = key(chatId, role);
  const attempt = active.get(id);
  if (!attempt) return; // сбой до настоящего вызова модели — не выдумываем попытку
  persist(chatId, role, { ...attempt, outcome: error ? "error" : "success", error_code: error });
  active.delete(id);
}

export function essenceAttempt(chatId: string, role: string): EssenceAttempt | null {
  const live = active.get(key(chatId, role));
  if (live) return live;
  const row = db.prepare("SELECT model,attempted_at,outcome,error_code FROM chat_essence_attempts WHERE chat_id=? AND role_id=?")
    .get(chatId, role) as EssenceAttempt | undefined;
  if (!row) return null;
  // Перезапуск оборвал вызов: ни активной работы, ни успешной записи нет.
  return row.outcome === "running" ? { ...row, outcome: "error", error_code: "interrupted" } : row;
}
