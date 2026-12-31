import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyJwt from "@fastify/jwt";
import crypto from "node:crypto";
import db, { hashApiToken, migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import {
  registerTaskflowAcpRoutes,
  type TaskflowAcpRouteDeps,
} from "../src/routes/taskflowAcp.js";
import {
  claimMessageDelivery,
  currentChatGeneration,
  finishMessageDelivery,
  getMessageDelivery,
  bumpChatGeneration,
  fenceMessageDelivery,
  _resetChatQueueForTests,
} from "../src/runtime/chatQueue.js";
import {
  _resetChatRoleLocksForTests,
  _resetChatRoleQueuesForTests,
  getChatSession,
  upsertChatSession,
} from "../src/runtime/chatSession.js";
import { beginLiveDraft, saveLiveDraft } from "../src/runtime/chatLiveDraft.js";
import { _resetLiveTurnsForTests } from "../src/runtime/chatLiveTurn.js";
import { _resetActiveChatRunsForTests } from "../src/runtime/PiRuntimeAdapter.js";

const CHAT_ID = "chat-secretary";
const OWNER_ID = "u1";
const SECRETARY_ID = "u-secretary";
const RUNTIME_TOKEN = "acp-runtime-test-token";
const NORMAL_TOKEN = "acp-normal-test-token";
const THIRD_ID = "u-acp-third";

type RecoveryInput = { chatId: string; roleId: string; queueRowId: string };
type RecoveryResult = { status: "done" | "failed" | "fenced" | "skipped"; replyId: string | null };
type AcpEvent = {
  seq: number;
  type: string;
  text?: string;
  status?: string;
  reply_message_id?: string | null;
};

let app: FastifyInstance;
const recoverDelivery = vi.fn(async (_input: RecoveryInput): Promise<RecoveryResult> => ({
  status: "skipped",
  replyId: null,
}));
const cancelRuns = vi.fn(async (_chatId: string, _roleId?: string) => 1);
const waitIdle = vi.fn(async (_chatId: string, _roleId: string | undefined, _timeoutMs: number) => true);

const runtimeHeaders = { authorization: `Bearer ${RUNTIME_TOKEN}` };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resetRoom(): void {
  db.prepare("DELETE FROM chat_message_queue").run();
  db.prepare("DELETE FROM chat_live_drafts").run();
  db.prepare("DELETE FROM chat_messages WHERE chat_id=?").run(CHAT_ID);
  db.prepare("DELETE FROM chat_sessions WHERE chat_id=?").run(CHAT_ID);
  db.prepare("DELETE FROM chat_session_generation WHERE chat_id=?").run(CHAT_ID);
  db.prepare("DELETE FROM chat_members WHERE chat_id=?").run(CHAT_ID);
  db.prepare("DELETE FROM chats WHERE id=?").run(CHAT_ID);
  db.prepare("DELETE FROM chats WHERE id='foreign-chat'").run();
  db.prepare("UPDATE roles SET enabled=1, disabled_source=NULL WHERE key='secretary'").run();
  db.prepare("UPDATE users SET archived=0 WHERE id=?").run(SECRETARY_ID);
  withOwnerChatCreation(OWNER_ID, () => {
    db.prepare(
      "INSERT INTO chats(id,title,kind,created_by,room_kind) VALUES(?,'Помощник','direct',?,NULL)",
    ).run(CHAT_ID, OWNER_ID);
    db.prepare(
      "INSERT INTO chat_members(chat_id,member_id) VALUES(?,?),(?,?)",
    ).run(CHAT_ID, OWNER_ID, CHAT_ID, SECRETARY_ID);
  });
}

function postTurn(payload: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: "/api/acp/taskflow/turns",
    headers: runtimeHeaders,
    payload,
  });
}

async function createTurn(prompt = "привет", clientMessageId = crypto.randomUUID()) {
  const response = await postTurn({ prompt, client_message_id: clientMessageId });
  expect(response.statusCode).toBe(202);
  const body = response.json() as {
    id: string;
    chat_id: string;
    owner_message_id: string;
    status: string;
    seq: number;
    events_url: string;
  };
  return { body, clientMessageId };
}

