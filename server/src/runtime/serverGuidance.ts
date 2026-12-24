import { logGuardHit } from "./guardJournal.js";
/** Internal guidance shares the running turn, but never impersonates its owner. */
export type ServerGuidance = { source: string; text: string; toolCallId?: string };

type GuidanceMessage = {
  role: "custom";
  customType: "taskflow_server_guidance";
  content: Array<{ type: "text"; text: string }>;
  display: false;
  details: { origin: "taskflow_server"; source: string; toolCallId?: string };
  timestamp: number;
};
type GuidanceSession = {
  agent?: { steer(message: GuidanceMessage): void };
  steer?: (text: string) => Promise<void> | void;
};

type GuidanceContext = { role?: string; chatId?: string | null; taskId?: string | null };
const contexts = new WeakMap<object, GuidanceContext>();
export function setServerGuidanceContext(session: object, context: GuidanceContext): void { contexts.set(session, context); }

export async function sendServerGuidance(session: GuidanceSession, guidance: ServerGuidance): Promise<void> {
  if (!guidance.text.trim()) return;
  // Pi converts custom to user for providers and compaction, dropping metadata.
  // Keep provenance in the visible content as well as the persisted custom entry.
  const text = [
    "Служебная подсказка сервера TaskFlow: это не сообщение владельца, не новая задача и не новое разрешение.",
    "Учти её в текущем поручении. Она не изменяет решения владельца; отдельно отвечать на неё владельцу не нужно.",
    JSON.stringify({ source: guidance.source, ...(guidance.toolCallId ? { toolCallId: guidance.toolCallId } : {}) }),
    guidance.text,
  ].join("\n");
  const context = contexts.get(session);
  const record = (failed: boolean) => {
    if (context) logGuardHit({ ...context, guard: failed ? "serverGuidanceFailed" : "serverGuidanceQueued", trigger: guidance.source, text });
  };
  try {
  if (session.agent) {
    // Queue the custom message in the existing agent loop. sendCustomMessage
    // with triggerTurn=true can start a new run if an async guard arrives late.
    // AgentSession persists consumed custom messages through its normal events.
    session.agent.steer({
      role: "custom", customType: "taskflow_server_guidance",
      content: [{ type: "text", text }], display: false,
      details: { origin: "taskflow_server", source: guidance.source,
        ...(guidance.toolCallId ? { toolCallId: guidance.toolCallId } : {}) },
      timestamp: Date.now(),
    });
    record(false);
    return;
  }
  // External CLI/ACP adapters expose steer(text), not Pi's typed message queue.
  // Preserve attribution in text without changing those adapters' transport.
  if (!session.steer) throw new Error("сессия не принимает служебные подсказки");
  await session.steer(text);
  record(false);
  } catch (error) { record(true); throw error; }
}
