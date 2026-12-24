// Расхождение ID Visor-вопросов (27.11.2026): маршруты ответа и
// maybeAnswerVisor ищут alert по chat_questions.id, а доставка вопроса
// возвращала id сообщения. Тест создаёт вопрос так же, как штатная доставка
// в index.ts (message_id = id сообщения чата), и проверяет, что после этого
// alert находится по id строки chat_questions и решение владельца доходит.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/index.js";
import db from "../../src/db.js";
import { createQuestionRow, questionById } from "../../src/lib/chatQuestions.js";
import {
  registerRun,
  setVisorDelivery,
  stopAllVisor,
} from "../../src/runtime/taskflowVisor.js";
import { alertByQuestion } from "../../src/runtime/visorStore.js";
import { visorQuestionPayload, visorQuestionText } from "../../src/runtime/visorSummary.js";
import type { Review, Snapshot } from "../../src/lib/visorReview.js";

const review: Review = {
  summary: "Есть расхождение",
  findings: [{
    severity: "warning",
    problem: "Заявлено без доказательства",
    requirement: "Проверить",
    requirement_id: "owner-1",
    evidence_ids: ["a"],
    uncertainty: "Нет файла",
  }],
  rejected: [],
};

const snapshot: Snapshot = {
  context: { runId: "run-visor-id", chatId: "", roleId: "role_builder", taskId: null, subtaskId: null },
  reason: "completion_claim",
  at_run_end: true,
  sequence: 1,
  coverageGap: 0,
  requirements: [{ id: "owner-1", text: "Проверить" }],
  actions: [],
  messages: [],
};

let app: any;
let ownerToken = "";
let chatId = "";
const createdQuestions: Array<{ id: string; message_id: string | null }> = [];
let runNumber = 0;

function modelCall() {
  let calls = 0;
  return async () => {
    calls++;
    if (calls === 1) return review;
    return { supported_indices: [0], reason: "доказано" };
  };
}

async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeAll(async () => {
  app = await buildApp();
  const registered = (await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { name: "owner-visor-id", email: "owner-visor-id@test.local", password: "owner-pass-1" },
  })).json();
  ownerToken = registered.token;
  db.prepare("UPDATE users SET role='owner' WHERE id=?").run(registered.user.id);
  const chat = (await app.inject({
    method: "POST",
    url: "/api/threads",
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { kind: "direct", member_ids: ["u-secretary"] },
  })).json();
  chatId = chat.chat.id;
});

afterAll(async () => {
  await app?.close();
});

beforeEach(() => {
  createdQuestions.length = 0;
  // Доставка вопроса в точности повторяет штатный путь index.ts: строка
  // chat_questions создаётся с message_id = id сообщения, и до правки именно
  // этот message_id возвращался как «id вопроса».
  setVisorDelivery({
    deliverQuestion: async (report, currentSnapshot) => {
      const messageId = crypto.randomUUID();
      const question = createQuestionRow({
        chatId,
        roleId: "u-secretary",
        payload: visorQuestionPayload(report, currentSnapshot),
        messageId,
      });
      createdQuestions.push({ id: question.id, message_id: question.message_id });
      db.prepare(
        `INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id,message_type)
         VALUES(?,'taskflow_system',?,'chat',?,'system')`,
      ).run(messageId, visorQuestionText(report, currentSnapshot), chatId);
      return messageId;
    },
    interruptRun: async () => {},
  });
});

afterEach(() => {
  stopAllVisor();
  setVisorDelivery(null!);
});

describe("VISOR: alert привязан к chat_questions.id", () => {
  it("alertByQuestion находит alert по id строки вопроса, а не по message_id", async () => {
    const handle = registerRun({
      context: {
        runId: `run-visor-question-id-${++runNumber}`,
        chatId,
        roleId: "role_builder",
        taskId: null,
        subtaskId: null,
      },
      requirements: [{ id: "owner-1", text: "Проверить" }],
      modelCall: modelCall(),
    });
    handle.observe({ type: "tool_execution_start", toolCallId: "a", toolName: "read", args: { path: "one.ts" } });
    handle.observe({
      type: "tool_execution_end",
      toolCallId: "a",
      toolName: "read",
      result: { content: [{ type: "text", text: "read result" }] },
      isError: false,
    });
    handle.observe({
      type: "message_end",
      message: { role: "assistant", id: "m", content: [{ type: "text", text: "Готово, исправлено." }] },
    });
    await waitFor(() => createdQuestions.length > 0);
    expect(createdQuestions).toHaveLength(1);
    const question = createdQuestions[0];
    expect(questionById(question.id)).toBeDefined();

    // Именно этот id передаёт answer API в maybeAnswerVisor.
    const alert = alertByQuestion(question.id);
    expect(alert).toBeDefined();
    expect(alert!.status).toBe("delivered");

    // Ответ владельца идёт по chat_questions.id — exactly как в answer API.
    const answer = await app.inject({
      method: "POST",
      url: `/api/questions/${question.id}/answer`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { answers: [{ questionIndex: 0, selected: ["Пропустить"] }] },
    });
    expect(answer.statusCode).toBe(200);
    expect(answer.json().resumed).toBe(false);
    expect(alertByQuestion(question.id)?.decision).toBe("skip");
    handle.stop();
  });
});
