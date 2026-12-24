import {remoteThreadState} from "./remoteThreadAccess.js";
import {currentChatGeneration} from "./chatQueue.js";
import {currentWindowContext} from "./contextHygiene.js";
import {readSessionCompaction} from "./tokenCompaction.js";
// Актуальное окно контекста живой сессии чата (карточка e11eae7a, пункт 4).
//
// Показывает ЗАНЯТОЕ окно настоящей сессии Pi, а не накопленный расход:
// для Pi с фильтром это локальная оценка текущего рабочего контекста;
// getContextUsage остаётся запасным источником и даёт лимит модели.
//   • measured        — число токенов известно;
//   • after_compaction— сжатие прошло, нового ответа модели ещё не было;
//   • no_session      — живой сессии нет (ещё не было или сессия сброшена);
//   • unavailable     — рантайм недоступен (внешний агент, Pi не отвечает).
//
// После сброса сессии старые числа не показываются: новая сессия — другой
// sessionId, и замер обнуляется.

import db from "../db.js";
import { activeSessionIdOf, sessionWorkspaceKey } from "../lib/chatSessionModel.js";
import { hermesPilotEnabled, type HermesContextUsage } from "./hermesNativeChat.js";
import { estimateTokens as estimateMessageTokens } from "@earendil-works/pi-coding-agent";
import { estimateTokens } from "./tokenEstimate.js";
import { contextWindowOf, estimateSystemContext, lastProviderContext, readLastProviderContext } from "./chatContextMeasurement.js";
import { sessionHistoryFile } from "./roleHome.js";

export type ChatContextStatus = "measured" | "no_session" | "after_compaction" | "unavailable";

/**
 * Оценка состава активного контекста. Инструкции и схемы считаются общим
 * оценщиком сервера и не уменьшаются ради совпадения с итогом SDK.
 * История считается независимо, без масштабирования. Разница с общим
 * замером — «прочее». Если оценки превышают итог SDK, разбивка недоступна:
 * провайдер не сообщает точных токенов по категориям.
 */
export type ChatContextBreakdown = {
  system: number;
  tools: number;
  user: number;
  assistant: number;
  toolResults: number;
  other: number;
};

export type ChatContextSnapshot = {
  roleID: string;
  sessionID: string | null;
  model: string | null;
  provider: string | null;
  tokens: number | null;
  contextWindow: number | null;
  measuredAt: string | null;
  status: ChatContextStatus;
  isEstimate: boolean;
  breakdown: ChatContextBreakdown | null;
  compaction?: ReturnType<typeof readSessionCompaction>;
};

type Entry = {
  sessionId: string | null;
  provider: string | null;
  model: string | null;
  tokens: number | null;
  contextWindow: number | null;
  measuredAt: string | null;
  status: ChatContextStatus;
  isEstimate: boolean;
  breakdown: ChatContextBreakdown | null;
  session: any;
  measuredProjection: boolean;
  compaction?: ReturnType<typeof readSessionCompaction>;
};

const entries = new Map<string, Entry>();
const key = (chatId: string, roleId: string) => `${chatId}:${roleId}`;

/** Живая сессия роли в этом процессе — для дампа собранного окна. */
export function liveChatSession(chatId: string, roleId: string): any | null {
  return entries.get(key(chatId, roleId))?.session ?? null;
}


function emptyEntry(roleId: string): Entry {
  return {
    sessionId: null,
    provider: null,
    model: null,
    tokens: null,
    contextWindow: null,
    measuredAt: null,
    status: "no_session",
    isEstimate: false,
    breakdown: null,
    session: null,
    measuredProjection:false,
  };
}

/** Живая сессия открыта: смена sessionId — это сброс, старые числа не годят. */
export function openChatSession(params: {
  chatId: string;
  roleId: string;
  session: any;
  sessionId: string | null;
  provider: string | null;
  model: string | null;
}): void {
  const id = key(params.chatId, params.roleId);
  const previous = entries.get(id);
  const entry = previous && previous.sessionId === params.sessionId ? previous : emptyEntry(params.roleId);
  entry.sessionId = params.sessionId ?? null;
  entry.provider = params.provider ?? entry.provider;
  entry.model = params.model ?? entry.model;
  entry.session = params.session ?? null;
  entries.set(id, entry);
  measureChatSession(params.chatId, params.roleId);
}

