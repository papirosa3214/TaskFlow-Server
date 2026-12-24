// Пометка о навыке не затирает конверт v1 (20.11.2026).
//
// Поломка: appendSkillsNote ждал разметку с полем blocks, а конверт v1 хранит
// блоки ответа в output. При подключённом навыке в role_envelope_json
// записывался Markdown-текст, и клиент терял разметку.
//
// Проверяем полный серверный путь хода (chats.ts) с замоканной моделью:
// ход с навыком → в role_envelope_json валидный конверт v1, пометка — блоком.

import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db, { withOwnerChatCreation } from "../src/db.js";
import { resetModelRuntime, _resetActiveChatRunsForTests } from "../src/runtime/PiRuntimeAdapter.js";
import {
  _resetChatRoleLocksForTests,
  _resetChatRoleQueuesForTests,
} from "../src/runtime/chatSession.js";
import { _resetChatQueueForTests } from "../src/runtime/chatQueue.js";
import { _resetChatRolePickerForTests } from "../src/routes/chats.js";
import { recoverAgentDelivery } from "../src/runtime/chatQueueRecovery.js";
import { demoteSeededOwner, seedRoleAccounts } from "./helpers/seedOwner.js";
import { liveCatalogEntryOf, liveRoutingCatalog, liveRoutingProviders } from "./helpers/liveRoutingModels.js";

const CATALOG = liveRoutingCatalog();
const PROVIDERS = liveRoutingProviders();
const PRIMARY = liveCatalogEntryOf("qa");

const fakeClients: any[] = [];
const steeringControl = { listener: (_event: any) => {} };
const promptControl = { run: async (_text: string) => {}, answer: "ок" };

function makeFakeRpcClient() {
  const client = {
    stop: vi.fn(async () => {}),
    getState: vi.fn(async () => ({
      sessionId: `sess-${fakeClients.length + 1}`,
      model: { provider: PRIMARY.provider, id: PRIMARY.id },
    })),
    getLastAssistantText: vi.fn(async () => promptControl.answer),
    promptAndWait: vi.fn(async () => {}),
  };
  fakeClients.push(client);
  return client;
}

const mockRuntime = {
  getModels: vi.fn(() => CATALOG),
  getAvailable: vi.fn(async () => CATALOG),
  getProviders: vi.fn(() => PROVIDERS),
  getProvider: vi.fn(() => PROVIDERS[0]),
  getProviderAuthStatus: vi.fn(() => ({ configured: true })),
  checkAuth: vi.fn(async () => ({ type: "api_key" })),
  login: vi.fn(async () => ({ type: "api_key" })),
  refresh: vi.fn(async () => ({})),
  getError: vi.fn(() => undefined),
  setRuntimeApiKey: vi.fn(async () => {}),
  isUsingOAuth: vi.fn(() => false),
  isUsingSubscription: vi.fn(() => false),
  hasConfiguredAuth: vi.fn(() => true),
  logout: vi.fn(async () => {}),
};

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    getPackageDir: () => "/mock/pi-pkg",
    ModelRuntime: { create: vi.fn(async () => mockRuntime) },
    createAgentSession: vi.fn(async () => {
      makeFakeRpcClient();
      return {
        session: {
          sessionId: "sess-test",
          subscribe: (listener: any) => {
            steeringControl.listener = listener;
            return () => {};
          },
          steer: async () => {},
          prompt: async (text: string) => {
            await promptControl.run(text);
          },
          abort: () => {},
          dispose: () => {},
          getLastAssistantText: () => promptControl.answer,
        },
      };
    }),
  };
});

vi.mock("../src/ws.js", () => ({
  resetAllOffline: vi.fn(),
  addClient: vi.fn(),
  removeClient: vi.fn(),
  onUserGone: vi.fn(),
  broadcast: vi.fn(),
  broadcastTaskEvent: vi.fn(),
  broadcastToUsers: vi.fn(),
}));

