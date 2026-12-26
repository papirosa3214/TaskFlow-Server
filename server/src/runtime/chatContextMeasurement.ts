import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import {
  getSystemMessageText, normalizeContext, renderSystemMessageUpdate, resolveTranscript,
} from "@earendil-works/pi-ai";
import { estimateTokens } from "./tokenEstimate.js";

/**
 * Окно контекста сессии: сначала каталог той модели, что реально
 * маршрутизирована (Pi знает окно по паре провайдер/модель), затем замер SDK.
 * Один знаменатель для шкалы чата и для порогов сжатия: пока их было два,
 * проценты в чате и момент сжатия могли разойтись.
 */
export function contextWindowOf(session: any, usage?: any): number | null {
  try {
    const limit = (session?.routedModel?.model ?? session?.model)?.contextWindow;
    if (Number.isSafeInteger(limit) && limit > 0) return limit;
  } catch {
    // Нет маршрутизированной модели — решает SDK.
  }
  try {
    const limit = (usage ?? session?.getContextUsage?.())?.contextWindow;
    return Number.isSafeInteger(limit) && limit > 0 ? limit : null;
  } catch {
    return null;
  }
}

/** Pi normalizes provider usage to disjoint buckets. Output is not model input. */
export function providerContextInput(message: any, provider: string|null, model: string|null) {
  if (message?.role !== "assistant" || !provider || !model ||
      message.provider !== provider || message.model !== model ||
      !["stop","toolUse","length","refusal","content_filter"].includes(message.stopReason)) return null;
  const u = message.usage;
  const counts = [u?.input, u?.cacheRead, u?.cacheWrite];
  if (!counts.every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  const tokens = counts.reduce((a,b) => a+b,0);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
}

/** Compaction can place a newer summary before an older retained response. */
export function lastProviderContext(messages: any[], provider: string|null, model: string|null) {
  const last = messages.at(-1);
  // A tool-call response is not a completed turn; its results are still owed.
  if (last?.stopReason==="toolUse") return null;
  if (!Number.isSafeInteger(last?.timestamp) || last.timestamp <= 0 || last.timestamp > 8.64e15 ||
      messages.some(m => m?.timestamp > last.timestamp)) return null;
  const tokens = providerContextInput(last,provider,model);
  return tokens === null ? null : {tokens, measuredAt:new Date(last.timestamp).toISOString()};
}

/** Verify the real branch still contains this usage after its latest edit,
 * compaction or model switch. Metadata-only entries do not consume context. */
export function providerContextOnCurrentBranch(branch:any[], message:any): boolean {
  for (let i=branch.length-1;i>=0;i--) {
    const entry=branch[i];
    if (["context_edit","compaction","branch_summary","model_change","custom_message"].includes(entry?.type)) return false;
    if (entry?.type==="message") {
      const m=entry.message;
      return m?.role==="assistant" && m.timestamp===message.timestamp &&
        m.provider===message.provider && m.model===message.model &&
        providerContextInput(m,message.provider,message.model)===providerContextInput(message,message.provider,message.model);
    }
  }
  return false;
}

export function estimateSystemContext(systemPrompt: string, tools: any[], messages: any[], supportsUpdates: boolean) {
  const systemMessages=messages.filter(m=>m?.role==="system");
  // The SDK already embeds the leading instruction and tool definitions in a
  // structured transcript. Use the session prompt only for older input shapes.
  const source = normalizeContext(messages[0]?.role==="system"
    ? {messages:systemMessages}
    : {systemPrompt,tools,messages:systemMessages});
  const transcript = resolveTranscript(source,supportsUpdates);
  let system=0, definitions=0;
  for (const [index,m] of transcript.messages.entries()) {
    if (m.role!=="system") continue;
    system += estimateTokens(index===0 ? getSystemMessageText(m) : renderSystemMessageUpdate(m));
    if (m.toolsAdded?.length) {
      // Count schemas which are no longer active too, if the provider sees the update.
      for (const t of m.toolsAdded) definitions += estimateTokens(JSON.stringify(t));
    }
    if (m.toolsRemoved?.length) system += estimateTokens(JSON.stringify(m.toolsRemoved));
  }
  return {system,tools:definitions};
}

/** Legacy cold meter recovery. Read only the header and last record of a
 * canonical local transcript, never a payload audit or a different Pi session. */
export function readLastProviderContext(path:string, sessionId:string, provider:string|null, model:string|null) {
  let fd:number|undefined;
  try {
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=fstatSync(fd);
    if (!stat.isFile() || !stat.size) return null;
    const {size}=stat;
    const prefix=Buffer.alloc(Math.min(size,4096));
    if (readSync(fd,prefix,0,prefix.length,0)!==prefix.length) return null;
    const headerEnd=prefix.indexOf(10);
    if (headerEnd<0) return null;
    const header=JSON.parse(prefix.subarray(0,headerEnd).toString());
    if (header.type!=="session" || header.id!==sessionId) return null;
    const tail=Buffer.alloc(Math.min(size,65536));
    if (readSync(fd,tail,0,tail.length,size-tail.length)!==tail.length) return null;
    const end=tail.length-(tail[tail.length-1]===10?1:0);
    const start=tail.lastIndexOf(10,end-1);
    if (start<0) return null;
    const last=JSON.parse(tail.subarray(start+1,end).toString());
    if (last.type!=="message") return null;
    return lastProviderContext([last.message],provider,model);
  } catch { return null; }
  finally { if (fd!==undefined) closeSync(fd); }
}