function countContextParts(session:any,messages:any[], full = false):ChatContextBreakdown {
  const system = estimateTokens(String(session.systemPrompt ?? ""));
  const active = new Set<string>(session.getActiveToolNames?.() ?? []);
  const declarations = (session.getAllTools?.() ?? [])
    .filter((t: any) => active.has(t.name))
    .map((t:any)=>({name:t.name,description:t.description,parameters:t.parameters}));
  const routed = session.routedModel?.model ?? session.model;
  const base = full
    ? estimateSystemContext(String(session.systemPrompt ?? ""), declarations, messages,
      routed?.compat?.supportsMidConvoSystemMessages === true)
    : {system,tools:declarations.reduce((n:number,t:any)=>n+estimateTokens(JSON.stringify(t)),0)};
  const parts={...base,user:0,assistant:0,toolResults:0,other:0};
  for (const message of messages) {
    if (message?.role === "system") continue;
    if (message?.role === "developer") {
      if (full) parts.system += estimateTokens(typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""));
      continue;
    }
    const tokens=estimateMessageTokens(message);
    if (message?.role === "user") parts.user += tokens;
    else if (message?.role === "assistant") parts.assistant += tokens;
    else if (message?.role === "toolResult") parts.toolResults += tokens;
    else parts.other += tokens;
  }
  return parts;
}

/** Breakdown for adapters exposing only the last SDK measurement. */
export function contextBreakdown(session: any, total: number): ChatContextBreakdown | null {
  try {
    if (!Number.isSafeInteger(total) || total < 0) return null;
    const messages = session.sessionManager?.buildSessionContext?.()?.messages
      ?? session.state?.messages ?? session.agent?.state?.messages ?? [];
    const parts=countContextParts(session,messages);
    const known=Object.values(parts).reduce((a,b)=>a+b,0);
    if (known>total) return null;
    parts.other+=total-known;
    return parts;
  } catch {
    return null;
  }
}

/** Замер по живой сессии. Значения SDK помечены как оценка — это честно. */
export function measureChatSession(chatId: string, roleId: string): void {
  const entry = entries.get(key(chatId, roleId));
  if (!entry || !entry.session) return;
  measureEntry(entry);
  persistListContext(chatId, roleId, entry);
}

/**
 * Список чатов показывает контекст каждой сессии, а `entries` живёт в памяти
 * процесса и теряется при перезапуске: для списка замер лежит в базе. Сбой
 * записи не должен мешать ходу роли.
 */
function persistListContext(chatId: string, roleId: string, entry: Entry | null): void {
  try {
    if (db.prepare("SELECT 1 FROM pure_threads WHERE id=?").get(chatId)) {
      if (entry?.sessionId) {
        db.prepare(`UPDATE sessions SET context_snapshot_json=?
          WHERE id=? AND thread_id=? AND owner_role_id=? AND status='active'`)
          .run(JSON.stringify(contextSnapshot(roleId, entry)), entry.sessionId, chatId, roleId);
      }
      return;
    }
    if (entry?.tokens == null || entry.contextWindow == null) {
      db.prepare("DELETE FROM chat_context_usage WHERE chat_id=? AND role_id=?").run(chatId, roleId);
      return;
    }
    db.prepare(
      `INSERT INTO chat_context_usage(chat_id,role_id,tokens,context_window,measured_at,pi_estimate) VALUES(?,?,?,?,datetime('now'),?)
       ON CONFLICT(chat_id,role_id) DO UPDATE SET tokens=excluded.tokens,context_window=excluded.context_window,measured_at=excluded.measured_at,hermes_context=NULL,pi_estimate=excluded.pi_estimate`,
    ).run(chatId, roleId, entry.tokens, entry.contextWindow, Number(entry.isEstimate));
  } catch (error) {
    console.warn("[chat-context] замер для списка не записан:", error instanceof Error ? error.message : error);
  }
}

