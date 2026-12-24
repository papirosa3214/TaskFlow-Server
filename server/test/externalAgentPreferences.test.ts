import {beforeAll,afterAll,describe,expect,it,vi} from "vitest";
import db, {withOwnerChatCreation} from "../src/db.js";
import {readableModelTitle} from "../src/runtime/externalAgentSession.js";
import {refreshRoles} from "../src/roleRouting.js";
import {readChatPreferences} from "../src/lib/chatSessionPreferences.js";

// Внешний агент (ACP) сам называет свои модели и уровни размышлений. Выбор в
// пилюле обязан сохраняться: раньше каталог для проверки брался из Pi, id
// агента там не было, и PUT отвечал «Выбранная модель недоступна» (владелец
// 02.12.2026, чат с Гермесом — 33 отказа подряд).
const AGENT = {
  models: [{ id: "custom:probe:fast", title: "Fast" }, { id: "custom:probe:deep", title: "Deep" }],
  thinkingLevels: ["off", "low", "high"],
  currentModel: "custom:probe:fast",
  currentThinkingLevel: "medium",
};
vi.mock("../src/runtime/externalAgentSession.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    externalAgentCatalog: async () => AGENT,
    externalAgentModels: async () => AGENT.models,
  };
});

const CHAT = "external-agent-preferences-chat";
const ROLE = "probe_agent";

describe("настройки сессии: внешний агент", () => {
  let app: any;
  const auth = () => ({ authorization: "Bearer " + app.jwt.sign({ id: "u1" }) });
  const put = (payload: any) =>
    app.inject({ method: "PUT", url: `/api/threads/${CHAT}/session-preferences`, headers: auth(), payload });

  beforeAll(async () => {
    const { buildApp } = await import("../src/index.js");
    app = await buildApp();
    db.prepare(
      "INSERT OR REPLACE INTO roles(key,title,summary,enabled,position,created_at,runtime,last_model) VALUES (?,?,?,1,90,datetime('now'),?,'custom:probe:fast')",
    ).run(ROLE, "Пробный агент", "", "hermes");
    refreshRoles();
    db.prepare(
      "INSERT OR REPLACE INTO users(id,name,email,password_hash,role,role_key,type,is_system_bot) VALUES (?,?,?,'!','agent',?,'ai',1)",
    ).run(`role_${ROLE}`, "Пробный агент", `${ROLE}@test.local`, ROLE);
    withOwnerChatCreation("u1", () => {
      db.prepare("INSERT OR REPLACE INTO chats(id,kind,created_by) VALUES (?,'direct','u1')").run(CHAT);
      for (const member of ["u1", `role_${ROLE}`]) {
        db.prepare("INSERT OR REPLACE INTO chat_members(chat_id,member_id) VALUES (?,?)").run(CHAT, member);
      }
    });
  });

  afterAll(async () => {
    db.prepare("DELETE FROM chat_session_preferences WHERE chat_id=?").run(CHAT);
    db.prepare("DELETE FROM chat_members WHERE chat_id=?").run(CHAT);
    db.prepare("DELETE FROM chats WHERE id=?").run(CHAT);
    db.prepare("DELETE FROM users WHERE id=?").run(`role_${ROLE}`);
    db.prepare("DELETE FROM roles WHERE key=?").run(ROLE);
    refreshRoles();
    await app?.close();
  });

  it("модель из каталога агента сохраняется, вместе с уровнем размышлений", async () => {
    const response = await put({ model: "custom:probe:deep", thinkingLevel: "high" });
    expect(response.statusCode).toBe(200);
    expect(readChatPreferences(CHAT)).toMatchObject({
      model: "custom:probe:deep",
      thinkingLevel: "high",
      configured: true,
    });
  });

  it("ACP-значение «none» хранится как «off» TaskFlow", async () => {
    expect((await put({ thinkingLevel: "none" })).statusCode).toBe(200);
    expect(readChatPreferences(CHAT).thinkingLevel).toBe("off");
  });

  it("чужой id и чужой уровень — отказ, прежний выбор не портится", async () => {
    expect((await put({ model: "custom:probe:нет-такой" })).statusCode).toBe(400);
    expect((await put({ thinkingLevel: "max" })).statusCode).toBe(400);
    expect(readChatPreferences(CHAT)).toMatchObject({ model: "custom:probe:deep", thinkingLevel: "off" });
  });

  it("модели роли отдаются с уровнями и русскими подписями", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/roles/${ROLE}/models`,
      headers: auth(),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.current).toBe("custom:probe:fast");
    expect(body.models.map((model: any) => model.id)).toEqual(["custom:probe:fast", "custom:probe:deep"]);
    expect(body.models[0].thinkingLevels).toEqual(["off", "low", "high"]);
    expect(body.models[0].thinkingLevelLabels).toEqual({ off: "Выключены", low: "Низкий", high: "Высокий" });
  });

  it("подпись модели называет провайдера: две одинаковые модели не путаются", async () => {
    // «custom:modelgo:gemini-3.5-flash-lite» и «custom:opencode-console:gemini-3.5-flash-lite»
    // в пилюле выглядели одинаково, хотя у второго провайдера нет баланса.
    expect(readableModelTitle("custom:modelgo:gemini-3.5-flash-lite")).toBe("ModelGO · gemini-3.5-flash-lite");
    expect(readableModelTitle("custom:opencode-console:gemini-3.5-flash-lite")).toBe("OpenCode · gemini-3.5-flash-lite");
    expect(readableModelTitle("xai-oauth:grok-4.6")).toBe("xAI Grok · grok-4.6");
    expect(readableModelTitle("nous:nous/welcome")).toBe("Nous · nous/welcome");
    expect(readableModelTitle("gpt-5", "GPT-5")).toBe("GPT-5");
    expect(readableModelTitle("gpt-5")).toBe("gpt-5");
  });
});
