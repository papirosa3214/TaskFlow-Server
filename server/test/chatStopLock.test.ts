// «Стоп» в чате не отпускает замок роли раньше закрытия журнала сессии
// (ревью 19.11.2026).
//
// Гонка: раньше cancelChatRun снимал замок сразу после abort, а ход ещё
// закрывал сессию. Отложенная правка контекста (удалённое сообщение) успевала
// записать `context_edit` в старый лист — правка становилась веткой-сестрой и
// не применялась. Проверяем порядок: на момент session.dispose() замок ещё
// взят, после конца хода — снят.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { liveRoutingCatalog, liveRoutingProviders } from "./helpers/liveRoutingModels.js";
import {
  cancelChatRunsFor,
  resetModelRuntime,
  startChatRun,
  stopAllChatRuns,
  _resetActiveChatRunsForTests,
} from "../src/runtime/PiRuntimeAdapter.js";
import {
  _resetChatRoleLocksForTests,
  acquireChatRoleLock,
  beginChatContextEdit,
  endChatContextEdit,
  isChatContextEditInProgress,
  isChatRoleLocked,
  releaseChatRoleLock,
  waitChatContextEditEnd,
} from "../src/runtime/chatSession.js";
import { offerChatSteering, _resetChatSteeringForTests } from "../src/runtime/chatSteering.js";

const CATALOG = liveRoutingCatalog();
const PROVIDERS = liveRoutingProviders();

interface FakeSession {
  options: any;
  sessionId: string;
  prompt: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  waitForIdle: ReturnType<typeof vi.fn>;
  getLastAssistantText: ReturnType<typeof vi.fn>;
  subscribe: (listener: (event: unknown) => void) => () => void;
  emit: (event: unknown) => void;
}

const sessions: FakeSession[] = [];

function makeFakeSession(options: any): FakeSession {
  let release: (() => void) | null = null;
  const listeners: Array<(event: unknown) => void> = [];
  const session: FakeSession = {
    options,
    sessionId: `fake-sess-${sessions.length + 1}`,
    prompt: vi.fn(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }),
    abort: vi.fn(async () => release?.()),
    dispose: vi.fn(() => {}),
    waitForIdle: vi.fn(async () => release?.()),
    getLastAssistantText: vi.fn(() => "ответ"),
    subscribe: (listener) => {
      listeners.push(listener);
      return () => {};
    },
    emit: (event: unknown) => {
      for (const listener of listeners) listener(event);
    },
  };
  (session as any).thinkingLevel = "high";
  (session as any).setThinkingLevel = vi.fn();
  (session as any).getActiveToolNames = vi.fn(() => []);
  (session as any).setActiveToolsByName = vi.fn();
  sessions.push(session);
  return session;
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
    createAgentSession: vi.fn(async (options: any) => ({ session: makeFakeSession(options) })),
  };
});

// Политика уровней размышлений — боевой конфиг, как и в остальных тестах хода.
const roleThinkingPolicy = JSON.parse(
  readFileSync(new URL("../scripts/role-thinking.json", import.meta.url), "utf8"),
) as { default: string };

const CHAT = "chat-stop-lock";
const PURE_THREAD = "thread-stop-lock-pure";
const ROLE = "qa";
const ROLE_ID = "role_qa";

beforeAll(() => {
  // Схема целиком: базовая — migrate(), остальное — миграции (как на старте сервера).
  migrate();
  runMigrations();
  db.prepare(
    `INSERT OR IGNORE INTO users (id, name, email, password_hash, role, type)
     VALUES ('owner-stop', 'Test Owner', 'owner-stop@test', '!t', 'owner', 'human')`,
  ).run();
  db.prepare(
    `INSERT OR IGNORE INTO users
       (id, name, role, role_key, type, email, password_hash, is_system_bot)
     VALUES (?, 'QA', 'agent', 'qa', 'ai', 'qa-stop@test', '!t', 1)`,
  ).run(ROLE_ID);
  withOwnerChatCreation("owner-stop", () => {
    db.prepare(
      "INSERT OR IGNORE INTO chats (id, title, kind, created_by) VALUES (?, 'Stop', 'group', 'owner-stop')",
    ).run(CHAT);
  });
  expect(roleThinkingPolicy.default).toBeTruthy();
});