function setDraft(turnId: string, ownerMessageId: string, text: string): void {
  beginLiveDraft({
    turnId,
    chatId: CHAT_ID,
    roleId: SECRETARY_ID,
    triggerMessageId: ownerMessageId,
    startedAt: new Date().toISOString(),
  });
  saveLiveDraft({
    turnId,
    chatId: CHAT_ID,
    roleId: SECRETARY_ID,
    triggerMessageId: ownerMessageId,
    text,
    answerText: text,
    items: [],
  });
}

function addSecretaryReply(
  ownerMessageId: string,
  text: string,
  replyId = crypto.randomUUID(),
  partial = 0,
  stopReason: string | null = null,
): string {
  db.prepare(
    "INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id,reply_to_message_id,partial,stop_reason) VALUES(?,?,?,'chat',?,?,?,?)",
  ).run(replyId, SECRETARY_ID, text, CHAT_ID, ownerMessageId, partial, stopReason);
  return replyId;
}

function closeDelivery(turnId: string, ok: boolean): void {
  expect(claimMessageDelivery(turnId)).toBe(true);
  expect(finishMessageDelivery(turnId, ok)).toBe(true);
}

function parseSse(body: string): AcpEvent[] {
  return body
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n"))
    .filter(Boolean)
    .map((data) => JSON.parse(data) as AcpEvent);
}

beforeAll(async () => {
  vi.stubEnv("TASKFLOW_RUNTIME_AUTH_TOKEN", RUNTIME_TOKEN);
  vi.stubEnv("TASKFLOW_LAN_NO_AUTH", "0");
  migrate();
  runMigrations();
  db.prepare("UPDATE users SET role='owner',type='human',archived=0 WHERE id='u1'").run();
  db.prepare(
    `INSERT INTO roles(key,title,summary,enabled,position,runtime)
       VALUES('secretary','Помощник','',1,1,'pi')
       ON CONFLICT(key) DO UPDATE SET enabled=1,disabled_source=NULL,runtime='pi'`,
  ).run();
  db.prepare(
    `INSERT INTO users(id,name,email,password_hash,role,role_key,type,is_system_bot)
       VALUES('u-secretary','Помощник','secretary@acp.test','!test','agent','secretary','ai',1)
       ON CONFLICT(id) DO UPDATE SET role_key='secretary',type='ai',archived=0`,
  ).run();
  db.prepare(
    `INSERT INTO users(id,name,email,password_hash,role,type)
       VALUES('u-acp-normal','Обычный участник','normal@acp.test','!test','agent','human')`,
  ).run();
  db.prepare("UPDATE users SET api_token=? WHERE id='u-acp-normal'").run(hashApiToken(NORMAL_TOKEN));
  db.prepare(
    `INSERT INTO users(id,name,email,password_hash,role,type)
       VALUES('u-acp-third','Третий','third@acp.test','!test','agent','human')`,
  ).run();

  app = Fastify({ logger: false });
  await app.register(fastifyJwt, { secret: process.env.JWT_SECRET! });
  const deps: TaskflowAcpRouteDeps = {
    recoverDelivery,
    cancelRuns,
    waitIdle,
    pollMs: 5,
  };
  registerTaskflowAcpRoutes(app, deps);
  await app.ready();
});

beforeEach(() => {
  resetRoom();
  _resetChatQueueForTests();
  _resetChatRoleLocksForTests();
  _resetChatRoleQueuesForTests();
  _resetLiveTurnsForTests();
  _resetActiveChatRunsForTests();
  recoverDelivery.mockReset();
  recoverDelivery.mockImplementation(async () => ({ status: "skipped", replyId: null }));
  cancelRuns.mockReset();
  cancelRuns.mockImplementation(async () => 1);
  waitIdle.mockReset();
  waitIdle.mockImplementation(async () => true);
});

afterAll(async () => {
  await app.close();
  vi.unstubAllEnvs();
});

