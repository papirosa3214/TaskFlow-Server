// Транзакционная компакция (MAK-162, этап 5 плана, 30.11.2026).
//
// Зачем: сжатие меняет то, что модель видит, и делает это поверх живого
// треда. Без явного барьера возможны три беды:
//   1. сжатие упало на середине — и представление осталось разрушенным, а
//      исходная история уже не «возвращается» сама;
//   2. за время модельного запроса пришло новое сообщение владельца — и
//      выжимка, посчитанная по старой ревизии, тихо его перекрывает;
//   3. параллельный ход той же сессии сжал то же место вторым проходом.
//
// Как устроено. Представление контекста у Pi задаётся ПОСЛЕДНЕЙ записью
// `compaction` в ветке сессии: всё до `firstKeptEntryId` заменяется сводкой,
// всё после — идёт как есть. Отсюда:
//   • prepare — запоминаем ревизию (число записей + id последней) и предыдущее
//     представление (сводку и firstKeptEntryId прошлой компакции);
//   • validate — кандидат проверяется ДО применения, когда это в наших руках
//     (своя выжимка), и после — когда сжимает сам Pi: у него запись
//     добавляется внутри session.compact();
//   • commit — ревизия должна совпасть: если за запрос пришли новые сообщения,
//     результат помечается конфликтом, а не «успехом»;
//   • rollback — возвращаем предыдущее представление новой записью
//     `compaction` с прежними сводкой и firstKeptEntryId. Файл сессии
//     append-only: «удалить» запись нельзя, но вернуть рабочее представление
//     можно — и после перезапуска оно останется тем же.
//
// Чего откат НЕ делает: он не отменяет внешние действия инструментов. Уже
// выполненная команда, отправленное письмо или коммит остаются выполненными —
// откатывается только представление контекста.
//
// Записи о транзакциях лежат в compaction_transactions (миграция 239), поэтому
// после перезапуска видно, что было применено, что откатано и почему.
import crypto from "node:crypto";
import db from "../db.js";
import { measureMessages, readContextMessages } from "./compactionFallback.js";

export type CompactionEngine = "pi" | "model" | "local";

export type ContextRevision = { entries: number; lastEntryId: string | null };

export type PreviousRepresentation = { summary: string; firstKeptEntryId: string; tokensBefore: number } | null;

export type CompactionTransaction = {
  id: string;
  sessionKey: string;
  revision: ContextRevision;
  previous: PreviousRepresentation;
  startedAt: number;
};

export type ValidationIssue = string;

/** Предел сводки: план говорит до 4000 символов для L3. */
export const SUMMARY_MAX_CHARS = 4_000;

/** Минимум, ниже которого сводка бесполезна как память о ходе. */
export const SUMMARY_MIN_CHARS = 80;

/** Текущая ревизия контекста: сколько записей и чем ветка кончается. */
export function contextRevision(session: any): ContextRevision {
  const branch: any[] = session?.sessionManager?.getBranch?.() ?? [];
  return { entries: branch.length, lastEntryId: branch.at(-1)?.id ?? null };
}

/** Представление, заданное последней компакцией, — к нему и откатываемся. */
export function previousRepresentation(session: any): PreviousRepresentation {
  const branch: any[] = session?.sessionManager?.getBranch?.() ?? [];
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (entry?.type !== "compaction") continue;
    return {
      summary: String(entry.summary ?? ""),
      firstKeptEntryId: String(entry.firstKeptEntryId ?? ""),
      tokensBefore: Number(entry.tokensBefore ?? 0) || 0,
    };
  }
  return null;
}

/**
 * Кандидат проверяется по четырём вещам: сводка не пустая и не гигантская,
 * пары «вызов ↔ результат» целы, в представлении есть хоть что-то после
 * выжимки, и бюджет не превышен (если он известен).
 */