beforeEach(() => {
  sessions.length = 0;
  resetModelRuntime();
  _resetActiveChatRunsForTests();
  _resetChatRoleLocksForTests();
  _resetChatSteeringForTests();
  db.prepare("DELETE FROM chat_sessions WHERE chat_id = ?").run(CHAT);
  db.prepare("DELETE FROM chat_sessions WHERE chat_id = ?").run(PURE_THREAD);
});

afterEach(async () => {
  await stopAllChatRuns();
  _resetActiveChatRunsForTests();
  _resetChatRoleLocksForTests();
  delete process.env.TASKFLOW_CHAT_STOP_WAIT_MS;
});

describe("«Стоп» и замок роли", () => {
  it("чистый threadId: без saveSessionId — FK на chat_sessions; с seam — вызов и без записи", async () => {
    expect(db.prepare("SELECT 1 FROM chats WHERE id = ?").get(PURE_THREAD)).toBeUndefined();

    // RED: старое поведение без seam — persist пишет chat_sessions и падает на FK.
    const red = startChatRun({
      chatId: PURE_THREAD,
      role: ROLE,
      roleId: ROLE_ID,
      prompt: "без seam",
    });
    await expect(red).rejects.toThrow(/FOREIGN KEY|constraint/i);
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM chat_sessions WHERE chat_id = ?").get(PURE_THREAD) as { n: number }).n,
    ).toBe(0);
    await stopAllChatRuns();
    _resetActiveChatRunsForTests();
    _resetChatRoleLocksForTests();
    sessions.length = 0;

    // GREEN: seam saveSessionId — ход останавливается, chat_sessions не пишется.
    const saved: string[] = [];
    const warning = vi.spyOn(console, "warn");
    const run = startChatRun({
      chatId: PURE_THREAD,
      role: ROLE,
      roleId: ROLE_ID,
      prompt: "с seam",
      saveSessionId: (sessionId) => {
        saved.push(sessionId);
      },
    });
    await vi.waitFor(() => expect(sessions).toHaveLength(1), { timeout: 15_000 });
    expect(await cancelChatRunsFor(PURE_THREAD, ROLE_ID)).toBe(1);
    await expect(run).rejects.toMatchObject({ code: "CHAT_RUN_CANCELLED" });
    const wroteLegacyDetails = warning.mock.calls.some(([message]) =>
      String(message).includes("[chat-session-details]"),
    );
    warning.mockRestore();
    expect(wroteLegacyDetails).toBe(false);
    expect(saved.length).toBeGreaterThan(0);
    expect(saved[0]).toBe(sessions[0].sessionId);
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM chat_sessions WHERE chat_id = ?").get(PURE_THREAD) as { n: number }).n,
    ).toBe(0);
    expect(isChatRoleLocked(PURE_THREAD, ROLE_ID)).toBe(false);
  });

  it("замок держится до закрытия журнала сессии и снимается после конца хода", async () => {
    const run = startChatRun({ chatId: CHAT, role: ROLE, roleId: ROLE_ID, prompt: "долгий ход" });
    // Ход собирает модель и сессию: под нагрузкой это не мгновенно.
    await vi.waitFor(() => expect(sessions).toHaveLength(1), { timeout: 15_000 });
    const session = sessions[0];
    let lockedAtDispose: boolean | null = null;
    session.dispose.mockImplementation(() => {
      lockedAtDispose = isChatRoleLocked(CHAT, ROLE_ID);
    });

    const stop = cancelChatRunsFor(CHAT, ROLE_ID);
    await vi.waitFor(() => expect(session.abort).toHaveBeenCalled(), { timeout: 15_000 });

    expect(await stop).toBe(1);
    await expect(run).rejects.toMatchObject({ code: "CHAT_RUN_CANCELLED" });
    expect(session.dispose).toHaveBeenCalled();
    expect(lockedAtDispose).toBe(true);
    expect(isChatRoleLocked(CHAT, ROLE_ID)).toBe(false);
  });

  it("ход пережидает короткую правку журнала контекста, а не отвечает CHAT_RUN_BUSY", async () => {
    // Правка (удаление сообщения) держит тот же замок, что и ход. Ход,
    // пришедший в эти миллисекунды, ждёт её — иначе он писал бы в тот же
    // журнал параллельно (ревью 19.11.2026).
    const waiter = waitChatContextEditEnd(CHAT, ROLE_ID, 5_000);
    acquireChatRoleLock(CHAT, ROLE_ID);
    beginChatContextEdit(CHAT, ROLE_ID);
    expect(isChatContextEditInProgress(CHAT, ROLE_ID)).toBe(true);

    const run = startChatRun({ chatId: CHAT, role: ROLE, roleId: ROLE_ID, prompt: "после правки" });
    const settled = run.then(
      () => null,
      (error: any) => error,
    );
    // Пока правка не кончилась, ход стоит и не бросает CHAT_RUN_BUSY.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(sessions).toHaveLength(0);

    endChatContextEdit(CHAT, ROLE_ID);
    releaseChatRoleLock(CHAT, ROLE_ID);
    await vi.waitFor(() => expect(sessions).toHaveLength(1), { timeout: 15_000 });

    expect(await cancelChatRunsFor(CHAT, ROLE_ID)).toBe(1);
    expect((await settled)?.code).toBe("CHAT_RUN_CANCELLED");
    await waiter;
  });

  it("залипший abort не держит «Стоп»: потолок срабатывает, замок дочищается в фоне", async () => {
    // `session.abort()` сам ждёт waitForIdle без предела — HTTP «Стоп» мог
    // висеть бесконечно. Потолок общий на abort + ожидание + закрытие журнала.
    process.env.TASKFLOW_CHAT_STOP_WAIT_MS = "150";
    const run = startChatRun({ chatId: CHAT, role: ROLE, roleId: ROLE_ID, prompt: "долгий ход" });
    run.catch(() => {});
    await vi.waitFor(() => expect(sessions).toHaveLength(1), { timeout: 15_000 });
    const session = sessions[0];
    session.abort.mockImplementation(() => new Promise<void>(() => {}));

    const started = Date.now();
    expect(await cancelChatRunsFor(CHAT, ROLE_ID)).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
    // Раньше dispose замок не снимаем: ход дочищает себя сам в фоне.
    expect(isChatRoleLocked(CHAT, ROLE_ID)).toBe(true);
    expect(session.dispose).not.toHaveBeenCalled();
  });

  it("уточнение внутри хода не мешает остановке", async () => {
    const run = startChatRun({ chatId: CHAT, role: ROLE, roleId: ROLE_ID, prompt: "долгий ход" });
    // Ход собирает модель и сессию: под нагрузкой это не мгновенно.
    await vi.waitFor(() => expect(sessions).toHaveLength(1), { timeout: 15_000 });
    const session = sessions[0];
    offerChatSteering({
      chatId: CHAT,
      roleId: ROLE_ID,
      text: "уточнение",
      executionMode: "chat",
      workMode: "work",
    } as any);
    expect(await cancelChatRunsFor(CHAT, ROLE_ID)).toBe(1);
    await expect(run).rejects.toMatchObject({ code: "CHAT_RUN_CANCELLED" });
    expect(isChatRoleLocked(CHAT, ROLE_ID)).toBe(false);
    expect(session.dispose).toHaveBeenCalled();
  });
});
