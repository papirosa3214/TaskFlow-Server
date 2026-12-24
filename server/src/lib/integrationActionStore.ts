import type { Database } from "better-sqlite3";

export type ActionBinding = {
  id: string; kind: string; ownerId: string; chatId: string; accountId: string; resourceId: string;
};
export type ActionState = "ready" | "running" | "unknown" | "succeeded";
export type ActionFields = Record<string, unknown>;
export type ActionResult = {
  state?: ActionState; revision?: number; fields?: ActionFields; receipt?: unknown; error?: string;
};
export type IntegrationAction = ActionBinding & {
  revision: number; fields: ActionFields; fingerprint: string; state: ActionState; receipt?: unknown;
};
type ActionReservation = { acquired: true; action: IntegrationAction; result: ActionResult } | { acquired: false; result: ActionResult };
type ActionRow = { binding: string; revision: number; fields: string; fingerprint: string; state: ActionState; instance: string | null; receipt: string | null };
type RequestRow = { hash: string; instance: string; result: string | null };

// Installed by a future migration when owner API/adapter are connected. No live DB import.
export const INTEGRATION_ACTION_SCHEMA = `
CREATE TABLE IF NOT EXISTS integration_actions (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, owner_id TEXT NOT NULL, account_id TEXT NOT NULL,
 resource_id TEXT NOT NULL, binding TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK(revision > 0), fields TEXT NOT NULL, fingerprint TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('ready','running','unknown','succeeded')),
 instance TEXT, active_request TEXT, receipt TEXT,
 UNIQUE(kind, owner_id, account_id, resource_id)
);
CREATE TABLE IF NOT EXISTS integration_action_requests (
 action_id TEXT NOT NULL REFERENCES integration_actions(id), request_id TEXT NOT NULL,
 hash TEXT NOT NULL, instance TEXT NOT NULL, result TEXT,
 PRIMARY KEY(action_id, request_id)
);`;

export function createIntegrationActionStore(db: Database, instance: string) {
  const get = (id: string): IntegrationAction | undefined => {
    const row = db.prepare("SELECT * FROM integration_actions WHERE id=?").get(id) as ActionRow | undefined;
    if (!row) return;
    return { ...JSON.parse(row.binding), revision: row.revision, fields: JSON.parse(row.fields), fingerprint: row.fingerprint,
      state: row.state === "running" && row.instance !== instance ? "unknown" : row.state,
      ...(row.receipt ? { receipt: JSON.parse(row.receipt) } : {}) };
  };
  return {
    get,
    create(binding: ActionBinding, fields: ActionFields, fingerprint: string) {
      db.prepare(`INSERT INTO integration_actions(id,kind,owner_id,account_id,resource_id,binding,revision,fields,fingerprint,state)
        VALUES(?,?,?,?,?,?,1,?,?,'ready')`).run(binding.id, binding.kind, binding.ownerId, binding.accountId,
          binding.resourceId, JSON.stringify(binding), JSON.stringify(fields), fingerprint);
    },
    refresh(id: string, expectedFingerprint: string, snapshot: { fields: ActionFields; fingerprint: string }): boolean {
      return db.prepare("UPDATE integration_actions SET revision=revision+1,fields=?,fingerprint=? WHERE id=? AND state='ready' AND fingerprint=?")
        .run(JSON.stringify(snapshot.fields), snapshot.fingerprint, id, expectedFingerprint).changes === 1;
    },
    begin(id: string, requestId: string, hash: string, revision: number): ActionReservation {
      return db.transaction((): ActionReservation => {
        const previous = db.prepare("SELECT * FROM integration_action_requests WHERE action_id=? AND request_id=?").get(id, requestId) as RequestRow | undefined;
        if (previous) return { acquired: false, result: previous.hash !== hash ? { error: "request_conflict" }
          : previous.result ? JSON.parse(previous.result)
          : previous.instance !== instance ? { state: "unknown", error: "unknown_outcome" } : { state: "running" } };
        const action = get(id);
        if (!action) return { acquired: false, result: { error: "not_found" } };
        if (action.state !== "ready") return { acquired: false, result: { state: action.state,
          error: action.state === "unknown" ? "unknown_outcome" : action.state === "running" ? "action_busy" : "action_closed" } };
        if (action.revision !== revision) return { acquired: false, result: { error: "revision_conflict" } };
        db.prepare("INSERT INTO integration_action_requests(action_id,request_id,hash,instance) VALUES(?,?,?,?)").run(id, requestId, hash, instance);
        db.prepare("UPDATE integration_actions SET state='running',instance=?,active_request=? WHERE id=?").run(instance, requestId, id);
        return { acquired: true, action, result: { state: "running" } };
      })();
    },
    finish(id: string, requestId: string, result: ActionResult, snapshot?: { fields: ActionFields; fingerprint: string }) {
      db.transaction(() => {
        const changed = db.prepare(`UPDATE integration_actions SET state=?,revision=COALESCE(?,revision),
          fields=COALESCE(?,fields),fingerprint=COALESCE(?,fingerprint),receipt=COALESCE(?,receipt),active_request=NULL
          WHERE id=? AND state='running' AND active_request=? AND instance=?`).run(result.state,
            result.revision ?? null, snapshot ? JSON.stringify(snapshot.fields) : null, snapshot?.fingerprint ?? null,
            result.receipt === undefined ? null : JSON.stringify(result.receipt), id, requestId, instance).changes;
        if (changed !== 1) throw new Error("action_completion_conflict");
        const recorded = db.prepare("UPDATE integration_action_requests SET result=? WHERE action_id=? AND request_id=? AND instance=? AND result IS NULL")
          .run(JSON.stringify(result), id, requestId, instance).changes;
        if (recorded !== 1) throw new Error("request_completion_conflict");
      })();
      return result;
    },
  };
}
export type IntegrationActionStore = ReturnType<typeof createIntegrationActionStore>;
