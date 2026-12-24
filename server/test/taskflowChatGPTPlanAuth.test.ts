import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { planAuthBoundary, TaskFlowChatGPTPlanAuth } from "../src/lib/taskflowChatGPTPlanAuth.js";

describe("TaskFlow official ChatGPT connection", () => {
  it("only accepts HTTPS at the configured private proxy, not the LAN API", () => {
    const h = "taskflow.example.ts.net:8451";
    expect(planAuthBoundary(h, h, "127.0.0.1", "https")).toBe(true);
    expect(planAuthBoundary(h, h, "192.168.1.15", "https")).toBe(false);
    expect(planAuthBoundary(h, h, "127.0.0.1", "http")).toBe(false);
    expect(planAuthBoundary(h, "other.example.ts.net", "127.0.0.1", "https")).toBe(false);
  });

  it("registers TaskFlow with the actual loopback port and rejects wrong or replayed state without any outbound call", async () => {
    const dir = await mkdtemp(join(os.tmpdir(), "tf-plan-test-"));
    const http = vi.fn<typeof fetch>();
    try {
      const fixture = new TaskFlowChatGPTPlanAuth(dir, http);
      const a = await fixture.start(18239);
      const u = new URL(a.url);
      expect(u.origin).toBe("https://auth.openai.com");
      expect(u.searchParams.get("agent_name_hint")).toBe("TaskFlow");
      expect(u.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:18239/api/auth/callback");
      expect(u.searchParams.get("code_challenge_method")).toBe("S256");
      await expect(fixture.finish({state:"wrong",code:"fake"})).rejects.toThrow();
      await expect(fixture.finish({state:a.state,error:"access_denied"})).rejects.toThrow();
      await expect(fixture.finish({state:a.state,code:"fake"})).rejects.toThrow();
      expect(http).not.toHaveBeenCalled();
      expect(await fixture.connected()).toBe(false);
    } finally { await rm(dir, {recursive:true,force:true}); }
  });
  it("verifies the signed account, stores it privately and reads only the authorized catalog", async () => {
    const dir = await mkdtemp(join(os.tmpdir(), "tf-plan-test-"));
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const issuer = "https://auth.openai.com", clientId = "oaiapp_fixture";
    let oidcNonce = "", challenge = "";
    const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const http = vi.fn<typeof fetch>(async (url, opts) => {
      if (url === issuer + "/api/accounts/oauth/token") {
        const body = opts?.body as URLSearchParams;
        expect(body.get("client_id")).toBe(clientId);
        expect(body.get("redirect_uri")).toBe("http://127.0.0.1:18239/api/auth/callback");
        expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url")).toBe(challenge);
        const jwt = b64({ alg: "RS256", kid: "fixture" }) + "." + b64({
          iss: issuer, aud: clientId, exp: Math.floor(Date.now() / 1000) + 60, nonce: oidcNonce, sub: "fixture-account",
        });
        return Response.json({ access_token:"fixture-access",refresh_token:"fixture-refresh",expires_in:3600,
          id_token:jwt+"."+sign("RSA-SHA256",Buffer.from(jwt),privateKey).toString("base64url"),
          scope:"resource.invoke chatgpt.tokens.use.direct" });
      }
      if (url === issuer + "/.well-known/jwks.json") return Response.json({keys:[{...publicKey.export({format:"jwk"}),kid:"fixture"}]});
      expect(url).toBe("https://api.openai.com/v1/models");
      expect(new Headers(opts?.headers).get("authorization")).toBe("Bearer fixture-access");
      return Response.json({ models:[{visibility:"list",slug:"fixture-sol"},{visibility:"hidden",slug:"fixture-other"}] });
    });
    try {
      const fixture = new TaskFlowChatGPTPlanAuth(dir,http);
      const a = await fixture.start(18239);
      const u = new URL(a.url);
      oidcNonce = u.searchParams.get("nonce")!;
      challenge = u.searchParams.get("code_challenge")!;
      await fixture.finish({state:a.state,code:"fixture-code",clientId});
      expect((await stat(join(dir,"account.json"))).mode & 0o777).toBe(0o600);
      expect(await fixture.connected()).toBe(true);
      expect(await fixture.modelCount()).toBe(1);
      expect(http).toHaveBeenCalledTimes(3);
    } finally { await rm(dir, {recursive:true,force:true}); }
  });

});

it("the protected route rejects even a browser on loopback without a valid owner's token", async () => {
  const d = await mkdtemp(join(os.tmpdir(), "tf-plan-route-"));
  vi.stubEnv("TASKFLOW_CHATGPT_PLAN_TLS_HOST", "taskflow.example.ts.net:8451");
  vi.stubEnv("TASKFLOW_CHATGPT_PLAN_STATE_DIR", d);
  const { buildApp } = await import("../src/index.js");
  const { default: db } = await import("../src/db.js");
  const { seedRoleAccounts } = await import("./helpers/seedOwner.js");
  const app = await buildApp();
  try {
    await app.ready(); seedRoleAccounts(db);
    const url = "/api/runtime/chatgpt-plan/status";
    const remoteAddress = "127.0.0.1";
    const headers = { host:"taskflow.example.ts.net:8451","x-forwarded-proto":"https","sec-fetch-mode":"navigate" };
    expect((await app.inject({url,headers,remoteAddress})).statusCode).toBe(401);
    expect((await app.inject({url,remoteAddress,headers:{...headers,authorization:"Bearer bogus"}})).statusCode).toBe(401);
    const role = app.jwt.sign({id:"role_builder"}), owner = app.jwt.sign({id:"u1"});
    expect((await app.inject({url,remoteAddress,headers:{...headers,authorization:"Bearer "+role}})).statusCode).toBe(403);
    expect((await app.inject({url,remoteAddress:"192.168.1.15",headers:{...headers,authorization:"Bearer "+owner}})).statusCode).toBe(404);
    const ok = await app.inject({url,remoteAddress,headers:{...headers,authorization:"Bearer "+owner}});
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({connected:false});
  } finally { await app.close(); vi.unstubAllEnvs(); await rm(d,{recursive:true,force:true}); }
});
