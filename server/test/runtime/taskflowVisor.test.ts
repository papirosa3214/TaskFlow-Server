import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  registerRun,
  stopAllVisor,
  answerVisorQuestion,
  setVisorDelivery,
  getVisorDelivery,
  type VisorDecision,
} from "../../src/runtime/taskflowVisor.js";
import { alertByQuestion, listVisorJournal } from "../../src/runtime/visorStore.js";
import { VisorRun } from "../../src/lib/visorReview.js";

const baseContext = {
  chatId: "chat-visor-1",
  roleId: "role-visor-1",
  taskId: "task-visor-1",
  subtaskId: null,
};

let runCounter = 0;
function context(): typeof baseContext & { runId: string } {
  return { ...baseContext, runId: `run-visor-${++runCounter}` };
}

const action = (id: string, error = false) => ({
  type: "tool_execution_end" as const,
  toolCallId: id,
  toolName: "read",
  result: { content: [{ type: "text", text: "read result" }] },
  isError: error,
});

/** Через зарегистрированный хендл: прочитать файл и заявить «готово» → completion_claim. */
function finishRun(h: ReturnType<typeof registerRun>) {
  h.observe({ type: "tool_execution_start", toolCallId: "a", toolName: "read", args: { path: "one.ts" } });
  h.observe(action("a"));
  h.observe({ type: "message_end", message: { role: "assistant", id: "m", content: [{ type: "text", text: "Готово, исправлено." }] } });
}

function issueModelCall() {
  let calls = 0;
  return async (_system: string, payload: unknown, _schema: unknown) => {
    calls++;
    const snapshot = payload as { actions: Array<{ id: string }> };
    if (calls === 1) {
      return {
        summary: "Есть расхождение",
        findings: [
          {
            severity: "warning",
            problem: "Заявлено без доказательства",
            requirement: "Проверить",
            requirement_id: "owner-1",
            evidence_ids: [(snapshot as any)?.actions?.[0]?.id ?? "a"],
            uncertainty: "Нет файла",
          },
        ],
      };
    }
    return { supported_indices: [0], reason: "доказано" };
  };
}

function alwaysIssueModelCall() {
  let calls = 0;
  return async (_system: string, payload: unknown, _schema: unknown) => {
    calls++;
    const snapshot = payload as { actions: Array<{ id: string }> };
    if (calls % 2 === 1) {
      return {
        summary: "Есть расхождение",
        findings: [
          {
            severity: "warning",
            problem: "Заявлено без доказательства",
            requirement: "Проверить",
            requirement_id: "owner-1",
            evidence_ids: [snapshot.actions[0]?.id ?? "a"],
            uncertainty: "Нет файла",
          },
        ],
      };
    }
    return { supported_indices: [0], reason: "доказано" };
  };
}

const delivered: string[] = [];
const interrupted: string[] = [];
const summarized: string[] = [];

beforeEach(() => {
  delivered.length = 0;
  interrupted.length = 0;
  summarized.length = 0;
  stopAllVisor();
  setVisorDelivery({
    deliverQuestion: async () => { const q = `q-${delivered.length + 1}-${runCounter}`; delivered.push(q); return q; },
    deliverSummary: async (review) => { summarized.push(review.summary); },
    interruptRun: async (runId) => { interrupted.push(runId); },
  });
});

afterEach(() => {
  stopAllVisor();
  setVisorDelivery(null!);
});