type ContextRow = { tokens: number; context_window: number; measured_at: string };
type NativeContextRow = ContextRow & { hermes_context: string };
type NativeContextProvenance = { activeSession: string; nativeSession: string; model: string|null; isEstimate: boolean };

export function recordHermesChatContext(
  chatId: string, roleId: string, activeSession: string, nativeSession: string, usage: HermesContextUsage,
): void {
  if (roleId !== "role_hermes" || !hermesPilotEnabled(chatId,"hermes") ||
      (activeSessionIdOf(chatId) ?? chatId) !== activeSession || !nativeSession) return;
  const data: NativeContextProvenance = { activeSession,nativeSession,model:usage.model,isEstimate:usage.isEstimate };
  try {
    db.prepare(`
      INSERT INTO chat_context_usage(chat_id,role_id,tokens,context_window,measured_at,hermes_context)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(chat_id,role_id) DO UPDATE SET tokens=excluded.tokens,context_window=excluded.context_window,
        measured_at=excluded.measured_at,hermes_context=excluded.hermes_context
    `).run(chatId,roleId,usage.tokens,usage.contextWindow,new Date().toISOString(),JSON.stringify(data));
  } catch (error) {
    console.warn("[chat-context] замер Гермеса не записан:",error instanceof Error ? error.message : error);
  }
}

function hermesProvenance(row: NativeContextRow, chatId: string): NativeContextProvenance | null {
  try {
    const data = JSON.parse(row.hermes_context) as NativeContextProvenance;
    return data.activeSession === (activeSessionIdOf(chatId) ?? chatId) ? data : null;
  } catch { return null; }
}

/** Последний замер контекста сессии для строки в списке чатов. */
export function readChatListContext(chatId: string): ContextRow | null {
  const remote=remoteThreadState();
  if(remote?.placement(chatId)){
    const role=db.prepare("SELECT u.id FROM users u JOIN chat_members m ON m.member_id=u.id WHERE m.chat_id=? AND u.role_key='secretary'").get(chatId) as {id:string}|undefined;
    const row=role?remote.context(chatId,role.id,currentChatGeneration(chatId,role.id)):null;
    return row&&row.tokens!==null?{tokens:row.tokens,context_window:row.contextWindow,measured_at:row.measuredAt}:null;
  }
  const row = db.prepare(`
    SELECT tokens,context_window,measured_at,hermes_context,role_id,pi_estimate FROM chat_context_usage
    WHERE chat_id=? ORDER BY julianday(measured_at) DESC, rowid DESC LIMIT 1
  `).get(chatId) as (NativeContextRow & {role_id:string;pi_estimate:number|null}) | undefined;
  if (!row) return null;
  if (row.hermes_context &&
      (!hermesPilotEnabled(chatId,"hermes") || !hermesProvenance(row,chatId))) return null;
  if (!row.hermes_context && row.pi_estimate===null) {
    const restored=persistedPiContext(chatId,row.role_id);
    if (restored && !restored.isEstimate && restored.tokens!==null)
      return {tokens:restored.tokens,context_window:row.context_window,measured_at:row.measured_at};
  }
  const {tokens,context_window,measured_at} = row;
  return {tokens,context_window,measured_at};
}

