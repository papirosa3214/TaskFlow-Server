import { backgroundJobs } from "./backgroundJobsLive.js";
import db from "../db.js";
import { broadcastToUsers } from "../ws.js";
import { roomAudience } from "../lib/chatAudience.js";
import { liveTurnsOfChat, onLiveTurnEnd } from "./chatLiveTurn.js";

// Отложенные сообщения владельца (12.11.2026, как в T3 Code). Пока роль в
// чате отвечает, новое сообщение владельца не прерывает ход, а встаёт в
// очередь: в ленте его нет, оно лежит в chat_queued_messages. Ход
// закончился — совместимые накопленные сообщения уходят одним ходом. «Отправить сейчас» вставляет его в текущий
// ход (подмешивание), «Убрать» отменяет.
//
// Здесь — хранилище, статус для клиента и разгрузка очереди. Саму отправку
// делает маршрут сообщений (routes/chats.ts): он регистрирует releaser,
// чтобы отложенное сообщение шло ровно тем же путём, что обычное.

export interface QueuedRow {
  message_id: string;
  chat_id: string;
  user_id: string;
  text: string;
  body_json: string;
  idempotency_key: string | null;
  created_at: string;
}

export interface ComposerRunning {
  chat_id: string;
  role_id: string;
  name: string;
  title: string | null;
  state: "working" | "waiting" | "done";
}

export interface ComposerStatus {
  queued: Array<{ message_id: string; text: string; created_at: string }>;
  running: ComposerRunning[];
}

/** Как давно закончившийся дочерний запуск ещё показывается как «done». */
const DONE_VISIBLE_SEC = 5;

