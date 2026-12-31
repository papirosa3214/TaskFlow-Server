// Owner turns for the TaskFlow ACP stdio bridge.
//
// ACP addresses an ordinary thread by ID; the owner and secretary must be its
// active participants. Old clients retain their original thread ID.
// The durable chat queue owns FIFO/recovery; this route only accepts a turn,
// observes that turn and applies the existing owner-stop boundary on DELETE.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import crypto from "node:crypto";
import db from "../db.js";
import { ownerOrApiToken } from "../auth.js";
import { broadcastToUsers } from "../ws.js";
import { loadChatMessage } from "../lib/chatMessages.js";
import { recoverAgentDelivery } from "./chats.js";
import { cancelChatRunsFor, waitChatRunsIdle } from "../runtime/PiRuntimeAdapter.js";
import { applyOwnerBoundary, DEFAULT_STOP_WAIT_MS } from "../runtime/chatOwnerBoundary.js";
import {
  adoptChatSessionGeneration,
  recordDurableDelivery,
} from "../runtime/chatSession.js";
import {
  bumpChatGeneration,
  currentChatGeneration,
  fenceMessageDelivery,
  fencePairDeliveries,
  getMessageDelivery,
  type MessageDelivery,
} from "../runtime/chatQueue.js";
import {
  liveTurnsOfChat,
  stripQuickRepliesLine,
  unwrapRoleEnvelope,
} from "../runtime/chatLiveTurn.js";

// Deprecated fallback addresses only this existing ordinary thread; never creates it.
const LEGACY_ACP_THREAD_ID = "chat-secretary";
const OWNER_ID = "u1";
const SECRETARY_ID = "u-secretary";
const CLIENT_MESSAGE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_PROMPT_CHARS = 100_000;
const DEFAULT_POLL_MS = 250;
const HEARTBEAT_MS = 15_000;
// DELETE fences a picked delivery before deliverAgentReply has necessarily
// inserted its partial message. Keep the terminal closed until that save is
// observable (bounded by the same stop budget as the owner boundary).
const cancellationGrace = new Map<string, number>();
// A stable terminal cursor is greater than any practical text offset. It is
// deliberately independent from the final text length: a normalized final
// answer can be shorter than the live draft and must still advance the stream.
export const TASKFLOW_ACP_TERMINAL_SEQ = Number.MAX_SAFE_INTEGER - 1;

type TerminalStatus = "end_turn" | "cancelled" | "failed";

type AcpTerminal = {
  status: TerminalStatus;
  text: string;
  replyMessageId: string | null;
};

export interface TaskflowAcpRouteDeps {
  recoverDelivery?: typeof recoverAgentDelivery;
  cancelRuns?: typeof cancelChatRunsFor;
  waitIdle?: typeof waitChatRunsIdle;
  pollMs?: number;
  cancelReplyWaitMs?: number;
}

function secretaryRoomAvailable(chatId: string): boolean {
  const row = db.prepare(
    `SELECT c.id,
       (SELECT count(*) FROM chat_members m WHERE m.chat_id=c.id) AS member_count,
       EXISTS(
         SELECT 1 FROM chat_members m JOIN users u ON u.id=m.member_id
          WHERE m.chat_id=c.id AND m.member_id='u1'
            AND u.role='owner' AND u.type='human' AND COALESCE(u.archived,0)=0
       ) AS has_owner,
       EXISTS(
         SELECT 1 FROM chat_members m JOIN users u ON u.id=m.member_id
          WHERE m.chat_id=c.id AND m.member_id='u-secretary'
            AND u.type='ai' AND u.role_key='secretary' AND COALESCE(u.archived,0)=0
       ) AS has_secretary,
       EXISTS(SELECT 1 FROM roles r WHERE r.key='secretary' AND r.enabled=1) AS secretary_enabled
      FROM chats c
      WHERE c.id=? AND c.room_kind IS NULL
        AND c.archived_at IS NULL AND c.closed_at IS NULL`,
  ).get(chatId) as {
    id: string;
    member_count: number;
    has_owner: number;
    has_secretary: number;
    secretary_enabled: number;
  } | undefined;
  return !!row
    && row.member_count === 2
    && row.has_owner === 1
    && row.has_secretary === 1
    && row.secretary_enabled === 1;
}

