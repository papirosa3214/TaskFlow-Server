import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAcpAgentSession } from "../src/runtime/acpAgentSession.js";
import { OpenCodeWarmChatPool } from "../src/runtime/openCodeWarmChat.js";
import { callRegisteredRunTool, runToolsFor } from "../src/runtime/runToolRegistry.js";

const FAKE = path.resolve(__dirname, "fixtures/fake-acp-agent.mjs");
let pool: OpenCodeWarmChatPool;
let dirs: string[] = [];
function fixture(idleMs = 300_000) {
  pool = new OpenCodeWarmChatPool(idleMs);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-warm-test-"));
  dirs.push(dir);
  const log = path.join(dir, "agent.jsonl");
  const started: string[] = [];
  const first = vi.fn(async (id: string) => ({ content: [{ type: "text", text: id }] }));
  const second = vi.fn(async (id: string) => ({ content: [{ type: "text", text: id }] }));
  const request = {
    key: "chat/role/1/native", sessionId: null as string | null, signature: "model/mode/tools",
    userId: "role_opencode", runId: "run1",
    tools: [{ name: "test", execute: first }],
    create: async (bridgeId: string) => {
      started.push(bridgeId);
      return createAcpAgentSession({ cwd: dir, command: process.execPath, args: [FAKE],
        systemPrompt: "INSTRUCTIONS", env: { FAKE_ACP_LOG: log } });
    },
  };
  return { request, started, first, second, log };
}
afterEach(() => {
  pool?.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("OpenCode ACP warm chat lease", () => {
  it("uses the same process, native session and MCP bridge on a second real ACP turn, but freshly scoped tools", async () => {
    const { request, started, first, second, log } = fixture();
    const a = await pool.acquire(request);
    await a.session.prompt("первый");
    const id = a.session.sessionId;
    expect(id).toBeTruthy();
    expect(a.session.isReusable?.()).toBe(true);
    expect(await callRegisteredRunTool(started[0], request.userId, "test", {})).toMatchObject({ isError: false });
    expect(first.mock.calls[0][0]).toMatch(/^run1:mcp:/);
    a.release(true);
    expect(runToolsFor(started[0], request.userId)).toBeNull();
    expect(await callRegisteredRunTool(started[0], request.userId, "test", {})).toBeNull();
    const b = await pool.acquire({ ...request, sessionId: id, runId: "run2", tools: [{ name: "test", execute: second }] });
    expect(b.reused).toBe(true);
    expect(b.session).toBe(a.session);
    expect(started).toHaveLength(1);
    expect(await callRegisteredRunTool(started[0], "role_other", "test", {})).toBeNull();
    await b.session.prompt("второй");
    expect(await callRegisteredRunTool(started[0], request.userId, "test", {})).toMatchObject({ isError: false });
    expect(second.mock.calls[0][0]).toMatch(/^run2:mcp:/);
    expect(first).toHaveBeenCalledTimes(1);
    const entries = fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(entries.filter(e => e.kind === "new")).toHaveLength(1);
    expect(entries.filter(e => e.kind === "prompt")).toHaveLength(2);
    expect(b.session.state.messages.at(-1)?.content[0].text).toBe("эхо: второй");
    b.release(true);
  });

  it("waits for durable delivery, does not expose the bridge during wait or reuse failed delivery", async () => {
    const { request, started } = fixture();
    const a = await pool.acquire(request);
    await a.session.prompt("первый");
    let deliver!: (value: boolean) => void;
    const pending = new Promise<boolean>(resolve => { deliver = resolve; });
    const id = a.session.sessionId;
    a.release(true, pending);
    expect(runToolsFor(started[0], request.userId)).toBeNull();
    deliver(false);
    await pending;
    const b = await pool.acquire({ ...request, sessionId: id, runId: "run2" });
    expect(b.reused).toBe(false);
    expect(started).toHaveLength(2);
    b.release(false);
  });

  it.each(["signature", "sessionId", "userId"] as const)("never borrows from a mismatched %s", async field => {
    const { request, started } = fixture();
    const a = await pool.acquire(request);
    await a.session.prompt("первый");
    const id = a.session.sessionId;
    a.release(true);
    const b = await pool.acquire({ ...request, sessionId: id, [field]: "changed", runId: "run2" });
    expect(b.reused).toBe(false);
    expect(started).toHaveLength(2);
    expect(runToolsFor(started[0], request.userId)).toBeNull();
    b.release(false);
  });

  it("discards a session with an unfinished registered tool or a failed turn", async () => {
    const { request, started } = fixture();
    let settle!: () => void;
    const pending = new Promise<void>(resolve => { settle = resolve; });
    const a = await pool.acquire({ ...request, tools: [{ name: "test", execute: async () => {
      await pending; return {};
    }}] });
    await a.session.prompt("первый");
    const id = a.session.sessionId;
    const inFlight = callRegisteredRunTool(started[0], request.userId, "test", {});
    a.release(true);
    expect(runToolsFor(started[0], request.userId)).toBeNull();
    settle();
    await inFlight;
    const b = await pool.acquire({ ...request, sessionId: id, runId: "run2" });
    expect(b.reused).toBe(false);
    b.release(false);
    const c = await pool.acquire({ ...request, sessionId: id, runId: "run3" });
    expect(c.reused).toBe(false);
    c.release(false);
  });

  it("expires idle sessions without starting a new model call", async () => {
    const { request, started } = fixture(10);
    const a = await pool.acquire(request);
    await a.session.prompt("первый");
    const id = a.session.sessionId;
    a.release(true);
    await new Promise(resolve => setTimeout(resolve, 30));
    const b = await pool.acquire({ ...request, sessionId: id, runId: "run2" });
    expect(b.reused).toBe(false);
    expect(started).toHaveLength(2);
    b.release(false);
  });
});