describe("TaskFlow ACP owner turn route", () => {
  it("requires runtime:auth on POST, SSE and DELETE; a normal api_token is rejected", async () => {
    const unauthenticated = await app.inject({
      method: "POST",
      url: "/api/acp/taskflow/turns",
      payload: { prompt: "привет", client_message_id: crypto.randomUUID() },
    });
    expect(unauthenticated.statusCode).toBe(401);
    expect(db.prepare("SELECT count(*) n FROM chat_message_queue").get()).toEqual({ n: 0 });

    const rejected = await app.inject({
      method: "POST",
      url: "/api/acp/taskflow/turns",
      headers: { authorization: `Bearer ${NORMAL_TOKEN}` },
      payload: { prompt: "привет", client_message_id: crypto.randomUUID() },
    });
    expect(rejected.statusCode).toBe(403);

    const { body } = await createTurn();
    const normalHeaders = { authorization: `Bearer ${NORMAL_TOKEN}` };
    const events = await app.inject({
      method: "GET",
      url: `${body.events_url}`,
      headers: normalHeaders,
    });
    expect(events.statusCode).toBe(403);
    const cancelled = await app.inject({
      method: "DELETE",
      url: `/api/acp/taskflow/turns/${body.id}`,
      headers: normalHeaders,
    });
    expect(cancelled.statusCode).toBe(403);
    expect(getMessageDelivery(body.id)?.status).toBe("pending");
  });

  it("stores the prompt as u1 without an @secretary prefix and starts durable recovery directly", async () => {
    const { body, clientMessageId } = await createTurn("  привет  ");
    expect(body).toMatchObject({
      chat_id: CHAT_ID,
      status: "running",
      seq: 0,
      events_url: `/api/acp/taskflow/turns/${body.id}/events`,
    });
    const message = db.prepare(
      "SELECT from_user_id,text FROM chat_messages WHERE id=?",
    ).get(body.owner_message_id) as { from_user_id: string; text: string };
    expect(message).toEqual({ from_user_id: OWNER_ID, text: "привет" });
    const delivery = getMessageDelivery(body.id);
    expect(delivery).toMatchObject({
      chat_id: CHAT_ID,
      role_id: SECRETARY_ID,
      delivery_id: `acp:${clientMessageId}`,
      message_id: body.owner_message_id,
      status: "pending",
    });
    expect(recoverDelivery).toHaveBeenCalledTimes(1);
    expect(recoverDelivery).toHaveBeenCalledWith({
      chatId: CHAT_ID,
      roleId: SECRETARY_ID,
      queueRowId: body.id,
    });
  });

  it.each([
    ["third member", () => db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(CHAT_ID, THIRD_ID)],
    ["wrong room kind", () => db.prepare("UPDATE chats SET room_kind='common' WHERE id=?").run(CHAT_ID)],
    ["disabled secretary", () => db.prepare("UPDATE roles SET enabled=0 WHERE key='secretary'").run()],
    ["wrong owner", () => {
      db.prepare("DELETE FROM chat_members WHERE chat_id=? AND member_id=?").run(CHAT_ID, OWNER_ID);
      db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(CHAT_ID, THIRD_ID);
    }],
  ])("refuses a non-secretary personal room: %s", async (_label, mutate) => {
    mutate();
    const response = await postTurn({ prompt: "привет", client_message_id: crypto.randomUUID() });
    expect(response.statusCode).toBe(404);
    expect(db.prepare("SELECT count(*) n FROM chat_messages WHERE chat_id=?").get(CHAT_ID)).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) n FROM chat_message_queue").get()).toEqual({ n: 0 });
    expect(recoverDelivery).not.toHaveBeenCalled();
  });

  it("rejects author, chat and role overrides instead of trusting the body", async () => {
    const response = await postTurn({
      prompt: "привет",
      client_message_id: crypto.randomUUID(),
      from_user_id: SECRETARY_ID,
      chat_id: "foreign-chat",
      role_id: "role_builder",
    });
    expect(response.statusCode).toBe(400);
    expect(db.prepare("SELECT count(*) n FROM chat_messages WHERE chat_id=?").get(CHAT_ID)).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) n FROM chat_message_queue").get()).toEqual({ n: 0 });
    expect(recoverDelivery).not.toHaveBeenCalled();
  });

  it("addresses an explicit ordinary thread and cancels only its own durable turn", async () => {
    const target="acp-explicit-synthetic";
    withOwnerChatCreation(OWNER_ID,()=>{
      db.prepare("INSERT INTO chats(id,kind,created_by) VALUES(?,'direct',?)").run(target,OWNER_ID);
      db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?),(?,?)").run(target,OWNER_ID,target,SECRETARY_ID);
    });
    const accepted=await postTurn({prompt:"Explicit thread",client_message_id:crypto.randomUUID(),chat_id:target});
    expect(accepted.statusCode).toBe(202);expect(accepted.json().chat_id).toBe(target);
    expect(db.prepare("SELECT count(*) n FROM chat_messages WHERE chat_id=?").get(CHAT_ID)).toEqual({n:0});
    expect(recoverDelivery).toHaveBeenCalledWith(expect.objectContaining({chatId:target}));
    const stopped=await app.inject({method:"DELETE",url:`/api/acp/taskflow/turns/${accepted.json().id}`,headers:runtimeHeaders});
    expect(stopped.statusCode).toBe(200);expect(stopped.json().chat_id).toBe(target);
    db.prepare("DELETE FROM chats WHERE id=?").run(target);
  });

  it("deprecated omitted chat_id addresses an existing legacy ID without creating a room",async()=>{
    const before=(db.prepare("SELECT count(*) n FROM chats").get() as any).n;
    await createTurn("Legacy ID compatibility");
    expect((db.prepare("SELECT count(*) n FROM chats").get() as any).n).toBe(before);
  });

  it("does not let a service caller impersonate the owner in a supplied thread",async()=>{
    db.prepare("UPDATE users SET role='service' WHERE id=?").run(THIRD_ID);
    const response=await app.inject({method:"POST",url:"/api/acp/taskflow/turns",headers:{authorization:`Bearer ${app.jwt.sign({id:THIRD_ID})}`},payload:{prompt:"Denied",client_message_id:crypto.randomUUID(),chat_id:CHAT_ID}});
    expect(response.statusCode).toBe(403);
    expect(db.prepare("SELECT count(*) n FROM chat_messages WHERE chat_id=?").get(CHAT_ID)).toEqual({n:0});
    db.prepare("UPDATE users SET role='agent' WHERE id=?").run(THIRD_ID);
  });

  it("deduplicates same-prompt retries and rejects reuse with a different prompt", async () => {
    const clientMessageId = crypto.randomUUID();
    const [first, second] = await Promise.all([
      postTurn({ prompt: "первый", client_message_id: clientMessageId }),
      postTurn({ prompt: "первый", client_message_id: clientMessageId }),
    ]);
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    expect(second.json().id).toBe(first.json().id);
    expect(second.json().owner_message_id).toBe(first.json().owner_message_id);
    expect(db.prepare("SELECT from_user_id,text FROM chat_messages WHERE id=?",).get(first.json().owner_message_id))
      .toEqual({ from_user_id: OWNER_ID, text: "первый" });
    expect(db.prepare("SELECT count(*) n FROM chat_message_queue").get()).toEqual({ n: 1 });
    expect(recoverDelivery).toHaveBeenCalledTimes(1);

    const changed = await postTurn({ prompt: "подменённый", client_message_id: clientMessageId });
    expect(changed.statusCode).toBe(409);
    expect(db.prepare("SELECT text FROM chat_messages WHERE id=?").get(first.json().owner_message_id))
      .toEqual({ text: "первый" });
  });

  it("cannot address a foreign chat or read a foreign/unknown turn", async () => {
    const override = await postTurn({
      prompt: "привет",
      client_message_id: crypto.randomUUID(),
      chat_id: "foreign-chat",
    });
    expect(override.statusCode).toBe(404);
    withOwnerChatCreation(OWNER_ID, () => {
      db.prepare(
        "INSERT INTO chats(id,title,kind,created_by,room_kind) VALUES('foreign-chat','Чужой','group',?,'common')",
      ).run(OWNER_ID);
    });
    db.prepare(
      `INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,payload_json,status)
         VALUES('foreign-turn','foreign-chat','u-secretary','acp:foreign','{}','pending')`,
    ).run();
    const events = await app.inject({
      method: "GET",
      url: "/api/acp/taskflow/turns/foreign-turn/events",
      headers: runtimeHeaders,
    });
    expect(events.statusCode).toBe(404);
    const cancelled = await app.inject({
      method: "DELETE",
      url: "/api/acp/taskflow/turns/foreign-turn",
      headers: runtimeHeaders,
    });
    expect(cancelled.statusCode).toBe(404);
  });

  it("streams incremental text, replays by since/Last-Event-ID and ends only with its own final message", async () => {
    const { body } = await createTurn();
    const other = await createTurn("чужой");
    setDraft(body.id, body.owner_message_id, "При");
    setDraft(other.body.id, other.body.owner_message_id, "ЧУЖОЙ ТЕКСТ");

    const streaming = app.inject({
      method: "GET",
      url: body.events_url,
      headers: runtimeHeaders,
    });
    await delay(40);
    setDraft(body.id, body.owner_message_id, "Привет");
    await delay(40);
    const replyId = addSecretaryReply(body.owner_message_id, "Привет, готово\nБЫСТРО: Повторить");
    addSecretaryReply(other.body.owner_message_id, "ЧУЖОЙ ОТВЕТ");
    closeDelivery(body.id, true);
    closeDelivery(other.body.id, true);

    const response = await streaming;
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    const events = parseSse(response.body);
    expect(events.filter((event) => event.type === "live_text")).toEqual([
      { seq: 3, type: "live_text", text: "При" },
      { seq: 6, type: "live_text", text: "вет" },
    ]);
    const terminal = events.at(-1)!;
    expect(terminal).toMatchObject({
      type: "end",
      status: "end_turn",
      text: "Привет, готово",
      reply_message_id: replyId,
    });
    expect(terminal.seq).toBeGreaterThan(6);
    expect(response.body).not.toContain("ЧУЖОЙ");

    for (const suffix of ["?since=3", ""]) {
      const headers = suffix ? runtimeHeaders : { ...runtimeHeaders, "last-event-id": "3" };
      const replay = await app.inject({
        method: "GET",
        url: `${body.events_url}${suffix}`,
        headers,
      });
      const replayed = parseSse(replay.body);
      expect(replayed.filter((event) => event.type === "live_text")).toEqual([
        { seq: 6, type: "live_text", text: "вет" },
      ]);
      expect(replayed.at(-1)).toEqual(terminal);
    }

    const afterTerminal = await app.inject({
      method: "GET",
      url: body.events_url,
      headers: { ...runtimeHeaders, "last-event-id": String(terminal.seq) },
    });
    expect(parseSse(afterTerminal.body)).toEqual([terminal]);
  });

  it("reports a failed delivery with the same terminal shape", async () => {
    const { body } = await createTurn();
    setDraft(body.id, body.owner_message_id, "недописан");
    const replyId = addSecretaryReply(body.owner_message_id, "Ошибка хода\nБЫСТРО: Повторить");
    closeDelivery(body.id, false);
    const response = await app.inject({
      method: "GET",
      url: body.events_url,
      headers: runtimeHeaders,
    });
    expect(parseSse(response.body).at(-1)).toMatchObject({
      type: "end",
      status: "failed",
      text: "Ошибка хода",
      reply_message_id: replyId,
    });
  });

  it("keeps a completed answer when cancellation arrives as the provider finishes", async () => {
    const { body } = await createTurn();
    expect(claimMessageDelivery(body.id)).toBe(true);
    const replyId = addSecretaryReply(body.owner_message_id, "полный ответ\nБЫСТРО: Продолжить");
    bumpChatGeneration({ chatId: CHAT_ID, roleId: SECRETARY_ID, reason: "late_cancel" });
    expect(fenceMessageDelivery(body.id)).toBe(true);

    const response = await app.inject({ method: "GET", url: body.events_url, headers: runtimeHeaders });
    expect(parseSse(response.body).at(-1)).toMatchObject({
      type: "end", status: "end_turn", text: "полный ответ", reply_message_id: replyId,
    });
  });

  it("does not terminally fail an ACP delivery when startup recovery rejects", async () => {
    recoverDelivery.mockRejectedValueOnce(new Error("transient startup failure"));
    const { body } = await createTurn();
    await delay(10);
    expect(getMessageDelivery(body.id)?.status).toBe("pending");
  });

  it("returns cancel_timeout when the runtime did not actually stop", async () => {
    const { body } = await createTurn();
    expect(claimMessageDelivery(body.id)).toBe(true);
    waitIdle.mockResolvedValueOnce(false);
    const cancelled = await app.inject({
      method: "DELETE", url: `/api/acp/taskflow/turns/${body.id}`, headers: runtimeHeaders,
    });
    expect(cancelled.statusCode).toBe(409);
    expect(cancelled.json()).toMatchObject({ error: "cancel_timeout", id: body.id });
  });

  it("returns the stable acceptance status even if recovery completes synchronously", async () => {
    recoverDelivery.mockImplementationOnce(async ({ queueRowId }) => {
      expect(claimMessageDelivery(queueRowId)).toBe(true);
      addSecretaryReply(getMessageDelivery(queueRowId)!.message_id!, "быстрый ответ");
      expect(finishMessageDelivery(queueRowId, true)).toBe(true);
      return { status: "done", replyId: "reply-fast" };
    });
    const { body } = await createTurn();
    expect(body.status).toBe("running");
  });

  it("DELETE applies the owner boundary, fences picked delivery and preserves the Pi session", async () => {
    const { body } = await createTurn();
    const beforeGeneration = currentChatGeneration(CHAT_ID, SECRETARY_ID);
    upsertChatSession(CHAT_ID, SECRETARY_ID, "pi-session-1", beforeGeneration);
    expect(claimMessageDelivery(body.id)).toBe(true);
    setDraft(body.id, body.owner_message_id, "живой текст");
    const replyId = addSecretaryReply(body.owner_message_id, "частичный ответ\nБЫСТРО: Продолжить", crypto.randomUUID(), 1, "aborted");

    cancelRuns.mockImplementation(async (chatId, roleId) => {
      expect(chatId).toBe(CHAT_ID);
      expect(roleId).toBe(SECRETARY_ID);
      expect(currentChatGeneration(CHAT_ID, SECRETARY_ID)).toBe(beforeGeneration + 1);
      expect(getMessageDelivery(body.id)?.status).toBe("picked");
      return 1;
    });

    const cancelled = await app.inject({
      method: "DELETE",
      url: `/api/acp/taskflow/turns/${body.id}`,
      headers: runtimeHeaders,
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({ id: body.id, status: "cancelled" });
    expect(cancelRuns).toHaveBeenCalledTimes(1);
    expect(waitIdle).toHaveBeenCalledWith(CHAT_ID, SECRETARY_ID, expect.any(Number));
    expect(getMessageDelivery(body.id)?.status).toBe("superseded");
    expect(getChatSession(CHAT_ID, SECRETARY_ID)).toMatchObject({
      pi_session_id: "pi-session-1",
      generation: beforeGeneration + 1,
    });

    const response = await app.inject({
      method: "GET",
      url: body.events_url,
      headers: runtimeHeaders,
    });
    expect(parseSse(response.body).at(-1)).toMatchObject({
      type: "end",
      status: "cancelled",
      text: "частичный ответ",
      reply_message_id: replyId,
    });

    const repeated = await app.inject({
      method: "DELETE",
      url: `/api/acp/taskflow/turns/${body.id}`,
      headers: runtimeHeaders,
    });
    expect(repeated.statusCode).toBe(200);
    expect(cancelRuns).toHaveBeenCalledTimes(1);
  });
});