function parseTurnBody(body: unknown): { prompt: string; clientMessageId: string; chatId: string } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length < 2 || keys.length > 3 || keys.some((key) => !["prompt","client_message_id","chat_id"].includes(key))) return null;
  if (typeof record.prompt !== "string" || typeof record.client_message_id !== "string") return null;
  const prompt = record.prompt.trim();
  const clientMessageId = record.client_message_id.trim();
  if (!prompt || prompt.length > MAX_PROMPT_CHARS) return null;
  if (!CLIENT_MESSAGE_ID_RE.test(clientMessageId)) return null;
  if (record.chat_id !== undefined && (typeof record.chat_id !== "string" || !record.chat_id.trim())) return null;
  return { prompt, clientMessageId, chatId: typeof record.chat_id === "string" ? record.chat_id.trim() : LEGACY_ACP_THREAD_ID };
}

function turnRow(turnId: string): MessageDelivery | undefined {
  return db.prepare(
    `SELECT * FROM chat_message_queue
      WHERE id=? AND role_id=? AND delivery_id LIKE 'acp:%'
        AND json_valid(payload_json) AND json_extract(payload_json,'$.source')='taskflow_acp'`,
  ).get(turnId, SECRETARY_ID) as MessageDelivery | undefined;
}

function ownerMessageId(row: MessageDelivery): string | null {
  if (!row.message_id) return null;
  const message = db.prepare(
    "SELECT id FROM chat_messages WHERE id=? AND chat_id=? AND from_user_id='u1'",
  ).get(row.message_id, row.chat_id) as { id: string } | undefined;
  return message?.id ?? null;
}

function publicStatus(row: MessageDelivery): "running" | TerminalStatus {
  if (row.status === "done") return "end_turn";
  if (row.status === "superseded") return "cancelled";
  if (row.status === "failed") return "failed";
  return "running";
}

function cleanRoleText(text: string): string {
  return unwrapRoleEnvelope(stripQuickRepliesLine(text)).trim();
}

function savedReply(row: MessageDelivery): { id: string; text: string; partial: boolean } | null {
  const triggerId = ownerMessageId(row);
  if (!triggerId) return null;
  const planned = db.prepare(
    `SELECT reply_message_id FROM chat_live_drafts
      WHERE chat_id=? AND role_id=? AND trigger_message_id=? AND reply_message_id IS NOT NULL
      ORDER BY started_at DESC, rowid DESC LIMIT 1`,
  ).get(row.chat_id, SECRETARY_ID, triggerId) as { reply_message_id: string } | undefined;
  if (planned) {
    const final = db.prepare(
      `SELECT id,text,COALESCE(partial,0) AS partial FROM chat_messages
        WHERE id=? AND chat_id=? AND from_user_id=? AND reply_to_message_id=?
          AND COALESCE(message_type,'text') <> 'system'
        LIMIT 1`,
    ).get(planned.reply_message_id, row.chat_id, SECRETARY_ID, triggerId) as { id: string; text: string; partial: number } | undefined;
    if (final) return { id: final.id, text: cleanRoleText(final.text), partial: final.partial === 1 };
  }
  // The main answer is inserted before any report-material cards. Taking the
  // first matching non-system secretary message avoids returning a later
  // widget/card as the ACP answer while still enforcing author, chat and reply
  // linkage when an older turn has no durable planned message id.
  const reply = db.prepare(
    `SELECT id,text,COALESCE(partial,0) AS partial FROM chat_messages
      WHERE chat_id=? AND from_user_id=? AND reply_to_message_id=?
        AND COALESCE(message_type,'text') <> 'system'
      ORDER BY rowid ASC LIMIT 1`,
  ).get(row.chat_id, SECRETARY_ID, triggerId) as { id: string; text: string; partial: number } | undefined;
  return reply ? { id: reply.id, text: cleanRoleText(reply.text), partial: reply.partial === 1 } : null;
}

function runningText(row: MessageDelivery): string {
  const triggerId = ownerMessageId(row);
  if (!triggerId) return "";
  const draft = db.prepare(
    `SELECT text FROM chat_live_drafts
      WHERE chat_id=? AND role_id=? AND trigger_message_id=?
      ORDER BY started_at DESC, rowid DESC LIMIT 1`,
  ).get(row.chat_id, SECRETARY_ID, triggerId) as { text: string } | undefined;
  const live = liveTurnsOfChat(row.chat_id).find(
    (turn) => turn.user_id === SECRETARY_ID && turn.trigger_message_id === triggerId,
  );
  const liveText = (live?.items ?? [])
    .filter((item) => item.kind === "text" && item.aside !== true)
    .map((item) => cleanRoleText(item.kind === "text" ? item.text : ""))
    .filter(Boolean)
    .join("\n\n");
  const draftText = draft ? cleanRoleText(draft.text) : "";
  // Live memory is fresher; the durable draft survives a process restart.
  return liveText.length >= draftText.length ? liveText : draftText;
}

