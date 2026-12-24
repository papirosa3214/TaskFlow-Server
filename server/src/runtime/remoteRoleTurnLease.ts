import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

export type RemoteRoleTurn = Readonly<{
  deliveryId: string;
  chatId: string;
  roleId: string;
  machineId: string;
  generation: number;
}>;
export type RemoteRoleTurnTicket = RemoteRoleTurn & Readonly<{attemptId: string}>;
type Phase = "claimed" | "running" | "completed" | "stop" | "uncertain";

// The migration should install this table when wiring the pilot. Do not boot
// the production path just by importing the helper. No prompt or reply bodies.
export const REMOTE_ROLE_TURN_SCHEMA = `
  CREATE TABLE IF NOT EXISTS remote_role_turn_leases (
    delivery_id TEXT PRIMARY KEY NOT NULL,
    chat_id TEXT NOT NULL, role_id TEXT NOT NULL, machine_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK(generation >= 0),
    attempt_id TEXT NOT NULL UNIQUE,
    phase TEXT NOT NULL CHECK(phase IN ('claimed', 'running', 'completed', 'stop', 'uncertain'))
  ) STRICT;
`;

function bound(turn: RemoteRoleTurn): boolean {
  return [turn.deliveryId,turn.chatId,turn.roleId,turn.machineId].every(v => typeof v === "string" && v.length > 0) &&
    Number.isSafeInteger(turn.generation) && turn.generation >= 0;
}

/**
 * Internal VM boundary. The owner-side dispatcher supplies the selected
 * machine; the transport needs to authenticate the source of every worker
 * frame before forming a ticket from it. Neither this table nor an attempt id
 * authenticates a socket. Only the caller who newly claims a delivery may
 * transmit it, once. A crash or uncertain receipt does NOT free that claim.
 */
export function createRemoteRoleTurnLeases(
  db: Database.Database,
  currentGeneration: (chatId: string, roleId: string) => number,
) {
  const match = "delivery_id=@deliveryId AND chat_id=@chatId AND role_id=@roleId AND machine_id=@machineId AND generation=@generation AND attempt_id=@attemptId";
  const get = db.prepare(`SELECT phase FROM remote_role_turn_leases WHERE ${match}`);
  const update = db.prepare(`UPDATE remote_role_turn_leases SET phase=@phase WHERE ${match} AND phase=@previous`);
  const insert = db.prepare(`
    INSERT INTO remote_role_turn_leases VALUES (@deliveryId,@chatId,@roleId,@machineId,@generation,@attemptId,'claimed')
      ON CONFLICT(delivery_id) DO NOTHING
  `);
  const isCurrent = (turn: RemoteRoleTurn) => currentGeneration(turn.chatId,turn.roleId) === turn.generation;
  const phaseOf = (ticket: RemoteRoleTurnTicket) => (get.get(ticket) as {phase: Phase} | undefined)?.phase;
  const set = (ticket: RemoteRoleTurnTicket, previous: Phase, phase: Phase) =>
    update.run({...ticket,previous,phase}).changes === 1;

  const claim = db.transaction((turn: RemoteRoleTurn): RemoteRoleTurnTicket | null => {
    if (!bound(turn) || !isCurrent(turn)) return null;
    const ticket = {...turn,attemptId:randomUUID()};
    return insert.run(ticket).changes === 1 ? ticket : null;
  });
  const ack = db.transaction((ticket: RemoteRoleTurnTicket): boolean =>
    phaseOf(ticket) === "claimed" && isCurrent(ticket) && set(ticket,"claimed","running"));
  const terminate = db.transaction((ticket: RemoteRoleTurnTicket, phase:"stop"|"uncertain"): boolean => {
    const current = phaseOf(ticket);
    return (current === "claimed" || current === "running") && set(ticket,current,phase);
  });
  const finish = db.transaction((ticket: RemoteRoleTurnTicket, persist: () => unknown): boolean => {
    if (phaseOf(ticket) !== "running" || !isCurrent(ticket) || !set(ticket,"running","completed")) return false;
    // persist must do synchronous writes only, on this same connection. Never
    // broadcast or start work here. Both writes roll back if persisting fails.
    const result = persist() as {then?:unknown} | null | undefined;
    if (typeof result?.then === "function") throw new Error("Remote role completion must use a synchronous transaction");
    return true;
  });
  return {claim:claim.immediate, ack:ack.immediate, terminate:terminate.immediate, finish:finish.immediate};
}
