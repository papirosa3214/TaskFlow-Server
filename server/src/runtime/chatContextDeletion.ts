import { activeSessionIdOf, sessionWorkspaceKey } from "../lib/chatSessionModel.js";
// Удаление сообщения в чате убирает его и из контекста роли (владелец 19.11.2026).
//
// Файл сессии не переписывается: журнал append-only. В конец ветки идут
// branch-local правки `context_edit` с replacement=null — сборщик контекста
// выкидывает запись, а владелец в интерфейсе видит полную историю.
//
// Удаляем смысловой ход целиком: запись владельца с маркером сообщения и весь
// ход роли после него (круги инструментов, уточнения steer) — до следующего
// настоящего сообщения владельца. Пары
// «вызов ↔ результат» иначе остались бы разорванными и провайдер отверг бы
// запрос.
//
// Находим ход по ТОЧНОМУ id сообщения-триггера: в журнале он лежит в самом
// промпте хода (`Отвечаешь на сообщение <id>;` у роли, `"reply_to":"<id>"` у
// Помощника — так его кладёт routes/chats.ts). Текстовое совпадение не
// используется: короткое «да» нашлось бы в чужом ответе.
//
// Если роль сейчас отвечает (взяла замок), правка откладывается: в файл
// параллельно с ходом не пишем. Очередь живёт в таблице
// `chat_context_deletions`, а не в памяти: рестарт сервера её не теряет, и на
// старте правка догоняется. Строка снимается только после успешной записи.

import { SessionManager } from "@earendil-works/pi-coding-agent";
import crypto from "node:crypto";
import db from "../db.js";
import {
  acquireChatRoleLock,
  beginChatContextEdit,
  endChatContextEdit,
  listChatSessionsByChat,
  releaseChatRoleLock,
} from "./chatSession.js";
import { chatSessionCwd, sessionPath } from "./roleHome.js";
import { resolveChatWorkspace } from "../lib/chatWorkspace.js";

export interface ChatContextDeletion {
  /** id сообщения из chat_messages, которое удалили. */
  id: string;
  /** Кто написал: вопрос владельца или ответ роли. */
  role?: "owner" | "role";
  /**
   * id сообщения-триггера, на которое отвечал ответ роли
   * (`chat_messages.reply_to_message_id`). У вопроса владельца триггер — его
   * собственный id, поэтому здесь не нужен.
   */
  replyTo?: string | null;
}

export interface ChatSessionLike {
  sessionManager?: any;
  agent?: any;
}

export function entryMessage(entry: any): any {
  return entry?.type === "message" ? entry.message : null;
}

export function messageText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block: any) => block?.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text)
    .join("\n");
}

/**
 * id сообщения чата, на которое отвечает эта user-запись журнала. Именно так
 * его кладёт routes/chats.ts: у роли — строкой `Отвечаешь на сообщение <id>;`,
 * у Помощника — полем `reply_to` во входном JSON. Нет маркера — запись не
 * начинает ход (уточнение steer внутри хода).
 */
export function triggerMessageId(text: string): string | null {
  if (!text) return null;
  const marker = text.match(/Отвечаешь на сообщение\s+([^\s;]+)\s*;/);
  if (marker) return marker[1];
  const replyTo = text.match(/"reply_to"\s*:\s*"([^"]+)"/);
  return replyTo ? replyTo[1] : null;
}

/** Отвечает ли эта user-запись на сообщение с таким id. */
export function answersMessage(text: string, id: string): boolean {
  return triggerMessageId(text) === id;
}

/**
 * Какие записи ветки надо убрать из контекста.
 * `deletions === null` — «удалить всё»: все записи до текущего места.
 */
