// Уточнение роли у владельца из чата (26.10.2026).
//
// Сервер — источник истины: он хранит заданный вопрос, его состояние
// (open → answered) и ответ владельца. Роль зовёт инструмент
// `taskflow_ask_user_question`, владелец отвечает одним POST
// (/api/threads/:id/questions/:questionId/answer), клиент рисует карточку
// вопроса по полю `question` в сообщении.
//
// Формат — как в пакете `@juicesharp/rpiv-ask-user-question`: от одного до
// четырёх вопросов, у каждого от двух до четырёх вариантов с пояснением.
// Коды ошибок те же, что у пакета: их роль читает и правит вызов.
import crypto from "node:crypto";

import db from "../db.js";
import {ordinaryRoleThread} from "./threadRoleAccess.js";
import { broadcastToUsers } from "../ws.js";
import { roomAudience } from "./chatAudience.js";

// Сам вопрос не передаётся по сокету: композер перечитывает доступное ему состояние.
// Микрозадача даёт синхронной транзакции и привязке сообщения завершиться.
export function pureThreadQuestionAddress(threadId: string): string {
  return `thread:${threadId}`;
}

function questionComposerChanged(chatId: string | null) {
  if (!chatId || chatId.startsWith("wake:")) return;
  queueMicrotask(() => {
    try {
      if (chatId.startsWith("thread:")) {
        const owners = db.prepare("SELECT id FROM users WHERE role='owner' AND type='human' AND COALESCE(archived, 0)=0")
          .all() as { id: string }[];
        broadcastToUsers(owners.map(({ id }) => id), {
          type: "chat.composer_status",
          chat_id: chatId.slice("thread:".length),
        });
      } else {
        broadcastToUsers(roomAudience(chatId), {type:"chat.composer_status", chat_id:chatId});
      }
    } catch (error) {
      console.warn("[chat-questions] не удалось обновить композер:", error);
    }
  });
}

export const MAX_QUESTIONS = 4;
export const MIN_QUESTIONS = 1;
export const MAX_OPTIONS = 4;
export const MIN_OPTIONS = 2;
export const MAX_HEADER_LENGTH = 16;
export const MAX_LABEL_LENGTH = 60;
/** Служебные метки пакета: свои варианты под такими именами не предлагаем —
 *  свой ответ владелец вводит сам, отдельной кнопкой. */
export const RESERVED_OPTION_LABELS = ["Other", "Type something.", "Next"];

export type QuestionOption = { label: string; description?: string };
export type QuestionItem = {
  question: string;
  header?: string;
  options: QuestionOption[];
  multiSelect?: boolean;
};
export type QuestionPayload = { questions: QuestionItem[]; note?: string; info?: string; presentation?: "composer"; externalApproval?: "hermes" | "t3"; ownerOperation?: true };
export type AnswerEntry = { questionIndex: number; selected: string[]; custom?: string };
export type AnswerPayload = { answers: AnswerEntry[]; note?: string };

export type QuestionRow = {
  id: string;
  chat_id: string;
  role_id: string;
  message_id: string | null;
  payload_json: string;
  status: "open" | "answered" | "expired" | "cancelled";
  answer_json: string | null;
  created_at: string;
  deadline_at: string | null;
  answered_at: string | null;
};

/** Ошибка валидации с кодом: код уходит модели, чтобы она исправила вызов. */
export class QuestionValidationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "QuestionValidationError";
  }
}

function отказ(code: string, message: string): never {
  throw new QuestionValidationError(code, message);
}

/**
 * Проверить вопрос роли. Порядок проверок — как у пакета
 * `@juicesharp/rpiv-ask-user-question`: сперва количество вопросов, потом
 * количество вариантов, потом длины меток, зарезервированные метки и уже
 * затем дубли.
 */