function measureEntry(entry: Entry): void {
  entry.compaction = readSessionCompaction(entry.session);
  entry.measuredAt = new Date().toISOString();
  entry.measuredProjection=false;
  let usage:any;
  try {
    const current=currentWindowContext(entry.session);
    if(current) {
      // Общий знаменатель с порогами сжатия: см. contextWindowOf.
      const limit=contextWindowOf(entry.session);
      if(limit) {
        const exact=entry.session.isStreaming === true ? null : lastProviderContext(current,entry.provider,entry.model);
        // The last measured input excludes the assistant output now at the end of the session.
        const breakdown=countContextParts(entry.session,exact ? current.slice(0,-1) : current,true);
        const estimate=Object.values(breakdown).reduce((a,b)=>a+b,0);
        entry.tokens=exact?.tokens ?? estimate;
        entry.contextWindow=limit;
        entry.breakdown=exact && estimate>exact.tokens ? null : breakdown;
        if (exact && entry.breakdown) entry.breakdown.other+=exact.tokens-estimate;
        if (exact) entry.measuredAt=exact.measuredAt;
        entry.isEstimate=!exact;
        entry.status="measured";
        entry.measuredProjection=true;
        return;
      }
    }
  } catch {
    // Keep the SDK fallback if the runtime cannot project its current state.
  }
  try {
    usage ??= entry.session.getContextUsage?.();
  } catch {
    usage = undefined;
  }
  if (!usage) {
    entry.status = "unavailable";
    entry.isEstimate = false;
    entry.breakdown = null;
    entry.tokens = null;
    entry.contextWindow = null;
    return;
  }
  entry.contextWindow = contextWindowOf(entry.session, usage);
  if (typeof usage.tokens !== "number") {
    // SDK отдаёт null после сжатия, пока модель не ответила снова.
    entry.tokens = null;
    entry.status = "after_compaction";
    entry.isEstimate = false;
    entry.breakdown = null;
    return;
  }
  entry.tokens = usage.tokens;
  entry.status = "measured";
  entry.isEstimate = true;
  entry.breakdown = contextBreakdown(entry.session, usage.tokens);
}

/** Ход закончился: сессия закрыта, последний замер остаётся с меткой времени. */
export function closeChatSession(chatId: string, roleId: string): void {
  const entry = entries.get(key(chatId, roleId));
  if (!entry) return;
  measureChatSession(chatId, roleId);
  entry.session = null;
}

/** Сброс сессии (новая ветка, новая сессия) — старые числа не показываем. */
export function resetChatContext(chatId: string, roleId: string): void {
  entries.delete(key(chatId, roleId));
  persistListContext(chatId, roleId, null);
}

/**
 * Сжатие прошло, а нового ответа модели ещё не было: прежнее занятое окно
 * больше не показатель — помечаем состояние явно (D1 карточки e11eae7a).
 */
export function markChatContextCompacted(chatId: string, roleId: string): void {
  const entry = entries.get(key(chatId, roleId));
  if (!entry || entry.measuredProjection) return;
  entry.tokens = null;
  entry.breakdown = null;
  entry.status = "after_compaction";
  entry.isEstimate = false;
  entry.measuredAt = new Date().toISOString();
  persistListContext(chatId, roleId, entry);
}

/** Restore only a measurement of the still-current Pi session, not a row
 * left by an earlier generation or model/session switch. The live breakdown
 * was not persisted. Recover legacy underestimated totals only from the same Pi transcript. */
function persistedPiContext(chatId: string, roleId: string): ChatContextSnapshot | null {
  const row = db.prepare(`
    SELECT x.tokens,x.context_window,x.measured_at,x.pi_estimate,s.pi_session_id,d.model,u.role_key
    FROM chat_context_usage x
    JOIN chat_sessions s ON s.chat_id=x.chat_id AND s.role_id=x.role_id
    JOIN chat_session_details d ON d.chat_id=x.chat_id AND d.role_id=x.role_id AND d.session_id=s.pi_session_id
    LEFT JOIN chat_session_generation g ON g.chat_id=x.chat_id AND g.role_id=x.role_id
    LEFT JOIN users u ON u.id=x.role_id
    WHERE x.chat_id=? AND x.role_id=? AND x.hermes_context IS NULL
      AND s.pi_session_id<>'' AND s.generation=COALESCE(g.generation,1)
      AND julianday(x.measured_at)>=julianday(d.updated_at)
  `).get(chatId,roleId) as (ContextRow & {pi_session_id:string;model:string|null;pi_estimate:number|null;role_key:string|null}) | undefined;
  if (!row || !Number.isSafeInteger(row.tokens) || row.tokens < 0 ||
      !Number.isSafeInteger(row.context_window) || row.context_window <= 0) return null;
  const slash = row.model?.indexOf("/") ?? -1;
  const model=slash>0 ? row.model!.slice(slash+1) : row.model;
  const provider=slash>0 ? row.model!.slice(0,slash) : null;
  let exact:ReturnType<typeof readLastProviderContext>=null;
  if (row.pi_estimate===null && row.role_key) {
    try {
      const active=activeSessionIdOf(chatId);
      const file=sessionHistoryFile(row.role_key,active ? sessionWorkspaceKey(chatId,active) : chatId,chatId);
      exact=readLastProviderContext(file,row.pi_session_id,provider,model);
    } catch { /* missing/legacy workspace: leave saved figure flagged as estimate */ }
  }
  return {
    roleID:roleId,sessionID:row.pi_session_id,model,provider,
    tokens:exact?.tokens ?? row.tokens,contextWindow:row.context_window,measuredAt:exact?.measuredAt ?? row.measured_at,
    status:"measured",isEstimate:!exact && row.pi_estimate!==0,breakdown:null,
  };
}

