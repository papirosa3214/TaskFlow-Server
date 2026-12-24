import { describe, expect, it } from "vitest";
import { CHAT_MINIMAL_STARTER_TOOLS, CHAT_STARTER_TOOLS, chatStarterNames } from "./roleToolCatalog.js";

describe("минимальный стартовый набор в чате (владелец 09.12.2026)", () => {
  it("исследователь получает четыре схемы: веб, загрузчик, документ", () => {
    const researcher = chatStarterNames("researcher");
    expect([...researcher]).toEqual([...CHAT_MINIMAL_STARTER_TOOLS]);
    expect(researcher.size).toBe(4);
  });

  it("служебные операции в старте не висят", () => {
    const researcher = chatStarterNames("researcher");
    for (const name of ["taskflow_work_plan", "taskflow_work_item_submit", "taskflow_chats", "taskflow_agents"]) {
      expect(researcher.has(name)).toBe(false);
    }
  });

  it("остальные роли не затронуты", () => {
    expect([...chatStarterNames("secretary")]).toEqual([...CHAT_STARTER_TOOLS]);
    expect([...chatStarterNames("builder")]).toEqual([...CHAT_STARTER_TOOLS]);
  });
});