export function chatContextEntryIds(
  manager: any,
  deletions: ChatContextDeletion[] | null,
): string[] {
  const branch: any[] = manager.getBranch();
  const entries = branch.filter((entry) => entry?.type === "message");
  if (!deletions) return entries.map((entry) => entry.id);

  const triggers = new Set<string>();
  for (const item of deletions) {
    if (!item?.id) continue;
    const trigger = item.role === "role" ? item.replyTo ?? null : item.id;
    if (trigger) triggers.add(trigger);
  }
  if (!triggers.size) return [];

  const targets = new Set<string>();
  entries.forEach((entry, index) => {
    const message = entryMessage(entry);
    if (!message || message.role !== "user") return;
    const trigger = triggerMessageId(messageText(message));
    if (!trigger || !triggers.has(trigger)) return;
    // Ход целиком: до следующего настоящего сообщения владельца. Внутри хода
    // снимаются и круги инструментов, и уточнения steer: маркера триггера у
    // них нет, значит новый ход они не начинают.
    for (let i = index; i < entries.length; i += 1) {
      const following = entryMessage(entries[i]);
      if (
        i > index &&
        following?.role === "user" &&
        triggerMessageId(messageText(following))
      )
        break;
      targets.add(entries[i].id);
    }
  });
  return [...targets];
}

/**
 * Убрать выжимку из контекста. `context_edit` на compaction не
 * распространяется — сборщик контекста берёт последнюю compaction и читает её
 * `summary`. Поэтому старую выжимку перекрывает новая пустая запись: её
 * `firstKeptEntryId` — она сама, прежней истории за ней нет.
 */
function dropCompaction(manager: any): boolean {
  const branch: any[] = manager.getBranch?.() ?? [];
  if (!branch.some((entry) => entry?.type === "compaction")) return false;
  manager.appendCompaction("", null, 0, undefined, true);
  return true;
}

/** Применить правки к сессии. `ok` — все записи убраны, строку очереди можно снимать. */
export function applyChatContextDeletion(
  session: ChatSessionLike,
  deletions: ChatContextDeletion[] | null,
): { entries: string[]; edits: number; ok: boolean } {
  const manager = (session as any)?.sessionManager;
  if (!manager) return { entries: [], edits: 0, ok: false };
  const entries = chatContextEntryIds(manager, deletions);
  let edits = 0;
  let ok = true;
  for (const entry of entries) {
    try {
      manager.appendContextEdit(entry, null);
      edits += 1;
    } catch (error) {
      ok = false;
      console.warn(
        "[chat] не удалось убрать запись из контекста роли:",
        entry,
        error instanceof Error ? error.message : error,
      );
    }
  }
  if (deletions === null) {
    try {
      if (dropCompaction(manager)) edits += 1;
    } catch (error) {
      ok = false;
      console.warn(
        "[chat] не удалось убрать выжимку из контекста роли:",
        error instanceof Error ? error.message : error,
      );
    }
  }
  return { entries, edits, ok };
}

export function roleKeyFromUserId(userId: string): string {
  if (userId === "u-secretary") return "secretary";
  return userId.startsWith("role_") ? userId.slice("role_".length) : userId;
}

/**
 * Открыть журнал сессии роли только ради правки контекста: агент не создаётся,
 * модель не поднимается.
 */
