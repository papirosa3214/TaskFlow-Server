import type { SessionManager } from "@earendil-works/pi-coding-agent";

export type ActiveFormatRetry = {text: string; startedAt: number; afterAssistant?: number};

const formatRetryType = "taskflow_role_format_retry";

export function isRoleFormatRetry(message: {role?: string; customType?: string} | null | undefined): boolean {
  return message?.role === "custom" && message.customType === formatRetryType;
}

/** Start the normal Pi run with a typed custom message. This one entry is
 * transient: neither SDK compaction nor a resumed session may see its text. */
export function transientRoleFormatRetry(manager: SessionManager) {
  const append = manager.appendCustomMessageEntry.bind(manager);
  manager.appendCustomMessageEntry = (type, content, display, details) => {
    // Pi 1.6 doesn't map an entry ID when append returns an empty value.
    if (type === formatRetryType) return "";
    return append(type, content, display, details);
  };
  return (text: string) => ({
    customType: formatRetryType,
    content: [{type: "text" as const, text}],
    display: false,
    details: {origin: "taskflow_server"},
  });
}

/** AgentSession rebuilds the request from persisted entries, so the transient
 * SDK trigger may be absent here. Project the text in the retry request only. */
export function projectFormatRetry(messages: any[], retry?: ActiveFormatRetry): any[] {
  const clean = messages.filter(message => !isRoleFormatRetry(message));
  if (!retry) return clean;
  let previous = -1;
  if (retry.afterAssistant !== undefined) {
    for (let at = clean.length - 1; at >= 0; at -= 1) {
      if (clean[at]?.role === "assistant" && clean[at].timestamp === retry.afterAssistant) {
        previous = at;
        break;
      }
    }
  }
  const firstNew = clean.findIndex(message => message?.role !== "system" && message?.timestamp >= retry.startedAt);
  const at = previous >= 0 ? previous + 1 : firstNew >= 0 ? firstNew : clean.length;
  return [...clean.slice(0, at), {
    role: "user", content: [{type: "text", text: retry.text}], timestamp: retry.startedAt,
  }, ...clean.slice(at)];
}
