import { createHash } from "node:crypto";
import type { ActionBinding, ActionFields, ActionResult, IntegrationActionStore } from "./integrationActionStore.js";

// Supplied only by server auth/DB, never by model arguments or form fields.
export type ActionPrincipal = { userId: string; kind: "owner" | "role"; chatId: string };
export type ActionCommand = { requestId: string; operation: "save" | "send"; revision: number; fields?: ActionFields };
export type ActionSnapshot = { fields: ActionFields; fingerprint: string };
export interface IntegrationActionAdapter {
  validate(fields: ActionFields): ActionFields;
  read(binding: ActionBinding, signal: AbortSignal): Promise<ActionSnapshot>;
  save(binding: ActionBinding, fields: ActionFields, signal: AbortSignal): Promise<ActionSnapshot>;
  send(binding: ActionBinding, signal: AbortSignal): Promise<unknown>;
}
export interface IntegrationActionDependencies {
  authorize(actor: ActionPrincipal, binding: ActionBinding, signal: AbortSignal): Promise<boolean>;
  accountActive(binding: ActionBinding, signal: AbortSignal): Promise<boolean>;
  adapter(kind: string): IntegrationActionAdapter | undefined;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error("invalid_json");
    return encoded;
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical((value as ActionFields)[key])).join(",") + "}";
}
function snapshotValid(value: ActionSnapshot): boolean {
  return !!value && typeof value.fingerprint === "string" && value.fingerprint.length > 0 &&
    !!value.fields && typeof value.fields === "object" && !Array.isArray(value.fields);
}

async function executeWithSignal(store: IntegrationActionStore, deps: IntegrationActionDependencies,
  actionId: string, actor: ActionPrincipal, command: ActionCommand, signal: AbortSignal): Promise<ActionResult> {
  let action = store.get(actionId);
  if (!action || actor.kind !== "owner" || actor.userId !== action.ownerId || actor.chatId !== action.chatId) return { error: "forbidden" };
  const binding: ActionBinding = { id: action.id, kind: action.kind, ownerId: action.ownerId, chatId: action.chatId,
    accountId: action.accountId, resourceId: action.resourceId };
  try {
    if (!await bounded(() => deps.authorize(actor, binding, signal), signal)) return { error: "forbidden" };
  } catch { return { error: "authorization_unavailable" }; }
  if (!command || typeof command.requestId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(command.requestId) ||
    !Number.isSafeInteger(command.revision) || command.revision < 0 || !["save", "send"].includes(command.operation) ||
    (command.operation === "send" && command.fields !== undefined)) return { error: "invalid_command" };
  const adapter = deps.adapter(binding.kind);
  if (!adapter) return { error: "unsupported_action" };
  let fields: ActionFields | undefined, hash: string;
  try {
    fields = command.operation === "save" ? adapter.validate(command.fields!) : undefined;
    hash = createHash("sha256").update(canonical({ operation: command.operation, revision: command.revision,
      fields: fields ?? null })).digest("hex");
  } catch { return { error: "invalid_fields" }; }
  const reservation = store.begin(actionId, command.requestId, hash, command.revision);
  if (!reservation.acquired) return reservation.result;
  action = reservation.action;
  const finish = (result: ActionResult, snapshot?: ActionSnapshot) => store.finish(actionId, command.requestId, result, snapshot);
  try {
    if (!await bounded(() => deps.accountActive(binding, signal), signal)) return finish({ state: "ready", revision: action.revision, error: "account_unavailable" });
    const current = await bounded(() => adapter.read(binding, signal), signal);
    if (!snapshotValid(current)) throw new Error("invalid_provider_snapshot");
    if (current.fingerprint !== action.fingerprint) return finish({ state: "ready", revision: action.revision, error: "external_conflict" });
  } catch { return finish({ state: "ready", revision: action.revision, error: "preflight_failed" }); }
  // Everything after crossing this boundary may already have changed the provider.
  // Even an invalid receipt or a failed local commit must not permit blind retry.
  try {
    if (command.operation === "save") {
      const saved = await bounded(() => adapter.save(binding, fields!, signal), signal);
      if (!snapshotValid(saved)) throw new Error("invalid_provider_snapshot");
      return finish({ state: "ready", revision: action.revision + 1, fields: saved.fields }, saved);
    }
    const receipt = await bounded(() => adapter.send(binding, signal), signal);
    if (receipt === undefined || receipt === null) throw new Error("missing_provider_receipt");
    return finish({ state: "succeeded", revision: action.revision, receipt });
  } catch {
    return finish({ state: "unknown", revision: action.revision, error: "unknown_outcome" });
  }
}


// One budget includes auth, account lookup, preflight and mutation. Adapters must
// also pass the signal into their transport; late resolution never commits state.
function bounded<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("action_deadline"));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => {
      if (signal.aborted) throw new Error("action_deadline");
      return run();
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
export async function executeIntegrationAction(store: IntegrationActionStore, deps: IntegrationActionDependencies,
  actionId: string, actor: ActionPrincipal, command: ActionCommand): Promise<ActionResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try { return await executeWithSignal(store, deps, actionId, actor, command, controller.signal); }
  finally { clearTimeout(timer); }
}