export function validateQuestionPayload(input: unknown): QuestionPayload {
  const сырьё = (input ?? {}) as { questions?: unknown; note?: unknown; info?: unknown };
  const вопросы = Array.isArray(сырьё.questions) ? сырьё.questions : [];
  if (вопросы.length < MIN_QUESTIONS) {
    отказ("no_questions", "Нужен хотя бы один вопрос (questions: 1..4).");
  }
  if (вопросы.length > MAX_QUESTIONS) {
    отказ("too_many_questions", `Вопросов не больше ${MAX_QUESTIONS} за раз.`);
  }
  const разобранные: QuestionItem[] = [];
  for (const [номер, сырой] of вопросы.entries()) {
    const вопрос = (сырой ?? {}) as Record<string, unknown>;
    const текст = String(вопрос.question ?? "").trim();
    if (!текст) {
      отказ("empty_question", `Вопрос ${номер + 1}: текст вопроса пуст.`);
    }
    const варианты = Array.isArray(вопрос.options) ? вопрос.options : [];
    if (варианты.length < MIN_OPTIONS) {
      отказ("empty_options", `Вопрос ${номер + 1}: нужно от ${MIN_OPTIONS} до ${MAX_OPTIONS} вариантов ответа.`);
    }
    if (варианты.length > MAX_OPTIONS) {
      отказ("too_many_options", `Вопрос ${номер + 1}: вариантов не больше ${MAX_OPTIONS}.`);
    }
    const header = вопрос.header == null ? undefined : String(вопрос.header).trim();
    if (header && header.length > MAX_HEADER_LENGTH) {
      отказ("header_too_long", `Вопрос ${номер + 1}: header — не больше ${MAX_HEADER_LENGTH} символов.`);
    }
    const опции: QuestionOption[] = [];
    for (const [номерВарианта, сыройВариант] of варианты.entries()) {
      const вариант = (сыройВариант ?? {}) as Record<string, unknown>;
      const label = String(вариант.label ?? "").trim();
      if (!label) {
        отказ("empty_option", `Вопрос ${номер + 1}: у варианта ${номерВарианта + 1} пустая метка.`);
      }
      if (label.length > MAX_LABEL_LENGTH) {
        отказ("label_too_long", `Вопрос ${номер + 1}: метка варианта — не больше ${MAX_LABEL_LENGTH} символов.`);
      }
      if (RESERVED_OPTION_LABELS.includes(label)) {
        отказ("reserved_label", `Метка «${label}» зарезервирована: свой ответ владелец вводит сам.`);
      }
      const description = вариант.description == null ? undefined : String(вариант.description).trim();
      опции.push(description ? { label, description } : { label });
    }
    const multiSelect = вопрос.multiSelect === true;
    разобранные.push(header ? { question: текст, header, options: опции, multiSelect } : { question: текст, options: опции, multiSelect });
  }
  // Дубли вопросов (сравнение без учёта регистра и лишних пробелов).
  const seen = new Set<string>();
  for (const вопрос of разобранные) {
    const ключ = вопрос.question.toLowerCase();
    if (seen.has(ключ)) {
      отказ("duplicate_question", "Один и тот же вопрос задан дважды.");
    }
    seen.add(ключ);
  }
  // Дубли меток вариантов внутри одного вопроса.
  for (const [номер, вопрос] of разобранные.entries()) {
    const метки = new Set<string>();
    for (const вариант of вопрос.options) {
      const ключ = вариант.label.toLowerCase();
      if (метки.has(ключ)) {
        отказ("duplicate_option_label", `Вопрос ${номер + 1}: метка варианта «${вариант.label}» повторяется.`);
      }
      метки.add(ключ);
    }
  }
  const note = сырьё.note == null ? undefined : String(сырьё.note).trim();
  const info = сырьё.info == null ? undefined : String(сырьё.info).trim();
  return {
    questions: разобранные,
    ...(note ? { note } : {}),
    ...(info ? { info: info.slice(0, 4000) } : {}),
  };
}

/**
 * Проверить ответ владельца: индексы — по вопросам, метки — из вариантов,
 * ответ не пустой.
 */
