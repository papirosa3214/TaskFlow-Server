import db from "../db.js";
import { alertFingerprint, redact, type Finding, type Review } from "../lib/visorReview.js";

export type VisorDecision = "skip" | "stop";
export type StoredVisorAlert = {
  id: string;
  fingerprint: string;
  run_id: string;
  chat_id: string;
  role_id: string;
  task_id: string | null;
  subtask_id: string | null;
  question_id: string | null;
  status: "open" | "delivered" | "skipped" | "stopped" | "delivery_failed" | "review_failed";
  review_json: string;
  decision: VisorDecision | null;
  created_at: string;
  updated_at: string;
};

export const VISOR_ALERT_SCHEMA = `
CREATE TABLE IF NOT EXISTS visor_alerts (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  task_id TEXT,
  subtask_id TEXT,
  question_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('open','delivered','skipped','stopped','delivery_failed','review_failed')),
  review_json TEXT NOT NULL,
  decision TEXT CHECK(decision IN ('skip','stop')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_visor_alerts_run ON visor_alerts(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_visor_alerts_status ON visor_alerts(status, created_at);
CREATE INDEX IF NOT EXISTS idx_visor_alerts_question ON visor_alerts(question_id);
CREATE TABLE IF NOT EXISTS visor_journal (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  task_id TEXT,
  subtask_id TEXT,
  reason TEXT NOT NULL,
  at_run_end INTEGER NOT NULL DEFAULT 0,
  sequence INTEGER NOT NULL DEFAULT 0,
  alert_id TEXT,
  question_id TEXT,
  decision TEXT CHECK(decision IN ('skip','stop')),
  review_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_visor_journal_created ON visor_journal(created_at);
CREATE INDEX IF NOT EXISTS idx_visor_journal_run ON visor_journal(run_id, created_at);
`;

/** Гарантирует существование таблицы до первой записи (идемпотентно). */
export function ensureVisorSchema(): void {
  db.exec(VISOR_ALERT_SCHEMA);
}

function row(value: unknown): StoredVisorAlert {
  if (!value || typeof value !== "object") throw Error("VISOR: invalid stored alert");
  const x = value as Record<string, unknown>;
  for (const key of ["id", "fingerprint", "run_id", "chat_id", "role_id", "review_json", "status", "created_at", "updated_at"]) {
    if (typeof x[key] !== "string" || !(x[key] as string).trim()) throw Error(`VISOR: invalid stored ${key}`);
  }
  if (x.decision !== null && x.decision !== "skip" && x.decision !== "stop") throw Error("VISOR: invalid stored decision");
  return x as unknown as StoredVisorAlert;
}

/** Одна строка append-only журнала: снимок проверки и её судьба. */
export type VisorJournalRow = {
  id: string;
  run_id: string;
  chat_id: string;
  role_id: string;
  task_id: string | null;
  subtask_id: string | null;
  reason: string;
  at_run_end: number;
  sequence: number;
  alert_id: string | null;
  question_id: string | null;
  decision: VisorDecision | null;
  review_json: string;
  created_at: string;
};