export async function openChatRoleSession(
  chatId: string | number,
  roleUserIdValue: string,
  sessionId: string,
): Promise<any | null> {
  try {
    const role = roleKeyFromUserId(roleUserIdValue);
    const thread = String(chatId);
    const active = activeSessionIdOf(thread);
    const key = active ? sessionWorkspaceKey(thread,active) : thread;
    const cwd = resolveChatWorkspace(thread)?.cwd ?? chatSessionCwd(role,thread,key);
    // Opening the exact provider ID is read-only until the caller applies the deletion.
    const sessionDirectory = sessionPath(role,key,thread);
    const known = (await SessionManager.list(cwd, sessionDirectory)).find(
      (item: any) => item.id === sessionId,
    );
    if (!known) return null;
    const sessionManager = SessionManager.open(known.path, sessionDirectory, cwd);
    return { sessionManager };
  } catch (error) {
    console.warn(
      "[chat] не удалось открыть журнал сессии для правки контекста:",
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

// ── Очередь отложенных правок ───────────────────────────────────────────────
//
// Роль занята ходом — в файл параллельно не пишем. Очередь лежит в таблице
// `chat_context_deletions` (миграция 229): рестарт сервера её не теряет, а
// строка снимается только после успешной записи в журнал. `deletions = null`
// («удалить всё») хранится как null, а не пустым списком: пустой список
// означал бы «не удалять ничего».

/** После стольких неудачных попыток строку оставляем в таблице, но больше не
 *  трогаем до рестарта: сессия могла уехать (/new-session), и вечный тик по
 *  одной строке — тихая утечка. Снимаем её только успешной записью. */
const MAX_PENDING_ATTEMPTS = 30;
const FLUSH_INTERVAL_MS = 2_000;

interface PendingDeletion {
  id: string;
  chatId: string;
  roleId: string;
  sessionId: string;
  deletions: ChatContextDeletion[] | null;
  attempts: number;
}

let timer: ReturnType<typeof setInterval> | null = null;

export function pendingChatContextDeletions(): number {
  const row = db
    .prepare("SELECT COUNT(*) AS total FROM chat_context_deletions")
    .get() as { total: number };
  return Number(row?.total ?? 0);
}

/** Положить отложенную правку в таблицу. `deletions = null` — «удалить всё». */
export function enqueuePendingChatContextDeletion(
  chatId: string,
  roleId: string,
  sessionId: string,
  deletions: ChatContextDeletion[] | null,
): void {
  db.prepare(
    "INSERT INTO chat_context_deletions(id, chat_id, payload, created_at) " +
      "VALUES (?, ?, ?, datetime('now'))",
  ).run(
    crypto.randomUUID(),
    chatId,
    JSON.stringify({ roleId, sessionId, deletions, attempts: 0 }),
  );
}

function readPending(): PendingDeletion[] {
  const rows = db
    .prepare(
      "SELECT id, chat_id, payload FROM chat_context_deletions ORDER BY created_at, rowid",
    )
    .all() as Array<{ id: string; chat_id: string; payload: string }>;
  const items: PendingDeletion[] = [];
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload) as any;
      items.push({
        id: row.id,
        chatId: String(row.chat_id ?? ""),
        roleId: String(payload.roleId ?? ""),
        sessionId: String(payload.sessionId ?? ""),
        deletions: payload.deletions === null ? null : (payload.deletions as ChatContextDeletion[]),
        attempts: Number(payload.attempts ?? 0),
      });
    } catch {
      /* битую строку не разобрать — снимаем, чтобы не крутилась вечно */
      db.prepare("DELETE FROM chat_context_deletions WHERE id = ?").run(row.id);
    }
  }
  return items;
}

function removePending(id: string): void {
  db.prepare("DELETE FROM chat_context_deletions WHERE id = ?").run(id);
}

function bumpPendingAttempts(item: PendingDeletion): void {
  db.prepare("UPDATE chat_context_deletions SET payload = ? WHERE id = ?").run(
    JSON.stringify({
      roleId: item.roleId,
      sessionId: item.sessionId,
      deletions: item.deletions,
      attempts: item.attempts + 1,
    }),
    item.id,
  );
}

