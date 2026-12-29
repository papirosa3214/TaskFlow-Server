/**
 * Сборка журнала смысла из живой переписки (владелец 02.12.2026).
 *
 * Идея владельца: «тезисы не по каждому ходу, а где-то ходов 3-5 — один вызов
 * модели; перепрофилировать локальную модель под этот маршрут». Поэтому:
 *   • считаем новые сообщения после последней записи журнала (водяной знак —
 *     `chat_essence.covered_through_rowid`), а не «каждый ход»;
 *   • пока новых меньше порога или не прошёл холод — не зовём модель вовсе;
 *   • зовём ЛОКАЛЬНУЮ модель (Ollama) прямым запросом: она не тратит лимиты
 *     облачного провайдера и не занимает ход роли;
 *   • запись идёт в `chat_essence` с `source='turn'` — рядом со сводками
 *     сжатия, в том же журнале, который попадает в системный промпт.
 *
 * Всё мягкое: любой сбой — предупреждение в лог, ход роли не страдает.
 */
import db from "../db.js";
import { getSetting } from "../lib/serverSettings.js";
import { keepAliveFor } from "../lib/localModels.js";
import {localPriorityHeaders} from "../lib/ollamaProfile.js";
import { appendEssence } from "./essenceJournal.js";
import { essenceAttempt, essenceAttemptError, startEssenceAttempt, finishEssenceAttempt } from "./essenceAttemptState.js";
import { chatEssenceContext } from "./essenceContext.js";
import { askFreeEssenceModel } from "./essenceFreeModel.js";
import {
  buildEssenceUserPrompt,
  essenceBatchDue,
  parseEssenceAnswer,
  ESSENCE_SYSTEM_PROMPT,
  type TranscriptTurn,
} from "../chat-core/context/essencePrompt.js";