/** Отчёт ревизора неизменяем; меняются только доставка и решение владельца. */
export function storeReview(input: {
  runId: string; chatId: string; roleId: string; taskId: string | null; subtaskId: string | null; review: Review;
  reason?: string; at_run_end?: boolean; sequence?: number;
}): StoredVisorAlert {
  ensureVisorSchema();
  const text = redact(JSON.stringify(input.review));
  // Append-only: каждый проход проверки остаётся в журнале, даже если алерт
  // с тем же fingerprint уже есть. Это материал для месячного разбора.
  const journalId = crypto.randomUUID();
  db.prepare(`INSERT INTO visor_journal
    (id,run_id,chat_id,role_id,task_id,subtask_id,reason,at_run_end,sequence,review_json)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      journalId, input.runId, input.chatId, input.roleId, input.taskId, input.subtaskId,
      input.reason ?? "review", input.at_run_end ? 1 : 0, input.sequence ?? 0, text,
    );
  const finding = input.review.findings[0];
  const fingerprint = alertFingerprint(input.runId, finding ?? {severity:"warning",problem:"",requirement:"",requirement_id:"",evidence_ids:[],uncertainty:""});
  const id = crypto.randomUUID();
  db.prepare(`INSERT OR IGNORE INTO visor_alerts
    (id,fingerprint,run_id,chat_id,role_id,task_id,subtask_id,status,review_json)
    VALUES (?,?,?,?,?,?,?,'open',?)`).run(
      id, fingerprint, input.runId, input.chatId, input.roleId, input.taskId, input.subtaskId, text,
    );
  const alert = getAlert(fingerprint)!;
  db.prepare("UPDATE visor_journal SET alert_id=? WHERE id=?").run(alert.id, journalId);
  return alert;
}

export function getAlert(idOrFingerprint: string): StoredVisorAlert | undefined {
  const found = db.prepare("SELECT * FROM visor_alerts WHERE id=? OR fingerprint=? ORDER BY created_at DESC LIMIT 1").get(idOrFingerprint, idOrFingerprint);
  return found ? row(found) : undefined;
}

/** Найти alert по id вопроса, доставленного владельцу. */
export function alertByQuestion(questionId: string): StoredVisorAlert | undefined {
  ensureVisorSchema();
  const found = db.prepare("SELECT * FROM visor_alerts WHERE question_id=? ORDER BY created_at DESC LIMIT 1").get(questionId);
  return found ? row(found) : undefined;
}

export function setAlertQuestion(id: string, questionId: string): void {
  const updated = db.prepare("UPDATE visor_alerts SET question_id=?,status='delivered',updated_at=datetime('now') WHERE id=? AND status='open'").run(questionId, id);
  if (updated.changes !== 1) throw Error("VISOR: alert is not open for delivery");
  // Журнал хранит полный след: когда вопрос дошёл и что выбрал владелец.
  db.prepare("UPDATE visor_journal SET question_id=? WHERE alert_id=?").run(questionId, id);
}

export function setAlertStatus(id: string, status: StoredVisorAlert["status"]): void {
  const allowed = new Set(["open", "delivered", "skipped", "stopped", "delivery_failed", "review_failed"]);
  if (!allowed.has(status)) throw Error("VISOR: invalid alert status");
  const updated = db.prepare("UPDATE visor_alerts SET status=?,updated_at=datetime('now') WHERE id=?").run(status, id);
  if (updated.changes !== 1) throw Error("VISOR: alert not found");
}

/** Concurrent and repeated answers are idempotent; the first valid decision wins. */
export function decideAlert(id: string, decision: VisorDecision): StoredVisorAlert {
  if (decision !== "skip" && decision !== "stop") throw Error("VISOR: invalid decision");
  db.prepare("UPDATE visor_alerts SET decision=?,status=?,updated_at=datetime('now') WHERE id=? AND decision IS NULL").run(decision, decision === "skip" ? "skipped" : "stopped", id);
  const result = getAlert(id);
  if (!result) throw Error("VISOR: alert not found");
  if (result.decision !== decision) throw Error("VISOR: alert already decided");
  db.prepare("UPDATE visor_journal SET decision=? WHERE alert_id=? AND decision IS NULL").run(decision, id);
  return result;
}

export function openAlerts(): StoredVisorAlert[] {
  return (db.prepare("SELECT * FROM visor_alerts WHERE status='open' ORDER BY created_at ASC").all() as unknown[]).map(row);
}

/** Весь след проверок за период — для месячного разбора. Даты в формате
 *  SQLite `YYYY-MM-DD` или полные таймстемпы; границы включительные. */
export function listVisorJournal(from?: string, to?: string): VisorJournalRow[] {
  ensureVisorSchema();
  const where: string[] = [];
  const args: string[] = [];
  if (from) { where.push("created_at >= ?"); args.push(from); }
  if (to) { where.push("created_at <= ?"); args.push(to); }
  const sql = `SELECT * FROM visor_journal${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC`;
  return db.prepare(sql).all(...args) as unknown as VisorJournalRow[];
}

/** Схема создаётся при загрузке модуля — чтение/запись таблиц безопасны
 *  даже на свежей тестовой БД (миграции 231/232 дублируют её на сервере). */
ensureVisorSchema();