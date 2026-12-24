import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Транзакционная компакция (MAK-162, этап 5 плана, 30.11.2026).
//
// Проверяем то, что владелец назвал в приёмке этапа: сбой, рестарт и
// конкурентные запросы не повреждают сессию, новые сообщения не исчезают, а
// откат представления не откатывает внешние действия.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import {
  beginCompaction,
  commitCompaction,
  compactionTransactions,
  contextRevision,
  previousRepresentation,
  clampSummary,
  revisionCompatible,
  rollbackCompaction,
  staleTransactions,
  validateCompaction,
} from "../src/runtime/compactionTransaction.js";

/** Сессия Pi в минимальном виде: ветка записей и append-only компакция. */
function fakeSession(messages: any[], entries: any[] = []) {
  const branch: any[] = [...entries];
  let counter = entries.length;
  const session = {
    sessionManager: {
      getBranch: () => branch,
      appendCompaction: (summary: string, firstKeptEntryId: string, tokensBefore: number, details?: any, fromHook?: boolean) => {
        counter += 1;
        const id = `entry-${counter}`;
        branch.push({ id, type: "compaction", summary, firstKeptEntryId, tokensBefore, details, fromHook });
        session.agent.state.messages = messages;
        return id;
      },
    },
    agent: { state: { messages } },
  };
  return { session, branch };
}

const userMessage = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const toolPair = (id: string) => [
  { role: "assistant", content: [{ type: "toolCall", id, name: "host_bash", arguments: {} }] },
  { role: "toolResult", toolCallId: id, toolName: "host_bash", content: [{ type: "text", text: "ok" }] },
];

beforeAll(() => {
  migrate();
  runMigrations();
});

beforeEach(() => {
  db.prepare("DELETE FROM compaction_transactions").run();
});

describe("длинная сводка — сжатие, а не отказ (владелец 08.12.2026)", () => {
  it("сводку обрезаем до предела и говорим об этом пометкой", () => {
    const long = "Предложение о решении. ".repeat(400);
    const clamped = clampSummary(long);
    expect(clamped.truncated).toBe(true);
    expect(clamped.summary.length).toBeLessThanOrEqual(4_000 + 60);
    expect(clamped.summary).toContain("[сводка сокращена");
  });

  it("короткую сводку не трогаем", () => {
    const clamped = clampSummary("нормальная сводка на двести символов. ".repeat(3));
    expect(clamped.truncated).toBe(false);
  });

  it("длинная сводка больше не отменяет сжатие: транзакция применяется", () => {
    const messages = [userMessage("цель"), ...toolPair("t1")];
    const { session } = fakeSession(messages, [
      { id: "a", type: "message" },
      { id: "b", type: "message" },
    ]);
    // Выжимка модели была длинной — ровно так и падало каждое сжатие раньше.
    session.sessionManager.appendCompaction("старая сводка", "a", 1_000, undefined, false);
    const tx = beginCompaction(session, { sessionKey: "s", engine: "model", role: "secretary" });
    const committed = commitCompaction(session, tx, { summary: "Длинно. ".repeat(600), firstKeptEntryId: "a" });
    expect(committed.status).toBe("applied");
    expect(committed.summaryTrimmed).toBe(true);
  });
});

describe("ревизия и предыдущее представление", () => {
  it("ревизия — число записей ветки и чем она кончается", () => {
    const { session, branch } = fakeSession([userMessage("привет")], [{ id: "a", type: "message" }]);
    expect(contextRevision(session)).toEqual({ entries: 1, lastEntryId: "a" });
    branch.push({ id: "b", type: "message" });
    expect(contextRevision(session)).toEqual({ entries: 2, lastEntryId: "b" });
  });

  it("предыдущее представление берётся из последней компакции", () => {
    const { session } = fakeSession([], [
      { id: "c1", type: "compaction", summary: "старая сводка", firstKeptEntryId: "m1", tokensBefore: 100 },
      { id: "c2", type: "compaction", summary: "новая сводка", firstKeptEntryId: "m2", tokensBefore: 200 },
    ]);
    expect(previousRepresentation(session)).toEqual({ summary: "новая сводка", firstKeptEntryId: "m2", tokensBefore: 200 });
  });

  it("без компакций предыдущего представления нет — и это видно", () => {
    const { session } = fakeSession([]);
    expect(previousRepresentation(session)).toBeNull();
  });
});