export function enqueueQueued(row: Omit<QueuedRow, "created_at">): void {
  db.prepare(
    `INSERT INTO chat_queued_messages (message_id, chat_id, user_id, text, body_json, idempotency_key)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(row.message_id, row.chat_id, row.user_id, row.text, row.body_json, row.idempotency_key);
}

export function queuedOfChat(chatId: string): QueuedRow[] {
  return db
    .prepare("SELECT * FROM chat_queued_messages WHERE chat_id = ? ORDER BY rowid")
    .all(chatId) as QueuedRow[];
}

export function queuedByKey(chatId: string, key: string): QueuedRow | undefined {
  return db
    .prepare("SELECT * FROM chat_queued_messages WHERE chat_id = ? AND idempotency_key = ?")
    .get(chatId, key) as QueuedRow | undefined;
}

export function queuedById(chatId: string, messageId: string): QueuedRow | undefined {
  return db
    .prepare("SELECT * FROM chat_queued_messages WHERE chat_id = ? AND message_id = ?")
    .get(chatId, messageId) as QueuedRow | undefined;
}

/** Забрать строку из очереди; true — это сделали мы (повторный забор — false). */
export function takeQueued(chatId: string, messageId: string): boolean {
  return db.prepare("DELETE FROM chat_queued_messages WHERE chat_id = ? AND message_id = ?").run(chatId, messageId).changes > 0;
}

/** Дочерние запуски, начатые из этого чата: комнаты вызовов роли и назначения. */
export function runningOfChat(chatId: string): ComposerRunning[] {
  const out: ComposerRunning[] = [];
  const rooms = db
    .prepare(
      `SELECT c.id, c.title, c.call_role_id AS role_id, c.call_state AS state, c.closed_at,
              COALESCE(u.name, c.call_role_id) AS name
         FROM chats c LEFT JOIN users u ON u.id = c.call_role_id
        WHERE COALESCE(c.branch_of_chat_id, c.parent_chat_id) = ? AND c.call_role_id IS NOT NULL
        ORDER BY c.created_at`,
    )
    .all(chatId) as Array<{ id: string; title: string | null; role_id: string; state: string | null; closed_at: string | null; name: string }>;
  for (const room of rooms) {
    const live = liveTurnsOfChat(room.id).some((t) => t.user_id === room.role_id);
    if (!room.closed_at && (room.state === "open" || room.state === null)) {
      out.push({ chat_id: room.id, role_id: roleKey(room.role_id), name: room.name, title: room.title, state: live ? "working" : "waiting" });
    } else if (room.state !== "open" && room.state !== null && room.closed_at && recently(room.closed_at)) {
      out.push({ chat_id: room.id, role_id: roleKey(room.role_id), name: room.name, title: room.title, state: "done" });
    }
  }
  const children = db
    .prepare(
      `SELECT c.talk_chat_id AS chat_id, c.role_id, c.status, c.updated_at, c.title,
              (SELECT title FROM subtasks WHERE id = c.slot_id) AS slot_title,
              COALESCE(u.name, c.role_id) AS name
         FROM chat_child_sessions c LEFT JOIN users u ON u.id = c.role_id
        WHERE c.parent_chat_id = ? AND c.status IN ('assigned','delivered','waiting','answered')
        ORDER BY c.created_at`,
    )
    .all(chatId) as Array<{ chat_id: string; role_id: string; status: string; updated_at: string; title: string | null; slot_title: string | null; name: string }>;
  for (const child of children) {
    const title = child.slot_title ?? child.title;
    if (child.status === "answered") {
      if (recently(child.updated_at)) out.push({ chat_id: child.chat_id, role_id: roleKey(child.role_id), name: child.name, title, state: "done" });
    } else {
      out.push({ chat_id: child.chat_id, role_id: roleKey(child.role_id), name: child.name, title, state: child.status === "waiting" ? "waiting" : "working" });
    }
  }
  return out;
}

function recently(sqliteTime: string): boolean {
  const ms = Date.parse(sqliteTime.includes("T") ? sqliteTime : sqliteTime.replace(" ", "T") + "Z");
  return Number.isFinite(ms) && Date.now() - ms < DONE_VISIBLE_SEC * 1000;
}

/** «role_builder» → «builder»: клиент показывает роль по ключу. */
function roleKey(userId: string): string {
  const key = (db.prepare("SELECT role_key FROM users WHERE id = ?").get(userId) as { role_key: string | null } | undefined)?.role_key;
  return key || userId.replace(/^role_/, "");
}

export function composerStatus(chatId: string): ComposerStatus & { background: Array<{id:string; role:string; command:string; description?:string; state:string; stage:string; startedAt:number; durationMs:number|null; exitCode:number|null; machineId:string; cwd:string; bytes:number; truncated:boolean; tail:string; lastLine:string|null; lastActivityAt:number|null; progressPercent:number|null}> } {
  return {
    queued: queuedOfChat(chatId).map((q) => ({ message_id: q.message_id, text: q.text, created_at: q.created_at })),
    running: runningOfChat(chatId),
    background: backgroundJobs().listOngoing({ chatId, sinceMs: DONE_VISIBLE_SEC * 1000 }).map(({id, role, command, description, state, stage, startedAt, durationMs, exitCode, machineId, cwd, bytes, truncated, tail, lastLine, lastActivityAt, progressPercent}) => ({id, role, command, ...(description?{description}:{}), state, stage, startedAt, durationMs, exitCode, machineId, cwd, bytes, truncated, tail, lastLine, lastActivityAt, progressPercent})),
  };
}

const lastSignature = new Map<string, string>();

/** Сообщить участникам, что очередь или запуски чата поменялись. */
export function emitComposerStatus(chatId: string): void {
  try {
    lastSignature.set(chatId, JSON.stringify(composerStatus(chatId)));
    broadcastToUsers(roomAudience(chatId), { type: "chat.composer_status", chat_id: chatId });
  } catch (error) {
    console.warn("[chat-queued] не удалось разослать статус:", error instanceof Error ? error.message : error);
  }
}

interface Hooks {
  /** Идёт ли в чате (и его ветках) ход роли. */
  isBusy: (chatId: string) => boolean;
  /** Отправить отложенное ровно как обычное сообщение; false — не вышло. */
  release: (row: QueuedRow, steer: boolean) => Promise<boolean>;
  releaseBatch?: (rows: QueuedRow[]) => Promise<boolean>;
  batchKey?: (row: QueuedRow) => string;
}
let hooks: Hooks | null = null;
export function configureQueuedRelease(h: Hooks|null): Hooks|null { const previous=hooks;hooks=h;return previous; }

const releasing = new Set<string>();

/** Совместимые сообщения идут подряд: модель, режим и адресат не смешиваются. */
function queuedBatchKey(row:QueuedRow):string {
  try {
    const body=JSON.parse(row.body_json);
    const options=Object.fromEntries(Object.keys(body).sort().filter(k=>k!=="text" && k!=="attachment_ids").map(k=>[k,body[k]]));
    return JSON.stringify([row.user_id,options,hooks?.batchKey?.(row)??""]);
  } catch { return row.message_id; }
}

/** Выпустить накопленный совместимый префикс одним следующим ходом. */
export async function releaseNextQueued(chatId: string): Promise<boolean> {
  if (!hooks || releasing.has(chatId)) return false;
  const rows=queuedOfChat(chatId),first=rows[0];
  if (!first || hooks.isBusy(chatId)) return false;
  const batch:QueuedRow[]=[];
  const key=queuedBatchKey(first);
  for(const row of rows){
    if(queuedBatchKey(row)!==key || (batch.length>0 && row.text.trim().startsWith("/")))break;
    batch.push(row);
    if(row.text.trim().startsWith("/"))break;
  }
  releasing.add(chatId);
  try {
    if(batch.length<2 || !hooks.releaseBatch)return await sendQueuedUnlocked(first,false);
    // Сначала durable-приём, затем удаление входящих. Сбой не теряет пачку.
    const ok=await hooks.releaseBatch(batch);
    if(ok)db.transaction(()=>{for(const row of batch)takeQueued(chatId,row.message_id);})();
    emitComposerStatus(chatId);
    return ok;
  } catch(error){
    console.warn("[chat-queued] пачка не передана:",error instanceof Error?error.message:error);
    return false;
  } finally { releasing.delete(chatId); }
}

/** Отправить конкретное отложенное: steer — вставить в текущий ход. */
export async function sendQueued(row: QueuedRow, steer: boolean): Promise<boolean> {
  if(releasing.has(row.chat_id))return false;
  return sendQueuedUnlocked(row,steer);
}
async function sendQueuedUnlocked(row:QueuedRow,steer:boolean):Promise<boolean>{
  if (!hooks) return false;
  if (!takeQueued(row.chat_id, row.message_id)) return false;
  let ok = false;
  try {
    ok = await hooks.release(row, steer);
  } catch (error) {
    console.warn(`[chat-queued] отправка ${row.message_id} не удалась:`, error instanceof Error ? error.message : error);
  }
  emitComposerStatus(row.chat_id);
  return ok;
}

const timers = new Map<string, NodeJS.Timeout>();
/** Ход закончился: чуть подождать (ответ роли ещё ложится в историю) и выпустить. */
export function scheduleRelease(chatId: string, delayMs = 1500): void {
  if (timers.has(chatId)) return;
  const t = setTimeout(() => {
    timers.delete(chatId);
    void releaseNextQueued(chatId);
  }, delayMs);
  t.unref?.();
  timers.set(chatId, t);
}

/** Страховка и «живой» статус запусков: раз в несколько секунд. */
export function startQueuedSweeper(intervalMs = 4000): () => void {
  const offEnd = onLiveTurnEnd((turnChatId) => {
    const root = (db.prepare("SELECT COALESCE(branch_of_chat_id, parent_chat_id) AS root FROM chats WHERE id = ?").get(turnChatId) as { root: string | null } | undefined)?.root ?? turnChatId;
    scheduleRelease(root);
    emitComposerStatus(root);
  });
  const tick = () => {
    try {
      const chats = db.prepare("SELECT DISTINCT chat_id FROM chat_queued_messages").all() as Array<{ chat_id: string }>;
      for (const c of chats) scheduleRelease(c.chat_id, 0);
      // Запуски: рассылаем только когда картина поменялась.
      const watched = new Set<string>([...lastSignature.keys()]);
      for (const r of db.prepare("SELECT DISTINCT COALESCE(branch_of_chat_id, parent_chat_id) AS id FROM chats WHERE call_role_id IS NOT NULL AND call_state='open' AND COALESCE(branch_of_chat_id, parent_chat_id) IS NOT NULL").all() as Array<{ id: string }>) watched.add(r.id);
      for (const r of db.prepare("SELECT DISTINCT parent_chat_id AS id FROM chat_child_sessions WHERE status IN ('assigned','delivered','waiting')").all() as Array<{ id: string }>) watched.add(r.id);
      for (const id of watched) {
        const sig = JSON.stringify(composerStatus(id));
        if (sig !== lastSignature.get(id)) emitComposerStatus(id);
      }
    } catch (error) {
      console.warn("[chat-queued] обход не удался:", error instanceof Error ? error.message : error);
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return () => { clearInterval(timer); offEnd(); };
}