async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (done()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function waitDelivery(): Promise<void> { await waitFor(() => delivered.length > 0); }

describe("taskflowVisor register + observe", () => {
  it("регистрирует запуск, считает pending и снимает наблюдение", () => {
    const h = registerRun({ context: context(), requirements: [] });
    expect(h.pending()).toBe(0);
    expect(h.runId).toBe(`run-visor-${runCounter}`);
    h.stop();
  });

  it("запускает ревью на claims завершения и доставляет вопрос владельцу", async () => {
    const h = registerRun({
      context: context(),
      requirements: [{ id: "owner-1", text: "Проверить файл" }],
      modelCall: issueModelCall(),
    });
    finishRun(h);
    await waitDelivery();
    expect(delivered.length).toBe(1);
    const alert = alertByQuestion(delivered[0]);
    expect(alert).toBeDefined();
    expect(alert!.status).toBe("delivered");
    h.stop();
  });

  it("чистое ревью остаётся в журнале, но не задаёт вопрос владельцу", async () => {
    const h = registerRun({
      context: context(),
      requirements: [{ id: "owner-1", text: "Проверить файл" }],
      modelCall: async () => ({ summary: "Нарушений нет", findings: [] }),
    });
    finishRun(h);
    await new Promise((r) => setTimeout(r, 50));
    expect(delivered).toEqual([]);
    expect(listVisorJournal().some((row) => row.run_id === h.runId && row.question_id === null)).toBe(true);
    h.stop();
  });

  it("в одном запуске владельца спрашивают не больше одного раза", async () => {
    const h = registerRun({
      context: context(),
      requirements: [{ id: "owner-1", text: "Проверить файл" }],
      modelCall: alwaysIssueModelCall(),
    });
    finishRun(h);
    await waitDelivery();
    expect(delivered.length).toBe(1);
    h.observe({ type: "visor_final" });
    await new Promise((r) => setTimeout(r, 50));
    expect(delivered.length).toBe(1);
    expect(listVisorJournal().filter((row) => row.run_id === h.runId).length).toBeGreaterThanOrEqual(2);
    h.stop();
  });

  it("без поставщика доставки не доставил вопрос", async () => {
    setVisorDelivery(null!);
    const h = registerRun({ context: context(), requirements: [], modelCall: issueModelCall() });
    finishRun(h);
    await waitDelivery();
    expect(delivered.length).toBe(0);
    h.stop();
  });

  it("ошибка модели — ревью не состоялось, доставки нет", async () => {
    const h = registerRun({
      context: context(),
      requirements: [{ id: "owner-1", text: "Проверить" }],
      modelCall: async () => { throw new Error("offline"); },
    });
    finishRun(h);
    await waitDelivery();
    expect(delivered.length).toBe(0);
    h.stop();
  });

  it("карточка: только сводка без вопроса и без остановки хода", async () => {
    const h = registerRun({
      context: context(),
      requirements: [{ id: "owner-1", text: "Проверить" }],
      modelCall: issueModelCall(),
      mode: "task",
    });
    finishRun(h);
    await new Promise((r) => setTimeout(r, 50));
    expect(summarized).toEqual([]);
    // Промежуточные находки в карточку не пишутся; итог — один раз в конце хода.
    h.observe({ type: "visor_final" });
    await waitFor(() => summarized.length > 0);
    expect(summarized).toEqual(["Есть расхождение"]);
    expect(delivered).toEqual([]);
    expect(interrupted).toEqual([]);
    h.stop();
  });
});

describe("taskflowVisor решение владельца", () => {
  let qid = "";
  let registeredRunId = "";

  beforeEach(async () => {
    const h = registerRun({
      context: context(),
      requirements: [{ id: "owner-1", text: "Проверить" }],
      modelCall: issueModelCall(),
    });
    registeredRunId = h.runId;
    finishRun(h);
    await waitDelivery();
    expect(delivered.length).toBe(1);
    qid = delivered[0];
    // запуск остаётся зарегистрированным для проверки прерывания
  });

  it("«Пропустить» — solved skip, прерывания нет", async () => {
    const alert = alertByQuestion(qid);
    expect(alert).toBeDefined();
    const res = await answerVisorQuestion(qid, "skip");
    expect(res?.decision).toBe("skip");
    expect(res?.status).toBe("skipped");
    expect(interrupted).toEqual([]);
    expect(alertByQuestion(qid)?.decision).toBe("skip");
  });

  it("«Стоп» — прерывает исходный запуск по runId", async () => {
    const res = await answerVisorQuestion(qid, "stop");
    expect(res?.decision).toBe("stop");
    expect(res?.status).toBe("stopped");
    expect(interrupted).toEqual([registeredRunId]);
  });

  it("повторное решение не меняет результат", async () => {
    await answerVisorQuestion(qid, "skip");
    const again = await answerVisorQuestion(qid, "stop");
    expect(again?.decision).toBe("skip");
    expect(interrupted).toEqual([]);
  });

  it("неизвестный вопрос — undefined", async () => {
    expect(await answerVisorQuestion("no-such-question", "stop")).toBeUndefined();
  });
});

describe("taskflowVisor инкапсуляция", () => {
  it("getVisorDelivery и stopAllVisor", () => {
    expect(getVisorDelivery()).not.toBeNull();
    stopAllVisor();
  });
});
