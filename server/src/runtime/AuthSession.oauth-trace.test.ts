import { test } from "vitest";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { AuthSessionManager } from "./AuthSession.js";

test("OAuth trace correlates safe outbound failures with the user-facing session", async () => {
  const logged: string[] = [];
  const original = console.info;
  console.info = (...args) => { if (args[0] === "[provider-auth-trace]") logged.push(args[1]); };
  try {
    let finish!: () => void;
    const completed = new Promise<void>((ok) => { finish = ok; });
    const rt = { login: async () => {
      const request = { origin: "https://auth.openai.com", path: "/oauth/token?code=very-private", method: "POST" };
      channel("undici:request:create").publish({ request });
      const cause = Object.assign(new Error("not for logs: very-private"), { code: "UND_ERR_CONNECT_TIMEOUT" });
      channel("undici:request:error").publish({ request, error: cause });
      throw new TypeError("fetch failed", { cause });
    } };
    const session = new AuthSessionManager().startOAuth("openai-codex", rt as never);
    session.subscribe((e) => { if (e.type === "error") finish(); });
    await completed;
    const entries = logged.map(line => JSON.parse(line));
    assert.deepEqual(entries.map(e => e.stage), ["start", "request", "network_error", "failed"]);
    assert.ok(entries.every(e => e.authSessionId === session.id && e.provider === "openai-codex"));
    assert.equal(entries[2].code, "UND_ERR_CONNECT_TIMEOUT");
    assert.equal(entries[3].code, "UND_ERR_CONNECT_TIMEOUT");
    assert.equal(entries[1].path, "/oauth/token");
    assert.doesNotMatch(logged.join("\n"), /very-private/);
  } finally { console.info = original; }
});

test("OAuth trace distinguishes HTTP success from credential storage failure", async () => {
  const logged: string[] = [], original = console.info;
  console.info = (...args) => { if (args[0] === "[provider-auth-trace]") logged.push(args[1]); };
  try {
    const rt = { login: async () => {
      const request = { origin: "https://auth.openai.com", path: "/api/accounts/deviceauth/token", method: "POST" };
      channel("undici:request:create").publish({ request });
      channel("undici:request:headers").publish({ request, response: { statusCode: 200 } });
      return { secret: "not-for-logs" };
    } };
    const session = new AuthSessionManager().startOAuth("openai-codex", rt as never, async () => {
      throw new Error("not-for-logs");
    });
    await new Promise<void>(ok => session.subscribe(e => { if (e.type === "error") ok(); }));
    const rows = logged.map(line => JSON.parse(line));
    assert.equal(rows.find(e => e.stage === "response").httpStatus, 200);
    assert.equal(rows.at(-1).operation, "store_credentials");
    assert.equal(rows.at(-1).stage, "failed");
    assert.doesNotMatch(logged.join("\n"), /not-for-logs/);
  } finally { console.info = original; }
});