function stopTimer(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

/**
 * Правка журнала под тем же замком, что у хода (ревью 19.11.2026). Проверка
 * `isChatRoleLocked` без захвата оставляла гонку: ход поднимался между
 * проверкой и `appendContextEdit` и писал в тот же журнал параллельно —
 * правка уходила в ветку-сестру. Замок берём синхронно на всю правку, включая
 * открытие журнала; ход этой пары в это время ждёт (см. startChatRun).
 *
 * `taken = false` — роль занята ходом: правку откладываем, ход не трогаем.
 */
export async function withChatContextEditLock<T>(
  chatId: string,
  roleId: string,
  work: () => Promise<T>,
): Promise<{ taken: false } | { taken: true; value: T }> {
  if (!acquireChatRoleLock(chatId, roleId)) return { taken: false };
  beginChatContextEdit(chatId, roleId);
  try {
    return { taken: true, value: await work() };
  } finally {
    endChatContextEdit(chatId, roleId);
    releaseChatRoleLock(chatId, roleId);
  }
}

/** Одна отложенная правка: открыть журнал и применить. `null` — не вышло. */
async function applyPendingDeletion(item: PendingDeletion): Promise<number | null> {
  const session = item.sessionId
    ? await openChatRoleSession(item.chatId, item.roleId, item.sessionId)
    : null;
  if (!session) return null;
  const result = applyChatContextDeletion(session, item.deletions);
  return result.ok ? result.edits : null;
}

/** Выполнить отложенные правки, у которых роль уже освободилась. */
export async function flushPendingChatContextDeletions(): Promise<number> {
  let done = 0;
  for (const item of readPending()) {
    if (item.attempts >= MAX_PENDING_ATTEMPTS) continue;
    const applied = await withChatContextEditLock(item.chatId, item.roleId, () =>
      applyPendingDeletion(item),
    );
    // Ход держит слот — ждём его конца, строку не трогаем.
    if (!applied.taken) continue;
    if (applied.value === null) {
      bumpPendingAttempts(item);
      continue;
    }
    removePending(item.id);
    done += applied.value;
  }
  if (pendingChatContextDeletions() === 0) stopTimer();
  return done;
}

function ensureTimer(): void {
  if (timer) return;
  timer = setInterval(() => {
    void flushPendingChatContextDeletions().catch((error) => {
      console.warn("[chat] очередь чистки контекста не прошла:", error);
    });
  }, FLUSH_INTERVAL_MS);
  (timer as any).unref?.();
}

/** Догнать очередь после рестарта: таблица переживает процесс. */
export function startPendingChatContextDeletions(): void {
  if (pendingChatContextDeletions() === 0) return;
  ensureTimer();
  void flushPendingChatContextDeletions().catch((error) => {
    console.warn("[chat] догон очереди чистки контекста не прошёл:", error);
  });
}

/**
 * Учесть удаление сообщений чата в контексте роли. Никогда не бросает: удаление
 * в интерфейсе уже состоялось, журнал контекста догоняет.
 */
export async function scheduleChatContextDeletion(
  chatId: string | number,
  deletions: ChatContextDeletion[] | null,
): Promise<{ edits: number; queued: number }> {
  const chatKey = String(chatId);
  let edits = 0;
  let queued = 0;
  const queue = (roleId: string, sessionId: string): void => {
    enqueuePendingChatContextDeletion(chatKey, roleId, sessionId, deletions);
    queued += 1;
    ensureTimer();
  };
  try {
    const sessions = listChatSessionsByChat(chatKey);
    for (const row of sessions as any[]) {
      const roleId = String(row.role_id);
      const sessionId = String(row.pi_session_id ?? "");
      if (!sessionId) continue;
      // Замок берём на время правки, а не просто смотрим на него: иначе ход
      // успевал подняться между проверкой и записью и писал в тот же журнал
      // (ревью 19.11.2026). Занято — откладываем как есть (null остаётся null:
      // «удалить всё»).
      const applied = await withChatContextEditLock(chatKey, roleId, async () => {
        const session = await openChatRoleSession(chatKey, roleId, sessionId);
        if (!session) return null;
        const result = applyChatContextDeletion(session, deletions);
        return result.ok ? result.edits : null;
      });
      if (!applied.taken || applied.value === null) {
        queue(roleId, sessionId);
        continue;
      }
      edits += applied.value;
    }
  } catch (error) {
    console.warn(
      "[chat] чистка контекста после удаления сообщений не прошла:",
      error instanceof Error ? error.message : error,
    );
  }
  return { edits, queued };
}
