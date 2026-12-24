import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import db from "../db.js";

export type ModelPurpose = "role" | "routing" | "review" | "child" | "service";
type Turn = {chatId:string; messageId:string; role:string};
type Budget = {limit:number; sent:number; blockers:Map<ModelPurpose,"limit"|"coverage">};
type Scope = Turn & {turnId:string; purpose:ModelPurpose; budget:Budget};

export class ChatModelRequestBudgetError extends Error {
  code="CHAT_MODEL_REQUEST_BUDGET";
}
export const MODEL_REQUEST_BUDGET_NOTICE="Бюджет запросов к моделям исчерпан. Ход не завершён.";
type Provider = {provider?:unknown; model?:unknown};
const scopes = new AsyncLocalStorage<Scope>();

export function withChatModelRequestScope<T>(turn:Turn, run:()=>T, limit=0):T {
  const parent=scopes.getStore();
  if (parent) {
    if (parent.chatId===turn.chatId && parent.messageId===turn.messageId && parent.role===turn.role) return run();
    return scopes.run({...parent,purpose:"child"}, run);
  }
  return scopes.run({...turn,turnId:randomUUID(),purpose:"role",budget:{limit,sent:0,blockers:new Map()}}, run);
}

export function withModelPurpose<T>(purpose:ModelPurpose, run:()=>T):T {
  const at=scopes.getStore();
  return at ? scopes.run({...at,purpose},run) : run();
}

export const currentModelRequestScope=()=>scopes.getStore();

/** A worker callback runs from its WebSocket, not from the owner's turn's
 * async chain. Restore only this exact turn, never accept a worker's budget
 * or start a fresh allowance when it calls back. */
export function bindChatModelRequestBudget(turn:Turn) {
  const active = scopes.getStore();
  if (!active || active.chatId !== turn.chatId || active.messageId !== turn.messageId ||
      active.role !== turn.role || active.purpose !== "role") {
    throw new Error("Missing matching chat model budget scope");
  }
  return <T>(run:()=>T):T => scopes.run(active, run);
}

function safeLabel(value:unknown):string|null {
  return typeof value==="string" && /^[a-zA-Z0-9._:/-]{1,160}$/.test(value) ? value : null;
}

function record(scope:Scope|undefined, id:string, type:"request"|"coverage_gap"|"budget_block", provider:Provider, source:"http"|"native_http"|"jev"|"unobserved") {
  if(!scope)return;
  try {
    db.prepare(`INSERT OR IGNORE INTO chat_model_request_events
      (id,turn_id,chat_id,message_id,role_id,purpose,kind,provider,model,source,request_limit)
      SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM chats WHERE id=?)`).run(
      id,scope.turnId,scope.chatId,scope.messageId,scope.role,scope.purpose,type,safeLabel(provider.provider),safeLabel(provider.model),source,scope.budget.limit,scope.chatId);
  } catch {
    // Observation only: this stage must not change provider behaviour.
    console.warn("[model-request-usage] failed to write metadata");
  }
}

export function recordModelRequest(scope:Scope|undefined, id:string, provider:Provider, source:"http"|"native_http"|"jev") {
  if(scope)scope.budget.sent++;
  record(scope,id,"request",provider,source);
}

export function admitModelRequest(scope:Scope|undefined,id:string,provider:Provider,source:"http"|"jev") {
  if(scope && scope.budget.limit>0) {
    const remaining=scope.budget.limit-scope.budget.sent;
    const advisory=scope.purpose==="routing" || scope.purpose==="service";
    if(remaining<=0 || (advisory && remaining===1)) {
      scope.budget.blockers.set(scope.purpose,"limit");
      record(scope,id,"budget_block",provider,source);
      throw new ChatModelRequestBudgetError(advisory && remaining===1
        ? "Последний запрос из бюджета оставлен для основной работы или обязательной проверки."
        : MODEL_REQUEST_BUDGET_NOTICE);
    }
  }
  recordModelRequest(scope,id,provider,source);
}

export function denyUncontrolledModel(scope:Scope|undefined,id:string,provider:Provider):never {
  if(scope)scope.budget.blockers.set(scope.purpose,"coverage");
  recordModelCoverageGap(scope,id,provider);
  throw new ChatModelRequestBudgetError("Для этого транспорта модельный бюджет пока не поддерживается. Запрос не отправлен.");
}

export function blockedChatModelRequest():ChatModelRequestBudgetError|undefined {
  const b=scopes.getStore()?.budget;
  const reason=b && (["role","review","child"] as const).map(p=>b.blockers.get(p)).find(Boolean);
  if (!reason || !b)return;
  if (reason==="coverage") return new ChatModelRequestBudgetError("Транспорт модели не поддерживает установленный лимит. Запрос не отправлен; работа не завершена.");
  return new ChatModelRequestBudgetError(`Лимит запросов к моделям: ${b.sent} из ${b.limit}. Работа не завершена.`);
}


export function recordModelCoverageGap(scope:Scope|undefined, id:string, provider:Provider) {
  record(scope,id,"coverage_gap",provider,"unobserved");
}

/** Count submit attempts, not OAuth, catalogue, metrics or a WebSocket handshake. */
export function isModelInferencePost(method:unknown, url:unknown):boolean {
  if (typeof method!=="string" || method.toUpperCase()!=="POST") return false;
  try {
    const p=new URL(String(url),"https://invalid.local").pathname.replace(/\/+$/,"");
    return /\/(?:responses|chat\/completions|messages|conversations|generateContent|streamGenerateContent)$/.test(p)
      || /:(?:generateContent|streamGenerateContent)$/.test(p);
  } catch {return false;}
}

export function recentChatModelUsage(chatId:string) {
  return db.prepare(`WITH recent AS (
    SELECT turn_id, MAX(rowid) AS last_row FROM chat_model_request_events WHERE chat_id=?
    GROUP BY turn_id ORDER BY last_row DESC LIMIT 50
  ), counts AS (
    SELECT e.turn_id,e.purpose,
      SUM(e.kind='request') AS requests, SUM(e.kind='budget_block') AS blocked, SUM(e.kind='coverage_gap') AS unobserved
    FROM chat_model_request_events e JOIN recent r ON r.turn_id=e.turn_id
    GROUP BY e.turn_id,e.purpose
  )
  SELECT r.turn_id, m.message_id, m.role_id, m.request_limit, m.created_at,
    SUM(c.requests) AS requests, SUM(c.blocked) AS blocked, SUM(c.unobserved) AS unobserved,
    json_group_object(c.purpose,json_object('requests',c.requests,'blocked',c.blocked,'unobserved',c.unobserved)) AS breakdown
  FROM recent r JOIN chat_model_request_events m ON m.rowid=r.last_row JOIN counts c ON c.turn_id=r.turn_id
  GROUP BY r.turn_id ORDER BY r.last_row DESC`).all(chatId).map((value:any)=>{
    const {breakdown,...turn}=value;
    return {...turn, breakdown:JSON.parse(breakdown)};
  });
}
