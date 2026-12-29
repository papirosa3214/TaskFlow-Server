import { DELEGATION_GUIDANCE, delegationArbiterEnabled, delegationParameter, delegationPreflight } from "./delegationGuard.js";
import crypto from "node:crypto";
import { Type } from "typebox";
import db, { withOwnerChatCreation } from "../db.js";
import { archiveChat } from "../lib/chatArchive.js";
import { readChatPreferences } from "../lib/chatSessionPreferences.js";
import { roleUserId } from "../roleRouting.js";
import { ensureRoleCallCard, coordinationAnswered, coordinationCardData, storedCoordinationCardData } from "./chatCoordination.js";
import { enqueueMessageDelivery } from "./chatQueue.js";
import { activeVoiceCallId } from "../lib/voiceCallRegistry.js";
import { loadChatMessage } from "../lib/chatMessages.js";
import { roomAudience } from "../lib/chatAudience.js";
import { sessionIdOfChat } from "../lib/chatSessionModel.js";
import { broadcastToUsers } from "../ws.js";
import type { Context, Tool } from "./universalTaskflow.js";

const SECRETARY_ID = roleUserId("secretary");
const uid = () => crypto.randomUUID();

export function isVoiceDelegatedBranch(chatId: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS ok FROM chat_messages m
        WHERE json_valid(m.steps)
          AND json_extract(m.steps, '$.coordination.child_chat_id') = ?
          AND json_extract(m.steps, '$.coordination.recipient_id') = ?
        LIMIT 1`,
    )
    .get(chatId, SECRETARY_ID) as { ok: number } | undefined;
  return !!row;
}

export function shouldMirrorBranchResult(chatId: string): boolean {
  return !isVoiceDelegatedBranch(chatId);
}

/**
 * Завершает фоновую ветку Помощника: закрывает coordination-карточку,
 * кладёт результат в родительский чат и будит исходную сессию Помощника.
 */
export function completeSecretaryBranch(chatId: string, answer: string, failed = false, partial = false): boolean {
  // Cancellation is terminal for this run, not successful completion of the task.
  failed = failed || partial;
  const row = db
    .prepare(
      `SELECT m.id, m.chat_id, m.steps FROM chat_messages m
         JOIN chats branch ON branch.id = ? AND branch.branch_of_chat_id = m.chat_id
        WHERE m.message_type='system' AND json_valid(m.steps)
          AND json_extract(m.steps, '$.coordination.child_chat_id') = ?
          AND json_extract(m.steps, '$.coordination.recipient_id') = ?
        ORDER BY m.rowid DESC LIMIT 1`,
    )
    .get(chatId, chatId, SECRETARY_ID) as { id: string; chat_id: string; steps: string } | undefined;
  if (!row) return false;
  // The result is already saved in the child. The derived read view is
  // terminal then, but delivery and archival still need to run exactly once.
  const coordination = storedCoordinationCardData(row);
  if (!coordination || coordination.terminal) return false;

  const result = (partial ? "Ветка остановлена; поручение не завершено.\n\n" : "") + (answer.trim() || (failed ? "Ход ветки завершился ошибкой без текста." : "Ветка завершилась без текста ответа."));
  coordinationAnswered(coordination.question_id, SECRETARY_ID, result, failed);

  const messageId = uid();
  const text = [
    `Результат фоновой ветки «${coordination.question.slice(0, 160)}»:`,
    "",
    result,
  ].join("\n");
  db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES(?,?,?,'chat',?)")
    .run(messageId, SECRETARY_ID, text, row.chat_id);
  db.prepare("UPDATE chats SET updated_at=datetime('now') WHERE id=?").run(row.chat_id);
  const message = loadChatMessage(messageId);
  if (message) {
    const audience = db.prepare("SELECT member_id FROM chat_members WHERE chat_id=?").all(row.chat_id) as { member_id: string }[];
    broadcastToUsers(audience.map((member) => member.member_id), { type: "chat:new", message });
  }

  // Во время звонка итог забирает voice watcher. Сам результат уже сохранён
  // выше; второй текстовый ход не ставим в очередь и не оставляем pending.
  if (!activeVoiceCallId(row.chat_id)) {
    const queued = enqueueMessageDelivery({
      chatId: row.chat_id,
      roleId: SECRETARY_ID,
      deliveryId: `branch-result:${coordination.question_id}`,
      messageId,
      payload: { mode: "work", hop: 0 },
    });
    if (!process.env.VITEST) {
      void import("../routes/chats.js")
        .then(({ recoverAgentDelivery }) =>
          recoverAgentDelivery({ chatId: row.chat_id, roleId: SECRETARY_ID, queueRowId: queued.id }),
        )
        .catch((error) => console.warn("[voice-branch] результат ветки не разбудил родительский чат:", error));
    }
  }
  // По поручению владельца 02.12.2026: служебная ветка прибирается после
  // сохранения результата. История остаётся в архиве, исходный чат открыт.
  db.transaction(() => {
    archiveChat(chatId);
    db.prepare("UPDATE chats SET call_role_id=?, call_state=? WHERE id=?")
      .run(SECRETARY_ID, failed ? "failed" : "finished", chatId);
    db.prepare("UPDATE sessions SET status='archived', updated_at=datetime('now') WHERE id=? AND status<>'archived'")
      .run(sessionIdOfChat(chatId));
  })();
  broadcastToUsers(roomAudience(chatId), {type: "chat:room_closed", chat_id: chatId});
  return true;
}

export function readVoiceJob(questionId: string): {
  terminal: boolean;
  status: string;
  spoken_text: string;
} {
  const row = db
    .prepare(
      `SELECT steps FROM chat_messages
        WHERE json_valid(steps) AND json_extract(steps, '$.coordination.question_id') = ?
        LIMIT 1`,
    )
    .get(questionId) as { steps: string } | undefined;
  const c = row ? coordinationCardData(row) : undefined;
  if (!c) return { terminal: false, status: "unknown", spoken_text: "" };
  const spoken = String(c.answer ?? "").trim();
  return { terminal: !!c.terminal, status: String(c.status ?? ""), spoken_text: spoken };
}

export function openSecretaryVoiceBranch(input: {
  parentChatId: string;
  brief: string;
  ownerId: string;
  model?: string;
  originMessageId?: string;
}): { accepted: true; branchId: string; questionId: string; title: string } {
  const brief = input.brief.trim();
  if (!brief) throw new Error("ПУСТОЙ БРИФ: передай brief — формулировку поручения.");
  const parent = db
    .prepare("SELECT kind FROM chats WHERE id = ?")
    .get(input.parentChatId) as { kind: string } | undefined;
  if (!parent) throw new Error("Чат не найден");

  const origin = input.originMessageId
    ? db.prepare("SELECT id FROM chat_messages WHERE id=? AND chat_id=? AND from_user_id=?")
        .get(input.originMessageId, input.parentChatId, input.ownerId) as { id: string } | undefined
    : undefined;
  if (input.originMessageId && !origin) throw new Error("Нужна исходная реплика владельца из текущего чата");
  const sourceId = origin?.id ?? uid();
  const branchId = uid();
  const firstLine =
    brief.split("\n").map((line) => line.replace(/[#*`>_-]/g, "").trim()).find(Boolean) ?? "поручение";
  const title = "Ветка: " + (firstLine.length > 60 ? firstLine.slice(0, 59) + "…" : firstLine);
  const copyId = uid();

  // Владелец разрешил фоновые ветки для своих поручений (02.12.2026).
  // Штатный guard проверяет владельца; глобальная защита чатов остаётся.
  withOwnerChatCreation(input.ownerId, () => {
    if (!origin) db.prepare(
      "INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id) VALUES (?, ?, ?, 'chat', ?)",
    ).run(sourceId, input.ownerId, brief, input.parentChatId);
    db.prepare(
      "INSERT INTO chats (id, title, kind, created_by, branch_of_chat_id, branch_of_message_id, call_role_id, call_state) VALUES (?, ?, ?, ?, ?, ?, ?, 'open')",
    ).run(branchId, title, parent.kind, input.ownerId, input.parentChatId, sourceId, SECRETARY_ID);
    db.prepare("INSERT INTO chat_members (chat_id, member_id) SELECT ?, member_id FROM chat_members WHERE chat_id = ?")
      .run(branchId, input.parentChatId);
    db.prepare("INSERT INTO chat_members (chat_id, member_id) VALUES (?, ?) ON CONFLICT DO NOTHING")
      .run(branchId, input.ownerId);
    db.prepare(
      "INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id, steps) VALUES (?, ?, ?, 'chat', ?, ?)",
    ).run(copyId, input.ownerId, brief, branchId, JSON.stringify({ coordination_origin: { chat_id: input.parentChatId } }));
    const prefs = readChatPreferences(input.parentChatId);
    if (prefs.configured) {
      db.prepare(
        "INSERT INTO chat_session_preferences(chat_id,model,thinking_level) VALUES (?,?,?) ON CONFLICT(chat_id) DO UPDATE SET model=excluded.model,thinking_level=excluded.thinking_level",
      ).run(branchId, input.model ?? prefs.model, prefs.thinkingLevel);
    } else if (input.model) {
      db.prepare(
        "INSERT INTO chat_session_preferences(chat_id,model,thinking_level) VALUES (?,?,?) ON CONFLICT(chat_id) DO UPDATE SET model=excluded.model,thinking_level=excluded.thinking_level",
      ).run(branchId, input.model, null);
    }
  });

  const questionId =
    ensureRoleCallCard({
      chatId: input.parentChatId,
      requesterId: SECRETARY_ID,
      recipientId: SECRETARY_ID,
      question: brief,
      originMessageId: sourceId,
      roomChatId: branchId,
    }) ?? "";

  const queued = enqueueMessageDelivery({
    chatId: branchId,
    roleId: SECRETARY_ID,
    deliveryId: copyId,
    messageId: copyId,
    payload: { mode: "work", hop: 0, chatOnly: true, text: brief },
  });
  if (queued.created && !process.env.VITEST) {
    import("../routes/chats.js")
      .then(({ recoverAgentDelivery }) =>
        recoverAgentDelivery({ chatId: branchId, roleId: SECRETARY_ID, queueRowId: queued.id }),
      )
      .catch((error) => console.warn("[voice-branch] ход не поехал:", error));
  }

  return { accepted: true, branchId, questionId, title };
}

