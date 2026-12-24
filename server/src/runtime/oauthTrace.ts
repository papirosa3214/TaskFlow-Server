import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";

const knownCodes = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH",
  "ENETUNREACH", "ETIMEDOUT", "EPIPE", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
  "CERT_HAS_EXPIRED", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID",
]);
const knownReplies = ["unsupported_country_region_territory", "invalid_grant",
  "expired_token", "authorization_pending", "access_denied", "invalid_client"];
const openAiPaths = new Set([
  "/oauth/token", "/api/accounts/deviceauth/token", "/api/accounts/deviceauth/usercode",
]);

function reason(error: unknown): string | undefined {
  const queue = [error];
  const visited = new Set<unknown>();
  while (queue.length && visited.size < 12) {
    const item = queue.shift();
    if (!item || typeof item !== "object" || visited.has(item)) continue;
    visited.add(item);
    const e = item as { code?: unknown; cause?: unknown; errors?: unknown; message?: unknown; name?: string };
    if (typeof e.code === "string" && knownCodes.has(e.code)) return e.code;
    const message = e.message;
    const oauthCode = typeof message === "string" && knownReplies.find(code => message.includes(code));
    if (oauthCode) return oauthCode;
    if (e.name === "AbortError" || e.name === "TimeoutError") return e.name;
    queue.push(e.cause);
    if (Array.isArray(e.errors)) queue.push(...e.errors.slice(0, 4));
  }
  return undefined;
}

const scope = new AsyncLocalStorage<OAuthTrace>();
type Wire = { trace: OAuthTrace; path: string; start: number };
const wire = new WeakMap<object, Wire>();

function observe(name: string, handler: (msg: any) => void): void {
  channel(name).subscribe((msg) => {
    try { handler(msg); } catch { /* telemetry must not affect login */ }
  });
}
observe("undici:request:create", ({ request }) => {
  const trace = scope.getStore();
  if (!trace || trace.provider !== "openai-codex" || request?.origin !== "https://auth.openai.com") return;
  const path = typeof request.path === "string" ? request.path.split("?")[0] : "";
  if (!openAiPaths.has(path) || !trace.reserveRequest()) return;
  wire.set(request, { trace, path, start: Date.now() });
  trace.write("request", { host: "auth.openai.com", path });
});
observe("undici:request:headers", ({ request, response }) => {
  const info = wire.get(request);
  if (!info) return;
  const httpStatus = response?.statusCode;
  info.trace.write("response", { path: info.path, httpStatus: Number.isInteger(httpStatus) ? httpStatus : undefined, requestMs: Date.now() - info.start });
});
observe("undici:request:error", ({ request, error }) => {
  const info = wire.get(request);
  if (!info) return;
  info.trace.write("network_error", { path: info.path, code: reason(error) ?? "unclassified", requestMs: Date.now() - info.start });
  wire.delete(request);
});

export class OAuthTrace {
  private readonly start = Date.now();
  private requestCount = 0;
  private truncated = false;
  private ended = false;
  operation = "sdk_login";
  constructor(public readonly provider: string, private readonly authSessionId: string) {}
  run<T>(fn: () => T): T { return scope.run(this, fn); }
  reserveRequest(): boolean {
    if (this.ended) return false;
    if (++this.requestCount <= 6) return true;
    if (!this.truncated) {
      this.truncated = true;
      this.write("request_limit");
    }
    return false;
  }
  write(stage: string, details?: Record<string, string | number | undefined>): void {
    if (this.ended) return;
    console.info("[provider-auth-trace]", JSON.stringify({
      at: new Date().toISOString(), authSessionId: this.authSessionId,
      provider: this.provider, operation: this.operation, stage,
      elapsedMs: Date.now() - this.start, ...details,
    }));
  }
  finish(stage: "connected" | "failed" | "cancelled", error?: unknown): void {
    this.write(stage, stage === "failed" ? { code: reason(error) ?? "unclassified" } : undefined);
    this.ended = true;
  }
}
