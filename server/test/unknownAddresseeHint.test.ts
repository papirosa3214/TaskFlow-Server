// Неверный адресат: отказ называет допустимые role_key и подсказывает taskflow_team_read.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import { agentMessagingTools } from "../src/runtime/agentMessaging.js";
import { unknownAddresseeMessage } from "../src/lib/addresseeHint.js";

let app: FastifyInstance;
beforeAll(async () => { app = await buildApp(); await app.ready(); });
afterAll(async () => { await app.close(); });

describe("неверный адресат", () => {
  it("сообщение содержит адресата, список ролей и подсказку", () => {
    const m = unknownAddresseeMessage("ghost", [{ role_key: "builder", name: "Разработчик" }]);
    expect(m).toContain("«ghost»");
    expect(m).toContain("taskflow_team_read");
    expect(m).toContain("builder (Разработчик)");
  });

  it("thread_send с несуществующей ролью отказывает со списком", async () => {
    const send = (agentMessagingTools("architect") as any[]).find((t) => t.name === "taskflow_thread_send");
    const err = await send.execute("t1", { to: "ghost_role", text: "привет" }).then(() => "", (e: any) => String(e?.message ?? e));
    expect(err).toContain("ghost_role");
    expect(err).toContain("taskflow_team_read");
  });
});
