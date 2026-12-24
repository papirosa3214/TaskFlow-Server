import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIntegrationActionStore, INTEGRATION_ACTION_SCHEMA } from "../src/lib/integrationActionStore.js";
import { executeIntegrationAction } from "../src/lib/integrationActionExecution.js";

let db: Database.Database, dir: string;
const binding = { id: "action", kind: "gmail_draft", ownerId: "owner", chatId: "chat", accountId: "account", resourceId: "draft" };
const actor = { userId: "owner", kind: "owner" as const, chatId: "chat" };
const command = { requestId: "r1", operation: "save" as const, revision: 1, fields: { body: "edited" } };
let store: ReturnType<typeof createIntegrationActionStore>;
let adapter: any, deps: any;
const run = (cmd: any = command, who: any = actor) => executeIntegrationAction(store, deps, "action", who, cmd);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "integration-action-"));
  db = new Database(join(dir, "state.db")); db.exec(INTEGRATION_ACTION_SCHEMA);
  store = createIntegrationActionStore(db, "process-one");
  store.create(binding, { body: "original" }, "v1");
  adapter = {
    validate: vi.fn((fields) => { if (!fields || Object.keys(fields).some(k => k !== "body") || typeof fields.body !== "string") throw new Error("invalid_fields"); return { body: fields.body }; }),
    read: vi.fn(async () => ({ fields: { body: "original" }, fingerprint: "v1" })),
    save: vi.fn(async () => ({ fields: { body: "edited" }, fingerprint: "v2" })),
    send: vi.fn(async () => ({ messageId: "sent-message", threadId: "thread" })),
  };
  deps = { authorize: vi.fn(async () => true), accountActive: vi.fn(async () => true), adapter: vi.fn(() => adapter) };
});
afterEach(() => { vi.useRealTimers(); db.close(); rmSync(dir, { recursive: true, force: true }); });