describe("валидация кандидата", () => {
  it("короткая сводка отклоняется: это потеря смысла, а не сжатие", () => {
    const { session } = fakeSession([userMessage("привет")]);
    const result = validateCompaction(session, { summary: "ок" });
    expect(result.ok).toBe(false);
    expect(result.issues.join(" ")).toMatch(/короче/);
  });

  it("разорванная пара вызов/результат не проходит", () => {
    const messages = [{ role: "toolResult", toolCallId: "lost", toolName: "host_bash", content: [{ type: "text", text: "x" }] }];
    const { session } = fakeSession(messages);
    const result = validateCompaction(session, { summary: "с".repeat(100) });
    expect(result.ok).toBe(false);
    expect(result.issues.join(" ")).toMatch(/без вызова/);
  });

  it("превышение бюджета после сжатия не проходит", () => {
    const { session } = fakeSession([userMessage("привет")]);
    const result = validateCompaction(session, { summary: "с".repeat(100), budgetTokens: 1, tokensAfter: 500 });
    expect(result.ok).toBe(false);
    expect(result.issues.join(" ")).toMatch(/при бюджете/);
  });

  it("здоровая сводка и целые пары проходят", () => {
    const { session } = fakeSession([userMessage("привет"), ...toolPair("t1")]);
    expect(validateCompaction(session, { summary: "с".repeat(200) }).ok).toBe(true);
  });
});