export function validateAnswerPayload(payload: QuestionPayload, answers: unknown, note?: unknown): AnswerPayload {
  if (!Array.isArray(answers) || answers.length === 0) {
    отказ("empty_answer", "Пустой ответ: нужен хотя бы один ответ по вопросу.");
  }
  const разобранныеОтветы: AnswerEntry[] = [];
  for (const [номер, сырой] of answers.entries()) {
    const ответ = (сырой ?? {}) as Record<string, unknown>;
    const questionIndex = Number(ответ.questionIndex);
    if (!Number.isInteger(questionIndex) || questionIndex < 0 || questionIndex >= payload.questions.length) {
      отказ("bad_question_index", `Ответ ${номер + 1}: questionIndex должен быть от 0 до ${payload.questions.length - 1}.`);
    }
    const вопрос = payload.questions[questionIndex];
    const selected = Array.isArray(ответ.selected)
      ? Array.from(new Set(ответ.selected.map((м) => String(м).trim()).filter(Boolean)))
      : [];
    for (const метка of selected) {
      if (!вопрос.options.some((вариант) => вариант.label === метка)) {
        отказ("unknown_option", `Вопрос ${questionIndex + 1}: варианта «${метка}» нет.`);
      }
    }
    const custom = ответ.custom == null ? undefined : String(ответ.custom).trim();
    if (!selected.length && !custom) {
      отказ("empty_answer", `Вопрос ${questionIndex + 1}: ответ пустой — выбери вариант или напиши свой.`);
    }
    разобранныеОтветы.push(custom ? { questionIndex, selected, custom } : { questionIndex, selected });
  }
  if(payload.externalApproval && (разобранныеОтветы.length!==1 ||
      разобранныеОтветы[0].questionIndex!==0 || разобранныеОтветы[0].selected.length!==1 ||
      разобранныеОтветы[0].custom)) {
    отказ("explicit_approval_required",payload.externalApproval==="hermes"?"Выбери ровно один вариант разрешения Гермеса.":"Выбери ровно один вариант разрешения T3 Code.");
  }
  const текстЗаметки = note == null ? undefined : String(note).trim();
  return текстЗаметки ? { answers: разобранныеОтветы, note: текстЗаметки } : { answers: разобранныеОтветы };
}

