import { expect, it } from "vitest";
import { isQuietSystemMessage, visibleChatSql } from "../src/lib/serviceNoise.js";
import { modelHistorySql } from "../src/lib/chatHistoryModel.js";
it("hides background completions even when output contains an error", () => {
 expect(isQuietSystemMessage({message_type:"background_event",text:"Ошибка команды"})).toBe(true);
 expect(visibleChatSql("m")).toContain("m.message_type, '') != 'background_event'");
});
it("does not exclude internal completions from model history", () => {
 expect(modelHistorySql()).not.toContain("background_event");
});