function replyOutcome(reply: { partial: boolean } | null): TerminalStatus | null {
  return reply ? (reply.partial ? "cancelled" : "end_turn") : null;
}

function terminalOf(row: MessageDelivery, cancelReplyWaitMs: number): AcpTerminal | null {
  const reply = savedReply(row);
  const fallback = runningText(row);
  const persistedOutcome = replyOutcome(reply);
  if (row.status === "done") {
    cancellationGrace.delete(row.id);
    return reply
      ? { status: persistedOutcome!, text: reply.text, replyMessageId: reply.id }
      : {
          status: "failed",
          text: fallback || "Ход завершился без сохранённого ответа.",
          replyMessageId: null,
        };
  }
  if (row.status === "failed") {
    cancellationGrace.delete(row.id);
    return {
      status: "failed",
      text: reply?.text || fallback || "Ход завершился ошибкой.",
      replyMessageId: reply?.id ?? null,
    };
  }
  if (row.status === "superseded") {
    const cancellingSince = cancellationGrace.get(row.id);
    if (!reply && row.picked_at && cancellingSince !== undefined && Date.now() - cancellingSince < cancelReplyWaitMs) {
      return null;
    }
    cancellationGrace.delete(row.id);
    // A cancel can race the provider's successful final save. The persisted
    // non-partial answer is authoritative; delivery fencing must not erase it.
    if (reply && !reply.partial) {
      return { status: "end_turn", text: reply.text, replyMessageId: reply.id };
    }
    return {
      status: "cancelled",
      text: reply?.text || fallback,
      replyMessageId: reply?.id ?? null,
    };
  }
  return null;
}

async function waitForSavedReply(row: MessageDelivery, timeoutMs: number): Promise<void> {
  if (!row.picked_at || savedReply(row)) return;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    if (savedReply(row)) return;
  }
}

function resumeCursor(req: FastifyRequest): number | null {
  const header = req.headers["last-event-id"];
  const raw = header ?? (req.query as { since?: unknown }).since;
  if (raw === undefined) return 0;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) && cursor >= 0 && cursor <= TASKFLOW_ACP_TERMINAL_SEQ
    ? cursor
    : null;
}

