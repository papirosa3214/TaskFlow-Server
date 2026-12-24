// Вопросы фабрики владельцу (этап 2, вместо старой кнопки continue-slot).
//
// Узел, который вернул blocked/needs_input, открывает вопрос владельцу:
//   • строка в factory_questions (связь с запуском и попыткой узла);
//   • открытый вопрос в chat_questions (chat_id='') — он приходит во
//     «Входящие» владельца как kind=question с карточкой-контекстом;
//   • событие factory.question.asked в журнале карточки.
// Ответ владельца через штатный POST /api/questions/:id/answer:
//   • «Остановить» без своего текста — отмена запуска;
//   • иначе — новая попытка заблокированного узла с owner_answer во входе,
//     запуск возвращается из blocked в running.

import crypto from "node:crypto";
import db from "../db.js";
import type { AnswerPayload } from "../lib/chatQuestions.js";
import type { FactoryRun } from "../lib/factoryTypes.js";
import { cancelFactoryRun, getFactoryRun, insertNodeRunRow, recordFactoryEvent } from "../lib/factoryStore.js";
import {
  getScriptStep,
  markScriptStepWaiting,
  resolveScriptAskStep,
} from "../lib/factoryScriptStore.js";

export const FACTORY_QUESTION_CONTINUE = "Продолжить";
export const FACTORY_QUESTION_STOP = "Остановить";

/** Правила ответа — видны владельцу по кнопке «i» во Входящих и в карточке вопроса. */
export const FACTORY_QUESTION_RULES = [
  "Правила ответа фабрике:",
  "• «Продолжить» (можно без своего текста) — запуск вернётся из блокировки; узел получит ваш ответ в поле owner_answer и продолжит работу с того же места.",
  "• «Остановить» без своего текста — запуск будет отменён, открытый вопрос исчезнет из Входящих.",
  "• Выбрали «Остановить», но написали свой текст — запуск НЕ отменяется: ваш текст уйдёт узлу как ответ.",
  "• «Свой вариант» можно ввести вместе с любым выбором; свой текст передаётся узлу дословно и имеет приоритет над выбранной кнопкой.",
  "• Ответить можно один раз, пока вопрос открыт во Входящих; после ответа вопрос закрывается.",
  "• Отмена запуска (кнопкой отмены или ответом «Остановить») закрывает открытые вопросы и убирает их из Входящих.",
].join("\n");

type FactoryQuestionRow = {
  id: string;
  run_id: string;
  task_id: string | null;
  node_run_id: string | null;
  node_key: string;
  question: string;
  status: "open" | "answered" | "cancelled";
  answer_text: string | null;
  created_at: string;
  answered_at: string | null;
};

type NodeRunLite = {
  id: string;
  attempt: number;
  status: string;
  input_json: string | null;
};

function factoryQuestionRoleId(): string {
  const row = db
    .prepare("SELECT id FROM users WHERE id = 'u-secretary' OR role_key = 'secretary' ORDER BY id LIMIT 1")
    .get() as { id: string } | undefined;
  return row?.id ?? "factory";
}

/**
 * Открыть вопрос владельцу по заблокированному узлу. Идемпотентно: на одну
 * попытку узла — один открытый вопрос. Возвращает id вопроса или null.
 */