it("updates the same bound resource and revision; binding cannot change", async () => {
  expect(await run()).toMatchObject({ state: "ready", revision: 2, fields: { body: "edited" } });
  expect(adapter.save).toHaveBeenCalledWith(binding, { body: "edited" }, expect.any(AbortSignal));
  expect(store.get("action")).toMatchObject({ ...binding, fingerprint: "v2", revision: 2 });
});
it.each([
  { ...actor, userId: "other" }, { ...actor, kind: "role" }, { ...actor, chatId: "other" },
])("rejects unauthorized principal before any provider access: %j", async (who) => {
  expect(await run(command, who)).toMatchObject({ error: "forbidden" });
  expect(deps.accountActive).not.toHaveBeenCalled(); expect(adapter.read).not.toHaveBeenCalled();
});
it("checks current chat authorization", async () => {
  deps.authorize.mockResolvedValue(false);
  expect(await run()).toMatchObject({ error: "forbidden" }); expect(adapter.read).not.toHaveBeenCalled();
});
it("rejects inactive bound account without touching Gmail", async () => {
  deps.accountActive.mockResolvedValue(false);
  expect(await run()).toMatchObject({ error: "account_unavailable" }); expect(adapter.read).not.toHaveBeenCalled();
});
it("rejects adapter mismatch before provider access", async () => {
  deps.adapter.mockReturnValue(undefined);
  expect(await run()).toMatchObject({ error: "unsupported_action" }); expect(adapter.read).not.toHaveBeenCalled();
});
it("does not accept account/draft identity in fields", async () => {
  expect(await run({ ...command, fields: { ...command.fields, resourceId: "other" } })).toMatchObject({ error: "invalid_fields" });
  expect(adapter.read).not.toHaveBeenCalled();
});
it("rejects stale revision before Gmail", async () => {
  expect(await run({ ...command, revision: 0 })).toMatchObject({ error: "revision_conflict" });
  expect(adapter.read).not.toHaveBeenCalled();
});
it("detects external edit before mutation", async () => {
  adapter.read.mockResolvedValue({ fields: { body: "external" }, fingerprint: "external-version" });
  expect(await run()).toMatchObject({ error: "external_conflict", state: "ready" });
  expect(adapter.save).not.toHaveBeenCalled(); expect(store.get("action")?.fields).toEqual({ body: "original" });
});
it("replays a completed save without another read/write", async () => {
  const first = await run(); expect(await run()).toEqual(first);
  expect(adapter.read).toHaveBeenCalledTimes(1); expect(adapter.save).toHaveBeenCalledTimes(1);
});
it("canonicalizes field order but rejects changed arguments with same request ID", async () => {
  await run();
  expect(await run({ ...command, fields: { body: "different" } })).toMatchObject({ error: "request_conflict" });
  expect(await run({ ...command, operation: "send", fields: undefined })).toMatchObject({ error: "request_conflict" });
  expect(adapter.save).toHaveBeenCalledTimes(1); expect(adapter.send).not.toHaveBeenCalled();
});
it("blocks both concurrent duplicate and a distinct request until completion", async () => {
  let release!: (v: any) => void;
  adapter.save.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const first = run(); await vi.waitFor(() => expect(adapter.save).toHaveBeenCalledTimes(1));
  expect(await run()).toMatchObject({ state: "running" });
  expect(await run({ ...command, requestId: "r2" })).toMatchObject({ error: "action_busy" });
  release({ fields: { body: "edited" }, fingerprint: "v2" }); await first;
});
it("sends only saved revision, records provider receipt and never sends twice", async () => {
  const cmd = { requestId: "send", operation: "send", revision: 1 };
  const first = await run(cmd);
  expect(first).toMatchObject({ state: "succeeded", receipt: { messageId: "sent-message" } });
  expect(adapter.send).toHaveBeenCalledWith(binding, expect.any(AbortSignal));
  expect(await run(cmd)).toEqual(first);
  expect(await run({ ...cmd, requestId: "second" })).toMatchObject({ error: "action_closed" });
  expect(adapter.send).toHaveBeenCalledTimes(1);
});
it("never accepts unsaved fields on send", async () => {
  expect(await run({ ...command, operation: "send" })).toMatchObject({ error: "invalid_command" });
  expect(adapter.send).not.toHaveBeenCalled();
});
it.each(["save", "send"])("keeps uncertain %s blocked under fresh request IDs", async operation => {
  adapter[operation].mockRejectedValue(new Error("timeout"));
  const cmd = { requestId: "uncertain", operation, revision: 1, ...(operation === "save" ? { fields: { body: "edited" } } : {}) };
  expect(await run(cmd)).toMatchObject({ state: "unknown", error: "unknown_outcome" });
  expect(await run({ ...cmd, requestId: "new" })).toMatchObject({ error: "unknown_outcome" });
  expect(adapter[operation]).toHaveBeenCalledTimes(1);
});
it("allows a fresh request after read-only preflight failure", async () => {
  adapter.read.mockRejectedValueOnce(new Error("network"));
  expect(await run()).toMatchObject({ state: "ready", error: "preflight_failed" });
  expect(await run({ ...command, requestId: "new" })).toMatchObject({ state: "ready", revision: 2 });
  expect(adapter.save).toHaveBeenCalledTimes(1);
});
it("reopens SQLite with completed receipt and deduplication intact", async () => {
  const cmd = { requestId: "sent", operation: "send", revision: 1 };
  const receipt = await run(cmd); db.close();
  db = new Database(join(dir, "state.db")); store = createIntegrationActionStore(db, "process-two");
  expect(await run(cmd)).toEqual(receipt); expect(adapter.send).toHaveBeenCalledTimes(1);
});
it("a process crash during mutation remains unknown after reopen", async () => {
  let release!: (v: any) => void;
  adapter.send.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const cmd = { requestId: "crash", operation: "send" as const, revision: 1 };
  const first = run(cmd); await vi.waitFor(() => expect(adapter.send).toHaveBeenCalledTimes(1));
  const reopened = createIntegrationActionStore(db, "process-two");
  expect(reopened.get("action")).toMatchObject({ state: "unknown" });
  expect(await executeIntegrationAction(reopened, deps, "action", actor, cmd)).toMatchObject({ state: "unknown", error: "unknown_outcome" });
  expect(await executeIntegrationAction(reopened, deps, "action", actor, { ...cmd, requestId: "fresh" })).toMatchObject({ error: "unknown_outcome" });
  expect(adapter.send).toHaveBeenCalledTimes(1);
  release({ messageId: "message", threadId: "thread" }); await first;
});
it.each([
  { ...command, requestId: "" }, { ...command, operation: "delete" }, { ...command, revision: 1.5 },
])("rejects malformed command before provider access: %j", async cmd => {
  expect(await run(cmd)).toMatchObject({ error: "invalid_command" }); expect(adapter.read).not.toHaveBeenCalled();
});
it("cannot overwrite existing binding through create", () => {
  expect(() => store.create({ ...binding, accountId: "other" }, {}, "new")).toThrow();
  expect(store.get("action")).toMatchObject(binding);
});
it("uses current durable snapshot after asynchronous authorization", async () => {
  // The caller already saw revision 2; another save finishes while authorization is pending.
  deps.authorize.mockImplementation(async () => {
    db.prepare("UPDATE integration_actions SET revision=2,fields=?,fingerprint=? WHERE id=?")
      .run(JSON.stringify({ body: "new snapshot" }), "v2", "action");
    return true;
  });
  adapter.read.mockResolvedValue({ fields: { body: "new snapshot" }, fingerprint: "v2" });
  expect(await run({ requestId: "current", operation: "send", revision: 2 })).toMatchObject({ state: "succeeded", revision: 2 });
  expect(adapter.send).toHaveBeenCalledTimes(1);
});
it("one draft cannot acquire two independent send guards in different chats", () => {
  expect(() => store.create({ ...binding, id: "second", chatId: "second-chat" }, {}, "v1")).toThrow();
});
it("reserves snapshot atomically against another SQLite writer", async () => {
  const begin = store.begin.bind(store);
  store.begin = (...args) => {
    // Models a second connection committing after get but before BEGIN.
    db.prepare("UPDATE integration_actions SET revision=2,fields=?,fingerprint=? WHERE id=?")
      .run(JSON.stringify({ body: "other connection" }), "v2", "action");
    return begin(...args);
  };
  adapter.read.mockResolvedValue({ fields: { body: "other connection" }, fingerprint: "v2" });
  expect(await run({ requestId: "atomic", operation: "send", revision: 2 })).toMatchObject({ state: "succeeded", revision: 2 });
  expect(store.get("action")?.revision).toBe(2);
});
it.each(["read", "save", "send"])("bounds a hanging %s and ignores late completion", async step => {
  vi.useFakeTimers();
  let release!: (v: any) => void;
  adapter[step].mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const cmd = step === "send" ? { requestId: "deadline", operation: "send", revision: 1 } : command;
  const first = run(cmd);
  await vi.advanceTimersByTimeAsync(30_001);
  expect(await first).toMatchObject(step === "read" ? { state: "ready", error: "preflight_failed" } : { state: "unknown", error: "unknown_outcome" });
  const before = store.get("action");
  release(step === "send" ? { messageId: "late" } : { fields: { body: "late" }, fingerprint: "late" });
  await vi.advanceTimersByTimeAsync(0);
  expect(store.get("action")).toEqual(before);
  vi.useRealTimers();
}, 500);
it("refreshes external edits with a new revision and never overwrites running or closed actions",()=>{
 expect(store.refresh("action","v1",{fields:{body:"external"},fingerprint:"external"})).toBe(true);
 expect(store.get("action")).toMatchObject({revision:2,fields:{body:"external"},fingerprint:"external"});
 expect(store.refresh("action","v1",{fields:{body:"stale"},fingerprint:"stale"})).toBe(false);
 store.begin("action","busy","hash",2);
 expect(store.refresh("action","external",{fields:{body:"overwrite"},fingerprint:"new"})).toBe(false);
});
