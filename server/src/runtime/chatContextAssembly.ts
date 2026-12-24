import { currentWindowContext } from "./contextHygiene.js";
import { estimateTokens } from "./tokenEstimate.js";
import { hermesPilotEnabled } from "./hermesNativeChat.js";
import { hermesContextDocuments } from "./hermesTeamProfile.js";
import { liveChatSession } from "./chatContextUsage.js";

const MAX_PART_CHARS = 200_000;

export type ChatContextAssemblyPart = {
  id: string;
  title: string;
  tokens: number;
  text: string;
};

export type ChatContextAssembly = {
  roleID: string;
  source: "pi_live" | "hermes_profile" | "unavailable";
  reason: string | null;
  parts: ChatContextAssemblyPart[];
};

function clip(text: string): string {
  return text.length > MAX_PART_CHARS ? text.slice(0, MAX_PART_CHARS) + "\n…" : text;
}

function flattenContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (typeof part === "string") return part;
    if (!part || typeof part !== "object") return "";
    const row = part as Record<string, unknown>;
    if (typeof row.text === "string") return row.text;
    if (row.type === "toolCall" || row.type === "toolUse") return JSON.stringify(row);
    return "";
  }).filter(Boolean).join("\n");
}

function flattenMessage(message: any): string {
  if (typeof message?.summary === "string" && message.summary.trim()) return message.summary;
  const text = flattenContent(message?.content);
  if (text) return text;
  try { return JSON.stringify(message, null, 2); } catch { return ""; }
}

function roleTitle(role: string | undefined): string {
  switch (role) {
    case "user": return "Вы";
    case "assistant": return "Модель";
    case "toolResult":
    case "tool": return "Инструмент";
    case "compactionSummary": return "Выжимка";
    default: return role || "сообщение";
  }
}

function part(id: string, title: string, text: string): ChatContextAssemblyPart | null {
  const clipped = clip(text.trimEnd());
  if (!clipped.trim()) return null;
  return { id, title, tokens: estimateTokens(clipped), text: clipped };
}

function sessionMessages(session: any): any[] {
  const window = currentWindowContext(session);
  if (Array.isArray(window)) return window;
  const live = session?.isStreaming === true;
  const state = session?.state?.messages ?? session?.agent?.state?.messages;
  const list = (live ? state : undefined)
    ?? session?.sessionManager?.buildSessionContext?.()?.messages
    ?? state;
  return Array.isArray(list) ? list : [];
}

export function assemblePiSession(session: any): ChatContextAssemblyPart[] {
  const messages = sessionMessages(session);
  const systemPrompt = String(session?.systemPrompt ?? "");
  const systemExtra = messages
    .filter((m: any) => m?.role === "system" || m?.role === "developer")
    .map(flattenMessage)
    .filter(Boolean)
    .join("\n\n---\n\n");
  const instruction = [systemPrompt, systemExtra].filter((s) => s.trim()).join("\n\n---\n\n");
  const active = new Set<string>(session?.getActiveToolNames?.() ?? []);
  const tools = (session?.getAllTools?.() ?? [])
    .filter((t: any) => active.has(t.name))
    .map((t: any) => JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }, null, 2))
    .join("\n\n");
  const history = messages
    .filter((m: any) => m?.role !== "system" && m?.role !== "developer")
    .map((m: any, index: number) => `## ${index + 1}. ${roleTitle(m?.role)}\n\n${flattenMessage(m)}`)
    .join("\n\n");
  return [
    part("system", "Инструкция", instruction),
    part("tools", "Инструменты", tools),
    part("history", "История в окне", history),
  ].filter((row): row is ChatContextAssemblyPart => row !== null);
}

function unavailable(roleID: string, reason: string): ChatContextAssembly {
  return { roleID, source: "unavailable", reason, parts: [] };
}

export async function loadChatContextAssembly(chatId: string, roleId: string): Promise<ChatContextAssembly> {
  if (roleId === "role_hermes" && hermesPilotEnabled(chatId, "hermes")) {
    const docs = await hermesContextDocuments();
    const parts = docs
      .map((doc) => part(doc.name, doc.name, doc.text))
      .filter((row): row is ChatContextAssemblyPart => row !== null);
    return {
      roleID: roleId,
      source: "hermes_profile",
      reason: "Постоянные файлы Гермеса, которые он читает. История текущего хода собирается самим Гермесом и здесь не дублируется.",
      parts,
    };
  }
  const session = liveChatSession(chatId, roleId);
  if (!session) {
    return unavailable(roleId, "Живой сессии нет — собирать нечего. После первого ответа роли здесь появится окно.");
  }
  try {
    const parts = assemblePiSession(session);
    return {
      roleID: roleId,
      source: "pi_live",
      reason: parts.length ? null : "Окно сессии сейчас пустое.",
      parts,
    };
  } catch {
    return unavailable(roleId, "Не удалось прочитать живое окно сессии.");
  }
}