export function validateCompaction(
  session: any,
  candidate: {
    summary: string;
    firstKeptEntryId?: string | null;
    budgetTokens?: number | null;
    tokensAfter?: number | null;
  },
): { ok: boolean; issues: ValidationIssue[]; warnings: ValidationIssue[]; charsAfter: number; tokensAfter: number } {
  const issues: ValidationIssue[] = [];
  // Предупреждения не отменяют сжатие: их нельзя починить нашей проверкой
  // (проекцию строит Pi), а отказ применять уже случившееся сжатие оставляет
  // контекст раздутым — хуже, чем то, о чём предупреждаем.
  const warnings: ValidationIssue[] = [];
  const summary = String(candidate.summary ?? "");
  if (summary.trim().length < SUMMARY_MIN_CHARS) {
    issues.push(`сводка короче ${SUMMARY_MIN_CHARS} символов — это потеря смысла, а не сжатие`);
  }
  // Длинную сводку больше не считаем отказом (владелец 08.12.2026): именно
  // этот запрет отменял КАЖДОЕ сжатие (журнал: «сводка длиннее 4000 символов»
  // → rollback_impossible), а контекст рос до 388k токенов. Сводку обрезает
  // clampSummary() до применения, поэтому здесь только предупреждение в issues
  // для журнала — но не блокировка.

  // Пары «вызов ↔ результат»: половинки нельзя оставлять в контексте, иначе
  // провайдер отклонит запрос («tool result's tool id not found»).
  const messages = readContextMessages(session);
  const callIds = new Set<string>();
  const resultIds = new Set<string>();
  for (const message of messages) {
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) if (block?.type === "toolCall" && block.id) callIds.add(String(block.id));
    } else if (message?.role === "toolResult" && message.toolCallId) {
      resultIds.add(String(message.toolCallId));
    }
  }
  const orphanResults = [...resultIds].filter((id) => !callIds.has(id));
  const orphanCalls = [...callIds].filter((id) => !resultIds.has(id));
  // Разорванная пара — по-прежнему блокировка: провайдер отвергает такой
  // запрос («tool result's tool id not found»), и применять такое сжатие
  // значит сломать следующий ход.
  if (orphanResults.length) issues.push(`результатов без вызова: ${orphanResults.length}`);
  if (orphanCalls.length) issues.push(`вызовов без результата: ${orphanCalls.length}`);

  const charsAfter = measureMessages(messages).chars;
  const tokensAfter = Number(candidate.tokensAfter) || Math.ceil(charsAfter / 4);
  if (candidate.budgetTokens && tokensAfter > candidate.budgetTokens) {
    issues.push(`после сжатия ${tokensAfter} токенов при бюджете ${candidate.budgetTokens}`);
  }
  return { ok: issues.length === 0, issues, warnings, charsAfter, tokensAfter };
}

