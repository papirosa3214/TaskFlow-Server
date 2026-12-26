import { AsyncLocalStorage } from "node:async_hooks";

type ToolKey = string | symbol;
type ToolState = { waits: Set<symbol> };
const currentTool = new AsyncLocalStorage<{
  clock: ActiveTurnCeiling;
  id: ToolKey;
  state: ToolState;
} | undefined>();
const noop = () => {};

/** A monotonic, cumulative work budget for a single model turn. Only a genuine
 * server-side owner wait may pause it, and only while every running SDK tool
 * is waiting. Tool text, UI events and arbitrary model signals cannot pause it. */
export class ActiveTurnCeiling {
  private timer?: ReturnType<typeof setTimeout>;
  private startedAt: number | null = null;
  private remaining: number;
  private closed = false;
  private readonly tools = new Map<ToolKey, ToolState>();

  constructor(limitMs: number, private readonly onExpired: () => void) {
    this.remaining = Number.isFinite(limitMs) ? Math.max(0,limitMs) : 0;
    if (this.remaining > 0) this.reconcile();
  }

  toolStarted(id: ToolKey) {
    if (this.closed || this.tools.has(id)) return;
    this.tools.set(id, { waits: new Set() });
    this.reconcile();
  }

  toolFinished(id: ToolKey) {
    if (this.tools.delete(id)) this.reconcile();
  }

  /** Called by server-owned tool dispatch with the exact SDK call ID. */
  withTool<T>(id: ToolKey, work: () => T): T {
    const state = this.tools.get(id);
    // Missing lifecycle evidence is deliberately fail-closed: time is counted.
    return state && !this.closed ? currentTool.run({ clock: this, id, state }, work) : withoutOwnerWaitClock(work);
  }

  /** The remote host uses sequential tools and serializes authenticated server
   * tool requests. There is no concurrent host model/tool execution here. */
  async runRemoteTool<T>(work: () => Promise<T>): Promise<T> {
    const id = Symbol();
    this.toolStarted(id);
    try { return await this.withTool(id, work); }
    finally { this.toolFinished(id); }
  }

  wait(id: ToolKey, state: ToolState): () => void {
    // A detached callback from a completed tool or turn must not pause a new
    // call which happens to reuse the same SDK ID.
    if (this.closed || this.tools.get(id) !== state) return noop;
    const token = Symbol();
    state.waits.add(token);
    this.reconcile();
    return () => {
      if (state.waits.delete(token) && this.tools.get(id) === state) this.reconcile();
    };
  }

  dispose() {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.startedAt = null;
    this.tools.clear();
  }

  private reconcile() {
    if (this.closed || (this.remaining === 0 && this.startedAt === null)) return;
    const now = performance.now();
    if (this.startedAt !== null) {
      this.remaining = Math.max(0, this.remaining - (now - this.startedAt));
      if (this.remaining === 0) {
        this.dispose();
        this.onExpired();
        return;
      }
    }
    // SDK parallel batches announce every call before invoking them. A real
    // command/model operation next to a question still consumes the budget.
    const paused = this.tools.size > 0 && [...this.tools.values()].every(s => s.waits.size > 0);
    clearTimeout(this.timer);
    this.timer = undefined;
    this.startedAt = paused ? null : now;
    if (!paused) {
      this.timer = setTimeout(() => this.reconcile(), Math.max(1, Math.ceil(this.remaining)));
      this.timer.unref?.();
    }
  }
}

/** A nested role/chat run must not inherit its caller's pause authority. */
export function withoutOwnerWaitClock<T>(work:()=>T):T {
  return currentTool.run(undefined,work);
}

/** Internal hook: only the existing, registered question waiter calls this.
 * Return an idempotent release for answer, deadline, cancellation and abort. */
export function pauseForOwnerAnswer(): () => void {
  const scope = currentTool.getStore();
  return scope ? scope.clock.wait(scope.id, scope.state) : noop;
}