export function createSecretaryOpenBranchTool(context: Context): Tool {
  return {
    name: "taskflow_chat_open_branch",
    description:
      "Открыть ветку текущего разговора и запустить в ней этого же помощника по брифу. " +
      "Возвращает сразу accepted — не ждать конца хода. " + (delegationArbiterEnabled() ? DELEGATION_GUIDANCE : ""),
    parameters: Type.Object({
      ...(delegationArbiterEnabled() ? {delegation:delegationParameter} : {}),
      brief: Type.String({ description: "Формулировка поручения, собранная из разговора." }),
      model: Type.Optional(Type.String({ description: "Модель только для этого хода ветки." })),
    }),
    execute: async (_id, args) => {
      const brief = String(args?.brief ?? "").trim();
      const preparation = await delegationPreflight(context, args, brief);
      if (preparation) return preparation;
      const chatId = context.chatId ?? "";
      if (!chatId) throw new Error("НУЖЕН ЧАТ: ветка открывается из текущего разговора.");
      const owner = db.prepare("SELECT id FROM users WHERE role='owner' ORDER BY created_at LIMIT 1").get() as
        | { id: string }
        | undefined;
      if (!owner) throw new Error("нет владельца");
      const result = openSecretaryVoiceBranch({
        parentChatId: chatId,
        brief,
        ownerId: owner.id,
        originMessageId: context.messageId,
        model: typeof args?.model === "string" && args.model.trim() ? args.model.trim() : undefined,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ...result, question_id: result.questionId }),
          },
        ],
      };
    },
  };
}
