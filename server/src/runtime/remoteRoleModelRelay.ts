import { bindChatModelRequestBudget, ChatModelRequestBudgetError } from "./chatModelRequests.js";

type RelayState = "complete" | "invalid" | "stopped" | "budget" | "provider_failed";
type RelayOutcome = {state: RelayState};
const maxBodyBytes = 768 * 1024;
const messageKinds = new Set(["user","assistant","toolResult"]);

interface RelayFrame {
  attemptId: string;
  sequence: number;
  messages: unknown[];
}
function readFrame(raw:unknown): RelayFrame | null {
  if (!raw || typeof raw!=="object" || Array.isArray(raw)) return null;
  const frame=raw as Record<string,unknown>;
  if (Object.keys(frame).sort().join(",")!=="attemptId,messages,sequence" ||
      typeof frame.attemptId!=="string" || !Number.isSafeInteger(frame.sequence) ||
      !Array.isArray(frame.messages) || !frame.messages.length || frame.messages.length>512 ||
      !frame.messages.every(m=>m && typeof m==="object" && messageKinds.has(m.role))) return null;
  try {
    if (Buffer.byteLength(JSON.stringify(frame),"utf8")>maxBodyBytes) return null;
  } catch { return null; }
  return frame as unknown as RelayFrame;
}

interface RemoteRoleModelRelayOptions<Context,Event> {
  chatId: string; messageId: string; role: string;
  attemptId: string;
  /** The authenticated socket object selected on the VM. Never from JSON. */
  socket: object;
  signal?: AbortSignal;
  isActive(): boolean;
  /** The VM validates message shape/tool references and adds canonical
   * instructions and tool schemas. No model, endpoint, or options from host. */
  transform(messages: unknown[]): Context;
  /** Bound to the VM's already instrumented, approved provider transport. */
  run(input:{context:Context;signal:AbortSignal}, emit:(event:Event)=>void):Promise<void>;
}

export function createRemoteRoleModelRelay<Context,Event>(options:RemoteRoleModelRelayOptions<Context,Event>) {
  const scoped=bindChatModelRequestBudget(options);
  const local=new AbortController();
  const signal=options.signal ? AbortSignal.any([options.signal,local.signal]) : local.signal;
  let next=1;
  let inFlight=false;
  const isLive=()=>!signal.aborted && options.isActive();
  function close(){local.abort();}
  async function request(source:object, raw:unknown, send:(event:Event)=>void):Promise<RelayOutcome> {
    if (source!==options.socket) return {state:"invalid"};
    if (!isLive()) return {state:"stopped"};
    if (inFlight) return {state:"invalid"};
    const frame=readFrame(raw);
    if (!frame || frame.attemptId!==options.attemptId || frame.sequence!==next) return {state:"invalid"};
    let context:Context;
    try {context=options.transform(frame.messages);} catch {return {state:"invalid"};}
    // Consume this sequence before the upstream call. Even after an uncertain
    // provider failure it may not be replayed as a new physical inference.
    next++;
    inFlight=true;
    try {
      await scoped(()=>options.run({context,signal},event=>{if(isLive())send(event);}));
      return {state:isLive()?"complete":"stopped"};
    } catch (error) {
      if (!isLive()) return {state:"stopped"};
      if (error instanceof ChatModelRequestBudgetError) return {state:"budget"};
      return {state:"provider_failed"};
    } finally {inFlight=false;}
  }
  return {request,close};
}
