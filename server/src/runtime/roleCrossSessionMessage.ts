/**
 * Обращение роли к роли — через сессии (владелец 29.10.2026).
 *
 * Переписка роли с ролью — постоянный тред пары (владелец 29.11.2026). Схема:
 *
 *   1. Вопрос уходит в ПОСТОЯННУЮ сессию адресата (его личку). Там он
 *      лежит обычным сообщением: адресат читает его как входящее, работает
 *      и отвечает там же; владелец (он участник лички) это видит.
 *   2. В сессии отправителя появляется КАРТОЧКА обращения: «кто кому»,
 *      вопрос (под шевроном), статус, кнопка «Остановить». Само сообщение
 *      в сессии отправителя не дублируется — вопрос представлен карточкой.
 *   3. Ответ адресата закрывает карточку в сессии отправителя.
 *
 * Почему сервер пишет сообщение сам, а не роль через HTTP: отправитель не
 * участник лички адресата (иначе роли читали бы чужие переписки), а
 * сообщение от роли в чужой личке — обычное дело.
 */
import crypto from "node:crypto";
import db from "../db.js";
import { ensureDirectRoom, ensurePersonalRoom } from "../lib/chatRooms.js";
import { registerCrossSessionOrigin } from "./chatCoordination.js";
import { onCoordinationAnswered } from "./coordinationAnswerBus.js";
import { recordDurableDelivery } from "./chatSession.js";
import { enqueueMessageDelivery } from "./chatQueue.js";
import { activeVoiceCallId } from "../lib/voiceCallRegistry.js";
import { claimExchange, noticeDiscussionStop } from "../lib/discussionBudget.js";
import { activeRun, finishRun, startRun, waitRun } from "../lib/runRegistry.js";

export type CrossSessionPost = {
  /** Учётка отправителя (роль). */
  senderId: string;
  /** Сессия отправителя — там живёт карточка обращения. */
  senderChatId: string;
  /** Учётка адресата. */
  recipientId: string;
  /** Текст вопроса. */
  text: string;
  /** Счётчик цепочки вопросов (лимит переходов между ролями). */
  hop?: number;
};

export type CrossSessionPostResult = {
  /** id сообщения-вопроса в сессии вызова адресата. */
  questionId: string;
  /** Новая сессия адресата для этого вызова. */
  roomId: string;
  /** id строки очереди доставки. */
  queueRowId: string;
  /** Поднимать ли ход адресату (false — лимит обмена, письмо лежит в треде). */
  woken: boolean;
  /** Строка реестра исполнения — RoleCall связан с обсуждением (§8). */
  runId?: string;
  discussionId?: string;
};

/**
 * Отправить вопрос роли в её личку и завести карточку
 * обращения в сессии отправителя.
 */
export function postToRoleSession(input: CrossSessionPost): CrossSessionPostResult {
  // Владелец 29.11.2026: переписка ролей живёт в постоянной паре-треде
  // (room_kind='dm'), а не в личном чате адресата. Личный чат — только
  // владелец ↔ роль; чужие вопросы туда не сваливаются.
  const roomId = ensureDirectRoom(input.senderId, input.recipientId);
  if (!roomId)
    throw new Error("Не удалось открыть тред ролей");
  const questionId = crypto.randomUUID();
  db.prepare(
    "INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES(?,?,?,'chat',?)",
  ).run(questionId, input.senderId, input.text, roomId);
  // Исток: вопрос пришёл из сессии отправителя — карточка живёт там.
  registerCrossSessionOrigin(questionId, input.senderChatId, input.senderId);
  // Лимит обмена (владелец 29.11.2026, спека v1.2 §8): роли не должны
  // переписываться по кругу. Обсуждение пары ведёт счётчик обменов с лимитом
  // по режиму; за пределами лимита письмо остаётся в треде, но ход адресату
  // не поднимаем, а причину отдаём служебной строкой. Новое сообщение
  // владельца закрывает обсуждение — следующий круг начнётся с чистым счётом.
  const claim = claimExchange(roomId, "question", { anchorMessageId: questionId, startedBy: input.senderId });
  if (!claim.allowed) {
    noticeDiscussionStop(roomId, claim);
    db.prepare("UPDATE chats SET updated_at=datetime('now') WHERE id=?").run(roomId);
    return { questionId, roomId, queueRowId: "", woken: false };
  }
  // RoleCall — запись обсуждения (§8): каждый вызов роли живёт в реестре
  // исполнения и знает своё обсуждение, а не только чат.
  const call = startRun({
    kind: "role_call",
    chatId: roomId,
    roleId: input.recipientId,
    discussionId: claim.discussion_id,
    triggerMessageId: questionId,
  });
  const deliveryId = `cross-session:${questionId}`;
  const durable = recordDurableDelivery({
    chatId: roomId,
    roleId: input.recipientId,
    deliveryId,
    messageId: questionId,
    payload: {
      triggerMessageId: questionId,
      text: input.text,
      hop: input.hop ?? 0,
      mode: "work",
    },
  });
  // Запуск ждёт ответа адресата: доставку поднимает отдельная сессия, а сам
  // RoleCall виден владельцу как «ждёт» — это и есть waiting из §8.
  waitRun(call.run.id, `ждёт ответа: ${input.recipientId}`);
  return { questionId, roomId, queueRowId: durable.id, woken: true, runId: call.run.id, discussionId: claim.discussion_id };
}

