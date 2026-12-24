import type {
  RemoteRoleTurn, RemoteRoleTurnTicket, createRemoteRoleTurnLeases,
} from "./remoteRoleTurnLease.js";

export const ROLE_TURN_CAPABILITY = "taskflow.role-turn.v1" as const;
type RemoteRoleTurnFinal = {text: string; sessionId: string | null};
type RemoteTurnPhase = "offline" | "unsupported" | "already_claimed" | "stopped" | "uncertain";
export type RemoteTurnOutcome =
  | {state:"completed";final:RemoteRoleTurnFinal}
  | {state:RemoteTurnPhase};

export interface RemoteRoleTurnTarget<Payload = unknown> {
  /** Identity and capability taken from the authenticated connection, not a result frame. */
  machineId: string;
  hasCapability(capability: typeof ROLE_TURN_CAPABILITY): boolean;
  start(input: {
    ticket: RemoteRoleTurnTicket; payload: Payload; signal?: AbortSignal;
    /** Call on the first authenticated acceptance, before executing the turn. */
    accept(): boolean;
  }): Promise<RemoteRoleTurnFinal>;
}

/** Internal only: remote delivery must never fall back to local execution. */
export async function dispatchRemoteRoleTurn<Payload>(
  input: {turn: RemoteRoleTurn; payload: Payload; signal?: AbortSignal},
  deps: {
    leases: ReturnType<typeof createRemoteRoleTurnLeases>;
    resolveTarget(machineId: string): RemoteRoleTurnTarget<Payload> | null;
    persistFinal(ticket: RemoteRoleTurnTicket, final: RemoteRoleTurnFinal): void;
    onFailure?(error:unknown):void;
  },
): Promise<RemoteTurnOutcome> {
  const {turn,signal} = input;
  if (signal?.aborted) return {state:"stopped"};
  const target = deps.resolveTarget(turn.machineId);
  if (!target || target.machineId !== turn.machineId) return {state:"offline"};
  if (!target.hasCapability(ROLE_TURN_CAPABILITY)) return {state:"unsupported"};
  const ticket = deps.leases.claim(turn);
  if (!ticket) return {state:"already_claimed"};

  let stopped!: (outcome: RemoteTurnOutcome) => void;
  const stop = new Promise<RemoteTurnOutcome>(resolve => {stopped = resolve;});
  let cancellationFailed = false;
  const onAbort = () => {
    try { deps.leases.terminate(ticket,"stop"); } catch { cancellationFailed = true; }
    stopped({state:cancellationFailed ? "uncertain" : "stopped"});
  };
  signal?.addEventListener("abort",onAbort,{once:true});
  if (signal?.aborted) {
    onAbort();
    signal.removeEventListener("abort",onAbort);
    return stop;
  }
  try {
    let accepted = false;
    const run = async (): Promise<RemoteTurnOutcome> => {
      try {
        const final = await target.start({
          ticket,payload:input.payload,signal,
          accept:() => !accepted && !signal?.aborted && (accepted = deps.leases.ack(ticket)),
        });
        if (signal?.aborted) return {state:cancellationFailed ? "uncertain" : "stopped"};
        if (accepted && typeof final?.text === "string" &&
            (final.sessionId === null || typeof final.sessionId === "string") &&
            deps.leases.finish(ticket,() => deps.persistFinal(ticket,final))) return {state:"completed",final};
      } catch (error) {
        try{deps.onFailure?.(error);}catch{/* diagnostic only */}
        if (signal?.aborted) return {state:cancellationFailed ? "uncertain" : "stopped"};
      }
      deps.leases.terminate(ticket,"uncertain");
      return {state:"uncertain"};
    };
    return await Promise.race([run(),stop]);
  } finally {
    signal?.removeEventListener("abort",onAbort);
  }
}
