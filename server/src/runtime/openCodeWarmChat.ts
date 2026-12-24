import { randomUUID } from "node:crypto";
import type { CliAgentSession } from "./cliAgentSession.js";
import { registerRunTools, runToolsInFlight, EXTERNAL_BRIDGE_TOKEN_PREFIX, type RunTool } from "./runToolRegistry.js";

type Idle = {
  session: CliAgentSession;
  userId: string;
  signature: string;
  bornAt: number;
  timer?: ReturnType<typeof setTimeout>;
};
type Request = {
  key: string;
  sessionId: string | null;
  signature: string;
  runId: string;
  userId: string;
  tools: RunTool[];
  create: (token: string) => Promise<CliAgentSession>;
  rebind: (session: CliAgentSession, token: string) => Promise<void>;
};

/** Keep only a few recently used native sessions alive. Each turn gets new
 * MCP credentials and unique run ID. session/load rotates injected bridges
 * without restarting the native process or its global MCP connections.
 * An old bridge remains denied even while a subsequent turn is active. */
export class OpenCodeWarmChatPool {
  private readonly idle = new Map<string, Idle>();
  private readonly latest = new Map<string, symbol>();
  private readonly awaitingDelivery = new Set<Idle>();
  private closed = false;
  constructor(private readonly idleMs = 5 * 60_000, private readonly maxIdle = 2,
    private readonly maxLifetimeMs = 10 * 60_000) {}

  private discard(entry: Idle): void {
    clearTimeout(entry.timer);
    entry.session.dispose();
  }

  private park(key: string, entry: Idle): void {
    const remaining = this.maxLifetimeMs - (Date.now() - entry.bornAt);
    if (this.closed || remaining <= 0 || !entry.session.isReusable?.()) {
      this.discard(entry);
      return;
    }
    const previous = this.idle.get(key);
    if (previous) {
      this.idle.delete(key);
      this.discard(previous);
    }
    while (this.idle.size >= this.maxIdle) {
      const oldest = this.idle.entries().next().value as [string, Idle] | undefined;
      if (!oldest) break;
      this.idle.delete(oldest[0]);
      this.discard(oldest[1]);
    }
    entry.timer = setTimeout(() => {
      if (this.idle.get(key) === entry) this.idle.delete(key);
      this.discard(entry);
    }, Math.min(this.idleMs, remaining));
    entry.timer.unref?.();
    this.idle.set(key, entry);
  }

  async acquire(request: Request) {
    if (this.closed) throw new Error("OpenCode chat pool is closed");
    const leaseId = Symbol(request.key);
    this.latest.set(request.key, leaseId);
    const forget = () => { if (this.latest.get(request.key) === leaseId) this.latest.delete(request.key); };
    let entry = this.idle.get(request.key);
    if (entry) {
      this.idle.delete(request.key);
      clearTimeout(entry.timer);
      if (!request.sessionId || entry.session.sessionId !== request.sessionId ||
        entry.userId !== request.userId || entry.signature !== request.signature || !entry.session.isReusable?.() ||
        Date.now() - entry.bornAt >= this.maxLifetimeMs) {
        this.discard(entry);
        entry = undefined;
      }
    }
    const newToken = () => EXTERNAL_BRIDGE_TOKEN_PREFIX + randomUUID() + randomUUID();
    let token = newToken();
    let unregister = registerRunTools(request.runId, request.userId, request.tools, token);
    let reused = false;
    try {
      if (entry) {
        try {
          await request.rebind(entry.session, token);
          reused = true;
        } catch (error) {
          // Native reload may have already installed this token before failing.
          // Revoke it BEFORE closing the old process; never let a late call
          // from that process authenticate against a newly started process.
          const hasInFlight = runToolsInFlight(request.runId) !== 0;
          unregister();
          this.discard(entry);
          entry = undefined;
          if (hasInFlight) throw error;
          token = newToken();
          unregister = registerRunTools(request.runId, request.userId, request.tools, token);
        }
      }
      if (!entry) {
        const session = await request.create(token);
        if (this.closed) { session.dispose(); throw new Error("OpenCode chat pool is closed"); }
        entry = { session, userId: request.userId, signature: request.signature, bornAt: Date.now() };
      }
      if (this.closed) {
        this.discard(entry);
        throw new Error("OpenCode chat pool is closed");
      }
    } catch (error) {
      unregister();
      forget();
      throw error;
    }
    const held = entry;
    let released = false;
    return {
      session: held.session,
      reused,
      release: (success: boolean, deliveryOutcome?: Promise<boolean>) => {
        if (released) return;
        released = true;
        const hasInFlight = runToolsInFlight(request.runId) !== 0;
        unregister();
        if (this.latest.get(request.key) !== leaseId || !success || hasInFlight || !held.session.isReusable?.() || !held.session.sessionId || this.closed) {
          forget();
          this.discard(held);
          return;
        }
        // The native agent owns history, so discard this adapter's per-turn
        // mirror; otherwise a long conversation keeps a second copy in RAM.
        held.session.state.messages.length = 0;
        if (!deliveryOutcome) { forget(); this.park(request.key, held); return; }
        // Wait for the owner's reply to actually be saved before reusing a
        // session; do not make persistence wait for this asynchronous callback.
        this.awaitingDelivery.add(held);
        const finish = (ok: boolean) => {
          if (!this.awaitingDelivery.delete(held)) return;
          clearTimeout(held.timer);
          const isLatest = this.latest.get(request.key) === leaseId;
          forget();
          if (ok && isLatest) this.park(request.key, held);
          else this.discard(held);
        };
        held.timer = setTimeout(() => finish(false), 30_000);
        held.timer.unref?.();
        void deliveryOutcome.then(finish, () => finish(false));
      },
    };
  }

  close(): void {
    this.closed = true;
    for (const entry of [...this.idle.values(), ...this.awaitingDelivery]) this.discard(entry);
    this.idle.clear();
    this.awaitingDelivery.clear();
    this.latest.clear();
  }
}

export const openCodeWarmChats = new OpenCodeWarmChatPool();
