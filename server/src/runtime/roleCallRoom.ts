// Комната вызова роли (владелец 28.10.2026): роль, которую позвали
// инструментом taskflow_call_role, работает не невидимо внутри чужого хода,
// а в своей комнате-ветке исходного чата. Там первым сообщением лежит вопрос,
// идёт обычный живой ход (шаги, инструменты, текст), а ответ ложится
// сообщением со шагами — владелец открывает комнату с портрета роли и
// смотрит, как она работает.

import crypto from "node:crypto";
import db, { withOwnerChatCreation } from "../db.js";
import { broadcastToUsers } from "../ws.js";
import { roomAudience } from "../lib/chatAudience.js";
import { loadChatMessage } from "../lib/chatMessages.js";
import { trimThinkingItems } from "../lib/dataRetention.js";
import { sessionIdOfChat } from "../lib/chatSessionModel.js";
import { startLiveTurn } from "./chatLiveTurn.js";

export type RoleCallRoom = {
  chatId: string;
  questionMessageId: string;
  onEvent: (event: unknown) => void;
  /** Закрыть живой ход и положить ответ (или причину сбоя) в комнату. */
  finish: (text: string, failed: boolean) => void;
  /** Пометить состояние комнаты: 'finished' — выжимка ушла в главную сессию, 'failed' — ход не состоялся. */
  close: (state: "finished" | "failed") => void;
};

function memberIds(chatId: string): string[] {
  // Владельца добавляет roomAudience — прежде это делалось тут же вручную.
  return roomAudience(chatId);
}

function userName(id: string): string {
  return (db.prepare("SELECT name FROM users WHERE id=?").get(id) as { name?: string } | undefined)?.name ?? id;
}

function announce(chatId: string, messageId: string): void {
  broadcastToUsers(memberIds(chatId), { type: "chat:new", message: loadChatMessage(messageId) });
}

/**
 * Живая (не закрытая и не архивная) дочерняя комната этой пары
 * «вызывающий чат → роль-адресат», если она уже есть.
 * Нужна, чтобы на один вызов не плодились две живые комнаты; брошенная
 * комната старше двух часов живой не считается и вызов не блокирует.
 */
export function liveDelegatedRoom(originChatId: string, recipientId: string): string | null {
  const row = db.prepare(
    "SELECT id FROM chats WHERE call_role_id=? AND COALESCE(branch_of_chat_id, parent_chat_id)=? " +
      "AND closed_at IS NULL AND archived_at IS NULL AND created_at > datetime('now','-2 hours') LIMIT 1",
  ).get(recipientId, originChatId) as { id: string } | undefined;
  return row?.id ?? null;
}

export type DelegatedSessionInput = {
  originChatId: string;
  originMessageId?: string;
  requesterId: string;
  recipientId: string;
  question: string;
};

/** Открыть дочернюю сессию вызова роли. Возвращает undefined, если право
 * наследовать разговор родителя не подтверждено, либо если у этой пары
 * «чат → роль» уже есть живая комната: вторую не заводим.
 *
 * Право наследуется только от открытого разговора владельца,
 * участником которого является вызывающая роль; произвольные чаты роли
 * по-прежнему создать не могут. */
