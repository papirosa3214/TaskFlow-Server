// Чаты с ролями-агентами, этап 2 (миграция 054, онлайн-сессия Пи): живой
// ответ роли через RpcClient, сохранение ответа как сообщения, изоляция от
// tasks/attempts/agent_state.
//
// Тесты гоняются через app.inject (тот же контракт наружу, что у клиентов),
// SDK замокирован целиком — ModelRuntime.create и RpcClient не поднимают Pi.
//
// Что проверяем:
//   1. explicit @роль в тексте → адресат определён, ответ сохранён от
//      role_<role>, attempts пустая;
//   2. следующее сообщение в том же чате продолжает ту же сессию
//      (chat_sessions.pi_session_id не сбрасывается, RpcClient получает
//      --session-id);
//   3. без @роли и без member-ролей — авто-ответа нет (только сообщение
//      пользователя);
//   4. attempts/tasks/agent_state НЕ модифицируются ни в одном исходе.
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { FastifyInstance } from "fastify";
import crypto from "node:crypto";
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import { tmpdir } from "node:os";
import {join} from "node:path";
import { buildApp } from "../src/index.js";
import db, { withOwnerChatCreation } from "../src/db.js";
import {
  resetModelRuntime,
  _resetActiveChatRunsForTests,
} from "../src/runtime/PiRuntimeAdapter.js";
import { unwrapRoleEnvelope } from "../src/runtime/chatLiveTurn.js";
import {
  acquireChatRoleLock,
  isChatRoleLocked,
  _resetChatRoleLocksForTests,
  _resetChatRoleQueuesForTests,
} from "../src/runtime/chatSession.js";
import { _resetChatRolePickerForTests } from "../src/routes/chats.js";
import { liveCatalogEntryOf, liveRoutingProviders } from "./helpers/liveRoutingModels.js";

// === Замоканный Pi SDK ===
//
// Те же ответы, что в PiRuntimeAdapter.test.ts: getModels() возвращает
// каталог, RpcClient — это наш fakeClient, где promptAndWait пишет ответ
// и зовёт getLastAssistantText. Это позволяет дёргать startChatRun
// ровно как в проде — минуя реальный Pi.

const CATALOG = [
  {
    id: "claude-sonnet-5",
    provider: "anthropic",
    name: "Sonnet 5",
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    reasoning: true,
    input: ["text", "image"],
  },
  {
    // Основная модель ролей приходит из боевого role-routing.yaml
    // (helpers/liveRoutingModels): подделка каталога не должна знать про
    // смену модели (13.10.2026 — MiniMax-M3.1-Flash-Preview валила 20
    // тестов этого файла с model_not_available).
    ...liveCatalogEntryOf("qa"),
  },
];

const PROVIDERS = [
  { id: "anthropic", name: "Anthropic", auth: { oauth: {}, apiKey: {} } },
  ...liveRoutingProviders(),
];

interface FakeRpcClient {
  options: any;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  prompt: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  getState: ReturnType<typeof vi.fn>;
  getLastAssistantText: ReturnType<typeof vi.fn>;
  promptAndWait: ReturnType<typeof vi.fn>;
  onEvent: ReturnType<typeof vi.fn>;
  emit: (event: unknown) => void;
}

// === Контроль над promptAndWait для тестов B5 (сериализация) ===
//
// Тест гонки хочет, чтобы ПЕРВЫЙ ход задержался, а второй встал в
// очередь. Для этого у каждого fakeClient есть «блокирующий» waiter —
// если индекс клиента лежит в blockedPromptIndexes, promptAndWait
// зависает на deferred, пока тест не позовёт releasePromptWaiter(idx).
const blockedPromptIndexes = new Set<number>();
const promptWaiters: Array<{ resolve: () => void }> = [];

function blockPromptFor(index: number): void {
  blockedPromptIndexes.add(index);
}

function releasePromptWaiter(index: number): void {
  blockedPromptIndexes.delete(index);
  const w = promptWaiters[index];
  if (w) w.resolve();
}

const fakeClients: FakeRpcClient[] = [];
const goalResearch = vi.hoisted(()=>({needed:false, seen:""}));
vi.mock("../src/lib/goalPlanDraft.js",async original=>{
  const real=await original<typeof import("../src/lib/goalPlanDraft.js")>();
  return {...real,draftGoalIntake:async(text:string,answer:string,research:string|null)=>{
    const fields=real.explicitGoalFields(text,answer);
    if(goalResearch.needed && !research && Object.values(fields).every(Boolean))return {fields,steps:[],research:"Уточнить состав тестового набора"};
    if(research)goalResearch.seen=research;
    return {fields,steps:Object.values(fields).every(Boolean)?["Проверить исходные материалы","Сверить итог"]:[],research:null};
  }};
});
let captureChatBoundary = false;
let chatBoundary: any[] | undefined;
let restoredHistoryFixture: any[] = [];
let restoreViaDisk = false;
let diagnosticManager: any;
const goalBoundaries: Array<{messages: any[]; reportAccepted: boolean}> = [];
let inspectGoalBoundary = false;
/** Следующий promptAndWait упадёт этой ошибкой — сорванный ход рантайма. */
let failNextPrompt: Error | null = null;
/** Текст ответа по номеру клиента (хода); null — стандартный ответ. */
let replyTextFor: ((index: number) => string) | null = null;

function makeFakeRpcClient(options: any): FakeRpcClient {
  // Имитируем --session-id в Pi: если в args передан --session-id, getState
  // возвращает именно его. Без этого повторный ход терял бы общий id.
  const argsList: string[] = options?.args ?? [];
  const sessionIdx = argsList.indexOf("--session-id");
  const resumedSessionId =
    sessionIdx >= 0 ? argsList[sessionIdx + 1] : null;
  const index = fakeClients.length;
  const listeners: Array<(event: unknown) => void> = [];
  const client: FakeRpcClient = {
    options,
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    prompt: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
    getState: vi.fn(async () => ({
      sessionId: resumedSessionId ?? `sess-${options?.model ?? "x"}-${fakeClients.length + 1}`,
      model: {
        provider: options?.provider ?? "anthropic",
        id: options?.model ?? "claude-sonnet-5",
      },
    })),
    getLastAssistantText: vi.fn(async () => (replyTextFor ? replyTextFor(index) : "ответил агент")),
    promptAndWait: vi.fn(async () => {
      if (failNextPrompt) {
        const error = failNextPrompt;
        failNextPrompt = null;
        throw error;
      }
      if (!blockedPromptIndexes.has(index)) return;
      const slot = { resolve: () => {} };
      promptWaiters[index] = slot;
      blockedInFlight++;
      await new Promise<void>((resolve) => {
        slot.resolve = resolve;
      });
      blockedInFlight--;
    }),
    onEvent: vi.fn((listener: (event: unknown) => void) => {
      listeners.push(listener);
      return () => {};
    }),
    emit: (event: unknown) => {
      for (const listener of listeners) listener(event);
    },
  };
  fakeClients.push(client);
  promptWaiters.push({ resolve: () => {} });
  return client;
}

function lastClient(): FakeRpcClient {
  const client = fakeClients.at(-1);
  if (!client) throw new Error("no fake RpcClient created");
  return client;
}

const mockRuntime = {
  getModels: vi.fn(() => CATALOG),
  getAvailable: vi.fn(async () => CATALOG),
  getProviders: vi.fn(() => PROVIDERS),
  getProvider: vi.fn((id: string) => PROVIDERS.find((p) => p.id === id)),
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

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => { const actual=await importOriginal<any>(); return { ...actual,
  getPackageDir: () => "/mock/pi-pkg",
  ModelRuntime: {
    create: vi.fn(async () => mockRuntime),
  },
  // Ход чата теперь внутри сервера (createAgentSession, владелец
  // 02.10.2026). Переходник на прежнего фальшивого клиента: проверки
  // поведения чата остаются те же — промпт, события, ответ, сессия.
  createAgentSession: vi.fn(async (opts: any) => {
    const id: string | undefined = opts.sessionManager?.getSessionId?.();
    const resumed = id && !/^[0-9a-f-]{36}$/i.test(id) ? id : null;
    const planning = !opts.tools.includes("bash");
    const client = makeFakeRpcClient({
      cwd: opts.cwd,
      model: opts.model?.id,
      provider: opts.model?.provider,
      args: [...(resumed ? ["--session-id", resumed] : []), ...(planning ? ["--tools", "read"] : [])],
    });
    const state = await client.getState();
    if (restoreViaDisk) {
      diagnosticManager=opts.sessionManager;
      state.sessionId=opts.sessionManager.getSessionId();
    }
    let last = "";
    let activeToolNames: string[] = [];
    const agent = captureChatBoundary ? {
      transformContext: undefined as undefined | ((messages: any[]) => Promise<any[]>),
    } : undefined;
    return {
      session: {
        ...(agent ? { agent } : {}),
        sessionId: state.sessionId,
        setActiveToolsByName: (names: string[]) => { activeToolNames = names; },
        subscribe: (listener: (event: unknown) => void) => client.onEvent(listener),
        prompt: async (text: string) => {
          if (agent?.transformContext) {
            chatBoundary = await agent.transformContext([
              {role:"system",content:"OLD_SYSTEM_FIXTURE"},
              ...(restoreViaDisk ? opts.sessionManager.getBranch().filter((e:any)=>e.type==="message").map((e:any)=>e.message) : []),
              {role:"user",content:text},
            ]);
          }
          if (inspectGoalBoundary && chatBoundary) {
            const report = opts.customTools?.find((tool: any) => tool.name === "taskflow_goal_report");
            const turn = {messages: chatBoundary, reportAccepted: false};
            goalBoundaries.push(turn);
            if (report && activeToolNames.includes(report.name) && goalBoundaries.length > 1) {
              const result = await report.execute("goal-boundary-fixture", {status: "blocked", detail: "Тестовый блокер"});
              turn.reportAccepted = result.isError !== true;
            }
          }
          await client.promptAndWait(text, undefined, 0);
          last = await client.getLastAssistantText();
        },
        abort: () => client.abort(),
        dispose: () => { void client.stop(); },
        getLastAssistantText: () => last,
      },
    };
  }),
}; });

const eagerRoleMcp=vi.hoisted(()=>vi.fn(async()=>({tools:[],close:async()=>{}})));
const eagerComposio=vi.hoisted(()=>vi.fn(async()=>({tools:[],close:async()=>{}})));
vi.mock("../src/runtime/graftMcp.js",async original=>({...await original<typeof import("../src/runtime/graftMcp.js")>(),connectRoleMcp:eagerRoleMcp}));
vi.mock("../src/runtime/composioRuntime.js",async original=>({...await original<typeof import("../src/runtime/composioRuntime.js")>(),connectRoleComposio:eagerComposio}));

// === Замоканный embeddingClient ===
// Проверяем доставку и состав запроса Pi, а не доступность живой памяти.
vi.mock("../src/lib/agentMemoryClient.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/agentMemoryClient.js")>(),
  agentMemorySearch: vi.fn(async () => []),
}));

//
// Семантический подбор роли («Авто») ходит в Ollama через этот клиент. На
// тестах эмбеддинги нам не нужны — мы тестируем @упоминание, и пусть
// «Авто» тихо вернёт null, чтобы не зависеть от сетевых вызовов и
// содержимого role_embeddings.

vi.mock("../src/lib/embeddingClient.js", () => ({
  getEmbeddings: vi.fn(async () => ({
    embeddings: [],
    dim: 0,
    durationMs: 0,
  })),
}));

// === Замоканный ../src/ws.js — ловим бродкасты chats:typing ===
//
// Реальные фактические экспорты ws.ts (проверено grep -n "^export"):
// resetAllOffline, addClient, removeClient, onUserGone, broadcast,
// broadcastTaskEvent, broadcastToUsers. Мокаем все, чтобы не уронить
// код, который может дёрнуть их за пределами этого теста (WS-роуты в
// buildApp()); broadcastToUsers пишет вызовы в broadcastCalls для
// проверки поля tool в chats:typing.
const broadcastCalls: Array<{ userIds: unknown; event: any }> = [];

vi.mock("../src/ws.js", () => ({
  resetAllOffline: vi.fn(),
  addClient: vi.fn(),
  removeClient: vi.fn(),
  onUserGone: vi.fn(),
  broadcast: vi.fn(),
  broadcastTaskEvent: vi.fn(),
  broadcastToUsers: vi.fn((userIds: unknown, event: any) => {
    broadcastCalls.push({ userIds, event });
  }),
}));

// === Вспомогательные штуки ===

function seedRoleAccounts(): void {
  const roles = [
    "researcher", "analyst", "critic_verifier",
    "architect", "builder", "qa", "designer",
  ];
  const insert = db.prepare(
    `INSERT OR IGNORE INTO users
       (id, name, role, role_key, type, email, password_hash, is_system_bot)
     VALUES (?, ?, 'agent', ?, 'ai', ?, '!test', 1)`,
  );
  for (const r of roles) {
    insert.run(`role_${r}`, r, r, `${r}@test`);
  }
}

function chatMessageCount(chatId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) as n FROM chat_messages WHERE chat_id = ?")
    .get(chatId) as { n: number };
  return row.n;
}

