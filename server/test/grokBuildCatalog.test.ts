import os from "node:os";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import db from "../src/db.js";
import { refreshRoles } from "../src/roleRouting.js";
import { createExternalAgentSession, externalAgentCatalog } from "../src/runtime/externalAgentSession.js";

const acp = vi.hoisted(() => ({ start: vi.fn(), catalogue: vi.fn() }));
vi.mock("../src/runtime/acpAgentSession.js", async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  listAcpCapabilities: acp.catalogue,
  createAcpAgentSession: acp.start,
}));
vi.mock("../src/lib/externalAgents.js", async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  findBinary: (binary: string) => binary === "taskflow-grok-build" ? "/test/grok" : null,
}));

let app: Awaited<ReturnType<typeof import("../src/index.js").buildApp>>;
const MODEL = "grok-4.7";
const FOREIGN = "opencode-go/deepseek-v4.1-flash";
const options = { cwd: os.tmpdir(), command: "/test/grok", systemPrompt: "" };

beforeAll(async () => {
  const { buildApp } = await import("../src/index.js");
  app = await buildApp();
  db.prepare("DELETE FROM agent_capabilities WHERE runtime_key='grok-build'").run();
  db.prepare("INSERT INTO roles (key,title,enabled,position,runtime,last_model) VALUES ('grok_build','Grok Build',1,99,'grok-build',?)").run(FOREIGN);
  refreshRoles();
});
afterAll(async () => {
  db.prepare("DELETE FROM roles WHERE key='grok_build'").run();
  db.prepare("DELETE FROM agent_capabilities WHERE runtime_key='grok-build'").run();
  refreshRoles();
  await app?.close();
});

it("loads Grok's native catalog on the ordinary iPhone GET and never returns a stale DeepSeek current", async () => {
  acp.catalogue.mockResolvedValue({
    models: [{ id: MODEL, title: "Grok 4.7" }], thinkingLevels: [],
    currentModel: MODEL, currentThinkingLevel: null,
  });
  const call = () => app.inject({
    method: "GET", url: "/api/roles/grok_build/models",
    headers: { authorization: "Bearer " + app.jwt.sign({ id: "u1" }) },
  });
  for (let i=0; i<2; i++) {
    const reply = await call();
    expect(reply.statusCode).toBe(200);
    expect(reply.json()).toMatchObject({ current: MODEL, models: [{ id: MODEL }] });
    expect(reply.json().models).toHaveLength(1);
  }
  expect(acp.catalogue).toHaveBeenCalledTimes(1);
});

it("has a verified native bootstrap model before the first probe", async () => {
  db.prepare("DELETE FROM agent_capabilities WHERE runtime_key='grok-build'").run();
  expect(await externalAgentCatalog("grok-build")).toMatchObject({
    models: [{ id: MODEL }], currentModel: MODEL,
  });
});

it("Grok drops a stale foreign model and its effort, but keeps native explicit selection", async () => {
  acp.start.mockImplementation(async () => ({ dispose() {} }));
  await createExternalAgentSession("grok-build", { ...options, model: FOREIGN, thinkingLevel: "high" });
  expect(acp.start.mock.lastCall?.[0]).toMatchObject({ model: undefined, thinkingLevel: undefined });
  await createExternalAgentSession("grok-build", { ...options, model: MODEL });
  expect(acp.start.mock.lastCall?.[0].model).toBe(MODEL);
  await createExternalAgentSession("opencode", { ...options, model: FOREIGN });
  expect(acp.start.mock.lastCall?.[0].model).toBe(FOREIGN);
});
