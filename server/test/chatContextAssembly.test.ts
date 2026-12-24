import { describe, expect, it } from "vitest";
import { assemblePiSession } from "../src/runtime/chatContextAssembly.js";
import { estimateTokens } from "../src/runtime/tokenEstimate.js";
import { openChatSession, liveChatSession, _clearChatContextForTests } from "../src/runtime/chatContextUsage.js";
import { loadChatContextAssembly } from "../src/runtime/chatContextAssembly.js";

const session = (messages: any[], extra: Record<string, unknown> = {}) => ({
  systemPrompt: "ты помощник",
  getActiveToolNames: () => ["read"],
  getAllTools: () => [
    { name: "read", description: "читает файл", parameters: { type: "object" } },
    { name: "write", description: "не активен", parameters: {} },
  ],
  state: { messages },
  ...extra,
});

describe("сборка живого окна контекста", () => {
  it("кладёт системную инструкцию дословно и только активные инструменты", () => {
    const parts = assemblePiSession(session([
      { role: "user", content: [{ type: "text", text: "привет" }] },
    ]));
    const system = parts.find((p) => p.id === "system");
    const tools = parts.find((p) => p.id === "tools");
    const history = parts.find((p) => p.id === "history");
    expect(system?.text).toBe("ты помощник");
    expect(system?.tokens).toBe(estimateTokens("ты помощник"));
    expect(tools?.text).toContain("read");
    expect(tools?.text).not.toContain("не активен");
    expect(history?.text).toContain("привет");
  });

  it("берёт проекцию окна, а не архив состояния", () => {
    const s = session(
      [{ role: "user", content: "архив" }],
      { sessionManager: { buildSessionContext: () => ({ messages: [{ role: "user", content: "текущее" }] }) } },
    );
    // Without hygiene the window is state.messages; with sessionManager fallback in currentWindowContext
    // only after hygiene. This assertion documents the fallback path.
    const parts = assemblePiSession(s);
    expect(parts.find((p) => p.id === "history")?.text).toContain("текущее");
    expect(parts.find((p) => p.id === "history")?.text).not.toContain("архив");
  });

  it("без живой сессии не выдумывает текст", async () => {
    _clearChatContextForTests();
    const assembly = await loadChatContextAssembly("chat-missing", "u-secretary");
    expect(assembly.source).toBe("unavailable");
    expect(assembly.parts).toEqual([]);
    expect(assembly.reason).toContain("Живой сессии нет");
  });

  it("читает ту же живую сессию, что открыта для замера", async () => {
    _clearChatContextForTests();
    const live = session([{ role: "user", content: "вопрос владельца" }]);
    openChatSession({
      chatId: "chat-live",
      roleId: "u-secretary",
      session: live,
      sessionId: "sid",
      provider: "opencode-go",
      model: "test",
    });
    expect(liveChatSession("chat-live", "u-secretary")).toBe(live);
    const assembly = await loadChatContextAssembly("chat-live", "u-secretary");
    expect(assembly.source).toBe("pi_live");
    expect(assembly.parts.some((p) => p.text.includes("вопрос владельца"))).toBe(true);
    _clearChatContextForTests();
  });
});