/** Записать вопрос в БД. */
export function createQuestionRow(args: {
  chatId: string | null;
  roleId: string | null;
  payload: QuestionPayload;
  messageId?: string | null;
  deadlineAt?: string | null;
}): QuestionRow {
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO chat_questions(id, chat_id, role_id, message_id, payload_json, status, deadline_at)
     VALUES (?, ?, ?, ?, ?, 'open', ?)`,
  ).run(
    id,
    args.chatId,
    args.roleId,
    args.messageId ?? null,
    JSON.stringify(args.payload),
    args.deadlineAt ?? null,
  );
  const строка = questionById(id);
  if (!строка) throw new Error("chat_questions: запись не сохранилась");
  questionComposerChanged(строка.chat_id);
  return строка;
}

export function questionById(id: string): QuestionRow | undefined {
  return db.prepare("SELECT * FROM chat_questions WHERE id = ?").get(id) as QuestionRow | undefined;
}

export function questionByMessageId(messageId: string): QuestionRow | undefined {
  return db.prepare("SELECT * FROM chat_questions WHERE message_id = ?").get(messageId) as QuestionRow | undefined;
}

/**
 * Вопрос по короткому id (8 hex-символов из `callback_data` кнопки Telegram).
 * В кнопку Bot API пускает 1–64 байта (core.telegram.org/bots/api#inlinekeyboardbutton),
 * поэтому полный UUID там не помещается и живёт на сервере, а в кнопке —
 * первые 8 символов без дефисов. Ищем самый свежий вопрос с таким началом. */
export function questionByShortId(short: string): QuestionRow | undefined {
  const prefix = String(short ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(prefix)) return undefined;
  return db
    .prepare(
      "SELECT * FROM chat_questions WHERE lower(replace(id,'-','')) LIKE ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .get(`${prefix}%`) as QuestionRow | undefined;
}

/** Последний открытый вопрос чата — на него отвечает и текст, и кнопка. */
export function openQuestionOfChat(chatId: string): QuestionRow | undefined {
  return db
    .prepare("SELECT * FROM chat_questions WHERE chat_id = ? AND status = 'open' ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(chatId) as QuestionRow | undefined;
}

export function questionsOfChat(chatId: string): QuestionRow[] {
  return db
    .prepare("SELECT * FROM chat_questions WHERE chat_id = ? ORDER BY created_at DESC, rowid DESC")
    .all(chatId) as QuestionRow[];
}

/** Only native owner requests in the Assistant’s ordinary thread. */
export function ownerQuestionInComposer(role:string,chatId:string,sourceId?:string):boolean {
  if(role!=="secretary"||!sourceId||!ordinaryRoleThread(chatId,"u-secretary"))return false;
  return !!db.prepare(`SELECT 1 FROM chats c
    JOIN chat_messages m ON m.chat_id=c.id AND m.id=?
    JOIN users u ON u.id=m.from_user_id
    WHERE c.id=? AND c.task_id IS NULL AND c.project_id IS NULL
      AND c.archived_at IS NULL AND c.closed_at IS NULL AND c.parent_chat_id IS NULL
      AND c.branch_of_chat_id IS NULL AND COALESCE(c.room_kind,'') IN ('','personal','dm')
      AND u.role='owner' AND u.type<>'ai'
      AND NOT EXISTS(SELECT 1 FROM telegram_inbound_ledger l WHERE l.taskflow_message_id=m.id AND l.state='posted')`)
    .get(sourceId,chatId);
}
/** Composer-only questions use an opaque display ID, never a quote target. */
export function questionReplyMessageId(row:QuestionRow):string|null {
  return payloadOf(row).presentation==="composer"?null:row.message_id;
}

/** Источник открытой формы композера, независимо от окна истории. */
export function composerQuestionState(chatId: string) {
  const row = db.prepare(`SELECT q.* FROM chat_questions q
    WHERE q.chat_id=? AND q.status='open' AND q.message_id IS NOT NULL AND (
      CASE WHEN json_valid(q.payload_json) THEN json_extract(q.payload_json,'$.presentation')='composer' ELSE 0 END
      OR EXISTS(SELECT 1 FROM chat_messages m WHERE m.id=q.message_id AND m.chat_id=q.chat_id)
    ) ORDER BY q.created_at DESC, q.rowid DESC LIMIT 1`).get(chatId) as QuestionRow | undefined;
  return {pending: row ? {message_id:row.message_id, question:questionEnvelope(row)} : null};
}

/** Закрыть вопрос ответом владельца. */
export function answerQuestionRow(id: string, answer: AnswerPayload): QuestionRow {
  answerQuestionRowIfOpen(id, answer);
  const строка = questionById(id);
  if (!строка) throw new Error("chat_questions: вопрос не найден");
  return строка;
}

/** Атомарно закрыть открытый вопрос. false — уже закрыт. */
export function answerQuestionRowIfOpen(id: string, answer: AnswerPayload): boolean {
  const updated = db.prepare(
    "UPDATE chat_questions SET status='answered', answer_json=?, answered_at=datetime('now') WHERE id=? AND status='open' RETURNING chat_id",
  ).get(JSON.stringify(answer), id) as Pick<QuestionRow,"chat_id"> | undefined;
  if (updated) questionComposerChanged(updated.chat_id);
  return Boolean(updated);
}

export function cancelQuestionRowIfOpen(id:string):boolean {
 const updated=db.prepare("UPDATE chat_questions SET status='cancelled' WHERE id=? AND status='open' RETURNING chat_id")
  .get(id) as Pick<QuestionRow,"chat_id">|undefined;
 if(updated)questionComposerChanged(updated.chat_id);
 return Boolean(updated);
}

export function payloadOf(row: QuestionRow): QuestionPayload {
  try {
    const parsed = JSON.parse(row.payload_json);
    if (parsed && Array.isArray(parsed.questions)) return parsed as QuestionPayload;
  } catch {
    /* битый JSON — пустой вопрос, лента не должна падать */
  }
  return { questions: [] };
}

/**
 * Вид вопроса для клиента (поле `question` в сообщении).
 *
 * Имена полей — как читает iOS-клиент (ChatQuestion.swift): `multiSelect`
 * (клиент берёт и `multi_select`), дата — `created_at`, ответ — массив
 * записей {questionIndex, selected, custom}.
 */
export function questionEnvelope(row: QuestionRow | undefined | null): Record<string, unknown> | null {
  if (!row) return null;
  const payload = payloadOf(row);
  let ответы: AnswerEntry[] | null = null;
  if (row.answer_json) {
    try {
      const parsed = JSON.parse(row.answer_json);
      if (Array.isArray(parsed?.answers)) ответы = parsed.answers as AnswerEntry[];
    } catch {
      ответы = null;
    }
  }
  return {
    id: row.id,
    status: row.status,
    questions: payload.questions.map((вопрос) => ({
      question: payload.presentation==="composer" && вопрос.header==="Область правок" && payload.note ? вопрос.question+"\n\n"+payload.note : вопрос.question,
      ...(вопрос.header ? { header: вопрос.header } : {}),
      options: вопрос.options.map((вариант) => ({
        label: вариант.label,
        ...(вариант.description ? { description: вариант.description } : {}),
      })),
      multiSelect: вопрос.multiSelect === true,
    })),
    answer: ответы,
    created_at: row.created_at,
    ...(payload.info ? { info: payload.info } : {}),
  };
}

/** Текст вопроса для ленты — карточку рисует клиент, текст нужен как запасной. */export function renderQuestionText(payload: QuestionPayload): string {
  const строки: string[] = [];
  if (payload.note) строки.push(String(payload.note));
  if (payload.info) строки.push(String(payload.info));
  payload.questions.forEach((вопрос, номер) => {
    строки.push(`${номер + 1}. ${вопрос.question}`);
    for (const вариант of вопрос.options) {
      строки.push(`   - ${вариант.label}${вариант.description ? ` — ${вариант.description}` : ""}`);
    }
  });
  строки.push("Ответь в чате — я продолжу с того места, где остановился.");
  return строки.join("\n");
}

/** Текст ответа владельца — обычное сообщение в чате. */
export function renderAnswerText(payload: QuestionPayload, answer: AnswerPayload): string {
  const строки: string[] = [];
  for (const запись of answer.answers) {
    const вопрос = payload.questions[запись.questionIndex];
    const номер = запись.questionIndex + 1;
    const выбранное = запись.selected.length ? запись.selected.join(", ") : "";
    const своё = запись.custom ? `своими словами: ${запись.custom}` : "";
    строки.push(`Ответ ${номер}${вопрос ? ` (${вопрос.question})` : ""}: ${[выбранное, своё].filter(Boolean).join("; ")}`);
  }
  if (answer.note) строки.push(String(answer.note));
  return строки.join("\n");
}

/** Чат-псевдоним вопроса, заданного дежурным в контексте карточки. */
const WAKE_PREFIX = "wake:";

/** Есть ли у вопроса живой адресат (31.10.2026).
 *
 *  Вопрос висит в «Нужен ответ», пока на него можно ответить. Отвечать
 *  некуда, если чат закрыт или убран, карточка удалена либо в архиве, а
 *  проект в архиве. Раньше проверяли только статус и `deadline_at`, поэтому
 *  вопрос из закрытого чата висел месяцами: сообщение с ним уже стёрто,
 *  карточка удалена, а «Нужен ответ» всё равно показывает обращение. */
export function questionAddressAlive(chatId: string): boolean {
  if (chatId.startsWith(WAKE_PREFIX)) {
    const task = db.prepare("SELECT archived_at FROM tasks WHERE id = ?").get(chatId.slice(WAKE_PREFIX.length)) as
      | { archived_at: string | null }
      | undefined;
    return Boolean(task && !task.archived_at);
  }
  const chat = db
    .prepare(
      `SELECT c.task_id, c.closed_at, c.archived_at, p.archived_at AS project_archived_at
         FROM chats c LEFT JOIN projects p ON p.id = c.project_id
        WHERE c.id = ?`,
    )
    .get(chatId) as
    | { task_id: string | null; closed_at: string | null; archived_at: string | null; project_archived_at: string | null }
    | undefined;
  if (!chat) return false;
  if (chat.closed_at || chat.archived_at || chat.project_archived_at) return false;
  if (chat.task_id) {
    const task = db.prepare("SELECT archived_at FROM tasks WHERE id = ?").get(chat.task_id) as
      | { archived_at: string | null }
      | undefined;
    if (!task || task.archived_at) return false;
  }
  return true;
}

/** Отменить открытые вопросы чата: адресата больше нет (закрыт, убран). */
export function cancelQuestionsForChat(chatId: string, roleId?: string): void {
  const roleFilter = roleId ? " AND role_id = ?" : "";
  if (db.prepare("UPDATE chat_questions SET status = 'cancelled' WHERE chat_id = ? AND status = 'open'" + roleFilter)
    .run(chatId, ...(roleId ? [roleId] : [])).changes) questionComposerChanged(chatId);
}

/** Отменить открытые вопросы всех чатов карточки, включая вопросы дежурного
 *  (`wake:<taskId>`). Зовётся при архивации и удалении карточки. */
export function cancelQuestionsOfTask(taskId: string): void {
  const cancelled = db.prepare(
    `UPDATE chat_questions SET status = 'cancelled'
      WHERE status = 'open'
        AND (chat_id = ? OR chat_id IN (SELECT id FROM chats WHERE task_id = ?)) RETURNING chat_id`,
  ).all(WAKE_PREFIX + taskId, taskId) as Array<Pick<QuestionRow,"chat_id">>;
  for (const id of new Set(cancelled.map(row=>row.chat_id))) questionComposerChanged(id);
}