/** Поднять доставку в независимой сессии вызова. */
export async function startRoleSessionDelivery(input: {
  roomId: string;
  recipientId: string;
  queueRowId: string;
}): Promise<void> {
  const { recoverAgentDelivery } = await import("../routes/chats.js");
  const result=await recoverAgentDelivery({
    chatId: input.roomId,
    roleId: input.recipientId,
    queueRowId: input.queueRowId,
  });
  // Реестр: исполнение вызова закрывается его исходом, повтор ничего не меняет.
  const queued = db.prepare("SELECT message_id FROM chat_message_queue WHERE id=?").get(input.queueRowId) as { message_id: string | null } | undefined;
  if (result.status === "done" || result.status === "failed") {
    const run = activeRun(input.roomId, queued?.message_id ?? null, input.recipientId);
    if (run) finishRun(run.id, { status: result.status === "done" ? "completed" : "failed" });
  } else {
    // Доставка взялась не сразу (очередь занята) — исполнение честно ждёт, а
    // не «идёт»: иначе после перезапуска сервер решил бы, что ход уже начался.
    const run = activeRun(input.roomId, queued?.message_id ?? null, input.recipientId);
    if (run && run.status !== "waiting") waitRun(run.id, "ждёт очереди адресата");
  }
  if(result.status==="done" || result.status==="failed"){
    db.prepare("UPDATE chats SET call_state=?,closed_at=COALESCE(closed_at,datetime('now')) WHERE id=? AND call_role_id=?")
      .run(result.status==="done"?"finished":"failed",input.roomId,input.recipientId);
  }
}

/**
 * Ответ адресата будит спросившую роль (владелец 11.11.2026).
 *
 * Раньше ответ только закрывал карточку в сессии отправителя, хода ему не
 * поднимал: Помощник спросил Инженера .110, тот ответил, а Помощник так и
 * остался на «ждём». Вызов роли (`roleCallTool`) будил всегда — теперь
 * и обращение через сессию: ответ ложится в сессию отправителя сообщением,
 * строка очереди поднимает ему ход. Повтор того же ответа отсекается по
 * delivery_id.
 */
type WakeLauncher = (input: { chatId: string; roleId: string; queueRowId: string }) => void;
let wakeLauncher: WakeLauncher = (input) => {
  void import("../routes/chats.js")
    .then(({ recoverAgentDelivery }) => recoverAgentDelivery(input))
    .catch((error) => console.warn("[cross-session] ход отправителя не поднялся:", error));
};
/** Подмена запуска хода (тесты). */
export function setCrossSessionWakeLauncher(fn: WakeLauncher): void {
  wakeLauncher = fn;
}

// Подписка идёт через листовой реестр (coordinationAnswerBus.ts), а не через
// chatCoordination: раньше цикл chatCoordination ↔ этот файл заставлял читать
// answerListeners до инициализации и серверный граф падал с
// «Cannot access 'answerListeners' before initialization» (11–12.11.2026).
onCoordinationAnswered(({ deliveryKey, questionId, recipientId, answer }) => {
  if (!deliveryKey.startsWith("cross-session:")) return;
  const question = db
    .prepare(
      "SELECT json_extract(steps,'$.coordination_origin.chat_id') AS chat, json_extract(steps,'$.coordination_origin.requester_id') AS requester, chat_id AS child_chat, text FROM chat_messages WHERE id=? AND json_valid(steps)",
    )
    .get(questionId) as { chat: string | null; requester: string | null; child_chat:string; text: string } | undefined;
  if (!question?.chat || !question.requester) return;
  db.prepare("UPDATE chats SET call_state='finished',closed_at=COALESCE(closed_at,datetime('now')) WHERE id=? AND COALESCE(branch_of_chat_id,parent_chat_id)=? AND call_role_id=?")
    .run(question.child_chat,question.chat,recipientId);
  const requester = db.prepare("SELECT type FROM users WHERE id=?").get(question.requester) as { type: string } | undefined;
  if (requester?.type !== "ai") return;
  const recipientName =
    (db.prepare("SELECT name FROM users WHERE id=?").get(recipientId) as { name: string } | undefined)?.name ?? recipientId;
  const deliveryId = `cross-session-answer:${questionId}`;
  const known = db
    .prepare("SELECT 1 FROM chat_message_queue WHERE chat_id=? AND role_id=? AND delivery_id=?")
    .get(question.chat, question.requester, deliveryId);
  if (known) return;
  // Ответ уже лежит карточкой в сессии спросившего; второй копии его
  // сообщением не пишем (владелец 20.11.2026, дубль в ленте). Ход поднимает
  // строка очереди, которая ссылается на сам ответ адресата.
  const reply = db
    .prepare("SELECT id FROM chat_messages WHERE chat_id=? AND from_user_id=? AND reply_to_message_id=? ORDER BY rowid DESC LIMIT 1")
    .get(question.child_chat, recipientId, questionId) as { id: string } | undefined;
  if (!reply) return;
  const messageId = reply.id;
  // Защита от пинг-понга: ответ будит спросившего, пока в обсуждении есть
  // свободный обмен (лимит режима, см. lib/discussionBudget.ts).
  const claim = claimExchange(question.child_chat, "question", { anchorMessageId: messageId, startedBy: recipientId });
  if (!claim.allowed) { noticeDiscussionStop(question.child_chat, claim); return; }
  const queued = enqueueMessageDelivery({
    chatId: question.chat,
    roleId: question.requester,
    deliveryId,
    messageId,
    payload: { mode: "work", hop: 0 },
  });
  if (activeVoiceCallId(question.chat)) return;
  wakeLauncher({ chatId: question.chat, roleId: question.requester, queueRowId: queued.id });
});
