import { hostname } from "node:os";
import { expect, it, vi } from "vitest";
import { roleChatInputData } from "../src/runtime/secretaryChatPrompt.js";

it("includes the server LAN IP and hostname in the Assistant's chat input", () => {
  vi.stubEnv("TASKFLOW_SERVER_IP", "192.0.2.110");
  try {
  const values = { participants: "Владелец", history: "(пусто)", userText: "Ты кто" };
  expect(JSON.parse(roleChatInputData(values, "secretary"))).toEqual({
    participants: "Владелец",
    history: "(пусто)",
    message: "Ты кто",
    server_ip: "192.0.2.110",
    server_hostname: hostname(),
  });
  } finally { vi.unstubAllEnvs(); }
});

it("keeps other roles' chat input unchanged", () => {
  expect(JSON.parse(roleChatInputData({ userText: "Ты кто" }, "builder"))).toEqual({
    participants: "",
    history: "",
    message: "Ты кто",
  });
});