export function openFactoryQuestion(input: {
  run: FactoryRun;
  nodeRunId: string;
  nodeKey: string;
  question: string;
  /** Варианты ответа из ask(question, options); по умолчанию Продолжить/Остановить. */
  options?: string[];
}): string | null {
  if (input.run.task_id === null && getFactoryRun(input.run.id)?.status === "cancelled") return null;
  const existing = db
    .prepare("SELECT id FROM factory_questions WHERE node_run_id = ? AND status = 'open'")
    .get(input.nodeRunId) as { id: string } | undefined;
  if (existing) return existing.id;
  const question = input.question.trim().slice(0, 2000) || "Нужен ответ владельца по карточке";
  const id = `fq_${crypto.randomUUID()}`;
  const labels =
    input.options && input.options.length
      ? input.options
      : [FACTORY_QUESTION_CONTINUE, FACTORY_QUESTION_STOP];
  const payload = {
    questions: [
      {
        question,
        options: labels.map((label) => ({
          label,
          description:
            label === FACTORY_QUESTION_STOP
              ? "Остановить запуск фабрики"
              : label === FACTORY_QUESTION_CONTINUE
                ? "Вернуться к работе с ответом владельца"
                : "Ответ владельца",
        })),
      },
    ],
    note: input.run.task_id ? "Фабрика ждёт ответа владельца по карточке" : "Фабрика ждёт ответа владельца",
    info: FACTORY_QUESTION_RULES,
  };
  db.transaction(() => {
    db.prepare(
      `INSERT INTO factory_questions (id, run_id, task_id, node_run_id, node_key, question)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, input.run.id, input.run.task_id, input.nodeRunId, input.nodeKey, question);
    db.prepare(
      `INSERT INTO chat_questions (id, chat_id, role_id, message_id, payload_json, status)
       VALUES (?, '', ?, NULL, ?, 'open')`,
    ).run(id, factoryQuestionRoleId(), JSON.stringify(payload));
    recordFactoryEvent(input.run.task_id, null, input.run.id, "factory.question.asked", {
      question_id: id,
      node_key: input.nodeKey,
      question,
    });
  })();
  return id;
}

/**
 * ask шага script-v2: шаг помечается waiting и вопрос открывается в одной
 * транзакции. Так ответ владельца не может прийти между эффектом и записью
 * журнала и потеряться.
 */
export function askScriptOwner(input: {
  run: FactoryRun;
  nodeRunId: string;
  nodeKey: string;
  question: string;
  stepId: string;
  options?: string[];
}): string | null {
  return db.transaction(() => {
    const step = getScriptStep(input.run.id, input.stepId);
    if (step && step.status === "running") {
      markScriptStepWaiting({ id: step.id, output: { question: input.question } });
    }
    return openFactoryQuestion({
      run: input.run,
      nodeRunId: input.nodeRunId,
      nodeKey: input.nodeKey,
      question: input.question,
      options: input.options,
    });
  })();
}

/**
 * Ответ владельца на вопрос фабрики (вызывается из POST /api/questions/:id/answer).
 * Возвращает true, если вопрос принадлежал фабрике и обработан здесь.
 */
export function resumeFactoryRunWithAnswer(
  questionId: string,
  answer: AnswerPayload | null,
  answerText: string,
  actorId: string | null,
): boolean {
  const row = db.prepare("SELECT * FROM factory_questions WHERE id = ?").get(questionId) as
    | FactoryQuestionRow
    | undefined;
  if (!row) return false;
  if (row.status !== "open") return false;
  const run = getFactoryRun(row.run_id);
  if (!run) return false;

  const entries = answer?.answers ?? [];
  const answerValue =
    entries
      .map((a) => [a.selected.join(", "), a.custom].filter(Boolean).join("; "))
      .filter(Boolean)
      .join(" | ") || answerText.trim();
  const labels = entries.flatMap((a) => a.selected ?? []);
  const hasCustom = entries.some((a) => Boolean(a.custom?.trim()));
  const stopOnly = labels.length > 0 && labels.every((label) => label === FACTORY_QUESTION_STOP) && !hasCustom;

  db.prepare(
    "UPDATE factory_questions SET status = ?, answer_text = ?, answered_at = datetime('now') WHERE id = ?",
  ).run(stopOnly ? "cancelled" : "answered", answerValue.slice(0, 4000), questionId);

  if (stopOnly) {
    cancelFactoryRun(run.id, actorId);
    return true;
  }
  // script-v2: ответ закрывает ожидающий шаг ask, чтобы при проигрывании
  // скрипт получил ответ из журнала, а не встал на том же месте снова.
  if (row.node_run_id) {
    const waiting = db
      .prepare(
        `SELECT step_id FROM factory_script_steps
          WHERE run_id = ? AND node_run_id = ? AND kind = 'ask' AND status = 'waiting'
          ORDER BY seq ASC LIMIT 1`,
      )
      .get(run.id, row.node_run_id) as { step_id: string } | undefined;
    if (waiting) resolveScriptAskStep({ runId: run.id, stepId: waiting.step_id, answer: answerValue });
  }
  if (run.status !== "blocked") return true;

  const current = db
    .prepare(
      `SELECT id, attempt, status, input_json FROM factory_node_runs
        WHERE run_id = ? AND node_key = ? ORDER BY attempt DESC, rowid DESC LIMIT 1`,
    )
    .get(run.id, row.node_key) as NodeRunLite | undefined;
  if (!current || current.status !== "blocked") return true;

  let oldInput: Record<string, unknown> = {};
  try {
    oldInput = JSON.parse(current.input_json ?? "{}") as Record<string, unknown>;
  } catch {
    oldInput = {};
  }
  const nextInput = { ...oldInput, owner_answer: answerValue, owner_answer_question_id: questionId };
  const next = insertNodeRunRow({
    runId: run.id,
    nodeKey: row.node_key,
    taskId: run.task_id,
    attempt: Number(current.attempt) + 1,
    status: "queued",
    input: nextInput,
  });
  db.prepare(
    "UPDATE factory_runs SET status = 'running', error = NULL, updated_at = datetime('now') WHERE id = ? AND status = 'blocked'",
  ).run(run.id);
  recordFactoryEvent(run.task_id, actorId, run.id, "factory.question.answered", {
    question_id: questionId,
    node_key: row.node_key,
    answer: answerValue.slice(0, 500),
  });
  recordFactoryEvent(run.task_id, actorId, run.id, "factory.node.queued", {
    node_key: row.node_key,
    attempt: next.attempt,
    reason: "owner_answer",
  });
  return true;
}
