import { describe, expect, it } from "vitest";
import { parseCodexSubscriptionWindows as parse } from "../src/lib/codexSubscriptionQuota.js";

const window = (usedPercent: unknown, windowDurationMins: number) => ({ usedPercent, windowDurationMins, resetsAt: 1796808422 });
describe("Work / Codex subscription windows", () => {
  it("uses the Codex bucket, not the current model or the legacy snapshot", () => {
    const windows = parse({
      rateLimitsByLimitId: { codex: { primary: window(45, 300), secondary: window(23, 10080) },
        other: { primary: window(99, 300) } },
      rateLimits: { primary: window(88, 300) },
    });
    expect(windows).toEqual([
      { id: "rolling", percent: 45, status: "ok", resetsAt: new Date(1796808422000).toISOString() },
      { id: "weekly", percent: 23, status: "ok", resetsAt: new Date(1796808422000).toISOString() },
    ]);
  });
  it("does not turn unsupported, missing or per-model data into zero", () => {
    expect(parse({ rateLimits: { limitId: "model", primary: window(4, 300) } })).toEqual([]);
    expect(parse({ rateLimitsByLimitId: { model: { primary: window(4, 300) } } })).toEqual([]);
    expect(parse({ rateLimits: { primary: window(null, 300), secondary: window(20, 1440) } })).toEqual([]);
    expect(parse(null)).toEqual([]);
  });
  it("keeps a genuine zero or exhausted window; reset can be unknown", () => {
    expect(parse({ rateLimits: { primary: { ...window(0, 300), resetsAt: null },
      secondary: window(100, 10080) } })).toMatchObject([
      { id: "rolling", percent: 0, resetsAt: null }, { id: "weekly", percent: 100, status: "rate-limited" },
    ]);
  });
});

it("only the owner can read subscription usage, without leaking auth details", async () => {
  const { buildApp } = await import("../src/index.js");
  const { default: db } = await import("../src/db.js");
  const { seedRoleAccounts } = await import("./helpers/seedOwner.js");
  const quota = await import("../src/lib/codexSubscriptionQuota.js");
  const { vi } = await import("vitest");
  const spy = vi.spyOn(quota, "readCodexSubscriptionWindows").mockResolvedValue([
    { id: "rolling", percent: 45, status: "ok", resetsAt: null },
  ]);
  const app = await buildApp();
  try {
    await app.ready();
    seedRoleAccounts(db);
    const url = "/api/runtime/subscription-quota/codex";
    const auth = (id: string) => ({ authorization: "Bearer " + app.jwt.sign({ id }) });
    const unauthenticated = await app.inject({ url, headers: { host: "not-lan.example" } });
    expect(unauthenticated.statusCode).toBe(401);
    const role = await app.inject({ url, headers: auth("role_builder") });
    expect(role.statusCode).toBe(403);
    expect(spy).not.toHaveBeenCalled();
    const owner = await app.inject({ url, headers: auth("u1") });
    expect(owner.statusCode).toBe(200);
    expect(owner.headers["cache-control"]).toBe("private, no-store");
    expect(owner.json()).toEqual({ windows: [{ id: "rolling", percent: 45, status: "ok", resetsAt: null }] });
  } finally { spy.mockRestore(); await app.close(); }
});