export function createDelegatedSession(input: DelegatedSessionInput): {chatId:string;questionMessageId:string} | undefined {
  const origin = db.prepare("SELECT c.kind,c.created_by FROM chats c JOIN users u ON u.id=c.created_by WHERE c.id=? AND c.closed_at IS NULL AND c.archived_at IS NULL AND u.role='owner' AND EXISTS(SELECT 1 FROM chat_members m WHERE m.chat_id=c.id AND m.member_id=?)")
    .get(input.originChatId,input.requesterId) as {kind:string;created_by:string}|undefined;
  if(!origin)return undefined;
  if(!db.prepare("SELECT 1 FROM users WHERE id=? AND type='ai'").get(input.recipientId))return undefined;
  // Владелец 29.11.2026, возвращено 07.12.2026: вызов роли — дочерняя сессия
  // ВЫЗЫВАЮЩЕГО чата (ветка от него), а не переписка получателя. Это отдельная
  // сущность: свой контекст, свой ход. В списке чатов такие сессии не
  // показываются: call_role_id != NULL, открываются из ветки родителя.
  // Одна живая комната на пару «чат → роль»: прошлая к моменту нового вызова
  // уже архивная, поэтому новая ветка — это новый вызов, а не дубль.
  if (liveDelegatedRoom(input.originChatId, input.recipientId)) return undefined;
  const chatId=crypto.randomUUID(),questionMessageId=crypto.randomUUID();
  const title=`${userName(input.requesterId)} → ${userName(input.recipientId)}: ${input.question.replace(/\s+/g," ").slice(0,60)}`;
  withOwnerChatCreation(origin.created_by,()=>{
    // branch_of_chat_id держит связь с родительским чатом; тип сессии от этого
    // не зависит — child определяется по call_role_id (chatSessionModel.ts:85),
    // а parent_session_id выводится из той же связи (:136).
    db.prepare("INSERT INTO chats(id,title,kind,created_by,parent_chat_id,branch_of_chat_id,branch_of_message_id,call_role_id,call_state) VALUES(?,?,?,?,?,?,?,?,'open')")
      .run(chatId,title,origin.kind,origin.created_by,input.originChatId,input.originChatId,input.originMessageId??null,input.recipientId);
    // Участники — только роли (владелец 29.11.2026): владелец смотрит через
    // всеобъемлющий доступ, в составе сессии его нет.
    for(const member of new Set([input.requesterId,input.recipientId]))
      db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(chatId,member);
    db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES(?,?,?,'chat',?)")
      .run(questionMessageId,input.requesterId,input.question,chatId);
  });
  announce(chatId,questionMessageId);
  return {chatId,questionMessageId};
}

/** Создать независимую сессию и начать в ней живой ход. */
export function openRoleCallRoom(input: DelegatedSessionInput): RoleCallRoom | undefined {
  const created=createDelegatedSession(input);
  if(!created)return undefined;
  const {chatId,questionMessageId}=created;
  const recipientName=userName(input.recipientId);
  const replyId = crypto.randomUUID();
  const live = startLiveTurn({
    chatId,
    userId: input.recipientId,
    name: recipientName,
    triggerMessageId: questionMessageId,
    messageId: replyId,
    audience: () => memberIds(chatId),
  });
  let finished = false;
  return {
    chatId,
    questionMessageId,
    onEvent: (event) => live.onEvent(event),
    close: (state) => {
      // Статус комнаты для боковой панели сессии: «завершена» — выжимка ушла
      // в главную сессию, «сбой» — ход роли не состоялся. Владелец 20.11.2026:
      // Дочерний тред завершает работу после отчёта родителю и уходит в архив; история остаётся.
      try {
        db.transaction(() => {
          db.prepare("UPDATE chats SET call_state=?, closed_at=COALESCE(closed_at, datetime('now')), archived_at=COALESCE(archived_at, datetime('now')) WHERE id=?")
            .run(state, chatId);
          // Канон 02.12.2026 §3: завершённый дочерний тред уходит в архив;
          // история остаётся. Иначе child висят active после закрытия
          // родителя (аудит 02.12.2026, п. 4).
          db.prepare("UPDATE sessions SET status='archived', updated_at=datetime('now') WHERE id=? AND status<>'archived'")
            .run(sessionIdOfChat(chatId));
        })();
        broadcastToUsers(memberIds(chatId), {type: "chat:room_closed", chat_id: chatId});
      } catch (error) {
        console.warn("[role-call-room] статус комнаты не обновлён:", error instanceof Error ? error.message : String(error));
      }
    },
    finish: (text, failed) => {
      if (finished) return;
      finished = true;
      let saved: string | null = null;
      try {
        if (!failed) live.replaceFinalText(text);
        const steps = live.finish({ deferAnnounce: true });
        db.prepare(
          "INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id, steps, reply_to_message_id, stop_reason) VALUES (?, ?, ?, 'chat', ?, ?, ?, ?)",
        ).run(replyId, input.recipientId, text, chatId, steps ? JSON.stringify(trimThinkingItems(steps)) : null, questionMessageId, failed ? "error" : null);
        db.prepare("UPDATE chats SET updated_at = datetime('now') WHERE id = ?").run(chatId);
        saved = replyId;
        announce(chatId, replyId);
      } finally {
        live.finish({ deferAnnounce: true });
        live.announceEnd(saved);
      }
    },
  };
}