/** Локальная Ollama. Порт 11434 — тот, где она реально отвечает (02.12.2026). */
const OLLAMA_URL = (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
const ESSENCE_MODEL = process.env.OLLAMA_ESSENCE_MODEL || "qwen3.5:9b";
const ESSENCE_MODEL_REF = (process.env.TASKFLOW_ESSENCE_MODEL_REF || "").trim();
const MODEL_REF = ESSENCE_MODEL_REF || `ollama/${ESSENCE_MODEL}`;
const NEW_MESSAGES_FILTER = "cm.chat_id = ? AND cm.rowid > ? AND cm.is_session_marker = 0 AND COALESCE(cm.message_type, '') <> 'system'";
const TAKE_MESSAGES = 60; // ограничение чтения; модель получает только начала порций, до 8 000 символов

/**
 * Порог и пауза — обычные настройки сервера (группа «память»), чтобы владелец
 * игрался значениями в окне памяти, а не через перезапуск с переменными
 * окружения. Переменные окружения остаются запасным путём.
 */
const batchEnabled = (): boolean => {
  try { return Boolean(getSetting("essence_batch_enabled")); } catch { return true; }
};
const minMessages = (): number => {
  try { const v = getSetting("essence_min_messages"); return typeof v === "number" ? v : Number(process.env.ESSENCE_MIN_MESSAGES ?? 6); }
  catch { return Number(process.env.ESSENCE_MIN_MESSAGES ?? 6); }
};
const cooldownMs = (): number => {
  try { const v = getSetting("essence_cooldown_min"); return typeof v === "number" ? v * 60_000 : Number(process.env.ESSENCE_COOLDOWN_MS ?? 10 * 60_000); }
  catch { return Number(process.env.ESSENCE_COOLDOWN_MS ?? 10 * 60_000); }
};

const inFlight = new Set<string>();
const lastRunAt = new Map<string, number>();
const MAX_BACKGROUND_RETRIES=3;
let retryPassRunning=false;

interface MessageRow {
  rowid: number;
  text: string;
  role: string | null;
}

/** До какого сообщения журнал уже собран. `0` — ещё ни разу. */
export function essenceWatermark(chatId: string, role: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(MAX(covered_through_rowid), 0) AS mark
         FROM chat_essence WHERE chat_id = ? AND role_id = ?`,
    )
    .get(chatId, role) as { mark: number } | undefined;
  return Number(row?.mark ?? 0);
}

/**
 * A short journal prompt does not need its own runner. Ollama can reject
 * requests needing a different context even while the resident runner serves
 * requests normally. Query metadata only; if cold/unobservable, respect the
 * configured model default rather than requesting a new 16K context.
 */
export async function residentEssenceContext(request:typeof fetch=globalThis.fetch):Promise<number|undefined>{
  try{
    const response=await request(`${OLLAMA_URL}/api/ps`,{signal:AbortSignal.timeout(3000)});
    if(!response.ok)return undefined;
    const data=await response.json() as {models?:Array<{name?:string;model?:string;context_length?:number}>};
    const row=data.models?.find(x=>x.name===ESSENCE_MODEL||x.model===ESSENCE_MODEL);
    const n=row?.context_length;
    return typeof n==="number"&&Number.isSafeInteger(n)&&n>0 ? n : undefined;
  }catch{return undefined;}
}

async function askLocalModel(system: string, user: string): Promise<string> {
  const context=await residentEssenceContext();
  const response = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...localPriorityHeaders("background") },
    body: JSON.stringify({
      model: ESSENCE_MODEL,
      ...keepAliveFor(ESSENCE_MODEL),
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      stream: false,
      think: false,
      options: { temperature: 0.2, ...(context===undefined?{}:{num_ctx:context}), num_predict: 600 },
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    throw new Error(`локальная модель ${ESSENCE_MODEL}: HTTP ${response.status}`);
  }
  const data = (await response.json()) as { message?: { content?: string } };
  return String(data?.message?.content ?? "");
}

/**
 * Один вызов: собрать тезисы из новых сообщений чата, если накопилось.
 * Возвращает число записанных сообщений или 0, если вызов не состоялся.
 */
export async function maybeDistillEssence(input: { chatId: string; role: string; retryCount?:number }): Promise<number> {
  const key = `${input.chatId}|${input.role}`;
  if (!batchEnabled()) return 0;
  if (inFlight.has(key)) return 0;
  inFlight.add(key);
  try {
    const mark = essenceWatermark(input.chatId, input.role);
    const rows = db
      .prepare(
        `SELECT cm.rowid AS rowid, cm.text AS text, u.role AS role
           FROM chat_messages cm
           LEFT JOIN users u ON u.id = cm.from_user_id
          WHERE ${NEW_MESSAGES_FILTER}
          ORDER BY cm.rowid ASC
          LIMIT ?`,
      )
      .all(input.chatId, mark, TAKE_MESSAGES) as MessageRow[];

    const due = essenceBatchDue({
      newMessages: rows.length,
      lastRunAt: lastRunAt.get(key) ?? null,
      now: Date.now(),
      minMessages: minMessages(),
      cooldownMs: cooldownMs(),
    });
    if (!due) return 0;

    const turns: TranscriptTurn[] = rows.map((row) => ({
      author: row.role === "owner" ? "owner" : "role",
      text: row.text,
    }));

    const batch = buildEssenceUserPrompt(turns);
    if (!batch.coveredMessages) return 0;
    // Холод начинается ДО вызова: даже при 429/404 следующий ход не долбит провайдера.
    lastRunAt.set(key, Date.now());
    startEssenceAttempt(input.chatId, input.role, MODEL_REF,input.retryCount??0);
    const answer = ESSENCE_MODEL_REF
      ? await askFreeEssenceModel(ESSENCE_MODEL_REF, ESSENCE_SYSTEM_PROMPT, batch.prompt)
      : await askLocalModel(ESSENCE_SYSTEM_PROMPT, batch.prompt);
    const summary = parseEssenceAnswer(answer);
    if (!summary) {
      finishEssenceAttempt(input.chatId, input.role, "empty_answer");
      console.warn("[essence] модель не дала ни одной строки журнала; водяной знак не изменён");
      return 0;
    }
    const covered = rows[batch.coveredMessages - 1].rowid;
    const result = appendEssence({
      chatId: input.chatId,
      roleId: input.role,
      source: "turn",
      reason: "batch",
      summary,
      messagesCovered: batch.coveredMessages,
      coveredThroughRowid: covered,
    });
    finishEssenceAttempt(input.chatId, input.role, result ? null : "journal_write");
    return result ? batch.coveredMessages : 0;
  } catch (error) {
    finishEssenceAttempt(input.chatId, input.role, essenceAttemptError(error));
    console.warn("[essence] сборка журнала не прошла:", essenceAttemptError(error));
    return 0;
  } finally {
    inFlight.delete(key);
  }
}

/**
 * A failed local request never advances the watermark. Recover it independently
 * of new user turns, with one journal retry in flight and a persisted budget.
 * A new user turn may legitimately start a fresh batch after the usual pause.
 * Do not turn the optional external/free route into background model traffic.
 */
export async function retryFailedEssencePass():Promise<number> {
  if(ESSENCE_MODEL_REF || !batchEnabled() || retryPassRunning || inFlight.size) return 0;
  retryPassRunning=true;
  try {
    const cutoff=new Date(Date.now()-Math.max(60_000,cooldownMs())).toISOString();
    const row=db.prepare(`SELECT a.chat_id,a.role_id,a.retry_count FROM chat_essence_attempts a
      JOIN chats c ON c.id=a.chat_id
      WHERE a.model=? AND a.outcome='error' AND a.retry_eligible=1 AND a.retry_count<?
        AND a.attempted_at<=? AND c.closed_at IS NULL AND c.archived_at IS NULL
        AND EXISTS(SELECT 1 FROM chat_members m JOIN users u ON u.id=m.member_id
          WHERE m.chat_id=a.chat_id AND u.role_key=a.role_id)
        AND NOT EXISTS(SELECT 1 FROM chat_message_queue q WHERE q.chat_id=a.chat_id
          AND q.status IN ('pending','picked') AND julianday(q.updated_at)>julianday('now','-5 minutes'))
        AND (SELECT COUNT(*) FROM chat_messages cm WHERE cm.chat_id=a.chat_id
          AND cm.rowid>COALESCE((SELECT MAX(e.covered_through_rowid) FROM chat_essence e WHERE e.chat_id=a.chat_id AND e.role_id=a.role_id),0)
          AND cm.is_session_marker=0 AND COALESCE(cm.message_type,'')<>'system')>=?
      ORDER BY a.attempted_at DESC LIMIT 1`).get(MODEL_REF,MAX_BACKGROUND_RETRIES,cutoff,minMessages()) as {chat_id:string;role_id:string;retry_count:number}|undefined;
    if(!row)return 0;
    return await maybeDistillEssence({chatId:row.chat_id,role:row.role_id,retryCount:row.retry_count+1});
  }finally{retryPassRunning=false;}
}

export function startEssenceRetry(intervalMs=60_000):()=>void {
  const timer=setInterval(()=>{void retryFailedEssencePass().catch(()=>console.warn("[essence] повтор локального журнала не прошёл"));},intervalMs);
  timer.unref?.();
  return ()=>clearInterval(timer);
}

/** Снимок для владельца: не запускает сборку, не обращается к модели. */
export function chatEssencePanel(chatId: string) {
  const roles = db.prepare(`SELECT r.role,COALESCE((SELECT name FROM users WHERE role_key=r.role ORDER BY id LIMIT 1),r.role) AS name FROM (
    SELECT u.role_key AS role FROM chat_members m JOIN users u ON u.id=m.member_id
      WHERE m.chat_id=? AND u.type='ai' AND u.role_key IS NOT NULL AND u.role_key <> ''
    UNION SELECT role_id FROM chat_essence WHERE chat_id=?
    UNION SELECT role_id FROM chat_essence_attempts WHERE chat_id=?
  ) r ORDER BY r.role`).all(chatId, chatId, chatId) as {role:string;name:string}[];
  const enabled = batchEnabled();
  const minimum = minMessages();
  const cooldown = cooldownMs();
  return { roles: roles.map(({role,name})=>{
    const attempt = essenceAttempt(chatId,role);
    const pending = db.prepare(`SELECT COUNT(*) AS n FROM chat_messages cm WHERE ${NEW_MESSAGES_FILTER}`)
      .get(chatId,essenceWatermark(chatId,role)) as {n:number};
    const totals = db.prepare(`SELECT COUNT(*) AS entries,COUNT(CASE WHEN memory_synced_at IS NOT NULL AND memory_record_id IS NOT NULL THEN 1 END) AS synced,
      MAX(CASE WHEN source='turn' THEN created_at END) AS last_success_at
      FROM chat_essence WHERE chat_id=? AND role_id=?`).get(chatId,role) as {entries:number;synced:number;last_success_at:string|null};
    const status = attempt?.outcome === "running" ? "working" : !enabled ? "disabled"
      : !attempt || attempt.model !== MODEL_REF ? "unknown" : attempt.outcome === "error" ? "error" : "waiting";
    const lastRun = lastRunAt.get(`${chatId}|${role}`);
    const reason = pending.n < minimum ? "messages" : lastRun !== undefined && Date.now()-lastRun < cooldown ? "cooldown" : "next_turn";
    return {
      role,name,status,model:MODEL_REF,last_attempt_at:attempt?.attempted_at??null,
      last_attempt_model:attempt?.model??null,error:attempt?.error_code??null,
      last_success_at:totals.last_success_at===null?null:totals.last_success_at.replace(" ","T")+"Z",
      pending_messages:pending.n,min_messages:minimum,cooldown_minutes:cooldown/60_000,waiting_reason:reason,
      entries:totals.entries,synced:totals.synced,prompt:chatEssenceContext(chatId,role),
    };
  }) };
}