function writeSse(reply: FastifyReply, event: Record<string, unknown>): void {
  if (reply.raw.destroyed || reply.raw.writableEnded) return;
  const seq = Number(event.seq);
  reply.raw.write(`id: ${seq}\nevent: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
}

async function streamTurn(
  req: FastifyRequest,
  reply: FastifyReply,
  initial: MessageDelivery,
  since: number,
  pollMs: number,
  cancelReplyWaitMs: number,
): Promise<void> {
  reply.hijack();
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  let cursor = since;
  let sentText = "";
  const initialText = runningText(initial);
  if (initialText.length >= since) sentText = initialText.slice(0, since);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastHeartbeat = Date.now();
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    req.raw.off("close", cleanup);
    reply.raw.off("close", cleanup);
  };
  const finish = () => {
    cleanup();
    if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end();
  };
  req.raw.on("close", cleanup);
  reply.raw.on("close", cleanup);

  const poll = async () => {
    if (closed) return;
    try {
      const row = turnRow(initial.id);
      if (!row) {
        writeSse(reply, {
          seq: TASKFLOW_ACP_TERMINAL_SEQ,
          type: "end",
          status: "failed",
          text: "Ход TaskFlow не найден.",
          reply_message_id: null,
        });
        finish();
        return;
      }
      const terminal = terminalOf(row, cancelReplyWaitMs);
      if (terminal) {
        // Replay the durable live prefix before the authoritative terminal.
        // The final normalized answer may differ from that prefix, so it is
        // carried in full by the terminal event rather than appended here.
        const fullText = runningText(row);
        if (fullText.startsWith(sentText) && fullText.length > cursor) {
          const delta = fullText.slice(cursor);
          cursor = fullText.length;
          sentText = fullText;
          writeSse(reply, { seq: cursor, type: "live_text", text: delta });
        }
        writeSse(reply, {
          seq: TASKFLOW_ACP_TERMINAL_SEQ,
          type: "end",
          status: terminal.status,
          text: terminal.text,
          reply_message_id: terminal.replyMessageId,
        });
        finish();
        return;
      }

      const fullText = runningText(row);
      // A role envelope can temporarily change an already emitted prefix while
      // JSON is still streaming. Do not invent a replacement protocol: wait
      // for a prefix-compatible snapshot (or the authoritative terminal text).
      if (fullText.startsWith(sentText) && fullText.length > cursor) {
        const delta = fullText.slice(cursor);
        cursor = fullText.length;
        sentText = fullText;
        writeSse(reply, { seq: cursor, type: "live_text", text: delta });
      }
      if (Date.now() - lastHeartbeat >= HEARTBEAT_MS) {
        lastHeartbeat = Date.now();
        reply.raw.write(": keep-alive\n\n");
      }
      timer = setTimeout(() => void poll(), pollMs);
      timer.unref?.();
    } catch (error) {
      console.warn("[acp] поток turn оборвался:", error instanceof Error ? error.message : error);
      writeSse(reply, {
        seq: TASKFLOW_ACP_TERMINAL_SEQ,
        type: "end",
        status: "failed",
        text: "Не удалось прочитать ответ TaskFlow.",
        reply_message_id: null,
      });
      finish();
    }
  };

  await poll();
}

export function registerTaskflowAcpRoutes(
  app: FastifyInstance,
  deps: TaskflowAcpRouteDeps = {},
): void {
  const recover = deps.recoverDelivery ?? recoverAgentDelivery;
  const cancelRuns = deps.cancelRuns ?? cancelChatRunsFor;
  const waitIdle = deps.waitIdle ?? waitChatRunsIdle;
  const configuredPoll = Number(deps.pollMs ?? DEFAULT_POLL_MS);
  const pollMs = Number.isFinite(configuredPoll)
    ? Math.max(5, Math.min(5_000, configuredPoll))
    : DEFAULT_POLL_MS;
  const configuredCancelWait = Number(deps.cancelReplyWaitMs ?? DEFAULT_STOP_WAIT_MS);
  const cancelReplyWaitMs = Number.isFinite(configuredCancelWait)
    ? Math.max(0, Math.min(30_000, configuredCancelWait))
    : DEFAULT_STOP_WAIT_MS;

  app.post<{ Body: unknown }>(
    "/api/acp/taskflow/turns",
    { preHandler: ownerOrApiToken },
    async (req, reply) => {
      if ((req as any).userId && (req as any).userId !== OWNER_ID) return reply.code(403).send({error:"Доступен только собственный тред владельца"});
      const parsed = parseTurnBody(req.body);
      if (!parsed) {
        return reply.code(400).send({ error: "Нужны prompt, client_message_id и необязательный chat_id" });
      }

      if (!secretaryRoomAvailable(parsed.chatId)) return reply.code(404).send({ error: "Тред помощника не найден" });

      const deliveryId = `acp:${parsed.clientMessageId}`;
      const accepted = db.transaction(() => {
        const existing = db.prepare(
          "SELECT id,message_id,payload_json FROM chat_message_queue WHERE chat_id=? AND role_id=? AND delivery_id=?",
        ).get(parsed.chatId, SECRETARY_ID, deliveryId) as { id: string; message_id: string | null; payload_json: string } | undefined;
        if (existing) {
          let saved: { text?: unknown; clientMessageId?: unknown } = {};
          try { saved = JSON.parse(existing.payload_json) as typeof saved; } catch { /* corrupt row is a conflict */ }
          const sameRequest = saved.text === parsed.prompt
            && saved.clientMessageId === parsed.clientMessageId;
          return { ...existing, created: false, generation: 0, conflict: !sameRequest };
        }
        const messageId = `acp-${crypto.randomUUID()}`;
        db.prepare(
          "INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES(?,?,?,'chat',?)",
        ).run(messageId, OWNER_ID, parsed.prompt, parsed.chatId);
        db.prepare("UPDATE chats SET updated_at=datetime('now') WHERE id=?").run(parsed.chatId);
        const durable = recordDurableDelivery({
          chatId: parsed.chatId,
          roleId: SECRETARY_ID,
          deliveryId,
          messageId,
          payload: {
            text: parsed.prompt,
            triggerMessageId: messageId,
            mode: "chat",
            source: "taskflow_acp",
            clientMessageId: parsed.clientMessageId,
          },
        });
        return { ...durable, message_id: messageId };
      })();

      if ("conflict" in accepted && accepted.conflict) {
        return reply.code(409).send({ error: "client_message_id уже использован" });
      }
      if (accepted.created) {
        try {
          broadcastToUsers([OWNER_ID, SECRETARY_ID], {
            type: "chat:new",
            message: loadChatMessage(accepted.message_id!),
          });
        } catch (error) {
          console.warn("[acp] сообщение владельца не разослано:", error instanceof Error ? error.message : error);
        }
        // recoverAgentDelivery owns FIFO admission. Wrapping it in
        // enqueueChatReply would reserve a second queue slot and deadlock the
        // very delivery it is meant to recover.
        void recover({
          chatId: parsed.chatId,
          roleId: SECRETARY_ID,
          queueRowId: accepted.id,
        }).catch((error) => {
          console.warn("[acp] доставка turn не запустилась:", error instanceof Error ? error.message : error);
        });
      }

      const acceptedStatus = accepted.created ? "running" : publicStatus(turnRow(accepted.id)!);
      return reply.code(202).send({
        id: accepted.id,
        chat_id: parsed.chatId,
        owner_message_id: accepted.message_id,
        status: acceptedStatus,
        seq: 0,
        events_url: `/api/acp/taskflow/turns/${accepted.id}/events`,
      });
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/acp/taskflow/turns/:id/events",
    { preHandler: ownerOrApiToken },
    async (req, reply) => {
      if ((req as any).userId && (req as any).userId !== OWNER_ID) return reply.code(403).send({error:"Доступен только собственный тред владельца"});
      const row = turnRow(req.params.id);
      if (!row || !secretaryRoomAvailable(row.chat_id)) return reply.code(404).send({ error: "Turn не найден" });
      const since = resumeCursor(req);
      if (since === null) return reply.code(400).send({ error: "Некорректный since/Last-Event-ID" });
      return streamTurn(req, reply, row, since, pollMs, cancelReplyWaitMs);
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/acp/taskflow/turns/:id",
    { preHandler: ownerOrApiToken },
    async (req, reply) => {
      if ((req as any).userId && (req as any).userId !== OWNER_ID) return reply.code(403).send({error:"Доступен только собственный тред владельца"});
      const row = turnRow(req.params.id);
      if (!row || !secretaryRoomAvailable(row.chat_id)) return reply.code(404).send({ error: "Turn не найден" });
      const messageId = ownerMessageId(row);
      const terminal = terminalOf(row, cancelReplyWaitMs);
      if (terminal) {
        return {
          id: row.id,
          chat_id: row.chat_id,
          owner_message_id: messageId,
          status: terminal.status,
          seq: TASKFLOW_ACP_TERMINAL_SEQ,
        };
      }

      // A queued turn has not started. Fence only that obligation: applying the
      // room-wide owner boundary here could stop a different, already running
      // owner turn. The full boundary is reserved for this delivery's picked
      // execution, which FIFO admits only after older work has finished.
      const stale = row.session_generation < currentChatGeneration(row.chat_id, SECRETARY_ID);
      if (row.status !== "picked" || stale) {
        fenceMessageDelivery(row.id);
      } else {
        cancellationGrace.set(row.id, Date.now());
        const boundary = await applyOwnerBoundary(
          { chatId: row.chat_id, roleId: SECRETARY_ID, reason: "acp_owner_cancel" },
          {
            bumpGeneration: ({ chatId, roleId, reason }) =>
              bumpChatGeneration({ chatId, roleId, reason }).generation,
            cancelRuns,
            waitIdle: async (chatId, roleId, timeoutMs) => {
              if (!await waitIdle(chatId, roleId, timeoutMs)) throw new Error("cancel_timeout");
            },
          },
        );
        fencePairDeliveries({
          chatId: row.chat_id,
          roleId: SECRETARY_ID,
          generation: boundary.generation,
        });
        // Stop continues the same conversation and keeps all prior memory.
        adoptChatSessionGeneration(row.chat_id, SECRETARY_ID, boundary.generation);
        if (!boundary.idle) {
          return reply.code(409).send({ error: "cancel_timeout", id: row.id });
        }
      }

      // The runtime can be idle before deliverAgentReply has inserted the
      // partial message. Do not acknowledge cancellation with stale/empty text.
      if (row.picked_at) cancellationGrace.set(row.id, Date.now());
      await waitForSavedReply(row, cancelReplyWaitMs);
      const settled = turnRow(row.id);
      const settledTerminal = settled ? terminalOf(settled, cancelReplyWaitMs) : null;
      return {
        id: row.id,
        chat_id: row.chat_id,
        owner_message_id: messageId,
        status: settledTerminal?.status ?? "cancelled",
        seq: TASKFLOW_ACP_TERMINAL_SEQ,
      };
    },
  );
}