function insert(row: {
  id: string;
  sessionKey: string;
  chatId?: string | null;
  taskId?: string | null;
  role?: string | null;
  engine: CompactionEngine;
  status: "prepared" | "applied" | "rolled_back" | "conflict";
  revisionBefore: ContextRevision;
  revisionAfter?: ContextRevision | null;
  previous: PreviousRepresentation;
  reason?: string | null;
  issues?: ValidationIssue[];
  policyVersion?: string | null;
}): void {
  db.prepare(
    `INSERT INTO compaction_transactions(
       id, session_key, chat_id, task_id, role, engine, status,
       revision_before, revision_after, prev_summary_chars, prev_first_kept, reason, issues, policy_version)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    row.id,
    row.sessionKey,
    row.chatId ?? null,
    row.taskId ?? null,
    row.role ?? null,
    row.engine,
    row.status,
    row.revisionBefore.entries,
    row.revisionAfter?.entries ?? null,
    row.previous ? row.previous.summary.length : null,
    row.previous?.firstKeptEntryId ?? null,
    row.reason ?? null,
    row.issues?.length ? row.issues.join("; ").slice(0, 900) : null,
    row.policyVersion ?? null,
  );
}

function update(id: string, patch: { status?: string; revisionAfter?: ContextRevision | null; reason?: string | null; issues?: ValidationIssue[] }): void {
  try {
    updateRow(id, patch);
  } catch (error) {
    // Журнал — прибор, а не условие сжатия: его сбой не валит ход роли.
    console.warn("[compaction-tx] запись о ходе не сохранена:", error instanceof Error ? error.message : error);
  }
}

function updateRow(id: string, patch: { status?: string; revisionAfter?: ContextRevision | null; reason?: string | null; issues?: ValidationIssue[] }): void {
  db.prepare(
    `UPDATE compaction_transactions
        SET status = COALESCE(?, status),
            revision_after = COALESCE(?, revision_after),
            reason = COALESCE(?, reason),
            issues = COALESCE(?, issues),
            updated_at = datetime('now')
      WHERE id = ?`,
  ).run(
    patch.status ?? null,
    patch.revisionAfter?.entries ?? null,
    patch.reason ?? null,
    patch.issues?.length ? patch.issues.join("; ").slice(0, 900) : null,
    id,
  );
}

/** Начать транзакцию: фиксируем ревизию и предыдущее представление. */
/**
 * Обрезать сводку до предела, не разрывая фразу. Длинная выжимка — не повод
 * отменять сжатие: без применения представления контекст только растёт.
 */
export function clampSummary(summary: string, maxChars: number = SUMMARY_MAX_CHARS): { summary: string; truncated: boolean } {
  const text = String(summary ?? "");
  if (text.length <= maxChars) return { summary: text, truncated: false };
  const head = text.slice(0, maxChars);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "), head.lastIndexOf("\n"));
  const cut = sentence > maxChars * 0.6 ? sentence + 1 : head.lastIndexOf(" ");
  const body = (cut > 0 ? head.slice(0, cut) : head).trimEnd();
  return { summary: `${body}\n[сводка сокращена до ${maxChars} символов]`, truncated: true };
}

export function beginCompaction(
  session: any,
  input: {
    sessionKey: string;
    engine: CompactionEngine;
    chatId?: string | null;
    taskId?: string | null;
    role?: string | null;
    policyVersion?: string | null;
  },
): CompactionTransaction {
  const tx: CompactionTransaction = {
    id: crypto.randomUUID(),
    sessionKey: input.sessionKey,
    revision: contextRevision(session),
    previous: previousRepresentation(session),
    startedAt: Date.now(),
  };
  try {
    insert({ ...input, id: tx.id, status: "prepared", revisionBefore: tx.revision, previous: tx.previous });
  } catch (error) {
    // Журнал транзакций — прибор: его сбой не должен отменять сжатие.
    console.warn("[compaction-tx] запись о начале не сохранена:", error instanceof Error ? error.message : error);
  }
  return tx;
}

/**
 * Совместима ли ревизия с той, по которой считалась выжимка.
 *
 * Новые сообщения совместимость НЕ ломают: Pi держит всё после
 * firstKeptEntryId, поэтому они попадают в контекст и не теряются.
 * Ломают её два случая:
 *   • историю переписали — на месте прежней последней записи теперь другая;
 *   • кто-то уже сжал этот же контекст: появляется запись `compaction`
 *     после нашей ревизии, и наша сводка посчитана по недействующему
 *     представлению. Применять её — значит сжать один кусок дважды.
 */
export function revisionCompatible(tx: CompactionTransaction, session: any): boolean {
  const branch: any[] = session?.sessionManager?.getBranch?.() ?? [];
  if (branch.length < tx.revision.entries) return false;
  const lastIndex = tx.revision.entries - 1;
  if (lastIndex >= 0 && tx.revision.lastEntryId && branch[lastIndex]?.id !== tx.revision.lastEntryId) return false;
  // Наша собственная запись компакции тоже лежит после ревизии — её считаем
  // своей. Чужая появляется только если этот же контекст сжали параллельно:
  // тогда после ревизии оказывается больше одной записи.
  const compactionsAfter = branch.slice(tx.revision.entries).filter((entry) => entry?.type === "compaction").length;
  return compactionsAfter <= 1;
}

/**
 * Завершить транзакцию. Возвращает итог: применено, конфликт ревизии или
 * отклонено валидацией (тогда вызывающий обязан откатить представление).
 */
export function commitCompaction(
  session: any,
  tx: CompactionTransaction,
  result: { summary: string; firstKeptEntryId?: string | null; budgetTokens?: number | null; tokensAfter?: number | null },
): { status: "applied" | "conflict" | "invalid"; issues: ValidationIssue[]; warnings: ValidationIssue[]; summaryTrimmed: boolean; tokensAfter: number } {
  const revisionAfter = contextRevision(session);
  if (!revisionCompatible(tx, session)) {
    update(tx.id, { status: "conflict", revisionAfter, reason: "revision_changed" });
    return { status: "conflict", issues: ["ревизия изменилась во время сжатия"], warnings: [], summaryTrimmed: false, tokensAfter: 0 };
  }
  // Длинную сводку режем до применения: отказ применять уже случившееся сжатие
  // оставляет контекст раздутым (владелец 08.12.2026 — так и было на всех
  // записях журнала).
  const clamped = clampSummary(result.summary);
  const validation = validateCompaction(session, { ...result, summary: clamped.summary });
  if (clamped.truncated) validation.warnings.push(`сводка сокращена до ${SUMMARY_MAX_CHARS} символов`);
  if (!validation.ok) {
    update(tx.id, { status: "rolled_back", revisionAfter, reason: "validation_failed", issues: validation.issues });
    return { status: "invalid", issues: validation.issues, warnings: validation.warnings, summaryTrimmed: clamped.truncated, tokensAfter: validation.tokensAfter };
  }

  // Обрезка возможна только внутри Pi: проекция строится в session-manager, и
  // просто укоротить строку в нашей переменной нельзя — Pi держит свою копию.
  // Ставим ещё одну запись `compaction` с той же границей и укороченной
  // сводкой: файл append-only, действует последняя запись, история не теряется.
  if (clamped.truncated && result.firstKeptEntryId) {
    try {
      session?.sessionManager?.appendCompaction(
        clamped.summary,
        String(result.firstKeptEntryId),
        0,
        { clamped_from_chars: String(result.summary ?? "").length },
        true,
      );
      session.refreshContext?.();
    } catch (error) {
      console.warn("[compaction-tx] обрезка сводки не применена:", error instanceof Error ? error.message : error);
    }
  }
  update(tx.id, { status: "applied", revisionAfter });
  return { status: "applied", issues: [], warnings: validation.warnings, summaryTrimmed: clamped.truncated, tokensAfter: validation.tokensAfter };
}

/** Восстановить исходную проекцию и закрепить активный лист в файле Pi. */
export function rollbackCompaction(
  session: any,
  tx: CompactionTransaction,
  reason: string,
): { restored: boolean; reason: string } {
  const branch: any[] = session?.sessionManager?.getBranch?.() ?? [];
  const manager = session?.sessionManager;
  const originalLeaf = tx.revision.lastEntryId;
  const originalIndex = tx.revision.entries - 1;
  const suffix = branch.slice(tx.revision.entries);
  if (originalLeaf && typeof manager?.branch === "function" && typeof manager.appendCustomEntry === "function") {
    const currentLeaf = branch.at(-1)?.id;
    const canRestore = branch[originalIndex]?.id === originalLeaf &&
      suffix.filter(entry => entry.type === "compaction").length === 1 &&
      suffix.every(entry => entry.type === "compaction" || entry.type === "context_edit");
    if (canRestore) {
      try {
        manager.branch(originalLeaf);
        // branch() двигает указатель в памяти. Запись-потомок делает этот
        // путь активным и после повторного открытия JSONL.
        manager.appendCustomEntry("taskflow.compaction_rollback", { transactionId: tx.id });
      } catch (error) {
        if (currentLeaf) manager.branch(currentLeaf);
        const detail = error instanceof Error ? error.message : String(error);
        update(tx.id, { status: "rolled_back", reason: `rollback_failed:${detail}`.slice(0, 200) });
        return { restored: false, reason: detail };
      }
      session.refreshContext?.();
      update(tx.id, { status: "rolled_back", reason });
      return { restored: true, reason };
    }
    if (suffix.length) {
      update(tx.id, { status: "conflict", reason: "rollback_revision_changed" });
      return { restored: false, reason: "ветка изменилась после начала компакции" };
    }
  }
  const previous = tx.previous;
  if (!previous || !previous.firstKeptEntryId || !branch.some((entry) => entry?.id === previous.firstKeptEntryId)) {
    update(tx.id, { status: "rolled_back", reason: `rollback_impossible:${reason}` });
    return { restored: false, reason: "вернуть нечего: предыдущего представления в ветке нет" };
  }
  try {
    session.sessionManager.appendCompaction(
      previous.summary,
      previous.firstKeptEntryId,
      previous.tokensBefore,
      { restored_by: "compaction_transaction", reason },
      true,
    );
    update(tx.id, { status: "rolled_back", reason });
    return { restored: true, reason };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    update(tx.id, { status: "rolled_back", reason: `rollback_failed:${message}`.slice(0, 200) });
    return { restored: false, reason: message };
  }
}

/** Только для диагностики и тестов: последние транзакции сессии. */
export function compactionTransactions(sessionKey: string, limit = 5): any[] {
  return db
    .prepare(
      `SELECT session_key, engine, status, revision_before, revision_after, reason, issues, policy_version, created_at
         FROM compaction_transactions WHERE session_key = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(sessionKey, Math.max(1, limit)) as any[];
}

/** Сколько незавершённых транзакций осталось после падения процесса. */
export function staleTransactions(sessionKey: string): any[] {
  return db
    .prepare("SELECT id, engine, revision_before, created_at FROM compaction_transactions WHERE session_key = ? AND status = 'prepared'")
    .all(sessionKey) as any[];
}
