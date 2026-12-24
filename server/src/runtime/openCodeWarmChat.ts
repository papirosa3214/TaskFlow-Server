import { randomUUID } from "node:crypto";
import type { CliAgentSession } from "./cliAgentSession.js";
import { registerRunTools, runToolsInFlight, type RunTool } from "./runToolRegistry.js";

type Idle = {
  session: CliAgentSession;
  bridgeId: string;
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
  create: (bridgeId: string) => Promise<CliAgentSession>;
};

/** Keep only a few recently used sessions alive. A random bridge address is
 * stable for a single ACP process, but the live registry entry is scoped to
 * the actual turn, removed immediately at settlement and unavailable when idle.
 * Reuse is never shared across chats, generations, models or tool catalogs. */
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
    const reused = Boolean(entry);
    const bridgeId = entry?.bridgeId ?? "chat-bridge-" + randomUUID();
    // Always install this turn's closures and actual run ID, never the tools of
    // the previous turn. No MCP access while idle or waiting for delivery.
    const unregister = registerRunTools(bridgeId, request.userId, request.tools, request.runId);
    try {
      if (!entry) {
        const session = await request.create(bridgeId);
        if (this.closed) { session.dispose(); throw new Error("OpenCode chat pool is closed"); }
        entry = { session, bridgeId, userId: request.userId, signature: request.signature, bornAt: Date.now() };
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
        const hasInFlight = runToolsInFlight(bridgeId) !== 0;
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