export function readChatContext(chatId: string, roleId: string): ChatContextSnapshot {
  const remote=remoteThreadState();
  if(remote?.placement(chatId)){
    const row=remote.context(chatId,roleId,currentChatGeneration(chatId,roleId));
    return row?{roleID:roleId,...row,isEstimate:false,breakdown:null}
      :{roleID:roleId,sessionID:null,model:null,provider:null,tokens:null,contextWindow:null,measuredAt:null,status:"no_session",isEstimate:false,breakdown:null};
  }
  if (roleId === "role_hermes" && hermesPilotEnabled(chatId,"hermes")) {
    const row = db.prepare(`
      SELECT tokens,context_window,measured_at,hermes_context FROM chat_context_usage
      WHERE chat_id=? AND role_id=? AND hermes_context IS NOT NULL
    `).get(chatId,roleId) as NativeContextRow | undefined;
    const source = row ? hermesProvenance(row,chatId) : null;
    if (row && source) return {
      roleID:roleId,sessionID:source.nativeSession,model:source.model,provider:null,
      tokens:row.tokens,contextWindow:row.context_window,measuredAt:row.measured_at,
      status:"measured",isEstimate:source.isEstimate,breakdown:null,
    };
    return {
      roleID:roleId,sessionID:null,model:null,provider:null,tokens:null,contextWindow:null,measuredAt:null,
      status:"unavailable",isEstimate:false,breakdown:null,
    };
  }
  const entry = entries.get(key(chatId, roleId));
  if (!entry) {
    const saved = persistedPiContext(chatId,roleId);
    if (saved) return saved;
    return {
      roleID: roleId,
      sessionID: null,
      model: null,
      provider: null,
      tokens: null,
      contextWindow: null,
      measuredAt: null,
      status: "no_session",
      isEstimate: false,
      breakdown: null,
    };
  }
  if (entry.session) measureChatSession(chatId, roleId);
  return contextSnapshot(roleId, entry);
}

export function readPureThreadContext(threadId: string, roleId: string): ChatContextSnapshot {
  const active = db.prepare(`SELECT id, context_snapshot_json FROM sessions
    WHERE thread_id=? AND owner_role_id=? AND type='root' AND status='active'
    ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get(threadId, roleId) as
    { id: string; context_snapshot_json: string | null } | undefined;
  if (!active) return contextSnapshot(roleId, emptyEntry(roleId));
  const entry = entries.get(key(threadId, roleId));
  if (entry?.sessionId === active.id) {
    if (entry.session) measureChatSession(threadId, roleId);
    return contextSnapshot(roleId, entry);
  }
  if (active.context_snapshot_json) {
    return JSON.parse(active.context_snapshot_json) as ChatContextSnapshot;
  }
  return { ...contextSnapshot(roleId, emptyEntry(roleId)), status: "unavailable", sessionID: active.id };
}

function contextSnapshot(roleId: string, entry: Entry): ChatContextSnapshot {
  return {
    roleID: roleId,
    sessionID: entry.sessionId,
    model: entry.model,
    provider: entry.provider,
    tokens: entry.tokens,
    contextWindow: entry.contextWindow,
    measuredAt: entry.measuredAt,
    status: entry.status,
    isEstimate: entry.isEstimate,
    breakdown: entry.breakdown,
    compaction: entry.compaction ?? readSessionCompaction(entry.session),
  };
}

/** Только для тестов и сброса состояния между прогонами. */
export function _clearChatContextForTests(): void {
  entries.clear();
}