describe("применение и откат", () => {
  it("успешная транзакция применяется и остаётся в журнале", () => {
    const messages = [userMessage("привет"), ...toolPair("t1")];
    const { session } = fakeSession(messages, [{ id: "m1", type: "message" }]);
    const tx = beginCompaction(session, { sessionKey: "sess:1", engine: "model", role: "developer" });
    const result = commitCompaction(session, tx, { summary: "с".repeat(200), firstKeptEntryId: "m1" });
    expect(result.status).toBe("applied");
    const [row] = compactionTransactions("sess:1");
    expect(row.status).toBe("applied");
    expect(row.engine).toBe("model");
    expect(staleTransactions("sess:1")).toEqual([]);
  });

  it("падение валидации помечает откат, а не успех", () => {
    const { session } = fakeSession([userMessage("привет")]);
    const tx = beginCompaction(session, { sessionKey: "sess:2", engine: "local" });
    const result = commitCompaction(session, tx, { summary: "ок" });
    expect(result.status).toBe("invalid");
    expect(compactionTransactions("sess:2")[0].status).toBe("rolled_back");
    expect(compactionTransactions("sess:2")[0].reason).toBe("validation_failed");
  });

  it("новое сообщение во время сжатия не теряется и не отменяет сжатие", () => {
    // Владелец написал ещё одно сообщение, пока считалась выжимка. Pi держит
    // всё после firstKeptEntryId, поэтому сообщение попадает туда же — терять
    // его не за что, и отменять сжатие из-за него нельзя.
    const messages = [userMessage("привет")];
    const { session, branch } = fakeSession(messages, [{ id: "m1", type: "message" }]);
    const tx = beginCompaction(session, { sessionKey: "sess:3", engine: "model" });
    branch.push({ id: "m2", type: "message" });
    expect(revisionCompatible(tx, session)).toBe(true);
    const result = commitCompaction(session, tx, { summary: "с".repeat(200), firstKeptEntryId: "m1" });
    expect(result.status).toBe("applied");
    expect(branch.some((entry) => entry.id === "m2")).toBe(true);
  });

  it("параллельное сжатие той же сессии даёт конфликт", () => {
    // Пока мы считали выжимку, тот же контекст сжал второй проход. Наша
    // сводка посчитана по уже не действующему представлению: применять её
    // нельзя, иначе один и тот же кусок истории будет сжат дважды.
    const messages = [userMessage("привет"), ...toolPair("t1")];
    const { session, branch } = fakeSession(messages, [{ id: "m1", type: "message" }]);
    const tx = beginCompaction(session, { sessionKey: "sess:3b", engine: "model" });
    // Наше сжатие добавило свою запись...
    branch.push({ id: "c-ours", type: "compaction", summary: "наша сводка", firstKeptEntryId: "m1", tokensBefore: 10 });
    // ...и в это же время тот же контекст сжал второй проход.
    branch.push({ id: "c-x", type: "compaction", summary: "чужая сводка", firstKeptEntryId: "m1", tokensBefore: 10 });
    expect(revisionCompatible(tx, session)).toBe(false);
    const result = commitCompaction(session, tx, { summary: "с".repeat(200), firstKeptEntryId: "m1" });
    expect(result.status).toBe("conflict");
    expect(compactionTransactions("sess:3b")[0].status).toBe("conflict");
  });

  it("откат возвращает прежнюю сводку новой записью и переживает перезапуск", () => {
    const messages = [userMessage("привет"), ...toolPair("t1")];
    const { session, branch } = fakeSession(messages, [
      { id: "m1", type: "message" },
      { id: "c1", type: "compaction", summary: "прежняя сводка", firstKeptEntryId: "m1", tokensBefore: 500 },
      { id: "m2", type: "message" },
    ]);
    const tx = beginCompaction(session, { sessionKey: "sess:4", engine: "model" });
    const rolled = rollbackCompaction(session, tx, "провайдер упал");
    expect(rolled.restored).toBe(true);
    // Действующее представление снова прежнее: последняя компакция в ветке.
    expect(previousRepresentation(session)).toEqual({
      summary: "прежняя сводка",
      firstKeptEntryId: "m1",
      tokensBefore: 500,
    });
    expect(branch.at(-1)?.details?.restored_by).toBe("compaction_transaction");
    expect(compactionTransactions("sess:4")[0].status).toBe("rolled_back");
  });

  it("если предыдущего представления нет, откат честно говорит, что вернуть нечего", () => {
    const { session } = fakeSession([userMessage("привет")], [{ id: "m1", type: "message" }]);
    const tx = beginCompaction(session, { sessionKey: "sess:5", engine: "pi" });
    const rolled = rollbackCompaction(session, tx, "сбой");
    expect(rolled.restored).toBe(false);
    expect(rolled.reason).toMatch(/вернуть нечего/);
    expect(compactionTransactions("sess:5")[0].reason).toMatch(/rollback_impossible/);
  });

  it("откатывает первую выжимку в файле Pi и после повторного открытия", () => {
    const dir = mkdtempSync(join(tmpdir(), "taskflow-compact-"));
    try {
      const sessionManager = SessionManager.create(dir, dir);
      const session = { sessionManager, refreshContext: vi.fn() };
      const first = sessionManager.appendMessage(userMessage("исходный запрос"));
      sessionManager.appendMessage({
        role: "assistant", content: [{ type: "text", text: "исходный ответ" }],
        api: "openai-completions", provider: "openai", model: "test",
        stopReason: "stop", timestamp: Date.now(),
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      });
      const before = sessionManager.buildSessionContext().messages;
      const tx = beginCompaction(session, { sessionKey: "sess:real", engine: "pi" });
      sessionManager.appendCompaction("отклонённая первая выжимка", first, 20);
      expect(rollbackCompaction(session, tx, "невалидная проекция").restored).toBe(true);
      expect(session.refreshContext).toHaveBeenCalledOnce();
      expect(sessionManager.buildSessionContext().messages).toEqual(before);
      const reopened = SessionManager.open(sessionManager.getSessionFile()!, dir, dir);
      expect(reopened.buildSessionContext().messages).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("незавершённая транзакция после падения процесса видна как prepared", () => {
    const { session } = fakeSession([userMessage("привет")]);
    beginCompaction(session, { sessionKey: "sess:6", engine: "pi" });
    expect(staleTransactions("sess:6")).toHaveLength(1);
  });
});