let app: FastifyInstance | undefined;
const OWNER_USER = "owner_skills_note";
const ROLE_USER = "role_builder";
const CHAT = "chat_skills_note";

const ENVELOPE = {
  schema_version: 1,
  ok: true,
  output: [{ type: "text", text: "Сделано." }],
  artifacts: [],
  plan_artifact: null,
  error: null,
  next_hint: null,
  needs_human: false,
};

beforeAll(async () => {
  app = await buildApp();
  demoteSeededOwner(db);
  seedRoleAccounts(db);
  if (!db.prepare("SELECT 1 FROM users WHERE id=?").get(OWNER_USER)) {
    db.prepare(
      `INSERT OR IGNORE INTO users (id, name, email, password_hash, role, type)
       VALUES (?, 'Skills Note Owner', ?, '!t', 'owner', 'human')`,
    ).run(OWNER_USER, `skills-note-${OWNER_USER}@test`);
  }
  if (!db.prepare("SELECT 1 FROM chats WHERE id=?").get(CHAT)) {
    withOwnerChatCreation(OWNER_USER, () => {
      db.prepare(`INSERT INTO chats (id, title, kind, created_by) VALUES (?, 'Skills chat', 'group', ?)`).run(CHAT, OWNER_USER);
    });
    for (const member of [OWNER_USER, ROLE_USER]) {
      db.prepare(`INSERT INTO chat_members (chat_id, member_id, added_at) VALUES (?, ?, datetime('now'))`).run(CHAT, member);
    }
  }
});

beforeEach(() => {
  fakeClients.length = 0;
  promptControl.run = async () => {};
  promptControl.answer = "ок";
  _resetActiveChatRunsForTests();
  _resetChatRolePickerForTests();
  _resetChatQueueForTests();
  _resetChatRoleLocksForTests();
  _resetChatRoleQueuesForTests();
  resetModelRuntime();
});

afterAll(async () => {
  if (app) await app.close();
});

function seedDelivery(id: string) {
  db.prepare(`INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES(?,?,?,'chat',?)`).run(id, OWNER_USER, id, CHAT);
  db.prepare(
    `INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,message_id,session_generation,payload_json,status)
     VALUES(?,?,?,?,?,1,'{}','pending')`,
  ).run(id, CHAT, ROLE_USER, id, id);
}

it("ход с навыком: role_envelope_json — конверт v1 с блоком пометки, а не Markdown", async () => {
  const rowId = "skills-note-row";
  seedDelivery(rowId);
  promptControl.answer = JSON.stringify(ENVELOPE);
  promptControl.run = async () => {
    steeringControl.listener({
      type: "tool_execution_start",
      toolCallId: "skill-1",
      toolName: "taskflow_use_skill",
      args: { name: "diagnosing-bugs" },
    });
    steeringControl.listener({
      type: "tool_execution_end",
      toolCallId: "skill-1",
      toolName: "taskflow_use_skill",
      isError: false,
      result: { content: [{ type: "text", text: JSON.stringify({ skill: { name: "diagnosing-bugs", title: "Диагностика багов" } }) }] },
    });
  };

  const result = await recoverAgentDelivery({ chatId: CHAT, roleId: ROLE_USER, queueRowId: rowId });
  expect(result.status).toBe("done");

  const messages = db
    .prepare("SELECT text, role_envelope_json FROM chat_messages WHERE reply_to_message_id=? AND from_user_id=?")
    .all(rowId, ROLE_USER) as Array<{ text: string; role_envelope_json: string }>;
  expect(messages).toHaveLength(1);

  const envelope = JSON.parse(messages[0].role_envelope_json);
  expect(envelope.schema_version).toBe(1);
  expect(envelope.ok).toBe(true);
  expect(envelope.output).toEqual([
    { type: "text", text: "Сделано." },
    { type: "text", text: "_навыки: Диагностика багов_" },
  ]);
  expect(messages[0].text).toContain("_навыки: Диагностика багов_");
});
