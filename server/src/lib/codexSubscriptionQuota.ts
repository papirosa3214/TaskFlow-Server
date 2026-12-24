import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { QuotaWindow } from "./providerQuota.js";

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function parseCodexSubscriptionWindows(result: unknown): QuotaWindow[] {
  const data = object(result);
  const buckets = object(data?.rateLimitsByLimitId);
  const snapshot = buckets ? object(buckets.codex) : object(data?.rateLimits);
  if (!snapshot || (snapshot.limitId != null && snapshot.limitId !== "codex")) return [];
  const windows = new Map<string, QuotaWindow>();
  for (const key of ["primary", "secondary"]) {
    const row = object(snapshot[key]);
    const id = row?.windowDurationMins === 300 ? "rolling" : row?.windowDurationMins === 10080 ? "weekly" : null;
    const value = row?.usedPercent;
    if (!id || typeof value !== "number" || !Number.isFinite(value) || value < 0 || windows.has(id)) continue;
    const percent = Math.min(100, Math.round(value));
    const reset = typeof row?.resetsAt === "number" ? new Date(row.resetsAt * 1000) : null;
    windows.set(id, { id, percent, status: value >= 100 ? "rate-limited" : "ok",
      resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null });
  }
  return ["rolling", "weekly"].flatMap(id => windows.has(id) ? [windows.get(id)!] : []);
}

type CodexAuth = { accessToken: string; chatgptAccountId: string; chatgptPlanType?: string };
async function readAuth(): Promise<CodexAuth | null> {
  try {
    const file = path.join(os.homedir(), ".pi", "agent", "auth.json");
    const entry = JSON.parse(await readFile(file, "utf8"))["openai-codex"];
    if (entry?.type !== "oauth" || typeof entry.access !== "string") return null;
    const [, encoded] = entry.access.split(".");
    const claims = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (typeof claims.exp !== "number" || claims.exp <= Date.now() / 1000) return null;
    const account = claims["https://api.openai.com/auth"];
    if (typeof account?.chatgpt_account_id !== "string" || !account.chatgpt_account_id) return null;
    return { accessToken: entry.access, chatgptAccountId: account.chatgpt_account_id,
      chatgptPlanType: typeof account.chatgpt_plan_type === "string" ? account.chatgpt_plan_type : undefined };
  } catch { return null; }
}

async function requestWindows(auth: CodexAuth): Promise<QuotaWindow[]> {
  const home = await mkdtemp(path.join(os.tmpdir(), "taskflow-codex-quota-"));
  try {
    return await new Promise<QuotaWindow[]>((resolve) => {
      // Read-only account lookup. External OAuth stays in memory; no model/thread,
      // no refresh, and no use of another account's configured Codex home.
      const child = spawn(process.env.TASKFLOW_CODEX_BIN || "/usr/bin/codex", ["app-server"], {
        cwd: home, env: { ...process.env, CODEX_HOME: home }, stdio: ["pipe", "pipe", "ignore"],
      });
      const lines = readline.createInterface({ input: child.stdout });
      let result: QuotaWindow[] = [];
      const stop = () => {
        lines.close();
        child.stdin.destroy();
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      };
      const deadline = setTimeout(stop, 12_000);
      const send = (packet: object) => child.stdin.write(JSON.stringify(packet) + "\n");
      child.on("error", stop);
      child.stdin.on("error", stop);
      child.once("close", () => { clearTimeout(deadline); resolve(result); });
      lines.on("line", (line) => {
        try {
          const message = JSON.parse(line);
          if (message.method === "account/chatgptAuthTokens/refresh") { stop(); return; }
          if (message.method != null) return;
          if (message.error) { stop(); return; }
          if (message.id === 1) {
            send({ method: "initialized" });
            send({ id: 2, method: "account/login/start", params: { type: "chatgptAuthTokens", ...auth } });
          } else if (message.id === 2) {
            send({ id: 3, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
          } else if (message.id === 3) {
            if (message.result?.accountId == null || message.result.accountId === auth.chatgptAccountId) {
              result = parseCodexSubscriptionWindows(message.result);
            }
            stop();
          }
        } catch { stop(); }
      });
      send({ id: 1, method: "initialize", params: {
        clientInfo: { name: "taskflow_usage", title: "TaskFlow Usage", version: "1.0" },
        capabilities: { experimentalApi: true },
      } });
    });
  } finally { await rm(home, { recursive: true, force: true }).catch(() => undefined); }
}

let cache: { key: string; expiresAt: number; windows: QuotaWindow[] } | undefined;
const inFlight = new Map<string, Promise<QuotaWindow[]>>();

export async function readCodexSubscriptionWindows(): Promise<QuotaWindow[]> {
  const auth = await readAuth();
  if (!auth) return [];
  const key = createHash("sha256").update(auth.accessToken).digest("hex");
  if (cache?.key === key && cache.expiresAt > Date.now()) return cache.windows;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const read = requestWindows(auth).catch(() => []).then((windows) => {
    cache = { key, windows, expiresAt: Date.now() + (windows.length ? 60_000 : 15_000) };
    return windows;
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, read);
  return read;
}