function messagesByAuthor(chatId: string, fromUserId: string) {
  const rows = db
    .prepare(
      `SELECT id, text, channel, chat_id, reply_to_message_id FROM chat_messages
        WHERE chat_id = ? AND from_user_id = ? ORDER BY created_at ASC`,
    )
    .all(chatId, fromUserId) as Array<{
      id: string;
      text: string;
      channel: string;
      chat_id: string;
      reply_to_message_id: string | null;
    }>;
  return rows.map((row) => ({ ...row, text: unwrapRoleEnvelope(row.text) }));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** vi.waitFor с запасом: старт хода роли занимает секунды, а не 1 с по умолчанию. */
const waitFor = (fn: () => unknown | Promise<unknown>) => vi.waitFor(fn, { timeout: 15_000, interval: 25 });
/** Сколько ходов сейчас намеренно удержаны тестом (blockPromptFor). */
let blockedInFlight = 0;
/**
 * «Дать асинхронному доделаться». Раньше это был сон на фиксированные
 * 30–250 мс, а старт хода роли (сессия, правила, домашняя папка) занимает
 * около трёх секунд — тесты смотрели на пустой чат. Теперь после паузы ждём,
 * пока очередь доставки опустеет, но не дольше 15 с и не дольше, чем тест
 * сам держит ход (blockPromptFor).
 */
async function tick(ms = 50): Promise<void> {
  await sleep(ms);
  const started = Date.now();
  let waited = false;
  while (
    Date.now() - started < 15_000 &&
    blockedInFlight === 0 &&
    db.prepare("SELECT 1 FROM chat_message_queue WHERE status IN ('pending','picked') LIMIT 1").get()
  ) {
    waited = true;
    await sleep(25);
  }
  if (waited) await sleep(20);
}

describe("Чаты (этап 2, онлайн-сессия Пи)", () => {
  let app: FastifyInstance;
  let ownerId: string;
  let ownerAuth: string;

  const bearer = (jwt: string) => ({ authorization: `Bearer ${jwt}` });

  async function reg(name: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        name,
        email: `${name}-${Date.now()}-${Math.random()}@test`,
        password: "password123",
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    return { id: body.user.id as string, jwt: body.token as string };
  }

  async function createChat(payload: Record<string, unknown>) {
    return app.inject({
      method: "POST",
      url: "/api/threads",
      headers: ownerAuth,
      payload,
    });
  }

  beforeAll(async () => {
    app = await buildApp();
    seedRoleAccounts();
    const owner = await reg("ChatOwner2");
    ownerId = owner.id;
    ownerAuth = bearer(owner.jwt);
    // Чаты создаёт только владелец (migration 220): тестовый пользователь —
    // владелец, а посеянный u1 понижен, иначе ownerId() вернёт его.
    db.prepare("UPDATE users SET role = 'agent' WHERE id = 'u1'").run();
    db.prepare("UPDATE users SET role = 'owner' WHERE id = ?").run(owner.id);
  });

  beforeEach(() => {
    fakeClients.length = 0;
    captureChatBoundary = false;
    goalResearch.needed=false; goalResearch.seen="";
    chatBoundary = undefined;
    restoredHistoryFixture = [];
    restoreViaDisk=false; diagnosticManager=undefined;
    goalBoundaries.length = 0;
    inspectGoalBoundary = false;
    blockedInFlight = 0;
    blockedPromptIndexes.clear();
    promptWaiters.length = 0;
    broadcastCalls.length = 0;
    replyTextFor = null;
    // Сбрасываем in-memory карту активных сессий и лок, чтобы тесты
    // не цеплялись друг за друга. На каждый тест — чистое состояние.
    resetModelRuntime();
    _resetActiveChatRunsForTests();
    _resetChatRoleLocksForTests();
    _resetChatRoleQueuesForTests();
    _resetChatRolePickerForTests();
  });

  afterEach(async () => {
    // Сбрасываем чаты и их сообщения, чтобы каждый тест начинал с пустого
    // множества. Каскад ON DELETE CASCADE уберёт chat_members и
    // chat_sessions автоматически.
    db.prepare("DELETE FROM chat_message_queue").run();
    db.prepare("DELETE FROM chats").run();
    db.prepare("DELETE FROM chat_messages").run();
    db.prepare("DELETE FROM chat_sessions").run();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  function seedPiChatInstructionFixture(role:string, goal=false) {
    // Use the strict Pi path without reading live role files.
    const roleDir=join(process.env.TASKFLOW_ROLES_DIR!,role);
    mkdirSync(roleDir,{recursive:true});
    writeFileSync(join(roleDir,"SYSTEM.md"),"Fixture system instructions");
    writeFileSync(join(roleDir,"ROLE.md"),"Fixture role "+role);
    writeFileSync(join(roleDir,"AGENTS.md"),"Fixture agent instructions"+(goal ? "\n\n<!-- taskflow:goal-only -->\n"+goalPolicyFixture+"\n<!-- /taskflow:goal-only -->" : ""));
  }

  it("sends a plain chat prompt before connecting any optional provider",async()=>{
    seedPiChatInstructionFixture("architect");
    captureChatBoundary=true;
    eagerRoleMcp.mockClear();
    eagerComposio.mockClear();
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const sent=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers:ownerAuth,payload:{text:"Чем отличается капучино от эспрессо?"}});
    expect(sent.statusCode).toBe(200);
    await waitFor(()=>expect(chatBoundary).toBeDefined());
    expect(eagerRoleMcp).not.toHaveBeenCalled();
    expect(eagerComposio).not.toHaveBeenCalled();
  });

  it.each([false,true])("starts without automatic lookup or old context (new-session=%s)",async(resetRequested)=>{
    seedPiChatInstructionFixture("architect");
    captureChatBoundary=true;
    const search=vi.mocked((await import("../src/lib/agentMemoryClient.js")).agentMemorySearch);
    search.mockClear();
    const text="Объясни что такое репозиторий";
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    if(resetRequested){
      db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel) VALUES('mak346-old',?,?,?,'chat')")
        .run(ownerId,chatId,"OLD_UNIQUE_CHAT_FACT_346");
      const {createChatGoal,latestChatGoal}=await import("../src/runtime/chatGoals.js");
      createChatGoal({id:"mak346-old",chatId,roleId:"role_architect",text:"OLD_GOAL_346"});
      const {createQuestionRow,questionById}=await import("../src/lib/chatQuestions.js");
      const q=createQuestionRow({chatId,roleId:"role_architect",payload:{questions:[{question:"OLD_QUESTION_346",options:[{label:"Да"},{label:"Нет"}]}]}});
      const reset=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/new-session",headers:ownerAuth,payload:{role_id:"role_architect"}});
      expect(reset.statusCode).toBe(200);
      expect(latestChatGoal(chatId)?.status).toBe("paused");
      expect(questionById(q.id)?.status).toBe("cancelled");
    }
    const result=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers:ownerAuth,payload:{text}});
    expect(result.statusCode).toBe(200);
    await waitFor(()=>expect(chatBoundary).toBeDefined());
    expect(search).not.toHaveBeenCalled();
    const raw=JSON.stringify(chatBoundary);
    expect(raw).toContain(text);
    expect(raw).not.toMatch(/OLD_UNIQUE_CHAT_FACT_346|OLD_GOAL_346|OLD_QUESTION_346|Похоже, пригодятся|Записи памяти|Роль: Архитектор|intent_estimate|Чек-лист: null/);
    const system=chatBoundary!.filter(m=>m.role==="system");
    expect(Object.values(system[0].sections)).toEqual(["Fixture system instructions","Fixture role architect","Fixture agent instructions"]);
  });

  it.each(["none","project","disk"])("uses only the owner's manual workspace selection (%s)",async(mode)=>{
    const selected=mode!=="none";
    seedPiChatInstructionFixture("architect");
    captureChatBoundary = true;
    const disk=mkdtempSync(join(tmpdir(),"role-workspace-manual-"));
    const root=join(disk,"Projects");
    const cwd=mode==="disk"?join(disk,"Documents"):join(root,"ExampleProject");
    mkdirSync(root);
    mkdirSync(cwd);
    const oldRoot=process.env.TASKFLOW_PROJECTS_ROOT;
    const oldFetch=globalThis.fetch;
    const oldRole=(db.prepare("SELECT role FROM users WHERE id=?").get(ownerId) as {role:string}).role;
    const oldEnabled=(db.prepare("SELECT chat_intent_enabled FROM jev_settings WHERE id=1").get() as {chat_intent_enabled:number}).chat_intent_enabled;
    process.env.TASKFLOW_PROJECTS_ROOT=root;
    db.prepare("UPDATE users SET role='owner' WHERE id=?").run(ownerId);
    db.prepare("UPDATE jev_settings SET chat_intent_enabled=0 WHERE id=1").run();
    const network=vi.fn(async(_url:unknown,_init?:RequestInit)=>new Response(JSON.stringify({done:true,message:{
      content:JSON.stringify({missing:"none",workspace:"ask"}),
    }})));
    globalThis.fetch=network as typeof fetch;
    try{
      const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
      const base=`/api/threads/${chatId}`;
      if(mode==="disk"){
        const viewer=await reg("NonOwnerDiskPicker");
        db.prepare("UPDATE users SET role='agent' WHERE id=?").run(viewer.id);
        const diskURL=base+"/workspace/browse?path="+encodeURIComponent(disk);
        expect((await app.inject({method:"GET",url:diskURL,headers:bearer(viewer.jwt)})).statusCode).toBe(403);
        expect((await app.inject({method:"PUT",url:base+"/workspace",headers:bearer(viewer.jwt),payload:{name:cwd}})).statusCode).toBe(403);
        const browse=await app.inject({method:"GET",url:base+"/workspace/browse?path="+encodeURIComponent(disk),headers:ownerAuth});
        expect(browse.statusCode).toBe(200);
        expect(browse.json().entries).toContainEqual({name:"Documents",path:cwd,git:false});
        expect((await app.inject({method:"PUT",url:base+"/workspace",headers:ownerAuth,payload:{name:"/"}})).statusCode).toBe(400);
      }
      const name=mode==="disk"?cwd:"ExampleProject";
      if(selected) expect((await app.inject({method:"PUT",url:base+"/workspace",headers:ownerAuth,payload:{name}})).json().selected).toBe(name);
      const text=selected?"Проверь код":"Почему ты проверяешь одно и то же по сто раз?";
      expect((await app.inject({method:"POST",url:base+"/messages",headers:ownerAuth,payload:{text}})).statusCode).toBe(200);
      await waitFor(()=>expect(fakeClients).toHaveLength(1));
      await waitFor(()=>expect(fakeClients[0].promptAndWait).toHaveBeenCalled());
      if(selected) expect(fakeClients[0].options.cwd).toBe(cwd);
      else expect(fakeClients[0].options.cwd).not.toBe(cwd);
      expect(fakeClients[0].promptAndWait.mock.calls[0][0]).toContain(text);
      expect(db.prepare("SELECT COUNT(*) n FROM chat_questions WHERE chat_id=?").get(chatId)).toEqual({n:0});
      expect(network.mock.calls.filter(([,init])=>JSON.parse(String(init?.body??"{}")).format?.properties?.missing)).toHaveLength(0);
    }finally{
      globalThis.fetch=oldFetch;
      if(oldRoot===undefined)delete process.env.TASKFLOW_PROJECTS_ROOT;
      else process.env.TASKFLOW_PROJECTS_ROOT=oldRoot;
      db.prepare("UPDATE users SET role=? WHERE id=?").run(oldRole,ownerId);
      db.prepare("UPDATE jev_settings SET chat_intent_enabled=? WHERE id=1").run(oldEnabled);
      rmSync(disk,{recursive:true,force:true});
    }
  });

  it("uses local clarification without putting its result in the ordinary chat",async()=>{
    seedPiChatInstructionFixture("architect");
    captureChatBoundary = true;
    const jev=await import("../src/lib/jev.js");
    const oldFetch=globalThis.fetch;
    const oldRole=(db.prepare("SELECT role FROM users WHERE id=?").get(ownerId) as {role:string}).role;
    db.prepare("UPDATE users SET role='owner' WHERE id=?").run(ownerId);
    jev.saveJevSettings({apiKey:"oc_sk_fixture",baseUrl:"https://opencode.ai/inference/systemone",model:"jev-1.13-free",chatIntentEnabled:true});
    const network=vi.fn(async(_url:unknown,init:RequestInit)=>{
      const format=JSON.parse(String(init.body??"{}")).format;
      const verdict={missing:"none",...(format?.properties?.workspace ? {workspace:"none"} : {})};
      return new Response(JSON.stringify({done:true,message:{content:JSON.stringify(verdict)}}));
    });
    globalThis.fetch=network as typeof fetch;
    try {
      const created=await createChat({kind:"direct",member_ids:["role_architect"]});
      const chatId=created.json().chat.id;
      const sent=await app.inject({method:"POST",url:`/api/threads/${chatId}/messages`,headers:ownerAuth,payload:{text:"Почему ты изменил кнопку?"}});
      expect(sent.statusCode).toBe(200);
      await waitFor(()=>expect(fakeClients).toHaveLength(1));
      // Конец хода — когда очередь доставки опустела (stop клиента рантайм больше не зовёт).
    await tick(20);
      const prompt=fakeClients[0].promptAndWait.mock.calls[0][0];
      expect(prompt).toContain("Почему ты изменил кнопку?");
      expect(prompt).not.toContain("intent_estimate");
      expect(prompt).not.toMatch(/ответ словами|Первым делом|Мессенджер: максимум|Не берись за чужое звено|Память этой роли — TaskFlow/);
      const boundary = chatBoundary!;
      const system = boundary.filter(message => message.role === "system");
      expect(system).toHaveLength(1);
      expect(Object.values(system[0].sections)).toEqual([
        "Fixture system instructions", "Fixture role architect", "Fixture agent instructions",
      ]);
      expect(boundary.at(-1)).toMatchObject({role:"user",content:prompt});
      expect(JSON.stringify(boundary)).not.toMatch(/OLD_SYSTEM_FIXTURE|Первым делом|Мессенджер: максимум|Память этой роли — TaskFlow/);
      const calls=network.mock.calls.filter(([url,options])=>String(url)==="http://127.0.0.1:11434/api/chat" && JSON.parse(String(options.body??"{}")).format?.properties?.missing);
      expect(calls).toHaveLength(1);
      const [url,options]=calls[0];
      expect(String(url)).toBe("http://127.0.0.1:11434/api/chat");
      const payload=JSON.parse(String(options.body));
      expect(JSON.parse(payload.messages[1].content).message).toContain("Почему ты изменил кнопку?");
      expect(db.prepare("SELECT task_id,status,reason FROM context_operations WHERE scenario='chatClarification'").get())
        .toEqual({task_id:null,status:"ok",reason:"enough"});
    } finally {globalThis.fetch=oldFetch;jev.resetJevSettings();db.prepare("UPDATE users SET role=? WHERE id=?").run(oldRole,ownerId);}
  });

  it.each([undefined, "unknown-goal"])("refuses a goal without a persisted goal/message pair (%s)", async goalId => {
    seedPiChatInstructionFixture("architect");
    captureChatBoundary = true;
    const {startChatRun} = await import("../src/runtime/PiRuntimeAdapter.js");
    const chatId = (await createChat({kind:"direct", member_ids:["role_architect"]})).json().chat.id;
    replyTextFor = index => fakeClients[index]?.promptAndWait.mock.calls.length === 1
      ? "Старый текст цели.\nЦЕЛЬ: ПРОДОЛЖАЮ" : "Старый итог.";
    await expect(startChatRun({
      chatId, role:"architect", roleId:"role_architect", mode:"goal", goalId, prompt:"Не запускать без сохранённой цели."
    })).rejects.toMatchObject({code:"CHAT_RUN_CANCELLED"});
    expect(fakeClients).toHaveLength(0);
    expect(chatBoundary).toBeUndefined();
  });

  const approveGoalFromComposer=async (root:string)=>{
    let question:any;
    await waitFor(async()=>{
      question=(await app.inject({url:root+"/composer-status",headers:ownerAuth})).json().question_state.pending?.question;
      expect(question?.questions[0]?.header).toBe("План цели");
    });
    const answer=await app.inject({method:"POST",url:root+"/questions/"+question.id+"/answer",headers:ownerAuth,
      payload:{answers:[{questionIndex:0,selected:["Утвердить план"]}]}});
    expect(answer.statusCode).toBe(200);
    return answer;
  };

  it("gates an underspecified goal on the server before running Pi", async () => {
    seedPiChatInstructionFixture("architect",true);
    captureChatBoundary = true;
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const root="/api/threads/"+chatId;
    const text="Сделай, чтобы всё работало лучше.";
    const started=await app.inject({method:"POST",url:root+"/messages",headers:ownerAuth,payload:{text,work_mode:"goal"}});
    expect(started.statusCode).toBe(200);
    const id=started.json().goal.id;
    const status=async ()=>(await app.inject({url:root+"/composer-status",headers:ownerAuth})).json().question_state.pending;
    let question:any;
    await waitFor(async()=>{
      question=(await status())?.question;
      expect(question?.questions.map((v:any)=>v.header)).toEqual(["Результат","Объект","Проверка"]);
    });
    expect(fakeClients).toHaveLength(0);
    expect((await app.inject({url:root+"/goal",headers:ownerAuth})).json().goal).toMatchObject({id,text,status:"waiting",phase:"plan"});
    const answer=await app.inject({method:"POST",url:"/api/questions/"+question.id+"/answer",headers:ownerAuth,
      payload:{answers:[
        {questionIndex:0,selected:[],custom:"Отчёт по синтетической задаче"},
        {questionIndex:1,selected:[],custom:"Два тестовых примера"},
        {questionIndex:2,selected:[],custom:"Сравнить итог с двумя контрольными примерами"},
      ]}});
    expect(answer.statusCode).toBe(200);
    expect(fakeClients).toHaveLength(0);
    await approveGoalFromComposer(root);
    await waitFor(()=>expect(fakeClients).toHaveLength(1));
    expect((await status())).toBeNull();
    expect((await app.inject({url:root+"/goal",headers:ownerAuth})).json().goal).toMatchObject({id,text});
    await waitFor(()=>expect(chatBoundary?.findLast(m=>m.role==="user" && typeof m.content==="string" && m.content.includes("Активная цель владельца"))?.content).toContain("двумя контрольными примерами"));
  });

  it("does not start or replace a goal when its intake answer defers it", async () => {
    seedPiChatInstructionFixture("architect",true);
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const root="/api/threads/"+chatId;
    const text="Приведи всё в порядок.";
    const started=await app.inject({method:"POST",url:root+"/messages",headers:ownerAuth,payload:{text,work_mode:"goal"}});
    expect(started.statusCode).toBe(200);
    const id=started.json().goal.id;
    let q:any;
    await waitFor(async()=>{
      q=(await app.inject({url:root+"/composer-status",headers:ownerAuth})).json().question_state.pending?.question;
      expect(q?.id).toBeTruthy();
    });
    const answer=await app.inject({method:"POST",url:root+"/questions/"+q.id+"/answer",headers:ownerAuth,
      payload:{answers:[{questionIndex:0,selected:["Уточню позже"]}]}});
    expect(answer.statusCode).toBe(200);
    expect((await app.inject({url:root+"/goal",headers:ownerAuth})).json().goal).toMatchObject({id,text,status:"paused"});
    expect((await app.inject({url:root+"/composer-status",headers:ownerAuth})).json().question_state.pending).toBeNull();
    expect(fakeClients).toHaveLength(0);
  });

  it("asks only for the missing goal object even when result and verification are supplied",async()=>{
    seedPiChatInstructionFixture("architect",true);
    captureChatBoundary=true;
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const root="/api/threads/"+chatId;
    const original="Результат: отчёт по двум примерам. Проверка: сравнить оба итога с образцом.";
    const started=await app.inject({method:"POST",url:root+"/messages",headers:ownerAuth,payload:{text:original,work_mode:"goal"}});
    expect(started.statusCode).toBe(200);
    let q:any;
    await waitFor(async()=>{
      q=(await app.inject({url:root+"/composer-status",headers:ownerAuth})).json().question_state.pending?.question;
      expect(q?.questions.map((v:any)=>v.header)).toEqual(["Объект"]);
    });
    expect(fakeClients).toHaveLength(0);
    const answer=await app.inject({method:"POST",url:root+"/questions/"+q.id+"/answer",headers:ownerAuth,
      payload:{answers:[{questionIndex:0,selected:[],custom:"Примеры А и Б из тестового набора"}]}});
    expect(answer.statusCode).toBe(200);
    let approval:any;
    await waitFor(async()=>{
      approval=(await app.inject({url:root+"/composer-status",headers:ownerAuth})).json().question_state.pending?.question;
      expect(approval?.questions[0]?.header).toBe("План цели");
    });
    expect(approval.questions[0].question).toContain("Примеры А и Б из тестового набора");
    expect(fakeClients).toHaveLength(0);
    expect((await app.inject({method:"POST",url:root+"/questions/"+approval.id+"/answer",headers:ownerAuth,
      payload:{answers:[{questionIndex:0,selected:["Утвердить план"]}]}})).statusCode).toBe(200);
    await waitFor(()=>expect(chatBoundary?.findLast(m=>m.role==="user" && typeof m.content==="string" && m.content.includes("Активная цель владельца"))?.content).toContain("Объект: Примеры А и Б из тестового набора"));
    expect(fakeClients).toHaveLength(1);
    expect((await app.inject({url:root+"/goal",headers:ownerAuth})).json().goal).toMatchObject({id:started.json().goal.id,text:original});
  });

  it("uses a read-only research turn and returns to a goal plan before work",async()=>{
    seedPiChatInstructionFixture("architect",true);
    goalResearch.needed=true;
    captureChatBoundary=true;
    replyTextFor=()=> "Найден контрольный набор в материалах.";
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const root="/api/threads/"+chatId;
    const text="Результат: отчёт. Объект: тестовый набор. Проверка: сверить два примера.";
    const r=await app.inject({method:"POST",url:root+"/messages",headers:ownerAuth,payload:{text,work_mode:"goal"}});
    expect(r.statusCode).toBe(200);
    let approval:any;
    await waitFor(async()=>{
      approval=(await app.inject({url:root+"/composer-status",headers:ownerAuth})).json().question_state.pending?.question;
      expect(approval?.questions[0]?.header).toBe("План цели");
    });
    expect(goalResearch.seen).toContain("Найден контрольный набор");
    expect(fakeClients).toHaveLength(1);
    expect(fakeClients[0].promptAndWait.mock.calls[0][0]).toContain("Исследование внутри цели");
    expect((await app.inject({url:root+"/goal",headers:ownerAuth})).json().goal).toMatchObject({id:r.json().goal.id,text,phase:"plan",status:"waiting"});
    expect((await app.inject({method:"POST",url:root+"/questions/"+approval.id+"/answer",headers:ownerAuth,
      payload:{answers:[{questionIndex:0,selected:["Уточню позже"]}]}})).statusCode).toBe(200);
    expect(fakeClients).toHaveLength(1);
  });

  const goalPolicyFixture = [
      "## Активная цель",
      "Эти правила применяются только при наличии инструмента taskflow_goal_report.",

      "Сначала сверяй ожидаемый результат, границы и способ проверки с целью владельца. Если новые сведения создают существенную неоднозначность, спроси через taskflow_ask_user_question и жди ответа; не подменяй цель и не начинай зависящую от ответа работу.",
      "Когда цель понятна, составь или актуализируй чек-лист через taskflow_work_plan и работай без отдельного подтверждения чек-листа. Разрешения на отдельные действия остаются обязательными. Перед концом хода сообщи taskflow_goal_report.",
      "В режиме цели не повторяй уже выполненные действия. План не заменяет проверку результата.",
      "Продолжай активную цель с текущего пункта. Если есть итог, приложи результат проверки.",
    ].join("\n");

  it("does not put scoped goal rules into the ordinary Pi prompt", async () => {
    seedPiChatInstructionFixture("architect");
    captureChatBoundary = true;
    const baseline = "Fixture system instructions\n";
    writeFileSync(join(process.env.TASKFLOW_ROLES_DIR!, "architect", "SYSTEM.md"),
      baseline + "\n\n<!-- taskflow:goal-only -->\n" + goalPolicyFixture + "\n<!-- /taskflow:goal-only -->");
    const chatId = (await createChat({kind:"direct", member_ids:["role_architect"]})).json().chat.id;
    const result = await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers:ownerAuth,payload:{text:"Проверка обычного чата"}});
    expect(result.statusCode).toBe(200);
    await waitFor(() => expect(chatBoundary).toBeDefined());
    const system = chatBoundary!.filter(m => m.role==="system");
    expect(system).toHaveLength(1);
    expect(system[0].sections.preamble).toBe(baseline);
    expect(JSON.stringify(chatBoundary)).not.toMatch(/taskflow:goal-only|В режиме цели не повторяй/);
  });

  it.each(["legacy", "full", "partial", "role-only", "scoped", "scoped-partial"])("captures Pi goal boundaries: %s", async (variant) => {
    seedPiChatInstructionFixture("architect");
    const policy = goalPolicyFixture;
    const roleDir=join(process.env.TASKFLOW_ROLES_DIR!, "architect");
    const systemText = "Fixture system instructions" + (variant === "full" ? "\n\n" + policy + "\n" : variant === "partial" ? "\n\n" + policy.replace("Перед концом хода сообщи taskflow_goal_report.", "") + "\n" : "");
    const scoped = variant === "scoped" || variant === "scoped-partial";
    const sourceSystem = scoped ? systemText + "\n\n<!-- taskflow:goal-only -->\n" +
      (variant === "scoped" ? policy : policy.split("\n")[0]) + "\n<!-- /taskflow:goal-only -->" : systemText;
    const goalSystem = scoped ? systemText + "\n\n" + (variant === "scoped" ? policy : policy.split("\n")[0]) : systemText;
    const roleText = "Fixture role architect" + (variant === "role-only" ? "\n\n" + policy : "");
    writeFileSync(join(roleDir,"SYSTEM.md"),sourceSystem);
    writeFileSync(join(roleDir,"ROLE.md"),roleText);
    captureChatBoundary = true;
    inspectGoalBoundary = true;
    const chatId = (await createChat({kind: "direct", member_ids: ["role_architect"]})).json().chat.id;
    const url = `/api/threads/${chatId}`;
    const send = (payload: Record<string, string>) =>
      app.inject({method: "POST", url: url + "/messages", headers: ownerAuth, payload});
    const readGoal = async () =>
      (await app.inject({method: "GET", url: url + "/goal", headers: ownerAuth})).json().goal;
    const goal = "Результат: проверенная тестовая задача. Объект: контрольные примеры. Проверка: сравнить с контрольными примерами.";
    const started = await send({text: goal, work_mode: "goal"});
    expect(started.statusCode).toBe(200);
    const id = started.json().goal.id;
    await approveGoalFromComposer(url);
    await waitFor(async () => expect(await readGoal()).toMatchObject({id, status: "blocked"}));
    if (!scoped) {
      expect(goalBoundaries).toHaveLength(0);
      expect(fakeClients).toHaveLength(0);
      expect(await readGoal()).toMatchObject({id,status:"blocked"});
      expect(db.prepare("SELECT turns FROM chat_goals WHERE id=?").get(id)).toMatchObject({turns:0});
      return;
    }
    expect(goalBoundaries).toHaveLength(2);
    expect(goalBoundaries[1].reportAccepted).toBe(true);
    const stale = await send({text: "Продолжи", work_mode: "work", resume_goal_id: "stale"});
    expect(stale.statusCode).toBe(409);
    expect(goalBoundaries).toHaveLength(2);
    const resumed = await send({text: "Продолжи с текущего пункта", work_mode: "work", resume_goal_id: id});
    expect(resumed.statusCode).toBe(200);
    await waitFor(async () => expect(await readGoal()).toMatchObject({id, status: "blocked"}));
    await waitFor(() => expect(goalBoundaries).toHaveLength(3));
    expect(goalBoundaries[2].reportAccepted).toBe(true);
    const prompts = goalBoundaries.map(({messages}) => {
      const system = messages.filter(message => message.role === "system");
      expect(system).toHaveLength(1);
      expect(Object.values(system[0].sections)).toEqual([
        goalSystem, roleText, "Fixture agent instructions",
      ]);
      // Runtime data (current checklist) is appended separately after the user prompt.
      // Inspect the newest actual goal message, not that stable data suffix.
      const user = messages.findLast(message => message.role==="user" &&
        typeof message.content==="string" && message.content.includes("Активная цель владельца (формулировка неизменна):\n" + goal));
      expect(user).toBeDefined();
      expect(user!.content).toContain("Активная цель владельца (формулировка неизменна):\n" + goal);
      expect(user.content).not.toContain("taskflow_goal_report");
      expect(user.content).not.toContain("taskflow_work_plan");
      expect(user.content).not.toContain("taskflow_ask_user_question");
      expect(user.content).not.toContain("прогресс, проверенный итог или блокер");
      return user.content;
    });
    expect(prompts[1]).toContain("Состояние: продолжение активной цели.");
    expect(prompts[2]).toContain("Продолжи с текущего пункта");
    if(variant==="scoped"){
      const {normalizeContext}=await import("@earendil-works/pi-ai");
      const {streamSimple}=await import("@earendil-works/pi-ai/api/openai-completions");
      for(const {messages} of goalBoundaries){
        const sendWire=vi.fn<typeof fetch>(async(input,init)=>{
          const request=new Request(input,init);
          const body=await request.json();
          expect(request.url).toBe("http://127.0.0.1:1/v1/chat/completions");
          expect(request.method).toBe("POST");
          const sys=body.messages.filter((m:{role:string})=>m.role==="system"||m.role==="developer");
          expect(sys).toHaveLength(1);
          expect(sys[0].content).toBe(goalSystem+"\n\n"+roleText+"\n\nFixture agent instructions");
          expect(JSON.stringify(body.messages).match(/В режиме цели не повторяй/g)).toHaveLength(1);
          expect(JSON.stringify(body.messages)).not.toContain("taskflow:goal-only");
          return new Response("data: "+JSON.stringify({
            id:"fixture",object:"chat.completion.chunk",created:1,model:"fixture-only",
            choices:[{index:0,delta:{role:"assistant",content:"OK"},finish_reason:"stop"}],
          })+"\n\ndata: [DONE]\n\n",{headers:{"Content-Type":"text/event-stream"}});
        });
        const output=await streamSimple({id:"fixture-only",name:"Fixture only",api:"openai-completions",provider:"openai",baseUrl:"http://127.0.0.1:1/v1",reasoning:false,input:["text"],contextWindow:8192,maxTokens:100,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}},normalizeContext({messages:messages.map(m=>({timestamp:0,...m}))}),{apiKey:"fixture-only",fetch:sendWire,signal:AbortSignal.timeout(2000)}).result();
        expect(sendWire).toHaveBeenCalledTimes(1);
        expect(output.stopReason,output.errorMessage).toBe("stop");
      }
    }
  });

  it("keeps the first user-visible answer in history after the checker blocks a later step",async()=>{
    seedPiChatInstructionFixture("architect");
    captureChatBoundary=true;
    blockPromptFor(0);
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const url=`/api/threads/${chatId}/messages`;
    const send=app.inject({method:"POST",url,headers:ownerAuth,payload:{text:"Проверь видимый результат",work_mode:"work"}});
    await waitFor(()=>expect(blockedInFlight).toBe(1));
    try {
      const row=db.prepare("SELECT id FROM chat_messages WHERE chat_id=? AND from_user_id=?").get(chatId,ownerId) as {id:string};
      const {saveChatWorkPlan,markChatItemBlockedByServer}=await import("../src/lib/subtaskWorkPlan.js");
      saveChatWorkPlan(chatId,"role_architect",0,[{id:"visible",title:"Сверка",state:"in_progress"}],{sourceMessageId:row.id});
      const client=lastClient();
      client.emit({type:"message_update",assistantMessageEvent:{type:"text_delta",delta:"Полный ответ до проверки."}});
      client.emit({type:"tool_execution_start",toolCallId:"review-1",toolName:"taskflow_work_item_submit",args:{}});
      expect(markChatItemBlockedByServer(chatId,"role_architect","Провайдер проверки вернул 400")).toBe(true);
      client.emit({type:"tool_execution_end",toolCallId:"review-1",toolName:"taskflow_work_item_submit",isError:true});
      client.emit({type:"message_update",assistantMessageEvent:{type:"text_delta",delta:"Проверку сдать не удалось."}});
    } finally {releasePromptWaiter(0);}
    await send;
    await waitFor(async()=>{
      const reply=(await app.inject({url,headers:ownerAuth})).json().messages.find((m:any)=>m.from_user_id==="role_architect");
      expect(reply?.text).toContain("Полный ответ до проверки.");
      expect(reply?.text).toContain("Проверку сдать не удалось.");
      expect(reply?.text).toContain("Работа заблокирована.");
      expect(JSON.stringify(reply?.steps ?? {})).not.toContain("Полный ответ до проверки.");
    });
  });

  it("shows owner model request counts separately from budget denials and coverage gaps",async()=>{
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const url=`/api/threads/${chatId}/model-requests`;
    const {withChatModelRequestScope,withModelPurpose,currentModelRequestScope,recordModelRequest,
      recordModelCoverageGap,admitModelRequest}=await import("../src/runtime/chatModelRequests.js");
    const model={provider:"test",model:"m"};
    withChatModelRequestScope({chatId,messageId:"source-id",role:"architect"},()=>{
      const scope=currentModelRequestScope();
      recordModelRequest(scope,"attempt1",model,"http");
      withModelPurpose("review",()=>recordModelRequest(currentModelRequestScope(),"attempt2",model,"http"));
      recordModelCoverageGap(scope,"gap1",model);
      expect(()=>admitModelRequest(scope,"blocked1",model,"http")).toThrow("исчерпан");
    },2);
    expect((await app.inject({url})).statusCode).toBe(401);
    const guest=await reg("ModelUsageGuest");
    expect((await app.inject({url,headers:bearer(guest.jwt)})).statusCode).toBe(403);
    const response=await app.inject({url,headers:ownerAuth});
    expect(response.statusCode).toBe(200);
    expect(response.json().turns).toMatchObject([{
      message_id:"source-id",requests:2,blocked:1,unobserved:1,request_limit:2,
      breakdown:{role:{requests:1,blocked:1,unobserved:1},review:{requests:1,blocked:0,unobserved:0}},
    }]);
  });

  it("lets only the signed-in owner read a chat review journal", async () => {
    const chatId = (await createChat({kind: "direct", member_ids: ["role_architect"]})).json().chat.id;
    const second = (await createChat({kind: "direct", member_ids: ["role_architect"]})).json().chat.id;
    const {writeChatReviewAttempt} = await import("../src/runtime/chatReviewDiagnostics.js");
    const key = {chatId, roleId:"role_architect", sourceId:"original-turn", itemId:"draft", revision:7,
      reviewId:"review-1", provider:"test-provider", model:"review-v1"};
    writeChatReviewAttempt(key,{attempt:1,status:"provider_error",elapsedMs:27,code:"429",diagnostic:"HTTP 429: rate limit"});
    writeChatReviewAttempt(key,{attempt:2,status:"PASS",elapsedMs:21});
    writeChatReviewAttempt({...key,chatId:second,reviewId:"review-2"},{attempt:1,status:"REWORK",elapsedMs:11});
    const url = `/api/threads/${chatId}/review-attempts`;
    const another = await reg("ReviewReader");
    expect((await app.inject({url})).statusCode).toBe(401);
    expect((await app.inject({url,headers:bearer(another.jwt)})).statusCode).toBe(403);
    const view = await app.inject({url,headers:ownerAuth});
    expect(view.statusCode).toBe(200);
    expect(view.json().attempts).toMatchObject([
      { attempt:2, status:"PASS", provider:"test-provider", model:"review-v1", source_message_id:"original-turn", item_id:"draft", revision:7 },
      { attempt:1, status:"provider_error", error_code:"429", diagnostic:"HTTP 429: rate limit", review_id:"review-1" },
    ]);
    expect(view.json().attempts).toHaveLength(2);
    db.prepare("DELETE FROM chats WHERE id=?").run(chatId);
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_review_attempts WHERE chat_id=?").get(chatId)).toEqual({n:0});
  });

  it.each(["/openui-demo","/openui-demo crypto","/openui-demo f1"])("rejects retired chat demo %s before invoking a model", async(text)=>{
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const url=`/api/threads/${chatId}/messages`;
    const reply=await app.inject({method:"POST",url,headers:ownerAuth,payload:{text}});
    expect(reply.statusCode).toBe(410);
    expect(reply.json().error).toContain("/openui-demo swift");
    expect((db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id=?").get(chatId) as {n:number}).n).toBe(0);
    expect(fakeClients).toHaveLength(0);
  });

  it("retries the format of a blocked Pi goal without taking another goal step", async () => {
    seedPiChatInstructionFixture("architect",true);
    captureChatBoundary = true;
    inspectGoalBoundary = true;
    replyTextFor = (index) => {
      if (index === 0) return '{"schema_version":1,"ok":"yes","output":[]}';
      return fakeClients[index].promptAndWait.mock.calls.length === 1
        ? "Исправленный синтетический ответ.\nЦЕЛЬ: ПРОДОЛЖАЮ" : "Исправленный синтетический ответ.";
    };
    const chatId = (await createChat({kind: "direct", member_ids: ["role_architect"]})).json().chat.id;
    const url = `/api/threads/${chatId}`;
    const started = await app.inject({method:"POST", url:url+"/messages", headers:ownerAuth,
      payload:{text:"Результат: проверенная синтетическая задача. Объект: контрольные примеры. Проверка: сравнить с контрольными примерами.",work_mode:"goal"}});
    expect(started.statusCode).toBe(200);
    await approveGoalFromComposer(url);
    await waitFor(async () => {
      const messages = (await app.inject({method:"GET", url:url+"/messages", headers:ownerAuth})).json().messages;
      expect(messages.some((message:any)=>message.from_user_id==="role_architect" && JSON.stringify(message).includes("Исправленный синтетический ответ."))).toBe(true);
    });
    expect(fakeClients).toHaveLength(2);
    expect(fakeClients[0].promptAndWait).toHaveBeenCalledTimes(2);
    expect(fakeClients[1].promptAndWait).toHaveBeenCalledTimes(1);
    expect(fakeClients[1].promptAndWait.mock.calls[0][0]).toContain("Исправь только формат");
    expect(goalBoundaries[1].reportAccepted).toBe(true);
    expect(goalBoundaries[2].reportAccepted).toBe(false);
    const goal = (await app.inject({method:"GET", url:url+"/goal", headers:ownerAuth})).json().goal;
    expect(goal).toMatchObject({id:started.json().goal.id,status:"blocked"});
  });

  it("keeps the answer but shows an attestation plaque when the answer does not match the turn", async () => {
    seedPiChatInstructionFixture("architect");
    let nextReply = "Исправил server/src/runtime/chatLiveTurn.ts.";
    replyTextFor = () => nextReply;

    // Провал: ответ заявляет правку, а файл не записан и не читался.
    const failingChat = (await createChat({kind:"direct", member_ids:["role_architect"]})).json().chat.id;
    const failingUrl = "/api/threads/"+failingChat+"/messages";
    expect((await app.inject({method:"POST",url:failingUrl,headers:ownerAuth,payload:{text:"Поправь мелочь."}})).statusCode).toBe(200);
    const checked = await waitFor(async()=>{
      const res = await app.inject({method:"GET",url:failingUrl,headers:ownerAuth});
      const message = res.json().messages.find((m:any)=>m.from_user_id==="role_architect");
      expect(message?.text).toContain("Исправил server/src/runtime/chatLiveTurn.ts.");
      return message;
    });
    // Ответ сохранён целиком и не заблокирован: плашка только дописана рядом.
    expect(checked.text).toContain("Проверка не пройдена");
    const persisted = db.prepare("SELECT text FROM chat_messages WHERE id=?").get(checked.id) as {text:string};
    expect(persisted.text).toBe(checked.text);
    const recorded = db.prepare("SELECT status, diagnostic FROM chat_review_attempts WHERE chat_id=? AND item_id='answer-attestation'").all(failingChat) as Array<{status:string;diagnostic:string}>;
    expect(recorded).toHaveLength(1);
    expect(recorded[0].status).toBe("REWORK");
    expect(recorded[0].diagnostic).toContain("заявлена правка");

    // Успех: чистый ответ без находок и без плашки.
    nextReply = "Ответ без правок: только пояснение.";
    const cleanChat = (await createChat({kind:"direct", member_ids:["role_architect"]})).json().chat.id;
    const cleanUrl = "/api/threads/"+cleanChat+"/messages";
    expect((await app.inject({method:"POST",url:cleanUrl,headers:ownerAuth,payload:{text:"Просто поясни."}})).statusCode).toBe(200);
    const clean = await waitFor(async()=>{
      const res = await app.inject({method:"GET",url:cleanUrl,headers:ownerAuth});
      const message = res.json().messages.find((m:any)=>m.from_user_id==="role_architect");
      expect(message?.text).toContain("Ответ без правок");
      return message;
    });
    expect(clean.text).not.toContain("Проверка не пройдена");
    expect(db.prepare("SELECT 1 FROM chat_review_attempts WHERE chat_id=? AND item_id='answer-attestation'").get(cleanChat)).toBeUndefined();
  });

  it("attests Git metadata from raw tool results, without requiring the source to be read", async () => {
    seedPiChatInstructionFixture("architect");
    replyTextFor=()=>"- Неотслеживаемый файл `src/probe.test.ts`.\n- Незакоммиченные правки `src/locale/en.json`.";
    blockPromptFor(0);
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const url="/api/threads/"+chatId+"/messages";
    const send=app.inject({method:"POST",url,headers:ownerAuth,payload:{text:"Проверь состояние репозитория."}});
    try{
      await waitFor(async()=>{expect(promptWaiters[0]).toBeDefined();});
      const client=lastClient();
      for(const [id,command,output] of [["g1","git status --porcelain","?? src/probe.test.ts"],["g2","git diff --stat"," src/locale/en.json | 5 +++--"]]){
        client.emit({type:"tool_execution_start",toolCallId:id,toolName:"bash",args:{command},publicToolDescription:"Проверяю Git"});
        client.emit({type:"tool_execution_end",toolCallId:id,toolName:"bash",isError:false,result:{structuredContent:{exit_code:0,output}}});
      }
    }finally{releasePromptWaiter(0);}
    await send;
    const reply=await waitFor(async()=>{
      const res=await app.inject({url,headers:ownerAuth});
      const message=res.json().messages.find((m:any)=>m.from_user_id==="role_architect");
      expect(message?.text).toContain("Проверка фактов пройдена");
      return message;
    });
    expect(reply.text).not.toContain("Проверка не пройдена");
    expect(db.prepare("SELECT status FROM chat_review_attempts WHERE chat_id=? AND item_id='answer-attestation'").get(chatId)).toMatchObject({status:"PASS"});
  });

  it("still repairs the format of an ordinary Pi chat reply once", async () => {
    seedPiChatInstructionFixture("architect");
    replyTextFor = index => index === 0
      ? '{"schema_version":1,"ok":"yes","output":[]}' : "Обычный исправленный ответ.";
    const chatId = (await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const url = `/api/threads/${chatId}/messages`;
    const result = await app.inject({method:"POST",url,headers:ownerAuth,payload:{text:"Проверка формата"}});
    expect(result.statusCode).toBe(200);
    await waitFor(async () => {
      const history = (await app.inject({method:"GET",url,headers:ownerAuth})).json().messages;
      expect(history.some((message:any)=>message.from_user_id==="role_architect" && message.text.includes("Обычный исправленный ответ."))).toBe(true);
    });
    expect(fakeClients).toHaveLength(2);
    expect(fakeClients[0].promptAndWait).toHaveBeenCalledTimes(1);
    expect(fakeClients[1].promptAndWait).toHaveBeenCalledTimes(1);
    expect(fakeClients[1].promptAndWait.mock.calls[0][0]).toContain("Исправь только формат");
  });

  it.each([true,false])("returns a valid native OpenUI after one repair, or a visible fallback: %s", async (repairWorks) => {
    seedPiChatInstructionFixture("architect");
    const fence = String.fromCharCode(96).repeat(3);
    const bad = 'root = Col([Title("Заголовок", size: "xl")])';
    const good = 'root = Col([Title("Заголовок", "xl"), Table(["День"], [["Пн"]])])';
    replyTextFor = index => fence+"openui-swift\n"+(index===0 || !repairWorks ? bad : good)+"\n"+fence;
    const chatId = (await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const url = `/api/threads/${chatId}/messages`;
    const res = await app.inject({method:"POST",url,headers:ownerAuth,payload:{text:"Покажи нативный экран"}});
    expect(res.statusCode).toBe(200);
    await waitFor(async () => {
      const history=(await app.inject({method:"GET",url,headers:ownerAuth})).json().messages;
      const answer=history.find((message:any)=>message.from_user_id==="role_architect");
      expect(answer).toBeDefined();
      if (repairWorks) {
        expect(answer.text).toContain(good);
        expect(answer.text).not.toContain(bad);
      } else {
        expect(answer.text).toContain("Не удалось показать OpenUI");
        expect(answer.text).toContain(fence+"text");
        expect(answer.text).not.toContain(fence+"openui-swift");
      }
    });
    expect(fakeClients).toHaveLength(2);
    expect(fakeClients[1].promptAndWait.mock.calls[0][0]).toContain("строго позиционные");
  });

  it.each(["architect","researcher"])("enforces the OpenUI Card rule for role %s", async (role) => {
    seedPiChatInstructionFixture(role);
    const fence = String.fromCharCode(96).repeat(3);
    const old = 'root = Col([Card([Text("Нужный текст")], "outline")])';
    const flat = 'root = Col([Text("Нужный текст"), Divider()])';
    replyTextFor = index => fence+"openui-swift\n"+(index===0 ? old : flat)+"\n"+fence;
    const chatId = (await createChat({kind:"direct",member_ids:["role_"+role]})).json().chat.id;
    const url = `/api/threads/${chatId}/messages`;
    const res = await app.inject({method:"POST",url,headers:ownerAuth,payload:{text:"Покажи нативный экран"}});
    expect(res.statusCode).toBe(200);
    await waitFor(async()=>{
      const rows=(await app.inject({method:"GET",url,headers:ownerAuth})).json().messages;
      const reply=rows.find((m:any)=>m.from_user_id==="role_"+role);
      expect(reply?.text).toContain(flat);
      expect(reply?.text).not.toContain(old);
    });
    expect(fakeClients).toHaveLength(2);
    expect(fakeClients[1].promptAndWait.mock.calls[0][0]).toContain("card-disabled");
  });

  it.each(["architect","researcher"])("asks for a material period before starting internal role %s", async (role) => {
    seedPiChatInstructionFixture(role);
    const jev=await import("../src/lib/jev.js");
    const oldFetch=globalThis.fetch;
    jev.saveJevSettings({apiKey:"oc_sk_fixture",baseUrl:"https://opencode.ai/inference/systemone",model:"jev-1.13-free",chatIntentEnabled:true});
    const network=vi.fn(async(_url:unknown,_opts:RequestInit)=>new Response(JSON.stringify({done:true,message:{content:JSON.stringify({missing:"period"})}})));
    globalThis.fetch=network as typeof fetch;
    try {
      const roleId="role_"+role;
      const chatId=(await createChat({kind:"direct",member_ids:[roleId]})).json().chat.id;
      const url=`/api/threads/${chatId}/messages`;
      const original="Собери сводку динамики выручки по неделям";
      expect((await app.inject({method:"POST",url,headers:ownerAuth,payload:{text:original}})).statusCode).toBe(200);
      let question:any;
      await waitFor(async()=>{
        const history=(await app.inject({method:"GET",url,headers:ownerAuth})).json().messages;
        question=history.find((m:any)=>m.from_user_id===roleId&&m.question);
        expect(question?.question?.questions[0]?.question).toBe("За какой период брать данные?");
      });
      expect(fakeClients).toHaveLength(0);
      const calls=network.mock.calls.filter(([url])=>String(url)==="http://127.0.0.1:11434/api/chat");
      expect(calls).toHaveLength(1);
      expect(Object.keys(JSON.parse(String(calls[0][1].body)).format.properties)).toEqual(["missing"]);
      expect((await app.inject({method:"POST",url:`/api/threads/${chatId}/questions/${question.question.id}/answer`,headers:ownerAuth,payload:{answers:[{questionIndex:0,selected:["Последние 30 дней"]}]}})).statusCode).toBe(200);
      await waitFor(()=>expect(fakeClients[0]?.promptAndWait.mock.calls[0]?.[0]).toContain("Последние 30 дней"));
      expect(fakeClients).toHaveLength(1);
      expect(fakeClients[0].promptAndWait.mock.calls[0][0]).toContain(original);
    } finally {globalThis.fetch=oldFetch;jev.resetJevSettings();}
  });

  it.each(["Скажи, какие новогодние мероприятия ожидаются на праздники","Куда сходить на ёлку с ребёнком?"])("asks the city before role or classifier even in an existing chat: %s",async(text)=>{
    seedPiChatInstructionFixture("architect");
    const jev=await import("../src/lib/jev.js");
    const oldFetch=globalThis.fetch;
    jev.saveJevSettings({apiKey:"oc_sk_fixture",baseUrl:"https://opencode.ai/inference/systemone",model:"jev-1.13-free",chatIntentEnabled:true});
    const network=vi.fn(async(_url:unknown,_opts:RequestInit)=>new Response(JSON.stringify({answers:{intent:{type:"choice",choice:"question",confidence:.99},clarification:{type:"choice",choice:"none",confidence:.99}}})));
    globalThis.fetch=network as typeof fetch;
    try {
      const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
      const url=`/api/threads/${chatId}/messages`;
      db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel) VALUES('where-i-live',?,?,?,'chat')")
        .run(ownerId,chatId,"Я живу в Петербурге.");
      const sent=await app.inject({method:"POST",url,headers:ownerAuth,payload:{text}});
      expect(sent.statusCode).toBe(200);
      let question:any;
      await waitFor(async()=>{
        const history=(await app.inject({method:"GET",url,headers:ownerAuth})).json().messages;
        question=history.find((m:any)=>m.question);
        expect(question?.question?.questions[0]?.question).toBe("В каком городе или регионе искать мероприятия?");
      },{timeout:800});
      expect(fakeClients).toHaveLength(0);
      expect(network.mock.calls.filter(([url,options])=>String(url)==="http://127.0.0.1:11434/api/chat" && JSON.parse(String(options.body??"{}")).format?.properties?.missing)).toHaveLength(0);
      const status=(await app.inject({url:`/api/threads/${chatId}/composer-status`,headers:ownerAuth})).json();
      expect(status.question_state.pending.message_id).toBe(question.id);
      expect(db.prepare("SELECT json_extract(payload_json,'$.serverReason') AS reason FROM chat_questions WHERE message_id=?").get(question.id)).toEqual({reason:"event-geography"});
      expect((await app.inject({method:"POST",url:`/api/threads/${chatId}/questions/${question.question.id}/answer`,headers:ownerAuth,payload:{answers:[{questionIndex:0,selected:[],custom:"Псков"}]}})).statusCode).toBe(200);
      await waitFor(()=>expect(fakeClients[0]?.promptAndWait.mock.calls[0]?.[0]).toContain("Псков"));
      expect(fakeClients).toHaveLength(1);
      expect(network.mock.calls.filter(([url,options])=>String(url)==="http://127.0.0.1:11434/api/chat" && JSON.parse(String(options.body??"{}")).format?.properties?.missing)).toHaveLength(0);
      expect(fakeClients[0].promptAndWait.mock.calls[0][0]).toContain(text);
      expect(db.prepare("SELECT count(*) n FROM chat_questions WHERE chat_id=?").get(chatId)).toEqual({n:1});
    } finally {globalThis.fetch=oldFetch;jev.resetJevSettings();}
  });

  it("does not ask for a city already supplied in the event query",async()=>{
    seedPiChatInstructionFixture("architect");
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const url=`/api/threads/${chatId}/messages`;
    const res=await app.inject({method:"POST",url,headers:ownerAuth,payload:{text:"Покажи афишу на выходные в Пскове"}});
    expect(res.statusCode).toBe(200);
    await waitFor(()=>expect(fakeClients).toHaveLength(1));
    expect(db.prepare("SELECT count(*) n FROM chat_questions WHERE chat_id=?").get(chatId)).toEqual({n:0});
  });

  it("passes a scoped recommendation to the role without a classifier or a question",async()=>{
    seedPiChatInstructionFixture("architect");
    const jev=await import("../src/lib/jev.js");
    const oldFetch=globalThis.fetch;
    jev.saveJevSettings({apiKey:"oc_sk_fixture",baseUrl:"https://opencode.ai/inference/systemone",model:"jev-1.13-free",chatIntentEnabled:true});
    const network=vi.fn(async(_url:unknown,_opts:RequestInit)=>new Response(JSON.stringify({answers:{intent:{type:"choice",choice:"question",confidence:.99},clarification:{type:"choice",choice:"geography",confidence:.99}}})));
    globalThis.fetch=network as typeof fetch;
    try {
      const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
      const text="Покажи топ елок на нг в России";
      const sent=await app.inject({method:"POST",url:`/api/threads/${chatId}/messages`,headers:ownerAuth,payload:{text}});
      expect(sent.statusCode).toBe(200);
      await waitFor(()=>expect(fakeClients[0]?.promptAndWait.mock.calls[0]?.[0]).toContain(text));
      expect(fakeClients[0].promptAndWait.mock.calls[0][0]).toContain(text);
      expect(network.mock.calls.filter(([url,options])=>String(url)==="http://127.0.0.1:11434/api/chat" && JSON.parse(String(options.body??"{}")).format?.properties?.missing)).toHaveLength(0);
      expect(db.prepare("SELECT count(*) n FROM chat_questions WHERE chat_id=?").get(chatId)).toEqual({n:0});
    } finally {globalThis.fetch=oldFetch;jev.resetJevSettings();}
  });

  it("uses a country established in the current context instead of asking the bare ranking again",async()=>{
    seedPiChatInstructionFixture("architect");
    const jev=await import("../src/lib/jev.js");
    const oldFetch=globalThis.fetch;
    jev.saveJevSettings({apiKey:"oc_sk_fixture",baseUrl:"https://opencode.ai/inference/systemone",model:"jev-1.13-free",chatIntentEnabled:true});
    const network=vi.fn(async(_url:unknown,_opts:RequestInit)=>new Response(JSON.stringify({done:true,message:{content:JSON.stringify({missing:"none"})}})));
    globalThis.fetch=network as typeof fetch;
    try {
      const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
      db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel) VALUES('known-country',?,?,?,'chat')").run(ownerId,chatId,"Смотрим только Испанию");
      const res=await app.inject({method:"POST",url:`/api/threads/${chatId}/messages`,headers:ownerAuth,payload:{text:"Покажи топ-10 пляжей"}});
      expect(res.statusCode).toBe(200);
      await waitFor(()=>expect(fakeClients).toHaveLength(1));
      expect(db.prepare("SELECT count(*) n FROM chat_questions WHERE chat_id=?").get(chatId)).toEqual({n:0});
      const call=network.mock.calls.find(([url])=>String(url)==="http://127.0.0.1:11434/api/chat");
      expect(JSON.parse(JSON.parse(String(call?.[1].body)).messages[1].content).history).toContain("Смотрим только Испанию");
    } finally {globalThis.fetch=oldFetch;jev.resetJevSettings();}
  });

  it("does not execute when a required input is explicitly deferred",async()=>{
    seedPiChatInstructionFixture("architect");
    const jev=await import("../src/lib/jev.js");
    const oldFetch=globalThis.fetch;
    jev.saveJevSettings({apiKey:"oc_sk_fixture",baseUrl:"https://opencode.ai/inference/systemone",model:"jev-1.13-free",chatIntentEnabled:true});
    globalThis.fetch=vi.fn(async()=>new Response(JSON.stringify({done:true,message:{content:JSON.stringify({missing:"target"})}}))) as typeof fetch;
    try {
      const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
      const url=`/api/threads/${chatId}/messages`;
      expect((await app.inject({method:"POST",url,headers:ownerAuth,payload:{text:"Убери его из списка"}})).statusCode).toBe(200);
      let question:any;
      await waitFor(async()=>{
        const history=(await app.inject({method:"GET",url,headers:ownerAuth})).json().messages;
        question=history.find((m:any)=>m.question);
        expect(question?.question?.status).toBe("open");
      });
      const answered=await app.inject({method:"POST",url:`/api/threads/${chatId}/questions/${question.question.id}/answer`,headers:ownerAuth,payload:{answers:[{questionIndex:0,selected:["Не продолжать"]}]}});
      expect(answered.statusCode).toBe(200);
      expect(answered.json().resumed).toBe(false);
      expect(fakeClients).toHaveLength(0);
    } finally {globalThis.fetch=oldFetch;jev.resetJevSettings();}
  });

  it("asks the geography before any model start and resumes the original ranking in the same chat", async () => {
    seedPiChatInstructionFixture("secretary");
    const role=(db.prepare("SELECT id FROM users WHERE role_key='secretary' AND role='agent' AND type='ai'").get() as {id:string}).id;
    const chatId=(await createChat({kind:"direct",member_ids:[role]})).json().chat.id;
    const url=`/api/threads/${chatId}/messages`;
    const status = async () => (await app.inject({method:"GET",url:`/api/threads/${chatId}/composer-status`,headers:ownerAuth})).json();
    expect((await status()).question_state).toEqual({pending:null});
    const premise="Покажи мне топ-10 пляжей";
    const posted=await app.inject({method:"POST",url,headers:ownerAuth,payload:{text:premise}});
    expect(posted.statusCode).toBe(200);
    let question:any;
    await waitFor(async()=>{
      const messages=(await app.inject({method:"GET",url,headers:ownerAuth})).json().messages;
      question=messages.find((m:any)=>m.from_user_id===role&&m.question);
      expect(question?.question?.questions[0]?.question).toContain("по всему миру");
    });
    expect(fakeClients).toHaveLength(0);
    expect((await status()).question_state.pending).toEqual({message_id:question.id,question:question.question});
    const answer=await app.inject({method:"POST",url:`/api/threads/${chatId}/questions/${question.question.id}/answer`,headers:ownerAuth,payload:{answers:[{questionIndex:0,selected:[],custom:"Испания"}]}});
    expect(answer.statusCode).toBe(200);
    expect((await status()).question_state).toEqual({pending:null});
    await waitFor(()=>expect(fakeClients).toHaveLength(1));
    expect(fakeClients[0].promptAndWait.mock.calls[0][0]).toContain(premise);
    expect(fakeClients[0].promptAndWait.mock.calls[0][0]).toContain("Испания");
    const second=await app.inject({method:"POST",url:`/api/threads/${chatId}/questions/${question.question.id}/answer`,headers:ownerAuth,payload:{answers:[{questionIndex:0,selected:["По всему миру"]}]}});
    expect(second.statusCode).toBe(400);
  });

  it("chooses a VM search folder before any model start and searches exactly once", async () => {
    seedPiChatInstructionFixture("secretary");
    const {mkdtempSync,rmSync,symlinkSync}=await import("node:fs");
    const {tmpdir}=await import("node:os");
    const root=mkdtempSync(join(tmpdir(),"taskflow-search-"));
    const oldRoot=process.env.TASKFLOW_PROJECTS_ROOT;
    process.env.TASKFLOW_PROJECTS_ROOT=root;
    try {
      mkdirSync(join(root,"Demo"));
      mkdirSync(join(root,".secret"));
      writeFileSync(join(root,"Demo","source.ts"),"const needleFixture = 1;\n");
      writeFileSync(join(root,".secret","hidden.md"),"needleFixture\n");
      symlinkSync(join(root,".secret"),join(root,"Link"));
      const role=(db.prepare("SELECT id FROM users WHERE role_key='secretary' AND role='agent' AND type='ai'").get() as {id:string}).id;
      const chatId=(await createChat({kind:"direct",member_ids:[role]})).json().chat.id;
      const url=`/api/threads/${chatId}/messages`;
      const status = async () => (await app.inject({method:"GET",url:`/api/threads/${chatId}/composer-status`,headers:ownerAuth})).json();
      const next = async (label:string) => {
        let q:any;
        await waitFor(async()=>{
          q=(await status()).question_state.pending?.question;
          expect(q?.questions[0]?.options.some((x:any)=>x.label.includes(label))).toBe(true);
        });
        return q;
      };
      const respond=(q:any,selection:string,global=false)=>app.inject({method:"POST",
        url:global?`/api/questions/${q.id}/answer`:`/api/threads/${chatId}/questions/${q.id}/answer`,
        headers:ownerAuth,payload:{answers:[{questionIndex:0,selected:[selection]}]}});
      expect((await app.inject({method:"POST",url,headers:ownerAuth,payload:{text:"Найди в файлах «needleFixture»"}})).statusCode).toBe(200);
      const machine=await next("ВМ ·");
      expect(fakeClients).toHaveLength(0);
      expect((await respond(machine,machine.questions[0].options[0].label)).statusCode).toBe(200);
      const project=await next("Demo");
      const {searchFolderPath,parseFolderSearch}=await import("../src/lib/chatFolderSearch.js");
      expect(parseFolderSearch("Объясни, как искать в файлах")).toBeNull();
      for(const path of ["../outside","/tmp",".secret","Demo/../outside","Demo/node_modules"])expect(searchFolderPath(root,path)).toBeNull();

      expect(project.questions[0].options.map((x:any)=>x.label).join(" ")).not.toMatch(/secret|Link/);
      expect((await respond(project,project.questions[0].options[0].label,true)).statusCode).toBe(200);
      const folder=await next("Искать здесь");
      expect((await respond(folder,"Искать здесь")).statusCode).toBe(200);
      expect((await respond(folder,"Искать здесь")).statusCode).toBe(400);
      expect((await status()).question_state.pending).toBeNull();
      const messages=(await app.inject({method:"GET",url,headers:ownerAuth})).json().messages;
      expect(messages.filter((m:any)=>m.text.includes("source.ts:1"))).toHaveLength(1);
      expect(fakeClients).toHaveLength(0);
      expect((await app.inject({method:"POST",url,headers:ownerAuth,payload:{text:"Найди в файлах «needleFixture» в папке «ВМ/Demo»"}})).statusCode).toBe(200);
      await waitFor(async()=>{
        const history=(await app.inject({method:"GET",url,headers:ownerAuth})).json().messages;
        expect(history.filter((m:any)=>m.text.includes("source.ts:1"))).toHaveLength(2);
      });
      expect((await status()).question_state.pending).toBeNull();
      expect(fakeClients).toHaveLength(0);
    } finally {
      if(oldRoot===undefined)delete process.env.TASKFLOW_PROJECTS_ROOT; else process.env.TASKFLOW_PROJECTS_ROOT=oldRoot;
      rmSync(root,{recursive:true,force:true});
    }
  });

  it("shows a registered Mac sandbox without project binding and searches on that host", async () => {
    seedPiChatInstructionFixture("secretary");
    const gateway=await import("../src/host/gateway.js");
    const {issueMachineKey}=await import("../src/host/machines.js");
    const root="/Users/test/Projects/TaskFlowNativeBuild";
    const {machine}=issueMachineKey({name:"folder-search-mac",platform:"darwin",allowedRoots:[root]});
    const online=vi.spyOn(gateway,"isMachineOnline").mockImplementation(id=>id===machine.id);
    const operation=vi.spyOn(gateway,"runOperation").mockImplementation(async(_machine,op)=>{
      if(op==="ls")return {ok:true,data:{entries:[]}} as any;
      return {ok:true,data:{matches:[{path:root+"/Sources/View.swift",line:2,text:"let marker = true"}],unreadable:[]}} as any;
    });
    try {
      const role=(db.prepare("SELECT id FROM users WHERE role_key='secretary' AND role='agent' AND type='ai'").get() as {id:string}).id;
      const chatId=(await createChat({kind:"direct",member_ids:[role]})).json().chat.id;
      const url=`/api/threads/${chatId}/messages`;
      const q=async ()=>(await app.inject({method:"GET",url:`/api/threads/${chatId}/composer-status`,headers:ownerAuth})).json().question_state.pending?.question;
      const respond=async (id:string,label:string)=>app.inject({method:"POST",url:`/api/threads/${chatId}/questions/${id}/answer`,
        headers:ownerAuth,payload:{answers:[{questionIndex:0,selected:[label]}]}});
      expect((await app.inject({method:"POST",url,headers:ownerAuth,payload:{text:"/поиск marker"}})).statusCode).toBe(200);
      await waitFor(async()=>expect((await q())?.questions[0]?.options.map((x:any)=>x.label)).toContain("Mac · TaskFlowNativeBuild"));
      expect((await respond((await q()).id,"Mac · TaskFlowNativeBuild")).statusCode).toBe(200);
      expect((await respond((await q()).id,"Искать здесь")).statusCode).toBe(200);
      expect(operation.mock.calls.map(x=>[x[0],x[1]])).toEqual([[machine.id,"ls"],[machine.id,"grep"]]);
      const history=(await app.inject({method:"GET",url,headers:ownerAuth})).json().messages;
      expect(history.some((m:any)=>m.text.includes("Sources/View.swift:2"))).toBe(true);
      expect(fakeClients).toHaveLength(0);
    } finally { online.mockRestore(); operation.mockRestore(); }
  });

  it("publishes question composer state on open and close independently of history",async()=>{
    const {createQuestionRow,answerQuestionRowIfOpen}=await import("../src/lib/chatQuestions.js");
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const messageId="composer-question-wire";
    const signal=()=>broadcastCalls.filter(({event})=>event.type==="chat.composer_status"&&event.chat_id===chatId);
    db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel) VALUES(?,?,?,?,'chat')").run(messageId,"role_architect",chatId,"Какой срок?");
    const question=createQuestionRow({chatId,roleId:"role_architect",messageId,payload:{questions:[{
      question:"Какой срок?",options:[{label:"Сегодня"},{label:"Завтра"}],
    }]}});
    await waitFor(()=>expect(signal()).toHaveLength(1));
    expect(signal()[0].event).toEqual({type:"chat.composer_status",chat_id:chatId});
    expect(signal()[0].userIds).toContain(ownerId);
    const status = async () => (await app.inject({method:"GET",url:`/api/threads/${chatId}/composer-status`,headers:ownerAuth})).json();
    expect((await status()).question_state.pending.message_id).toBe(messageId);
    expect(answerQuestionRowIfOpen(question.id,{answers:[{questionIndex:0,selected:["Сегодня"]}]})).toBe(true);
    await waitFor(()=>expect(signal()).toHaveLength(2));
    expect((await status()).question_state).toEqual({pending:null});
  });

  it("does not ask geography again when the beach ranking already specifies Spain", async () => {
    seedPiChatInstructionFixture("secretary");
    const role=(db.prepare("SELECT id FROM users WHERE role_key='secretary' AND role='agent' AND type='ai'").get() as {id:string}).id;
    const chatId=(await createChat({kind:"direct",member_ids:[role]})).json().chat.id;
    const url=`/api/threads/${chatId}/messages`;
    const posted=await app.inject({method:"POST",url,headers:ownerAuth,payload:{text:"Покажи топ-10 пляжей в Испании"}});
    expect(posted.statusCode).toBe(200);
    await waitFor(()=>expect(fakeClients).toHaveLength(1));
    expect(db.prepare("SELECT count(*) n FROM chat_questions WHERE chat_id=?").get(chatId)).toEqual({n:0});
  });

  it("answers the Monza qualification in one HTTP response without any model or review", async()=>{
    seedPiChatInstructionFixture("architect");
    const role="role_architect";
    const chatId=(await createChat({kind:"direct",member_ids:[role]})).json().chat.id;
    const url=`/api/threads/${chatId}/messages`;
    const phrase="Покажи квалификацию Монцы 2025";
    const res=await app.inject({method:"POST",url,headers:ownerAuth,payload:{text:phrase}});
    expect(res.statusCode).toBe(200);
    const sent=res.json().message;
    expect(sent.text).toBe(phrase);
    expect(res.json().server_answer.reply_to_message_id).toBe(sent.id);
    expect(res.json().server_answer.blocks_v1.some((x:{type:string;content?:string})=>x.type==="text"&&x.content?.startsWith(String.fromCharCode(96).repeat(3)+"openui-swift"))).toBe(true);
    const answer=db.prepare("SELECT from_user_id, text FROM chat_messages WHERE chat_id=? AND reply_to_message_id=?").get(chatId,sent.id) as {from_user_id:string;text:string}|undefined;
    expect(answer).toBeDefined();
    expect(answer?.from_user_id).toBe(role);
    expect(answer?.text).toContain("openui-swift");
    expect(answer?.text).toContain("1:18.792");
    expect(answer?.text).toContain("https://www.formula1.com/en/results/2025/races/1268/italy/qualifying");
    expect(db.prepare("SELECT count(*) n FROM chat_message_queue WHERE chat_id=?").get(chatId)).toEqual({n:0});
    expect(db.prepare("SELECT count(*) n FROM chat_review_attempts WHERE chat_id=?").get(chatId)).toEqual({n:0});
    expect(fakeClients).toHaveLength(0);
  });

  it.each([{text:"Покажи квалификацию Монцы 2024"},
    {text:"Покажи квалификацию Монцы 2025",work_mode:"plan"}])("leaves a non-matching event or explicit plan to the ordinary route: %j",async(payload)=>{
    seedPiChatInstructionFixture("architect");
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const url=`/api/threads/${chatId}/messages`;
    const res=await app.inject({method:"POST",url,headers:ownerAuth,payload});
    expect(res.statusCode).toBe(200);
    expect(res.json().server_answer).toBeUndefined();
    await waitFor(()=>expect(fakeClients).toHaveLength(1));
  });

  it("posts the validated Swift OpenUI demo without invoking a role", async () => {
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const res=await app.inject({method:"POST",url:`/api/threads/${chatId}/messages`,headers:ownerAuth,payload:{text:"/openui-demo swift"}});
    expect(res.statusCode).toBe(200);
    expect(res.json().message.text).toContain("openui-swift");
    expect(res.json().message.text).toContain("closed:40,opened:24");
    expect(fakeClients).toHaveLength(0);
  });

  it("MAK-241: projects only a proven retired suffix from restored history at the real serialized boundary", async () => {
    seedPiChatInstructionFixture("architect");
    captureChatBoundary=true;
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    restoreViaDisk=true;
    const url="/api/threads/"+chatId+"/messages";
    const original="Дословная цитата: Отвечаешь на сообщение literal-owner-marker; это мой текст.";
    const first=await app.inject({method:"POST",url,headers:ownerAuth,payload:{text:original}});
    expect(first.statusCode).toBe(200);
    const oldId=first.json().message.id;
    const {getChatSessionId}=await import("../src/runtime/chatSession.js");
    await waitFor(()=>expect(getChatSessionId(chatId,"role_architect")).toBeTruthy());
    await waitFor(()=>expect(db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE chat_id=? AND from_user_id='role_architect'").get(chatId)).toMatchObject({n:1}));
    const sessionId=getChatSessionId(chatId,"role_architect");
    // Historical tail shape from 0a1a9c68^; no production chat content.
    const legacyTail="Отвечаешь на сообщение "+oldId+"; сервер свяжет итоговый текст с этим вопросом. Не отправляй тот же ответ повторно инструментом. Для отдельного нового вопроса коллеге используй taskflow_thread_send(to=…) для нового письма.";
    const completeTail=legacyTail+"\nМессенджер: максимум 100 слов. Блок — максимум 50 слов: причина и нужное действие. Материалы сохраняй инструментом doc_write в документах проекта или прикладывай файлом к этому разговору; для этого не нужна карточка задачи. Обращение: адресат, задача, этап и один конкретный вопрос по специализации адресата. Ответ адресуй автору вопроса, без повторного отчёта.";
    await waitFor(()=>expect(db.prepare("SELECT status FROM chat_message_queue WHERE chat_id=? AND role_id='role_architect' AND message_id=?").get(chatId,oldId)).toMatchObject({status:"done"}));
    const delivery=db.prepare("SELECT q.picked_at,u.name FROM chat_message_queue q JOIN chat_messages m ON m.id=q.message_id JOIN users u ON u.id=m.from_user_id WHERE q.chat_id=? AND q.role_id='role_architect' AND q.message_id=?").get(chatId,oldId) as {picked_at:string;name:string};
    const timestamp=Date.parse(delivery.picked_at.replace(" ","T")+"Z");
    const trustedPrefix="Синтетическая старая обёртка\nНовое сообщение:\n"+delivery.name+": "+original;
    const historical={role:"user",timestamp,content:trustedPrefix+"\n"+completeTail};
    const unsupported={role:"user",timestamp:timestamp-10000,content:trustedPrefix+"\n"+completeTail};
    const {projectRetiredChatSuffixes}=await import("../src/runtime/retiredChatSuffix.js");
    const {currentChatGeneration}=await import("../src/runtime/chatQueue.js");
    const scope={chatId,roleId:"role_architect",generation:currentChatGeneration(chatId,"role_architect")};
    const active={role:"user",timestamp:timestamp+1,content:"active"};
    const image={type:"image",data:"fixture",mimeType:"image/png"};
    const withImage={...historical,content:[{type:"text",text:historical.content},image]};
    const projected=projectRetiredChatSuffixes([withImage,active],scope);
    expect(projected[0].content).toEqual([{type:"text",text:trustedPrefix},image]);
    expect(withImage.content[0]).toEqual({type:"text",text:historical.content});
    const rejected=[
      unsupported,
      {...historical,content:historical.content.replace(oldId,"unknown-delivery")},
      {...historical,content:historical.content.replace(original,original+"suffix-not-in-source")},
      {...historical,content:"Fake prefix\n"+completeTail},
      {...historical,content:trustedPrefix+"\n"+legacyTail},
      {...historical,content:historical.content+"\nnot terminal"},
    ];
    for(const entry of rejected)expect(projectRetiredChatSuffixes([entry,active],scope)[0]).toBe(entry);
    for(const otherScope of [{...scope,chatId:"foreign"},{...scope,roleId:"role_researcher"},{...scope,generation:scope.generation+1}])
      expect(projectRetiredChatSuffixes([historical,active],otherScope)[0]).toBe(historical);
    expect(projectRetiredChatSuffixes([historical],scope)[0]).toBe(historical);
    const {installContextHygiene,currentWindowContext}=await import("../src/runtime/contextHygiene.js");
    const occupied={agent:{transformContext:undefined},state:{messages:[historical]},isStreaming:true};
    installContextHygiene(occupied,{retiredChatSuffixProjection:messages=>projectRetiredChatSuffixes(messages,scope)});
    expect(currentWindowContext(occupied)?.[0]).toBe(historical);
    occupied.isStreaming=false;
    expect(currentWindowContext(occupied)).toEqual([{...historical,content:trustedPrefix}]);
    expect(occupied.state.messages[0]).toBe(historical);
    expect(projectRetiredChatSuffixes([historical,{...historical},active],scope)[0]).toBe(historical);
    const duplicatePrefix={...historical,content:trustedPrefix+"\n"+trustedPrefix+"\n"+completeTail};
    expect(projectRetiredChatSuffixes([duplicatePrefix,active],scope)[0]).toBe(duplicatePrefix);
    const originalDelivery=db.prepare("SELECT payload_json FROM chat_message_queue WHERE chat_id=? AND message_id=?").get(chatId,oldId) as {payload_json:string};
    // A batched delivery is not sufficient provenance, nor is a literal owner quote.
    db.prepare("UPDATE chat_message_queue SET payload_json=? WHERE chat_id=? AND message_id=?").run(JSON.stringify({batchMessageIds:[oldId,"another"]}),chatId,oldId);
    expect(projectRetiredChatSuffixes([historical,active],scope)[0]).toBe(historical);
    db.prepare("UPDATE chat_message_queue SET payload_json=? WHERE chat_id=? AND message_id=?").run(originalDelivery.payload_json,chatId,oldId);
    const quoted={...historical,content:trustedPrefix+"\n"+completeTail+"\n"+completeTail};
    db.prepare("UPDATE chat_messages SET text=? WHERE id=?").run(original+"\n"+completeTail,oldId);
    expect(projectRetiredChatSuffixes([quoted,active],scope)[0]).toBe(quoted);
    db.prepare("UPDATE chat_messages SET text=? WHERE id=?").run(original,oldId);
    restoredHistoryFixture=[historical,unsupported,{role:"assistant",timestamp:timestamp+1,content:[{type:"text",text:"Синтетический ответ"}],stopReason:"stop",api:"openai-completions",provider:"openai",model:"fixture-only",usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}];
    for (const m of restoredHistoryFixture) diagnosticManager.appendMessage(m);
    const file=diagnosticManager.getSessionFile();
    const {readFileSync}=await import("node:fs");
    const saved=readFileSync(file,"utf8");
    const {triggerMessageId}=await import("../src/runtime/chatContextDeletion.js");
    // The old recognizer mistakes the owner's quote for the actual delivery.
    expect(triggerMessageId(historical.content)).toBe("literal-owner-marker");
    chatBoundary=undefined;
    const newText="Проверь новую запись: Отвечаешь на сообщение second-literal; цитата.";
    const filename="mak241-synthetic.png";
    const upload=await app.inject({method:"POST",url:"/api/threads/attachments?name="+filename,headers:{...ownerAuth,"content-type":"image/png"},payload:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==","base64")});
    expect(upload.statusCode).toBe(201);
    const attachment=upload.json().attachment;
    const sent=await app.inject({method:"POST",url,headers:ownerAuth,payload:{text:newText,attachment_ids:[attachment.id]}});
    expect(sent.statusCode).toBe(200);
    expect(sent.json().message).toMatchObject({text:newText,attachments:[{id:attachment.id,file_name:filename}]});
    const attachmentRow=db.prepare("SELECT stored_name FROM attachments WHERE id=? AND chat_message_id=?").get(attachment.id,sent.json().message.id) as {stored_name:string};
    const attachmentPath=join(process.env.UPLOAD_DIR!,attachmentRow.stored_name);
    await waitFor(()=>expect(chatBoundary).toBeDefined());
    expect(diagnosticManager.getSessionId()).toBe(sessionId);
    expect(readFileSync(file,"utf8")).toBe(saved);
    expect(db.prepare("SELECT text FROM chat_messages WHERE id=? AND chat_id=?").get(oldId,chatId)).toEqual({text:original});
    const {normalizeContext}=await import("@earendil-works/pi-ai");
    const {streamSimple}=await import("@earendil-works/pi-ai/api/openai-completions");
    const receipt=vi.fn<typeof fetch>(async(input,init)=>{
      const request=new Request(input,init);
      const content=await request.json();
      expect(content.messages.filter((m:any)=>["system","developer"].includes(m.role))).toEqual([
        {role:"system",content:"Fixture system instructions\n\nFixture role architect\n\nFixture agent instructions"},
      ]);
      const userMessages=content.messages.filter((m:any)=>m.role==="user");
      expect(JSON.stringify(userMessages[0])).toContain(original);
      expect(JSON.stringify(userMessages[0])).not.toContain(completeTail.replaceAll("\n","\\n"));
      expect(JSON.stringify(userMessages[0])).toContain(trustedPrefix.replaceAll("\n","\\n"));
      expect(JSON.stringify(userMessages[1])).toContain(completeTail.replaceAll("\n","\\n"));
      expect(JSON.stringify(userMessages.at(-1))).toContain(newText);
      expect(JSON.stringify(userMessages.at(-1))).toContain(attachmentPath);
      expect(JSON.stringify(userMessages.at(-1))).toContain(filename);
      expect(JSON.stringify(content.messages)).not.toContain("OLD_SYSTEM_FIXTURE");
      return new Response("data: "+JSON.stringify({
        id:"fake-restored-transport",object:"chat.completion.chunk",created:1,model:"fixture-only",
        choices:[{index:0,delta:{role:"assistant",content:"fixture acknowledged"},finish_reason:"stop"}],
      })+"\n\ndata: [DONE]\n\n",{headers:{"Content-Type":"text/event-stream"}});
    });
    const output=await streamSimple({
      id:"fixture-only",name:"Fixture only",api:"openai-completions",provider:"openai",
      baseUrl:"http://127.0.0.1:1/v1",reasoning:false,input:["text"],contextWindow:8192,maxTokens:100,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
    },normalizeContext({messages:chatBoundary!.map(m=>({timestamp:0,...m}))}),
    {apiKey:"fixture-only-not-a-real-key",fetch:receipt,signal:AbortSignal.timeout(2000)}).result();
    expect(receipt).toHaveBeenCalledTimes(1);
    expect(output.stopReason,output.errorMessage).toBe("stop");
  });

  it("sends the three role files at the OpenAI-compatible provider transport boundary", async()=>{
    seedPiChatInstructionFixture("architect");
    captureChatBoundary=true;
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const phrase="Проверь, что моя фраза остаётся сообщением.";
    const sent=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers:ownerAuth,payload:{text:phrase}});
    expect(sent.statusCode).toBe(200);
    await waitFor(()=>expect(chatBoundary).toBeDefined());
    const {normalizeContext}=await import("@earendil-works/pi-ai");
    const {streamSimple}=await import("@earendil-works/pi-ai/api/openai-completions");
    const receipt=vi.fn<typeof fetch>(async (input,init)=>{
      const request=new Request(input,init);
      expect(request.url).toBe("http://127.0.0.1:1/v1/chat/completions");
      expect(request.method).toBe("POST");
      const content=await request.json();
      expect(content.model).toBe("fixture-only");
      const system=content.messages.filter((m:{role:string})=>m.role==="system"||m.role==="developer");
      expect(system).toHaveLength(1);
      expect(system[0].content).toBe("Fixture system instructions\n\nFixture role architect\n\nFixture agent instructions");
      expect(JSON.stringify(system)).not.toContain(phrase);
      expect(JSON.stringify(system)).not.toMatch(/OLD_SYSTEM_FIXTURE|Не берись за чужое звено|Память этой роли/);
      expect(content.messages.at(-1).role).toBe("user");
      expect(JSON.stringify(content.messages.at(-1))).toContain(phrase);
      return new Response("data: "+JSON.stringify({
        id:"fake-transport",object:"chat.completion.chunk",created:1,model:"fixture-only",
        choices:[{index:0,delta:{role:"assistant",content:"fixture acknowledged"},finish_reason:"stop"}],
      })+"\n\ndata: [DONE]\n\n",{headers:{"Content-Type":"text/event-stream"}});
    });
    const output=await streamSimple({
      id:"fixture-only",name:"Fixture only",api:"openai-completions",provider:"openai",
      baseUrl:"http://127.0.0.1:1/v1",reasoning:false,input:["text"],contextWindow:8192,maxTokens:100,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
    },normalizeContext({messages:chatBoundary!.map(m=>({timestamp:0,...m}))}),
    {apiKey:"fixture-only-not-a-real-key",fetch:receipt,signal:AbortSignal.timeout(2000)}).result();
    expect(receipt).toHaveBeenCalledTimes(1);
    expect(output.stopReason,output.errorMessage).toBe("stop");
    expect(output.content).toContainEqual({type:"text",text:"fixture acknowledged"});
  });

  it.each([{kind:"api key",oauth:false},{kind:"OAuth",oauth:true}])(
    "serializes the three role files at the Anthropic Messages transport boundary ($kind)", async ({oauth})=>{
      seedPiChatInstructionFixture("architect");
      captureChatBoundary=true;
      const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
      const phrase="Проверь, что я остаюсь пользователем в Anthropic.";
      const sent=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers:ownerAuth,payload:{text:phrase}});
      expect(sent.statusCode).toBe(200);
      await waitFor(()=>expect(chatBoundary).toBeDefined());
      const {normalizeContext}=await import("@earendil-works/pi-ai");
      const {streamSimple}=await import("@earendil-works/pi-ai/api/anthropic-messages");
      const canonical="Fixture system instructions\n\nFixture role architect\n\nFixture agent instructions";
      const receipt=vi.fn<typeof fetch>(async (input,init)=>{
        const request=new Request(input,init);
        expect(new URL(request.url).pathname).toBe("/v1/messages");
        expect(new URL(request.url).host).toBe("127.0.0.1:1");
        expect(request.method).toBe("POST");
        const content=await request.json();
        expect(content.model).toBe("fixture-only");
        expect(content.system.map((item:{text:string})=>item.text)).toEqual(oauth
          ? ["You are Claude Code, Anthropic's official CLI for Claude.",canonical]
          : [canonical]);
        expect(content.messages.at(-1).role).toBe("user");
        expect(JSON.stringify(content.messages.at(-1))).toContain(phrase);
        const usage={input_tokens:1,output_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0};
        const events=[
          {type:"message_start",message:{id:"fake",type:"message",role:"assistant",model:"fixture-only",content:[],stop_reason:null,stop_sequence:null,usage}},
          {type:"content_block_start",index:0,content_block:{type:"text",text:""}},
          {type:"content_block_delta",index:0,delta:{type:"text_delta",text:"fixture acknowledged"}},
          {type:"content_block_stop",index:0},
          {type:"message_delta",delta:{stop_reason:"end_turn",stop_sequence:null},usage},
          {type:"message_stop"},
        ];
        return new Response(events.map(e=>"event: "+e.type+"\ndata: "+JSON.stringify(e)+"\n\n").join(""),
          {headers:{"Content-Type":"text/event-stream"}});
      });
      const output=await streamSimple({
        id:"fixture-only",name:"Fixture only",api:"anthropic-messages",provider:"anthropic",
        baseUrl:"http://127.0.0.1:1",reasoning:false,input:["text"],contextWindow:8192,maxTokens:100,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
      },normalizeContext({messages:chatBoundary!.map(m=>({timestamp:0,...m}))}),
      {apiKey:oauth?"sk-ant-oat-fixture-only-not-a-real-key":"fixture-only-not-a-real-key",
        fetch:receipt,maxRetries:0,signal:AbortSignal.timeout(2000)}).result();
      expect(receipt).toHaveBeenCalledTimes(1);
      expect(output.stopReason,output.errorMessage).toBe("stop");
      expect(output.content).toContainEqual({type:"text",text:"fixture acknowledged"});
  });

  it("serializes the three role files at the Codex SSE transport boundary", async()=>{
    seedPiChatInstructionFixture("architect");
    captureChatBoundary=true;
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const phrase="Проверь отдельный пользовательский ввод Codex.";
    const sent=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers:ownerAuth,payload:{text:phrase}});
    expect(sent.statusCode).toBe(200);
    await waitFor(()=>expect(chatBoundary).toBeDefined());
    const {normalizeContext}=await import("@earendil-works/pi-ai");
    const {streamSimple}=await import("@earendil-works/pi-ai/api/openai-codex-responses");
    const {zstdDecompressSync}=await import("node:zlib");
    const receipt=vi.fn<typeof fetch>(async (input,init)=>{
      const request=new Request(input,init);
      expect(request.url).toBe("http://127.0.0.1:1/backend-api/codex/responses");
      expect(request.method).toBe("POST");
      const bytes=Buffer.from(await request.arrayBuffer());
      const content=JSON.parse((request.headers.get("content-encoding")==="zstd"?zstdDecompressSync(bytes):bytes).toString("utf8"));
      expect(content.instructions).toBe("Fixture system instructions\n\nFixture role architect\n\nFixture agent instructions");
      expect(content.input.map((m:{role?:string})=>m.role)).not.toContain("system");
      expect(content.input.at(-1).role).toBe("user");
      expect(JSON.stringify(content.input.at(-1))).toContain(phrase);
      return new Response("data: "+JSON.stringify({
        type:"response.completed",response:{id:"fake",status:"completed",output:[],usage:{input_tokens:1,output_tokens:1,total_tokens:2}},
      })+"\n\n",{headers:{"Content-Type":"text/event-stream"}});
    });
    // The local SDK extracts this fixture claim before hitting the intercepted fetch.
    const claims=Buffer.from(JSON.stringify({"https://api.openai.com/auth":{chatgpt_account_id:"fixture"}})).toString("base64");
    const output=await streamSimple({
      id:"fixture-only",name:"Fixture only",api:"openai-codex-responses",provider:"openai-codex",
      baseUrl:"http://127.0.0.1:1/backend-api",reasoning:false,input:["text"],contextWindow:8192,maxTokens:100,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
    },normalizeContext({messages:chatBoundary!.map(m=>({timestamp:0,...m}))}),
    {transport:"sse",apiKey:"fixture."+claims+".invalid-signature",fetch:receipt,maxRetries:0,
      signal:AbortSignal.timeout(2000)}).result();
    expect(receipt).toHaveBeenCalledTimes(1);
    expect(output.stopReason,output.errorMessage).toBe("stop");
  });

  it("keeps the checkpoint out of the three instruction files in a fresh Pi session", async () => {
    seedPiChatInstructionFixture("architect");
    captureChatBoundary = true;
    const chatId = (await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const oldText = "Проверь старое решение MAK252.";
    const send = (text: string) => app.inject({method:"POST",url:`/api/threads/${chatId}/messages`,
      headers:ownerAuth,payload:{text}});
    expect((await send(oldText)).statusCode).toBe(200);
    const {getChatSessionId} = await import("../src/runtime/chatSession.js");
    const {bumpChatGeneration} = await import("../src/runtime/chatQueue.js");
    const sessionId = () => getChatSessionId(chatId, "role_architect");
    await waitFor(() => expect(sessionId()).toBeTruthy());
    const previous = sessionId();
    bumpChatGeneration({chatId,roleId:"role_architect",reason:"MAK-252 synthetic reset"});
    chatBoundary = undefined;

    const newText = "Теперь проверь ровно один новый вариант.";
    expect((await send(newText)).statusCode).toBe(200);
    await waitFor(() => {
      expect(sessionId()).toBeTruthy();
      expect(sessionId()).not.toBe(previous);
      expect(chatBoundary).toBeDefined();
    });
    expect(fakeClients).toHaveLength(2);
    expect(lastClient().options.args ?? []).not.toContain("--session-id");
    const system = chatBoundary!.filter(m=>m.role==="system");
    expect(system).toHaveLength(1);
    expect(Object.values(system[0].sections)).toEqual([
      "Fixture system instructions","Fixture role architect","Fixture agent instructions",
    ]);
    const user = chatBoundary!.at(-1);
    expect(user.role).toBe("user");
    expect(user.content).toContain("Выжимка прежнего разговора в чате (три раздела).");
    expect(user.content).toContain(oldText);
    expect(user.content).toContain(newText);
    expect(JSON.stringify(chatBoundary)).not.toContain("OLD_SYSTEM_FIXTURE");
  });

  it("passes the owner's uploaded attachment as chat data, outside the three instruction files", async () => {
    seedPiChatInstructionFixture("architect");
    captureChatBoundary = true;
    const chatId = (await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==","base64");
    const filename = "mak251-synthetic.png";
    const upload = await app.inject({method:"POST",url:`/api/threads/attachments?name=${filename}`,
      headers:{...ownerAuth,"content-type":"image/png"},payload:image});
    expect(upload.statusCode).toBe(201);
    const attachment = upload.json().attachment;
    const text = "Сохрани слова владельца без подмены.";
    const sent = await app.inject({method:"POST",url:`/api/threads/${chatId}/messages`,headers:ownerAuth,
      payload:{text,attachment_ids:[attachment.id]}});
    expect(sent.statusCode).toBe(200);
    expect(sent.json().message).toMatchObject({text,attachments:[{id:attachment.id,file_name:filename}]});
    await waitFor(() => expect(chatBoundary).toBeDefined());
    const row = db.prepare("SELECT stored_name FROM attachments WHERE id=? AND chat_message_id=?")
      .get(attachment.id,sent.json().message.id) as {stored_name:string};
    const system = chatBoundary!.filter(m=>m.role==="system");
    expect(system).toHaveLength(1);
    expect(Object.values(system[0].sections)).toEqual([
      "Fixture system instructions","Fixture role architect","Fixture agent instructions",
    ]);
    const user = chatBoundary!.at(-1);
    expect(user.role).toBe("user");
    expect(user.content).toContain(text);
    expect(user.content).toContain(`${filename} → ${join(process.env.UPLOAD_DIR!,row.stored_name)}`);
    expect(user.content).toContain("Читай вложения инструментом read");
    expect(JSON.stringify(system)).not.toContain(filename);
    expect(JSON.stringify(chatBoundary)).not.toContain("OLD_SYSTEM_FIXTURE");
  });

  it("planning is persisted and reaches the guarded runtime; next work turn restores work", async () => {
    const chatId = (await createChat({kind: "direct", member_ids: ["role_architect"]})).json().chat.id;
    const plan = await app.inject({method: "POST",url: `/api/threads/${chatId}/messages`, headers: ownerAuth,
      payload: {text: "Составь план", work_mode: "plan"}});
    expect(plan.statusCode).toBe(200);
    expect(plan.json().message.work_mode).toBe("plan");
    await waitFor(() => expect(fakeClients).toHaveLength(1));
    // Конец хода — когда очередь доставки опустела (stop клиента рантайм больше не зовёт).
    await tick(20);
    expect(fakeClients[0].options.args).toContain("--tools");
    expect(fakeClients[0].promptAndWait.mock.calls[0][0]).toContain("Режим этого хода: План.");
    await app.inject({method: "POST",url: `/api/threads/${chatId}/messages`,headers: ownerAuth,
      payload: {text: "Теперь выполни", work_mode: "work"}});
    await waitFor(() => expect(fakeClients).toHaveLength(2));
    // Конец хода — когда очередь доставки опустела (stop клиента рантайм больше не зовёт).
    await tick(20);
    expect(fakeClients[1].options.args).not.toContain("--tools");
    expect(fakeClients[1].promptAndWait.mock.calls[0][0]).toContain("Режим этого хода: Работа");
  });

  it("invalid and unavailable modes do not save or execute the message",async()=>{
    const chatId=(await createChat({kind:"direct",member_ids:["role_architect"]})).json().chat.id;
    for(const mode of ["bad","deep_research"]) {
      const sent=await app.inject({method:"POST",url:`/api/threads/${chatId}/messages`,headers:ownerAuth,
        payload:{text:"Проверка",work_mode:mode}});
      expect(sent.statusCode).toBe(400);
    }
    expect(chatMessageCount(chatId)).toBe(0);
    expect(fakeClients).toHaveLength(0);
  });

  it("deep research targets researcher even in a group",async()=>{
    const chatId=(await createChat({kind:"group",member_ids:["role_architect","role_researcher"]})).json().chat.id;
    const sent=await app.inject({method:"POST",url:`/api/threads/${chatId}/messages`,headers:ownerAuth,
      payload:{text:"Исследуй варианты",work_mode:"deep_research"}});
    expect(sent.statusCode).toBe(200);
    await waitFor(()=>expect(fakeClients).toHaveLength(1));
    // Конец хода — когда очередь доставки опустела (stop клиента рантайм больше не зовёт).
    await tick(20);
    expect(fakeClients[0].promptAndWait.mock.calls[0][0]).toContain("Глубокое исследование");
    expect(messagesByAuthor(chatId,"role_researcher")).toHaveLength(1);
    expect(messagesByAuthor(chatId,"role_architect")).toHaveLength(0);
  });

  it("explicit @роль в тексте → ответ от role_<role>, attempts пустая", async () => {
    const chat = await createChat({
      title: "Диалог с архитектором",
      kind: "group",
      member_ids: ["role_architect", "role_qa"],
    });
    expect(chat.statusCode).toBe(200);
    const chatId = chat.json().chat.id;

    const baselineAttempts = (db
      .prepare("SELECT COUNT(*) as n FROM attempts")
      .get() as { n: number }).n;

    const sent = await app.inject({
      method: "POST",
      url: `/api/threads/${chatId}/messages`,
      headers: ownerAuth,
      payload: { text: "@architect подскажи архитектуру" },
    });
    expect(sent.statusCode).toBe(200);

    // Ответ приходит асинхронно через startChatRun → чуть подождём.
    await tick(120);

    const archMessages = messagesByAuthor(chatId, "role_architect");
    expect(archMessages).toHaveLength(1);
    expect(archMessages[0].text).toBe("ответил агент");
    const history = await app.inject({
      method: "GET",
      url: `/api/threads/${chatId}/messages`,
      headers: ownerAuth,
    });
    const apiReply = history.json().messages.find((message: any) => message.from_user_id === "role_architect");
    expect(apiReply.text).toBe("ответил агент");
    expect(apiReply.role_envelope).toMatchObject({
      schema_version: 1,
      output: [{ type: "text", text: "ответил агент" }],
    });
    const stored = db.prepare("SELECT text, role_envelope_json FROM chat_messages WHERE id=?").get(apiReply.id) as { text: string; role_envelope_json: string };
    expect(stored.text).toBe("ответил агент");
    expect(JSON.parse(stored.role_envelope_json)).toMatchObject({ schema_version: 1, ok: true });
    expect(archMessages[0].channel).toBe("chat");
    expect(archMessages[0].chat_id).toBe(chatId);

    // QA НЕ должна была ответить — адресация была к архитектору.
    const qaMessages = messagesByAuthor(chatId, "role_qa");
    expect(qaMessages).toHaveLength(0);

    // Попыток в attempts не появилось — онлайн-сессия не пишет туда.
    const finalAttempts = (db
      .prepare("SELECT COUNT(*) as n FROM attempts")
      .get() as { n: number }).n;
    expect(finalAttempts).toBe(baselineAttempts);

    // chat_sessions сохранил pi_session_id для архитектора.
    const sess = db
      .prepare(
        "SELECT pi_session_id FROM chat_sessions WHERE chat_id = ? AND role_id = ?",
      )
      .get(chatId, "role_architect") as { pi_session_id: string } | undefined;
    expect(sess?.pi_session_id).toMatch(/^sess-/);

    // RpcClient был создан ровно один раз, без --session-id (новый).
    expect(fakeClients).toHaveLength(1);
    const client = lastClient();
    expect(client.options.args ?? []).not.toContain("--session-id");
  });

  it("валидный JSON v1 сохраняет типизированные блоки, материалы и плановый артефакт", async () => {
    const chatId = (await createChat({ kind: "direct", member_ids: ["role_architect"] })).json().chat.id;
    const planArtifact = {
      key: "root-cause-1",
      type: "root_cause_analysis",
      format: "json",
      summary: "Причина установлена.",
      payload: { cause: "сброс очереди" },
      evidence: [{ kind: "log", title: "Лог", ref: "docs/run.log" }],
    };
    replyTextFor = () => JSON.stringify({
      schema_version: 1,
      ok: true,
      output: [{ type: "text", text: "Причина установлена." }],
      artifacts: [{ kind: "document", title: "Отчёт", ref: "docs/report.md" }],
      plan_artifact: planArtifact,
      error: null,
      next_hint: null,
      needs_human: false,
    });

    await send(chatId, "@architect проверь");
    await waitFor(async () => {
      const history = await app.inject({ method: "GET", url: `/api/threads/${chatId}/messages`, headers: ownerAuth });
      const reply = history.json().messages.find((message: any) => message.from_user_id === "role_architect");
      expect(reply?.role_envelope?.plan_artifact).toEqual(planArtifact);
      expect(reply?.role_envelope?.artifacts).toEqual([{ kind: "document", title: "Отчёт", ref: "docs/report.md" }]);
    });
  });

  it("во время хода роли chats:typing несёт tool из toolcall_start", async () => {
    const chat = await createChat({
      title: "Диалог с архитектором",
      kind: "group",
      member_ids: ["role_architect", "role_qa"],
    });
    const chatId = chat.json().chat.id;

    blockPromptFor(0);
    const sendPromise = app.inject({
      method: "POST",
      url: `/api/threads/${chatId}/messages`,
      headers: ownerAuth,
      payload: { text: "@architect подскажи архитектуру" },
    });
    await tick(30);

    const client = lastClient();
    client.emit({
      type: "message_update",
      assistantMessageEvent: { type: "toolcall_start", id: "t1", toolName: "read" },
    });
    await tick(30);

    releasePromptWaiter(0);
    const sent = await sendPromise;
    expect(sent.statusCode).toBe(200);
    await tick(30);

    const stepCall = broadcastCalls.find(
      (c) => c.event?.type === "chats:typing" && c.event?.tool === "read",
    );
    expect(stepCall).toBeDefined();
    expect(stepCall?.event.active).toBe(true);
    expect(stepCall?.event.chat_id).toBe(chatId);

    const finalStop = broadcastCalls.find(
      (c) => c.event?.type === "chats:typing" && c.event?.active === false,
    );
    expect(finalStop).toBeDefined();
    expect(finalStop?.event.tool).toBeUndefined();
  });

  // Живой ход как в Claude Code (владелец 27.09.2026).
  it("во время хода роли идёт chats:live с текстом и шагами, шаги ложатся в историю", async () => {
    const chat = await createChat({
      title: "Живой ход",
      kind: "group",
      member_ids: ["role_architect"],
    });
    const chatId = chat.json().chat.id;

    blockPromptFor(0);
    const sendPromise = app.inject({
      method: "POST",
      url: `/api/threads/${chatId}/messages`,
      headers: ownerAuth,
      payload: { text: "@architect глянь конфиг" },
    });
    await tick(30);
    const client = lastClient();
    client.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Смотрю конфиг." },
    });
    client.emit({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "read",
      args: { path: "/home/taskflow/app/config.yaml" },
    });
    await tick(200);

    // Открыл чат посреди хода — снимок отдаётся запросом.
    const live = await app.inject({
      method: "GET",
      url: `/api/threads/${chatId}/live`,
      headers: ownerAuth,
    });
    expect(live.statusCode).toBe(200);
    const turn = live.json().turns[0];
    expect(turn.user_id).toBe("role_architect");
    expect(turn.items).toEqual([
      { kind: "text", text: "Смотрю конфиг." },
      expect.objectContaining({ kind: "step", tool: "read", detail: "~/app/config.yaml", status: "running" }),
    ]);
    expect(
      broadcastCalls.some((c) => c.event?.type === "chats:live" && c.event?.turn?.items?.length === 2),
    ).toBe(true);

    client.emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", isError: false });
    client.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "ответил агент" },
    });
    releasePromptWaiter(0);
    await sendPromise;
    await tick(50);

    expect(
      broadcastCalls.some((c) => c.event?.type === "chats:live" && c.event?.turn === null),
    ).toBe(true);
    const done = await app.inject({
      method: "GET",
      url: `/api/threads/${chatId}/live`,
      headers: ownerAuth,
    });
    expect(done.json().turns).toEqual([]);

    const history = await app.inject({
      method: "GET",
      url: `/api/threads/${chatId}/messages`,
      headers: ownerAuth,
    });
    const reply = history
      .json()
      .messages.find((m: any) => m.from_user_id === "role_architect");
    expect(reply.text).toBe("ответил агент");
    expect(reply.steps.items).toEqual([
      { kind: "text", text: "Смотрю конфиг." },
      expect.objectContaining({ kind: "step", tool: "read", status: "done" }),
    ]);
    expect(typeof reply.steps.duration_ms).toBe("number");
  });

  it("persistence failure clears live/typing and leaves an explained reply", async () => {
    const chatId = (await createChat({kind:"direct", member_ids:["role_architect"]})).json().chat.id;
    const original = db.prepare.bind(db);
    let injected = false;
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (!injected && sql.includes("INSERT INTO chat_messages (id, from_user_id, text, role_envelope_json, channel, chat_id, quick_replies")) {
        injected = true;
        throw new Error("temporary reply write failure");
      }
      return original(sql);
    });
    try {
      const trigger = await send(chatId, "Ответь");
      await tick(100);
      expect(injected).toBe(true);
      const replies = messagesByAuthor(chatId, "role_architect");
      expect(replies).toHaveLength(1);
      expect(replies[0].text).toContain("temporary reply write failure");
      expect(replies[0].reply_to_message_id).toBe(trigger.id);
      const live = await app.inject({method:"GET",url:`/api/threads/${chatId}/live`,headers:ownerAuth});
      expect(live.json().turns).toEqual([]);
      expect(broadcastCalls.some(c => c.event?.type === "chats:typing" && c.event.active === false)).toBe(true);
    } finally { spy.mockRestore(); }
  });

  it.each(["", "БЫСТРО: Да | Нет"])("пустой ответ модели (%s) не исчезает молча и снимает статус работы", async (answer) => {
    const chatId = (await createChat({ kind: "direct", member_ids: ["role_architect"] })).json().chat.id;
    replyTextFor = () => answer;
    const trigger = await send(chatId, "Ответь на мой вопрос");
    await tick(100);
    const replies = messagesByAuthor(chatId, "role_architect");
    expect(replies).toHaveLength(1);
    expect(replies[0].text).toContain("без текста");
    expect(replies[0].reply_to_message_id).toBe(trigger.id);
    const live = await app.inject({ method: "GET", url: `/api/threads/${chatId}/live`, headers: ownerAuth });
    expect(live.json().turns).toEqual([]);
    expect(broadcastCalls.some(c => c.event?.type === "chats:typing" && c.event.active === false)).toBe(true);
  });

  it("сорванный ход — в чат ложится сообщение с причиной, а не тишина", async () => {
    seedPiChatInstructionFixture("architect");
    const chat = await createChat({
      title: "Обрыв",
      kind: "group",
      member_ids: ["role_architect"],
    });
    const chatId = chat.json().chat.id;

    failNextPrompt = new Error("provider exploded\nStderr: trace");
    const sent = await app.inject({
      method: "POST",
      url: `/api/threads/${chatId}/messages`,
      headers: ownerAuth,
      payload: { text: "@architect сделай" },
    });
    expect(sent.statusCode).toBe(200);
    await tick(80);

    const replies = messagesByAuthor(chatId, "role_architect");
    expect(replies.map((r) => r.text)).toEqual(["Не смог ответить: provider exploded"]);
    expect(
      broadcastCalls.some((c) => c.event?.type === "chats:live" && c.event?.turn === null),
    ).toBe(true);
  });

  it("второе сообщение в чат продолжает ту же pi_session_id", async () => {
    const chat = await createChat({
      title: "Продолжение",
      kind: "group",
      member_ids: ["role_qa"],
    });
    const chatId = chat.json().chat.id;

    // Первое сообщение — создаст сессию.
    await app.inject({
      method: "POST",
      url: `/api/threads/${chatId}/messages`,
      headers: ownerAuth,
      payload: { text: "@qa первый вопрос" },
    });
    await tick(120);

    const firstSession = (db
      .prepare(
        "SELECT pi_session_id FROM chat_sessions WHERE chat_id = ? AND role_id = ?",
      )
      .get(chatId, "role_qa") as { pi_session_id: string }).pi_session_id;
    expect(fakeClients).toHaveLength(1);
    expect((lastClient().options.args ?? [])).not.toContain("--session-id");

    // Второе сообщение — обязано продолжать ту же сессию.
    await app.inject({
      method: "POST",
      url: `/api/threads/${chatId}/messages`,
      headers: ownerAuth,
      payload: { text: "@qa второй вопрос" },
    });
    await tick(120);

    // Новый RpcClient поднялся (на каждый user message — свежий процесс),
    // и в его args теперь --session-id с прошлым id.
    expect(fakeClients).toHaveLength(2);
    const secondClient = lastClient();
    const args = secondClient.options.args ?? [];
    const idx = args.indexOf("--session-id");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe(firstSession);

    // chat_sessions хранит ровно одну запись, sessionId не сбросился.
    const sessions = db
      .prepare(
        "SELECT COUNT(*) as n FROM chat_sessions WHERE chat_id = ? AND role_id = ?",
      )
      .get(chatId, "role_qa") as { n: number };
    expect(sessions.n).toBe(1);

    // Два ответа от QA — по одному на сообщение.
    const qaMessages = messagesByAuthor(chatId, "role_qa");
    expect(qaMessages).toHaveLength(2);
  });

  it("без @роли и без семантики — авто-ответа нет, ложится только текст владельца", async () => {
    // Чат без ролевых участников — значит, «Авто» не из кого выбирать.
    // member_ids пуст → POST вернёт 400. Поэтому делаем прямой INSERT
    // через sqlite, чтобы чат жил без ролей.
    const id = crypto.randomUUID();
    withOwnerChatCreation(ownerId, () => { db.prepare(
      "INSERT INTO chats (id, title, kind, created_by) VALUES (?, ?, 'group', ?)",
    ).run(id, "Только владелец", ownerId); });
    db.prepare(
      "INSERT INTO chat_members (chat_id, member_id) VALUES (?, ?)",
    ).run(id, ownerId);

    const baseline = chatMessageCount(id);
    const beforeAttempts = (db
      .prepare("SELECT COUNT(*) as n FROM attempts")
      .get() as { n: number }).n;

    const sent = await app.inject({
      method: "POST",
      url: `/api/threads/${id}/messages`,
      headers: ownerAuth,
      payload: { text: "просто поговорить" },
    });
    expect(sent.statusCode).toBe(200);

    // Даже если бы роль подобралась, fakeClients всё равно пуст —
    // значит startChatRun не вызывался вообще.
    await tick(120);
    expect(fakeClients).toHaveLength(0);

    const messages = db
      .prepare(
        "SELECT from_user_id, text FROM chat_messages WHERE chat_id = ? ORDER BY created_at ASC",
      )
      .all(id) as Array<{ from_user_id: string; text: string }>;
    expect(messages).toHaveLength(1);
    expect(messages[0].from_user_id).toBe(ownerId);
    expect(messages[0].text).toBe("просто поговорить");

    // attempts не появилось.
    const afterAttempts = (db
      .prepare("SELECT COUNT(*) as n FROM attempts")
      .get() as { n: number }).n;
    expect(afterAttempts).toBe(beforeAttempts);
    // И в ленте чата — ровно одно сообщение (только владелец).
    expect(chatMessageCount(id)).toBe(baseline + 1);
  });

  it("онлайн-сессия не трогает tasks.agent_state и не создаёт attempt", async () => {
    const chat = await createChat({
      title: "Без побочек",
      kind: "group",
      member_ids: ["role_designer"],
    });
    const chatId = chat.json().chat.id;

    const beforeState = (db
      .prepare("SELECT COUNT(*) as n FROM tasks")
      .get() as { n: number }).n;
    const beforeAttempts = (db
      .prepare("SELECT COUNT(*) as n FROM attempts")
      .get() as { n: number }).n;

    await app.inject({
      method: "POST",
      url: `/api/threads/${chatId}/messages`,
      headers: ownerAuth,
      payload: { text: "@designer макет" },
    });
    await tick(120);

    // Никакой новой задачи, никакой новой попытки, никаких правок статусов.
    expect((db.prepare("SELECT COUNT(*) as n FROM tasks").get() as { n: number }).n)
      .toBe(beforeState);
    expect((db.prepare("SELECT COUNT(*) as n FROM attempts").get() as { n: number }).n)
      .toBe(beforeAttempts);

    // Сообщение-ответ всё-таки легло — это и есть «живой разговор».
    const replies = messagesByAuthor(chatId, "role_designer");
    expect(replies).toHaveLength(1);
  });

  it("повторный запуск на ту же (chat, role) блокируется локом — chat не зависает", async () => {
    const chat = await createChat({
      title: "Гонка",
      kind: "group",
      member_ids: ["role_analyst"],
    });
    const chatId = chat.json().chat.id;

    // Эмулируем «уже идёт сессия»: ставим лок вручную, как если бы
    // startChatRun был внутри. Тогда следующее сообщение должно пройти
    // через HTTP, а в ленте появится только сообщение пользователя —
    // startChatRun бросит и мы это залогируем, не уронив запрос.
    _resetChatRoleLocksForTests();
    expect(acquireChatRoleLock(chatId, "role_analyst")).toBe(true);

    const sent = await app.inject({
      method: "POST",
      url: `/api/threads/${chatId}/messages`,
      headers: ownerAuth,
      payload: { text: "@analyst срочно" },
    });
    // Запрос пользователя прошёл — текст в ленте, ошибка не выплюнута.
    expect(sent.statusCode).toBe(200);
    await tick(120);

    // Лок НЕ снят: освобождение лежит внутри startChatRun, который в
    // нашем сценарии не был вызван (гонка снята проверкой раньше).
    expect(isChatRoleLocked(chatId, "role_analyst")).toBe(true);

    // Лента — только сообщение владельца, ответа нет.
    const analystReplies = messagesByAuthor(chatId, "role_analyst");
    expect(analystReplies).toHaveLength(0);
  });

  // B5 (замечание Гермеса 21.09.2026): deliverAgentReply НЕ должен
  // запускаться параллельно на одну пару (chat, role) — иначе два
  // быстрых сообщения подряд получают ответы в случайном порядке. Здесь
  // первый ход «зависает» на promptAndWait, второй приходит и встаёт в
  // очередь. Проверяем, что ответы появляются именно в порядке
  // присылки: первый отвечает раньше, второй ждёт.
  it("B5: два быстрых сообщения подряд на одну роль отвечают в порядке присылки", async () => {
    const chat = await createChat({
      title: "Сериализация",
      kind: "group",
      member_ids: ["role_qa"],
    });
    const chatId = chat.json().chat.id;

    // Блокируем ПЕРВЫЙ promptAndWait: пока он висит, второй ход
    // должен встать в очередь, а не стартануть параллельно.
    blockPromptFor(0);

    // Первое сообщение — уйдёт в очередь и зависнет на promptAndWait.
    const firstSent = await app.inject({
      method: "POST",
      url: `/api/threads/${chatId}/messages`,
      headers: ownerAuth,
      payload: { text: "@qa первый" },
    });
    expect(firstSent.statusCode).toBe(200);
    // Даём первому ходу дойти до promptAndWait.
    await tick(50);

    // К моменту второго сообщения очередь на (chat, role_qa)
    // не пуста — значит, второй ход будет ждать, а не стартанёт
    // параллельно.
    const secondSent = await app.inject({
      method: "POST",
      url: `/api/threads/${chatId}/messages`,
      headers: ownerAuth,
      payload: { text: "@qa второй" },
    });
    expect(secondSent.statusCode).toBe(200);
    await tick(50);

    // После второго сообщения у нас РОВНО ОДИН fakeClient — второй
    // ход ещё не стартанул, потому что ждёт в очереди. Это и есть
    // сериализация.
    expect(fakeClients).toHaveLength(1);

    // В ленте — пока только сообщения пользователя, ни одного ответа:
    // первый ход завис, второй ждёт.
    const repliesBefore = messagesByAuthor(chatId, "role_qa");
    expect(repliesBefore).toHaveLength(0);

    // Отпускаем первый — он дописывает ответ в ленту и снимает лок/очередь.
    releasePromptWaiter(0);
    await tick(80);

    // После того как первый ответ появился, второй стартует. Проверяем,
    // что всего РОВНО 2 RpcClient (по одному на ход) и оба завершились.
    expect(fakeClients).toHaveLength(2);
    releasePromptWaiter(1);
    await tick(80);

    const repliesAfter = messagesByAuthor(chatId, "role_qa");
    expect(repliesAfter).toHaveLength(2);
  });
  async function send(chatId: string, text: string) {
    const res = await app.inject({
      method: "POST",
      url: `/api/threads/${chatId}/messages`,
      headers: ownerAuth,
      payload: { text },
    });
    expect(res.statusCode).toBe(200);
    return res.json().message;
  }

  it("ответ роли: chat:new несёт готовое сообщение раньше, чем «ход закончен»", async () => {
    const chatId = (await createChat({ kind: "group", member_ids: ["role_architect"] })).json().chat.id;
    blockPromptFor(0);
    await send(chatId, "@architect глянь");
    await tick(30);
    lastClient().emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "/a" } });
    lastClient().emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", isError: false });
    releasePromptWaiter(0);
    await tick(80);

    const newIdx = broadcastCalls.findIndex(
      (c) => c.event?.type === "chat:new" && c.event.message?.from_user_id === "role_architect",
    );
    const endIdx = broadcastCalls.findIndex((c) => c.event?.type === "chats:live" && c.event.turn === null);
    expect(newIdx).toBeGreaterThanOrEqual(0);
    expect(endIdx).toBeGreaterThan(newIdx);
    const message = broadcastCalls[newIdx].event.message;
    expect(broadcastCalls[endIdx].event.message_id).toBe(message.id);
    // Формат тот же, что у истории: шаги объектом, флаги булевы, вложения массивом.
    expect(Number.isInteger(message.sequence)).toBe(true);
    const history = await app.inject({method:"GET", url:`/api/threads/${chatId}/messages`, headers:ownerAuth});
    expect(history.json().messages.find((m:any)=>m.id===message.id).sequence).toBe(message.sequence);
    expect(message.is_session_marker).toBe(false);
    expect(message.steps.items[0]).toMatchObject({ kind: "step", tool: "read" });
    expect(message.attachments).toEqual([]);
  });

  it("ошибка модели с пустым ответом — в чат ложится причина, а не тишина", async () => {
    const chatId = (await createChat({ kind: "group", member_ids: ["role_architect"] })).json().chat.id;
    replyTextFor = () => "";
    blockPromptFor(0);
    await send(chatId, "@architect ты тут?");
    await tick(30);
    lastClient().emit({
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "error", errorMessage: "Request timed out." }],
    });
    releasePromptWaiter(0);
    await tick(80);
    expect(messagesByAuthor(chatId, "role_architect").map((m) => m.text)).toEqual([
      "Не смог ответить: Request timed out.",
    ]);
  });

  it("membership changes immediately switch implicit and explicit addressing", async () => {
    const chatId = (await createChat({kind: "direct", member_ids: ["role_architect"]})).json().chat.id;
    await send(chatId, "Первый вопрос без упоминания");
    await waitFor(() => expect(messagesByAuthor(chatId, "role_architect")).toHaveLength(1));
    const added = await app.inject({method: "POST", url: `/api/threads/${chatId}/members`, headers: ownerAuth,
      payload: {member_id: "role_qa"}});
    expect(added.json().chat.kind).toBe("group");
    await send(chatId, "Без адресата никто не отвечает");
    await tick(100);
    expect(fakeClients).toHaveLength(1);
    await send(chatId, "@qa проверь");
    await waitFor(() => expect(messagesByAuthor(chatId, "role_qa")).toHaveLength(1));
    const removed = await app.inject({method: "DELETE", url: `/api/threads/${chatId}/members/role_qa`, headers: ownerAuth});
    expect(removed.json().chat.kind).toBe("direct");
    await send(chatId, "Снова без упоминания");
    await waitFor(() => expect(messagesByAuthor(chatId, "role_architect")).toHaveLength(2));
  });

  it("несколько @упоминаний — отвечает каждая упомянутая роль", async () => {
    const chatId = (
      await createChat({ kind: "group", member_ids: ["role_architect", "role_qa", "role_builder"] })
    ).json().chat.id;
    await send(chatId, "@architect и @qa, что думаете?");
    await tick(150);
    expect(messagesByAuthor(chatId, "role_architect")).toHaveLength(1);
    expect(messagesByAuthor(chatId, "role_qa")).toHaveLength(1);
    expect(messagesByAuthor(chatId, "role_builder")).toHaveLength(0);
  });

  it("роль зовёт коллегу через @имя — тот отвечает следом в том же чате", async () => {
    const chatId = (await createChat({ kind: "group", member_ids: ["role_architect", "role_qa"] })).json().chat.id;
    replyTextFor = (i) => (i === 0 ? "@qa проверь, пожалуйста, граничные случаи" : "Проверил, всё в порядке");
    await send(chatId, "@architect спроектируй");
    await tick(250);
    expect(messagesByAuthor(chatId, "role_architect")).toHaveLength(1);
    expect(messagesByAuthor(chatId, "role_qa").map((m) => m.text)).toEqual(["Проверил, всё в порядке"]);
    // QA получил сообщение архитектора как новое сообщение хода.
    const qaPrompt = String(fakeClients[1].promptAndWait.mock.calls[0][0]);
    expect(qaPrompt).toContain("architect: @qa проверь");
  });

  it("пинг-понг ролей ограничен — без человека разговор затихает", async () => {
    const chatId = (await createChat({ kind: "group", member_ids: ["role_architect", "role_qa"] })).json().chat.id;
    replyTextFor = (i) => (i % 2 === 0 ? "@qa твой ход" : "@architect твой ход");
    await send(chatId, "@architect начни");
    await tick(700);
    // Первый ответ + MAX_AGENT_HOPS передач.
    expect(fakeClients).toHaveLength(5);
  });

  it("продолжение сессии получает только новое, без повторной инструкции и истории", async () => {
    seedPiChatInstructionFixture("qa");
    const chatId = (await createChat({ kind: "group", member_ids: ["role_qa"] })).json().chat.id;
    await send(chatId, "@qa первый вопрос");
    await tick(120);
    await send(chatId, "@qa второй вопрос");
    await tick(120);
    const first = String(fakeClients[0].promptAndWait.mock.calls[0][0]);
    const second = String(fakeClients[1].promptAndWait.mock.calls[0][0]);
    const firstInput=JSON.parse(first.split("\n\n")[1]);
    const secondInput=JSON.parse(second.split("\n\n")[1]);
    expect(firstInput.participants).not.toBe("");
    expect(firstInput.message).toContain("первый вопрос");
    expect(secondInput.message).toContain("второй вопрос");
    expect(secondInput.participants).toBe("");
    expect(second).not.toMatch(/первый вопрос|Продолжаем разговор|Первым делом/);
  });

  it("«Остановить» прерывает ход, написанное ролью остаётся в чате", async () => {
    const chatId = (await createChat({ kind: "group", member_ids: ["role_architect"] })).json().chat.id;
    blockPromptFor(0);
    await send(chatId, "@architect длинная работа");
    await tick(30);
    lastClient().emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Начал разбирать конфиг" },
    });
    const stop = await app.inject({
      method: "POST",
      url: `/api/threads/${chatId}/stop`,
      headers: ownerAuth,
      payload: {},
    });
    expect(stop.json()).toEqual({ stopped: 1 });
    expect(lastClient().abort).toHaveBeenCalled();
    releasePromptWaiter(0);
    await tick(80);
    expect(messagesByAuthor(chatId, "role_architect").map((m) => m.text)).toEqual([
      "Начал разбирать конфиг",
    ]);
  });
  it("список чатов: виджет и артефакт в превью — словом, а не кодом", async () => {
    const chatId = (await createChat({ kind: "group", member_ids: ["role_architect"] })).json().chat.id;
    replyTextFor = () => "Держи калькулятор:\n```html\n<button>1</button>\n```";
    await send(chatId, "@architect сделай калькулятор");
    await tick(120);
    const list = await app.inject({ method: "GET", url: "/api/threads", headers: ownerAuth });
    const row = list.json().chats.find((c: any) => c.id === chatId);
    expect(row.last_message.text).toBe("Держи калькулятор:\n✦ Интерактив");
    // В самой истории ответ целиком — его рисует клиент.
    expect(messagesByAuthor(chatId, "role_architect")[0].text).toContain("<button>1</button>");
  });

  it("первый ход роли знает про таблицы, виджеты и интерактив", async () => {
    const chatId = (await createChat({ kind: "group", member_ids: ["role_qa"] })).json().chat.id;
    await send(chatId, "@qa привет");
    await tick(120);
    const prompt = String(fakeClients[0].promptAndWait.mock.calls[0][0]);
    expect(prompt).toContain("блок widget");
    expect(prompt).toContain("taskflow_weather");
    expect(prompt).toContain("блок html");
  });

  it("виджет Помощника владельца (без type) сохраняется уже каноническим", async () => {
    const chatId = (await createChat({ kind: "group", member_ids: ["role_architect"] })).json().chat.id;
    const secretarish = [
      "```widget",
      JSON.stringify({
        title: "Сводка",
        metrics: [{ label: "В работе", value: 5, color: "red" }],
        chart: { type: "bar", data: [{ label: "Пн", value: 3 }] },
        checklists: [
          { title: "План", items: [{ text: "X", checked: true }] },
          { title: "Готово", items: [{ text: "Y", checked: false }] },
        ],
      }),
      "```",
    ].join("\n");
    replyTextFor = () => secretarish;
    await send(chatId, "@architect покажи сводку");
    await tick(150);
    const stored = messagesByAuthor(chatId, "role_architect")[0].text;
    // Должно стать 3 виджета: metrics, chart, два checklist.
    const blocks = [...stored.matchAll(/```widget\n([\s\S]*?)\n```/g)].map((m) => JSON.parse(m[1]));
    expect(blocks.map((b) => b.type)).toEqual([
      "metrics",
      "chart",
      "checklist",
      "checklist",
    ]);
    expect(blocks[0]).toMatchObject({ title: "Сводка", type: "metrics" });
    expect(blocks[1]).toMatchObject({ type: "chart", kind: "bar" });
    expect(blocks[1].points[0]).toEqual({ x: "Пн", y: 3 });
    expect(blocks[2]).toMatchObject({ type: "checklist", title: "План" });
    expect(blocks[2].items[0]).toEqual({ text: "X", done: true });
    expect(blocks[3]).toMatchObject({ type: "checklist", title: "Готово" });
  });

  it("канонический виджет проходит насквозь (без перезаписи)", async () => {
    const chatId = (await createChat({ kind: "group", member_ids: ["role_architect"] })).json().chat.id;
    replyTextFor = () => "```widget\n{\"type\":\"metrics\",\"title\":\"x\",\"items\":[{\"label\":\"a\",\"value\":1,\"delta\":\"+1\",\"trend\":\"up\"}]}\n```";
    await send(chatId, "@architect покажи");
    await tick(120);
    const stored = messagesByAuthor(chatId, "role_architect")[0].text;
    const blocks = [...stored.matchAll(/```widget\n([\s\S]*?)\n```/g)].map((m) => JSON.parse(m[1]));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: "metrics", title: "x" });
    expect(blocks[0].items[0]).toEqual({ label: "a", value: 1, delta: "+1", trend: "up" });
  });
});
