import { planLinkOf } from "../runtime/chatPlanLinks.js";
import db from "../db.js";
import { currentChatGeneration } from "../runtime/chatQueue.js";
export type WorkPlanItem = { id: string; title: string; state: "pending" | "in_progress" | "done" | "cancelled" | "blocked"; result?: string; reason?: string };
export const WORK_PLAN_INSTRUCTION = "РАБОЧИЙ ЧЕК-ЛИСТ — это твой рабочий план, а не отчёт. Заведи его ДО начала работы через taskflow_work_plan, из того, как ТЫ сам видишь путь к результату: обычно 3–7 этапов, у каждого понятно, что считается сделанным. Он нужен тебе, чтобы не теряться и не закрутиться: следующий шаг берёшь по нему, а не по ощущению «ещё чуть-чуть». ГРАНИЦА: работа закончена, когда выполнены «Результат» и «Критерии приёмки» карточки. Всё, что сверх этого, — уже не твой этап: не раздувай объём и не уходи в перфекционизм. В начале прочитай сохранённый план (инструмент без items), при продолжении используй его и не обнуляй выполненное. Перед этапом отметь его in_progress, по факту выполнения — done, при необходимости дополни список. Передавай весь актуальный список с устойчивыми id и base_revision из последнего ответа. Чек-лист не запрещает сдачу: галочки не сдача и не ревью, обычную сдачу делай через taskflow_subtask_done, после успешной сдачи сервер сам закроет последний пункт. Честность: не заводи пункты, которые не собираешься выполнять, и не дописывай план перед самой сдачей лишь бы он выглядел заполненным — владелец смотрит на него, чтобы видеть ход работы.";
export function validateWorkPlan(raw: unknown, acceptResult=false): WorkPlanItem[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 20) throw new Error("План содержит от 1 до 20 этапов");
  const ids = new Set<string>(); let current = 0;
  return raw.map(item => {
    if (!item || typeof item.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(item.id) || ids.has(item.id)) throw new Error("У этапов должны быть уникальные устойчивые id");
    ids.add(item.id);
    if (typeof item.title !== "string" || !item.title.trim() || item.title.trim().length > 200) throw new Error("Название этапа: 1–200 символов");
    if (!(acceptResult ? ["pending","in_progress","done","cancelled","blocked"] : ["pending","in_progress","done"]).includes(item.state)) throw new Error(acceptResult ? "Состояние этапа: pending, in_progress, done, cancelled или blocked" : "Состояние этапа: pending, in_progress или done");
    if (item.state === "in_progress" && ++current > 1 && !acceptResult) throw new Error("Текущим может быть только один этап");
    return {id:item.id, title:item.title.trim(), state:item.state, ...(acceptResult && typeof item.result === "string" ? {result:item.result} : {}), ...(acceptResult && typeof item.reason === "string" ? {reason:item.reason} : {})};
  });
}
export function readWorkPlan(subtaskId: string) {
  const row = db.prepare("SELECT * FROM subtask_work_plans WHERE subtask_id=?").get(subtaskId) as any;
  return row ? {subtask_id:subtaskId, revision:row.revision, items:JSON.parse(row.items_json), updated_at:row.updated_at, author_id:row.author_id} : null;
}
export function saveWorkPlan(subtaskId: string, authorId: string, revision: number, items: WorkPlanItem[]) {
  return db.transaction(() => {
    const existing = readWorkPlan(subtaskId);
    if ((existing?.revision ?? 0) !== revision) throw new Error("revision_conflict");
    db.prepare(`INSERT INTO subtask_work_plans(subtask_id,revision,items_json,author_id,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(subtask_id) DO UPDATE SET revision=excluded.revision,items_json=excluded.items_json,author_id=excluded.author_id,updated_at=excluded.updated_at`)
      .run(subtaskId, revision+1, JSON.stringify(items), authorId, new Date().toISOString());
    return readWorkPlan(subtaskId);
  })();
}

/** Рабочий чек-лист роли в чате (21.10.2026): одна запись на «чат + роль».
 *  Правила и проверка — те же, что у слота (`validateWorkPlan`).
 *
 *  25.10.2026 (карточка b504958a, контракт
 *  note://115ba2ac-6a1d-45ac-a92f-2081c6ecf0c2): `items_json` — это то, что
 *  пишет роль (порядок и названия). Состояние пунктов и самого плана хранит
 *  сервер: `outcomes_json` (принятые сдачи и блокировки) и `status`. Модель
 *  не может ни объявить пункт сданным, ни снять остановку плана. */
export type WorkPlanState = "pending" | "in_progress" | "done";
export type ChatPlanStatus = "active" | "finished" | "stopped";
export type ChatPlanStopReason = "owner_stop" | "budget_exhausted" | "session_reset" | "error";
export type ChatBlockType = "dependency" | "needs_input" | "capability" | "transient";
/** Что видит клиент и промпт роли по каждому пункту. */
export type ChatPlanItemState = WorkPlanState | "blocked" | "stopped" | "unclosed";

// Пилот только для Помощника: процедура рекомендательная, права и fence остаются обязательными.
export const advisoryChatPlan = (roleId: string): boolean => roleId === "u-secretary" || roleId === "role_secretary";
const conciseResult = (value: string | null): string | null => value && value.length > 400
  ? value.slice(0,399).trimEnd() + "…" : value;

export type ChatPlanOutcome = {
  source_message_id?: string | null;
  procedure_warnings?: string[];
  item_title?: string;
  /** Итог, который принял сервер. `stale` — запись отклонённой (устаревшей) сдачи. */
  /** `unclosed` — роль закончила ход, не сдав пункт: отметка сервера «не закрыт ролью». */
  state: "done" | "blocked" | "unclosed" | "cancelled";
  prerequisites?: Array<{ item_id: string; reason: string; revision: number }>;
  /** Кто отметил, если не сама роль (вызвавшая роль или владелец через виджет). */
  marked_by?: string | null;
  result: string | null;
  block_type: ChatBlockType | null;
  reason: string | null;
  submitted_at: string;
  submission_id: string;
  session_generation: number | null;
  plan_revision: number;
  stale: boolean;
};
export type ChatPlanOutcomes = Record<string, ChatPlanOutcome>;

export type ChatWorkPlan = {
  chat_id: string;
  role_id: string;
  revision: number;
  items: WorkPlanItem[];
  updated_at: string;
  status: ChatPlanStatus;
  stop_reason: ChatPlanStopReason | null;
  stopped_at: string | null;
  source_message_id: string | null;
  outcomes: ChatPlanOutcomes;
  /** Кто позвал роль (taskflow_call_role) и по какому обращению. */
  parent_role_id: string | null;
  question_id: string | null;
};
export type ChatPlanViewItem = {
  id: string;
  title: string;
  state: ChatPlanItemState;
  result?: string | null;
  block_reason?: string | null;
  /** Backward-compatible wire state stopped; cancellation is not completion. */
  cancelled?: boolean;
  /** Кто отметил пункт, если не сама роль. */
  marked_by?: string | null;
};
export type ChatPlanView = {
  chat_id: string;
  role_id: string;
  revision: number;
  status: ChatPlanStatus;
  stop_reason: ChatPlanStopReason | null;
  stopped_at: string | null;
  current_item_id: string | null;
  items: ChatPlanViewItem[];
  updated_at: string;
};

const parseOutcomes = (raw: unknown): ChatPlanOutcomes => {
  try {
    const parsed = JSON.parse(typeof raw === "string" && raw ? raw : "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ChatPlanOutcomes) : {};
  } catch {
    return {};
  }
};
const chatPlanRow = (row: any): ChatWorkPlan => ({
  chat_id: row.chat_id,
  role_id: row.role_id,
  revision: row.revision,
  items: JSON.parse(row.items_json),
  updated_at: row.updated_at,
  status: (row.status === "stopped" || row.status === "finished" ? row.status : "active") as ChatPlanStatus,
  stop_reason: (row.stop_reason ?? null) as ChatPlanStopReason | null,
  stopped_at: row.stopped_at ?? null,
  source_message_id: row.source_message_id ?? null,
  outcomes: parseOutcomes(row.outcomes_json),
  parent_role_id: row.parent_role_id ?? null,
  question_id: row.question_id ?? null,
});
/** A branch is another room of the same conversation, not a second checklist. */
function chatPlanRootId(chatId:string):string {
  return (db.prepare("SELECT COALESCE(branch_of_chat_id,parent_chat_id) AS root FROM chats WHERE id=?").get(chatId) as {root:string|null}|undefined)?.root ?? chatId;
}
export function readChatWorkPlan(chatId: string, roleId: string): ChatWorkPlan | null {
  return readChatWorkPlans(chatId).find(plan=>plan.role_id===roleId) ?? null;
}
export function readChatWorkPlans(chatId: string): ChatWorkPlan[] {
  const root=chatPlanRootId(chatId);
  const rows=db.prepare(`SELECT p.* FROM chat_work_plans p JOIN chats c ON c.id=p.chat_id
    WHERE c.id=? OR COALESCE(c.branch_of_chat_id,c.parent_chat_id)=?
    ORDER BY (p.chat_id=?) DESC,p.updated_at DESC,p.chat_id`).all(root,root,root) as any[];
  const byRole=new Map<string,ChatWorkPlan>();
  for(const row of rows)if(!byRole.has(row.role_id))byRole.set(row.role_id,chatPlanRow(row));
  return [...byRole.values()];
}
/** План выполнен целиком — закрыт: в полоске не показывается, а новый план
 *  ложится поверх него без сверки revision (владелец 21.10.2026). */
export function isWorkPlanFinished(items: Array<{ state: string }>): boolean {
  return items.length > 0 && items.every((item) => item.state === "done");
}
/** Принятая сдача пункта: отклонённая (`stale`) сдачей не является. */
export function acceptedOutcome(plan: ChatWorkPlan, itemId: string): ChatPlanOutcome | null {
  const outcome = plan.outcomes[itemId];
  if (!outcome || outcome.stale) return null;
  if (outcome.state === "blocked" && outcome.block_type === "dependency" && outcome.prerequisites?.length
    && outcome.prerequisites.every(p => {
      const submitted = plan.outcomes[p.item_id];
      return submitted?.state === "done" && !submitted.stale;
    })) return null;
  return outcome;
}
/** Единственное вычисление состояния плана — по нему живут и клиент, и промпт
 *  роли, и допуск следующего пункта. Чистая функция: без БД. */
const terminalOutcome = (outcome: ChatPlanOutcome | null): boolean => outcome?.state === "done" || outcome?.state === "cancelled";
export function chatPlanViewOf(plan: ChatWorkPlan): ChatPlanView {
  const items: ChatPlanViewItem[] = [];
  let currentItemId: string | null = null;
  let pendingCandidate: ChatWorkPlan["items"][number] | null = null;
  const advisory = advisoryChatPlan(plan.role_id);
  const available = plan.items.filter(item => {
    const outcome = acceptedOutcome(plan,item.id);
    return !terminalOutcome(outcome) && (!advisory || outcome?.state !== "blocked");
  });
  pendingCandidate = advisory ? available.find(item=>item.state==="in_progress") ?? available[0] ?? null : available[0] ?? null;
  const storedStatus: ChatPlanStatus =
    plan.status === "stopped" ? "stopped" : plan.status === "finished" ? "finished" : "active";
  const obviousFinished = plan.items.length > 0 && plan.items.every((item) => terminalOutcome(acceptedOutcome(plan, item.id)));
  const status: ChatPlanStatus = storedStatus !== "active" ? storedStatus : obviousFinished ? "finished" : "active";
  if (status === "active") currentItemId = pendingCandidate?.id ?? null;
  else if (status === "stopped") currentItemId = null;

  for (const item of plan.items) {
    const outcome = acceptedOutcome(plan, item.id);
    let state: ChatPlanItemState = "pending";
    if (outcome?.state === "done") state = "done";
    else if (outcome?.state === "cancelled") state = "stopped";
    else if (outcome?.state === "blocked") state = "blocked";
    else if (outcome?.state === "unclosed" && !advisory) state = "unclosed";
    else if (status === "stopped" && item.id === pendingCandidate?.id) state = "stopped";
    else if (status === "active" && item.id === currentItemId) state = "in_progress";
    items.push({
      id: item.id,
      title: item.title,
      state,
      ...(outcome?.state === "done" ? { result: advisoryChatPlan(plan.role_id) ? conciseResult(outcome.result ?? null) : outcome.result ?? null } : {}),
      ...(outcome?.state === "blocked" ? { block_reason: outcome.reason ?? outcome.block_type ?? null } : {}),
      ...(outcome?.state === "cancelled" ? { cancelled:true, block_reason:outcome.reason ?? null } : {}),
      ...(outcome?.marked_by ? { marked_by: outcome.marked_by } : {}),
    });
  }
  return {
    chat_id: plan.chat_id,
    role_id: plan.role_id,
    revision: plan.revision,
    status,
    stop_reason: plan.stop_reason,
    stopped_at: plan.stopped_at,
    current_item_id: currentItemId,
    items,
    updated_at: plan.updated_at,
  };
}
/** One projection for Assistant-facing context/tools. Installed clients still decode stopped+cancelled. */
export function chatPlanModelView(view:ChatPlanView) {
  return {...view,items:view.items.map(item=>item.cancelled?{...item,state:"cancelled" as const,reason:item.block_reason}:item)};
}
export function chatPlanView(chatId: string, roleId: string): ChatPlanView | null {
  const plan = readChatWorkPlan(chatId, roleId);
  return plan ? chatPlanViewOf(plan) : null;
}
/** Правило «done ставит сервер»: пункт считается сданным, только если по нему
 *  есть принятая сдача. Заявка `done` без сдачи — повод отклонить запись плана. */
function normalizePlanItems(plan: ChatWorkPlan | null, items: WorkPlanItem[]): WorkPlanItem[] {
  const current = plan ? chatPlanViewOf(plan).current_item_id : items[0]?.id ?? null;
  return items.map((item) => {
    const outcome = plan ? acceptedOutcome(plan, item.id) : null;
    if (outcome?.state === "done") return { ...item, state: "done" as const };
    return { ...item, state: item.id === current ? ("in_progress" as const) : ("pending" as const) };
  });
}
/** Почему новую запись плана нельзя принять. Коды — из контракта §3.2. */
export type ChatPlanWriteError =
  | "revision_conflict"
  | "item_not_started"
  | "item_not_submitted"
  | "current_item_locked"
  | "item_locked";
export class ChatPlanWriteRejection extends Error {
  constructor(public code: ChatPlanWriteError, message: string, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}
export type SaveChatWorkPlanOptions = {
  sourceMessageId?: string | null;
  /** An omitted revision on a verified serial Assistant turn can use the current revision. */
  useCurrentRevision?: boolean;
  defer?: { item_id: string; prerequisite_id: string; reason: string };
};

/** Both strict and advisory policies persist one canonical plan and outcome ledger. */
function persistChatPlan(chatId:string,roleId:string,revision:number,items:WorkPlanItem[],now:string,
  status:ChatPlanStatus,sourceMessageId:string|null,outcomes:ChatPlanOutcomes,resetCycle:boolean):ChatWorkPlan {
  db.prepare(`INSERT INTO chat_work_plans(chat_id,role_id,revision,items_json,updated_at,status,stop_reason,stopped_at,source_message_id,outcomes_json)
      VALUES(?,?,?,?,?,?,NULL,NULL,?,?) ON CONFLICT(chat_id,role_id) DO UPDATE SET revision=excluded.revision,items_json=excluded.items_json,
      updated_at=excluded.updated_at,status=excluded.status,stop_reason=NULL,stopped_at=NULL,source_message_id=excluded.source_message_id,outcomes_json=excluded.outcomes_json`)
    .run(chatId,roleId,revision,JSON.stringify(items),now,status,sourceMessageId,JSON.stringify(outcomes));
  if(resetCycle)db.prepare("UPDATE chat_work_plans SET action_budget_json=?,cycle_json='{}' WHERE chat_id=? AND role_id=?").run("{}",chatId,roleId);
  const link=planLinkOf(chatId,roleId);
  if(link)db.prepare("UPDATE chat_work_plans SET parent_role_id=?,question_id=? WHERE chat_id=? AND role_id=?").run(link.parentRoleId,link.questionId,chatId,roleId);
  return readChatWorkPlan(chatId,roleId)!;
}

export function saveChatWorkPlan(
  chatId: string,
  roleId: string,
  revision: number,
  items: WorkPlanItem[],
  options: SaveChatWorkPlanOptions = {},
): ChatWorkPlan {
  return db.transaction(() => {
    const deliveryChatId=chatId;
    const existing = readChatWorkPlan(chatId, roleId);
    chatId = existing?.chat_id ?? chatPlanRootId(chatId);
    const existingView = existing ? chatPlanViewOf(existing) : null;
    // Остановленный или закрытый план заменяется новым: без сверки revision,
    // с чистыми записями сдач. Старый план не возобновляется (контракт §3.2 п.6).
    const replaceable = !!existing && (existingView!.status !== "active" || isWorkPlanFinished(existing.items));
    const advisoryDelivery=advisoryChatPlan(roleId)&&options.sourceMessageId?chatDeliveryRow(deliveryChatId,roleId,options.sourceMessageId):null;
    if (advisoryDelivery && options.useCurrentRevision) revision=existing?.revision??0;
    if (!replaceable && (existing?.revision ?? 0) !== revision)
      throw new ChatPlanWriteRejection("revision_conflict", "План уже обновлён: прочитай его заново и возьми свежий revision", {
        current: existingView,
      });

    if(advisoryChatPlan(roleId)&&!advisoryDelivery&&items.some(i=>i.state==="cancelled"||i.state==="blocked"))
      throw new ChatItemSubmitError({code:"run_stale",status:409,message:"Для отмены или блокировки нужен действующий ход Помощника"});
    if (advisoryDelivery && options.sourceMessageId) {
      // The advisory checklist is not an execution gate. Store one atomic revision,
      // including accepted outcomes; retain removed open items as audit receipts.
      const source=options.sourceMessageId;
      const delivery=advisoryDelivery;
      if(!delivery || !["picked","done"].includes(delivery.status) ||
         delivery.session_generation < currentChatGeneration(deliveryChatId,roleId))
        throw new ChatItemSubmitError({code:"run_stale",status:409,message:"Запись плана из устаревшего хода отклонена"});
      if(existing?.stop_reason==="owner_stop" && existing.source_message_id===source)
        throw new ChatItemSubmitError({code:"plan_stopped",status:409,message:"План остановил владелец"});
      const now=new Date().toISOString();
      const nextRevision=(existing?.revision??0)+1;
      const outcomes:ChatPlanOutcomes=existing && !replaceable ? {...existing.outcomes} : {};
      const record=(id:string,title:string,state:"done"|"blocked"|"cancelled",result:string|null,reason:string|null,warnings:string[])=>{
        outcomes[id]={state,item_title:title,source_message_id:source,procedure_warnings:warnings,
          result,reason,block_type:state==="blocked"?"transient":null,submitted_at:now,
          submission_id:`${delivery.id}:${id}:${state}`,session_generation:delivery.session_generation,
          plan_revision:nextRevision,stale:false};
      };
      const incoming=new Set(items.map(item=>item.id));
      for(const old of existing && !replaceable ? existing.items : []) {
        if(!incoming.has(old.id) && !terminalOutcome(acceptedOutcome(existing!,old.id)))
          record(old.id,old.title,"cancelled",null,"Пункт убран из актуального плана",
            ["Пункт исключён без явного пояснения отмены."]);
      }
      const nextItems=items.map(({result,reason,...item})=>{
        const prior=outcomes[item.id];
        if(prior && !prior.stale && terminalOutcome(prior)) {
          const title=existing?.items.find(old=>old.id===item.id)?.title??prior.item_title??item.title;
          return {...item,title,state:prior.state==="done"?"done" as const:"cancelled" as const};
        }
        if(item.state==="done") {
          const note=(result??"").trim();
          record(item.id,item.title,"done",note,null,note?[]:["Пункт отмечен выполненным без пояснения результата."]);
        } else if(item.state==="cancelled") {
          const why=(reason??result??"").trim();
          record(item.id,item.title,"cancelled",null,why||null,why?[]:["Пункт отменён без пояснения причины."]);
        } else if(item.state==="blocked") {
          const why=(reason??result??"").trim();
          if(!prior || prior.stale || prior.state!=="blocked" || why)
            record(item.id,item.title,"blocked",null,why||null,why?[]:["Пункт заблокирован без пояснения причины."]);
        } else if(item.state==="in_progress" && prior && !prior.stale && ["blocked","unclosed"].includes(prior.state)) {
          delete outcomes[item.id];
        }
        return {...item,state:item.state};
      });
      const finished=nextItems.length>0&&nextItems.every(item=>terminalOutcome(outcomes[item.id]&&!outcomes[item.id].stale?outcomes[item.id]:null));
      const stored=persistChatPlan(chatId,roleId,nextRevision,nextItems,now,finished?"finished":"active",
        existing&&!replaceable?existing.source_message_id:source,outcomes,!existing||replaceable);
      for(const [id,outcome] of Object.entries(outcomes)) if(outcome.plan_revision===nextRevision && outcome.state==="done")
        db.prepare("UPDATE chat_plan_hints SET submitted_after=1,submitted_at=? WHERE chat_id=? AND role_id=? AND item_id=? AND submitted_after IS NULL").run(now,chatId,roleId,id);
      return stored;
    }

    let nextItems = items.map(({result,...item}) => item);
    if (existing && !replaceable) {
      const view = existingView!;
      const incoming = new Map(items.map((item) => [item.id, item]));
      for (const item of view.items) {
        const given = incoming.get(item.id);
        const locked = item.state === "done" || item.state === "blocked" || item.state === "in_progress";
        if (!given) {
          if (item.state === "in_progress")
            throw new ChatPlanWriteRejection("current_item_locked", "Текущий пункт нельзя удалить: сдай его или останови план", {
              current_item_id: view.current_item_id,
            });
          if (locked)
            throw new ChatPlanWriteRejection("item_locked", "Начатый пункт нельзя удалить или переименовать", { item_id: item.id });
          continue;
        }
        if (locked && given.title.trim() !== item.title)
          throw new ChatPlanWriteRejection(
            item.state === "in_progress" ? "current_item_locked" : "item_locked",
            "Начатый пункт нельзя удалить или переименовать",
            { item_id: item.id },
          );
      }
      for (const item of items) {
        if (!existing.items.some((old) => old.id === item.id) && item.state === "done")
          throw new ChatPlanWriteRejection("item_not_submitted", "Пункт закрывает сервер: сдай результат, а не помечай пункт done", {
            item_id: item.id,
          });
        if (item.state === "done" && acceptedOutcome(existing, item.id)?.state !== "done")
          throw new ChatPlanWriteRejection("item_not_submitted", "Пункт закрывает сервер: сдай результат, а не помечай пункт done", {
            item_id: item.id,
          });
      }
      // Порядок будущих пунктов можно менять, но первый несданный остаётся
      // тем же: иначе перестановка или вставка обходила бы обязательную сдачу.
      for (let index = 0; index < existing.items.length; index++) {
        const item = existing.items[index];
        if (acceptedOutcome(existing, item.id)?.state === "done" && items[index]?.id !== item.id)
          throw new ChatPlanWriteRejection("item_locked", "Сданные пункты нельзя переставлять", { item_id: item.id });
      }
      const nextCurrent = items.find(item => acceptedOutcome(existing, item.id)?.state !== "done")?.id ?? null;
      if (nextCurrent !== view.current_item_id) {
        const defer = options.defer;
        const blocked = view.current_item_id ? acceptedOutcome(existing, view.current_item_id) : null;
        const currentIndex = items.findIndex(item => item.id === view.current_item_id);
        const prerequisiteIndex = items.findIndex(item => item.id === nextCurrent);
        if (!defer || defer.item_id !== view.current_item_id || defer.prerequisite_id !== nextCurrent
          || typeof defer.reason !== "string" || !defer.reason.trim()
          || blocked?.state !== "blocked" || currentIndex !== prerequisiteIndex + 1
          || acceptedOutcome(existing, nextCurrent!)?.state === "blocked")
          throw new ChatPlanWriteRejection("current_item_locked", "Перестановка требует blocked пункта, непосредственной предпосылки и причины", {current_item_id: view.current_item_id});
        existing.outcomes[defer.item_id] = { ...blocked, prerequisites: [
          ...(blocked.prerequisites ?? []),
          { item_id: defer.prerequisite_id, reason: defer.reason.trim(), revision: revision + 1 },
        ] };
      } else if (options.defer) {
        throw new ChatPlanWriteRejection("current_item_locked", "Предпосылка должна стать текущим пунктом");
      }
      nextItems = normalizePlanItems({ ...existing, items:nextItems }, nextItems);
    } else {
      for (const item of items) {
        if (item.state === "done")
          throw new ChatPlanWriteRejection("item_not_submitted", "Пункт закрывает сервер: сдай результат, а не помечай пункт done", {
            item_id: item.id,
          });
      }
      nextItems = normalizePlanItems(null, nextItems);
    }

    const nextRevision = (existing?.revision ?? 0) + 1;
    const now = new Date().toISOString();
    const outcomes=existing&&!replaceable?existing.outcomes:{};
    const sourceMessageId=replaceable||!existing?(options.sourceMessageId??null):existing.source_message_id;
    return persistChatPlan(chatId,roleId,nextRevision,nextItems,now,"active",sourceMessageId,outcomes,!existing||replaceable);

  })();
}
/** «Новая сессия» роли в чате начинает и план с чистого листа. */
export function clearChatWorkPlan(chatId: string, roleId: string): void {
  const root=chatPlanRootId(chatId);
  db.prepare("DELETE FROM chat_work_plans WHERE role_id=? AND chat_id IN (SELECT id FROM chats WHERE id=? OR COALESCE(branch_of_chat_id,parent_chat_id)=?)").run(roleId,root,root);
}

/** Живая доставка хода (чат, роль): по ней сервер узнаёт поколение и то, что
 *  сдача пришла из настоящего хода, а не из позднего ответа. */
export type ChatDeliveryState = "saved" | "accepted" | "queued" | "stale";
export function chatDeliveryRow(chatId: string, roleId: string, messageId?: string | null): {
  id: string;
  delivery_id: string;
  message_id: string | null;
  status: string;
  session_generation: number;
} | null {
  const row = messageId
    ? db
        .prepare("SELECT id,delivery_id,message_id,status,session_generation FROM chat_message_queue WHERE chat_id=? AND role_id=? AND message_id=? ORDER BY created_at DESC LIMIT 1")
        .get(chatId, roleId, messageId)
    : db
        .prepare("SELECT id,delivery_id,message_id,status,session_generation FROM chat_message_queue WHERE chat_id=? AND role_id=? ORDER BY created_at DESC LIMIT 1")
        .get(chatId, roleId);
  return (row as any) ?? null;
}
/** Поколение пары (чат, роль) — тот же счётчик, что и у очереди доставки.
 *  Источник один: иначе сдача пункта сравнивала бы с «поколением 0» против
 *  записанного «поколения 1» и поздний ответ проходил как свежий
 *  (карточка b504958a, доработка D1). */
export function chatSessionGeneration(chatId: string, roleId: string): number {
  return currentChatGeneration(chatId, roleId);
}
/** Различение «сообщение сохранено» и «передано исполнителю» (контракт §10):
 *  считается по очереди доставки, отдельного хранилища нет. */
export function chatDeliveryStateOf(chatId: string, roleId: string, messageId: string): ChatDeliveryState {
  const row = chatDeliveryRow(chatId, roleId, messageId);
  if (!row) return "saved";
  if (row.status === "superseded" || row.status === "failed") return "stale";
  if (row.status === "picked") return "accepted";
  if (row.status === "done") return "accepted";
  if (row.status === "pending") return "queued";
  return "saved";
}

export type ChatItemSubmitInput = {
  chatId: string;
  roleId: string;
  itemId: string;
  result?: string | null;
  outcome: "done" | "blocked" | "cancelled";
  blockType?: ChatBlockType | null;
  reason?: string | null;
  /** Сообщение, из которого пришла сдача: по нему находится доставка. */
  messageId?: string | null;
  /** Кто сдаёт вместо роли: вызвавшая роль (по плану вложенной роли) или владелец через виджет. */
  markedBy?: string | null;
};
export type ChatItemSubmitRejection = {
  code:
    | "chat_plan_missing"
    | "plan_stopped"
    | "item_not_current"
    | "item_already_done"
    | "item_unknown"
    | "not_caller"
    | "result_required"
    | "block_type_required"
    | "run_stale";
  message: string;
  status: number;
  extra?: Record<string, unknown>;
};
export class ChatItemSubmitError extends Error {
  constructor(public rejection: ChatItemSubmitRejection) {
    super(rejection.message);
  }
}
export type ChatItemSubmitResult = {
  plan_revision: number;
  item: ChatPlanViewItem;
  current_item_id: string | null;
  next_item: ChatPlanViewItem | null;
  status: ChatPlanStatus;
  idempotent: boolean;
  view: ChatPlanView;
};

/** Явная сдача текущего пункта (контракт §5). Принимается только в живом ходе
 *  роли в этом чате: поздний ответ остановленного или устаревшего хода пункт не
 *  двигает. Ключ идемпотентности выводит сервер, а не модель. */
export function submitChatWorkItem(input: ChatItemSubmitInput): ChatItemSubmitResult {
  return db.transaction(() => {
    const plan = readChatWorkPlan(input.chatId, input.roleId);
    if (!plan)
      throw new ChatItemSubmitError({ code: "chat_plan_missing", status: 409, message: "Сначала заведи чек-лист: план не найден" });
    const view = chatPlanViewOf(plan);
    const byOther = !!input.markedBy && input.markedBy !== input.roleId;
    const advisory = advisoryChatPlan(input.roleId) && !byOther;
    if(input.outcome==="cancelled"&&!advisory) throw new ChatItemSubmitError({code:"result_required",status:400,message:"Отмена доступна только в собственном плане Помощника"});
    if (byOther && !input.markedBy!.startsWith("owner:") && plan.parent_role_id !== input.markedBy)
      throw new ChatItemSubmitError({ code: "not_caller", status: 403, message: "Пункт чужого плана сдаёт только роль, которая позвала эту роль" });
    // A repeat on a terminal advisory item returns the actual receipt instead
    // of forcing another model request. It cannot change a cancelled to done.
    const accepted=acceptedOutcome(plan,input.itemId);
    if(advisory && terminalOutcome(accepted) && view.items.some(i=>i.id===input.itemId)) {
      const delivery=chatDeliveryRow(input.chatId,input.roleId,input.messageId);
      if(delivery && ["picked","done"].includes(delivery.status)&&delivery.session_generation>=currentChatGeneration(input.chatId,input.roleId))
        return {plan_revision:plan.revision,item:view.items.find(i=>i.id===input.itemId)!,current_item_id:view.current_item_id,
          next_item:view.items.find(i=>i.id===view.current_item_id)??null,status:view.status,idempotent:true,view};
    }
    // A stopped or finished plan cannot accept new submissions.
    if (view.status !== "active")
      throw new ChatItemSubmitError({
        code: "plan_stopped",
        status: 409,
        message: `План закрыт${plan.stop_reason ? ` (${plan.stop_reason})` : ""}: новые пункты не принимаются`,
        extra: { stop_reason: plan.stop_reason },
      });
    if (!plan.items.some((item) => item.id === input.itemId))
      throw new ChatItemSubmitError({
        code: "item_unknown",
        status: 409,
        message: "Такого пункта в плане нет",
        extra: { current_item_id: view.current_item_id },
      });
    const result = (input.result ?? "").trim();
    if (input.outcome === "done" && !advisory && (!result || result.length > 400))
      throw new ChatItemSubmitError({
        code: "result_required",
        status: 400,
        message: "Для сдачи нужен result: 1–2 предложения (до 400 символов)",
      });
    if (input.outcome === "blocked" && !input.blockType && !advisory)
      throw new ChatItemSubmitError({
        code: "block_type_required",
        status: 400,
        message: "Для блокировки нужен block_type: dependency | needs_input | capability | transient",
      });

    const delivery = chatDeliveryRow(input.chatId, input.roleId, input.messageId ?? undefined);
    const generation = delivery ? delivery.session_generation : null;
    const submissionId = `${delivery?.id ?? "no_delivery"}:${input.itemId}:${input.outcome}`;
    // Повтор той же сдачи — идемпотентен даже когда текущим стал следующий
    // пункт: иначе восстановление после рестарта получило бы отказ вместо
    // прежнего результата (контракт §5.3, п.4).
    const previous = plan.outcomes[input.itemId];
    if (previous && !previous.stale && terminalOutcome(previous)) {
      if (previous.submission_id === submissionId || (advisory && previous.state===input.outcome && generation===currentChatGeneration(input.chatId,input.roleId) && ["picked","done"].includes(delivery?.status??""))) {
        return {
          plan_revision: plan.revision,
          item: view.items.find((i) => i.id === input.itemId)!,
          current_item_id: view.current_item_id,
          next_item: (advisory ? view.items.find(i=>i.id===view.current_item_id) : view.items.find((i) => i.state === "pending" || i.state === "in_progress")) ?? null,
          status: view.status,
          idempotent: true,
          view,
        };
      }
      throw new ChatItemSubmitError({
        code: "item_already_done",
        status: 409,
        message: previous.state==="cancelled" ? "Пункт отменён: не выполняй его повторно" : "Пункт уже сдан",
        extra: { current_item_id: view.current_item_id },
      });
    }
    if (view.current_item_id !== input.itemId && !advisory)
      throw new ChatItemSubmitError({
        code: "item_not_current",
        status: 409,
        message: "Сдавать можно только текущий пункт: прямой переход через несданный пункт не допускается",
        extra: { current_item_id: view.current_item_id },
      });

    const live = delivery?.status === "picked" || delivery?.status === "done" || byOther || (!delivery && !!planLinkOf(plan.chat_id, input.roleId));
    const currentGeneration = chatSessionGeneration(input.chatId, input.roleId);
    const stale = !live || (generation !== null && currentGeneration > generation);
    const now = new Date().toISOString();
    const procedureWarnings = advisory && input.outcome === "done" ? [
      ...(view.current_item_id !== input.itemId ? ["Пункт сдан вне очереди; текущий пункт оставался открытым."] : []),
      ...(!result ? ["Пункт отмечен выполненным без пояснения результата."] : []),
    ] : advisory && input.outcome === "cancelled" && !(input.reason??"").trim() ? ["Пункт отменён без пояснения причины."]
      : advisory && input.outcome === "blocked" ? [
        ...(!input.blockType?["Тип блокировки не указан, сохранена временная блокировка."]:[]),
        ...(!(input.reason??"").trim()?["Пункт заблокирован без пояснения причины."]:[]),
      ] : [];
    const outcomes: ChatPlanOutcomes = {
      ...plan.outcomes,
      [input.itemId]: {
        state: input.outcome,
        ...(advisory ? {source_message_id:delivery?.message_id ?? input.messageId ?? null,item_title:plan.items.find(i=>i.id===input.itemId)?.title,procedure_warnings:procedureWarnings} : {}),
        ...(byOther ? { marked_by: input.markedBy } : {}),
        result: input.outcome === "done" ? result : null,
        block_type: input.outcome === "blocked" ? (input.blockType ?? (advisory?"transient":null)) : null,
        reason: (input.reason ?? null) || null,
        submitted_at: now,
        submission_id: submissionId,
        session_generation: generation,
        plan_revision: plan.revision + 1,
        stale,
      },
    };
    if (stale) {
      // Поздний ответ старого запуска виден, но ничего не двигает.
      db.prepare("UPDATE chat_work_plans SET outcomes_json=?,updated_at=? WHERE chat_id=? AND role_id=?")
        .run(JSON.stringify(outcomes), now, plan.chat_id, input.roleId);
      throw new ChatItemSubmitError({
        code: "run_stale",
        status: 409,
        message: "Сдача пришла из устаревшего или уже закрытого хода: состояние пункта не меняется",
        extra: { current_item_id: view.current_item_id },
      });
    }

    const nextItems=advisory?plan.items.map(item=>item.id===input.itemId?{...item,state:input.outcome}:item):plan.items;
    const nextPlan: ChatWorkPlan = { ...plan, items:nextItems, revision: plan.revision + 1, outcomes, updated_at: now };
    const nextView = chatPlanViewOf(nextPlan);
    const finished = nextView.status === "finished";
    db.prepare("UPDATE chat_work_plans SET revision=?,items_json=?,outcomes_json=?,updated_at=?,status=?,stopped_at=NULL,stop_reason=NULL WHERE chat_id=? AND role_id=?")
      .run(nextPlan.revision, JSON.stringify(nextItems), JSON.stringify(outcomes), now, finished ? "finished" : "active", plan.chat_id, input.roleId);
    if (input.outcome === "done")
      db.prepare("UPDATE chat_plan_hints SET submitted_after=1,submitted_at=? WHERE chat_id=? AND role_id=? AND item_id=? AND submitted_after IS NULL").run(now, plan.chat_id, input.roleId, input.itemId);
    const stored = readChatWorkPlan(input.chatId, input.roleId)!;
    const storedView = chatPlanViewOf(stored);
    return {
      plan_revision: stored.revision,
      item: storedView.items.find((i) => i.id === input.itemId)!,
      current_item_id: storedView.current_item_id,
      next_item: (advisory ? storedView.items.find(i=>i.id===storedView.current_item_id) : storedView.items.find((i) => i.state === "in_progress" || i.state === "pending")) ?? null,
      status: storedView.status,
      idempotent: false,
      view: storedView,
    };
  })();
}

/** Находки о ходе работы: они не отменяют принятую сдачу. */
export function chatPlanProcedureFindings(chatId:string,roleId:string,sourceId:string):string[] {
  if(!advisoryChatPlan(roleId))return [];
  const plan=readChatWorkPlan(chatId,roleId);
  if(!plan)return [];
  return Object.entries(plan.outcomes).flatMap(([id,outcome])=>{
    if(outcome.stale||outcome.source_message_id!==sourceId)return [];
    const title=plan.items.find(item=>item.id===id)?.title??outcome.item_title??id;
    return (outcome.procedure_warnings??[]).map(warning=>`«${title}»: ${warning}`);
  });
}

/** Стоп плана: план сразу ЗАКРЫВАЕТСЯ, а не висит остановленным
 *  (владелец 11.11.2026: «пусть сервер их не стопорит, а закрывает сразу, чтобы
 *  они не маячили и мусор не создавали»). Причина и время закрытия
 *  сохраняются в stop_reason/stopped_at для истории. Закрытый план сдачи не
 *  принимает и полоску над лентой не занимает; продолжить можно только новым
 *  планом — он заменит закрытый без сверки revision. */
export function stopChatWorkPlan(
  chatId: string,
  roleId: string,
  reason: ChatPlanStopReason = "owner_stop",
): ChatPlanView | null {
  return db.transaction(() => {
    const plan = readChatWorkPlan(chatId, roleId);
    if (!plan) return null;
    chatId = plan.chat_id;
    const view = chatPlanViewOf(plan);
    if (view.status !== "active") return view;
    const now = new Date().toISOString();
    db.prepare("UPDATE chat_work_plans SET status='finished',stop_reason=?,stopped_at=?,revision=?,updated_at=? WHERE chat_id=? AND role_id=?")
      .run(reason, now, plan.revision + 1, now, chatId, roleId);
    return chatPlanView(chatId, roleId);
  })();
}

/** Исчерпан настроенный предел, но ход ещё можно продолжить: текущий пункт
 *  становится `blocked` с причиной. Ставит сервер, а не модель — иначе
 *  исчерпание бюджета выглядело бы как «роль забыла отметку» (контракт §7). */
export function markChatItemBlockedByServer(
  chatId: string,
  roleId: string,
  reason: string,
  blockType: ChatBlockType = "transient",
): boolean {
  return db.transaction(() => {
    const plan = readChatWorkPlan(chatId, roleId);
    if (!plan) return false;
    chatId = plan.chat_id;
    const view = chatPlanViewOf(plan);
    if (view.status !== "active" || !view.current_item_id) return false;
    const current = view.items.find((item) => item.id === view.current_item_id)!;
    if (current.state === "blocked") return false;
    const now = new Date().toISOString();
    const outcomes: ChatPlanOutcomes = {
      ...plan.outcomes,
      [current.id]: {
        state: "blocked",
        result: null,
        block_type: blockType,
        reason,
        submitted_at: now,
        submission_id: `server:${current.id}:blocked:${now}`,
        session_generation: null,
        plan_revision: plan.revision + 1,
        stale: false,
      },
    };
    db.prepare("UPDATE chat_work_plans SET revision=?,outcomes_json=?,updated_at=? WHERE chat_id=? AND role_id=?")
      .run(plan.revision + 1, JSON.stringify(outcomes), now, chatId, roleId);
    return true;
  })();
}

/** Плана нет: правило про чек-лист на этот ход (владелец 25.10.2026).
 *  25.10.2026 (контракт §4): «3–7 этапов» перестало быть обязательным
 *  минимумом — простая работа может быть одним пунктом. */
export const CHAT_PLAN_MISSING_PROMPT =
  "ЧЕК-ЛИСТ В ЧАТЕ: плана на эту сессию пока нет. Если поручение требует работы — ПЕРВЫМ действием заведи его через taskflow_work_plan: один пункт для простой работы, несколько — когда частей действительно несколько; у каждого понятно, что считается сделанным, ровно один in_progress. Сервер сам читает твой план, выдаёт текущий пункт и закрывает план, когда все пункты сданы. Для простого вопроса или короткого ответа план не нужен.";

/** Текст серверного ведения по чатовому представлению плана. Чистая функция:
 *  без БД и без состояния — так её видно в тесте. Пустая строка = плана нет
 *  либо он закрыт целиком. */
export function chatWorkPlanPromptText(view: ChatPlanView | null): string {
  if (!view || !view.items.length) return CHAT_PLAN_MISSING_PROMPT;
  if (view.status === "finished") return "";
  const mark = (item: ChatPlanViewItem) =>
    item.cancelled ? "× отменён" : item.state === "done" ? "✓" : item.state === "blocked" ? "⊘" : item.state === "stopped" ? "■" : item.id === view.current_item_id ? "▶" : "•";
  const list = view.items.map((item) => `${mark(item)} ${item.title}`).join("\n");
  if (view.status === "stopped") {
    const reason = view.stop_reason === "budget_exhausted" ? "исчерпан бюджет" : view.stop_reason === "owner_stop" ? "остановил владелец" : view.stop_reason ?? "остановлен";
    return [
      `ТВОЙ ЧЕК-ЛИСТ В ЧАТЕ ОСТАНОВЛЕН (${reason}, revision ${view.revision}):`,
      list,
      "",
      "Следующие пункты не начинай: остановленный план сдачи не принимает. Покажи владельцу, что сделано и на чём работа остановлена. Продолжить можно только новым планом.",
    ].join("\n");
  }
  const current = view.items.find((item) => item.id === view.current_item_id);
  if (!current) return advisoryChatPlan(view.role_id) ? `ЧЕК-ЛИСТ (revision ${view.revision}):\n${list}\nОткрытых готовых к работе пунктов нет; при новом поручении обнови план, отменённые не возобновляй.` : CHAT_PLAN_MISSING_PROMPT;
  const blocked = current.state === "blocked";
  if(advisoryChatPlan(view.role_id))return [
    `ТВОЙ ЧЕК-ЛИСТ (revision ${view.revision}):`,list,
    `Рекомендуемый следующий пункт: ${current.id}. Сдавай готовый пункт с его id: taskflow_work_item_submit {item_id:"${current.id}",result:"что сделано"}. Порядок свободный: укажи in_progress у нужного пункта и переставь список. Отменённое отмечай cancelled с причиной, не done. Отклонения проверяются после ответа.`,
    "Итог желательно до 400 символов; длинный сохраняется полностью, повторная сдача не нужна. При блокировке укажи outcome blocked, block_type и причину. Остановленный план не продолжай.",
  ].join("\n");
  return [
    `ТВОЙ ЧЕК-ЛИСТ В ЧАТЕ (его ведёт сервер, revision ${view.revision}):`,
    list,
    "",
    blocked
      ? `Текущий пункт — «${current.title}» (id ${current.id}) — заблокирован: жди ответа и не начинай следующий.`
      : `Текущий пункт — «${current.title}» (id ${current.id}). Работай по нему, остальные не бери.`,
    "- пункт — законченный результат, а не вызов инструмента: несколько инструментов внутри одного пункта нового запуска не требуют;",
    `- закончил пункт — сдай его: taskflow_work_item_submit с item_id ${current.id} и result (1–2 предложения, что сделано). Следующий пункт сервер выдаст только после сдачи;`,
    "- result — не длиннее 400 символов, иначе сервер откажет: подробности и перечни — комментарием в чат или документом (`taskflow_doc_write`), в result только суть;",
    `- если пункт заблокирован — сдай его с outcome blocked и block_type (dependency | needs_input | capability | transient);`,
    `- добавить пункт в конец или поправить ещё не начатый можно через taskflow_work_plan с полным списком и base_revision ${view.revision}; сданный пункт и текущий не переименовать и не удалить;`,
    "- по ходу пиши владельцу коротко, что делаешь и что вышло по пункту.",
  ].join("\n");
}

/** Что сервер подкладывает роли в начало чатового хода: текущий пункт её плана. */
export function chatWorkPlanPrompt(chatId: string, roleId: string): string {
  const view=chatPlanView(chatId, roleId);
  if(advisoryChatPlan(roleId) && (!view||!view.items.length))
    return "Чек-лист Помощника необязателен: для многошаговой работы заведи его, для короткого ответа не нужен. При новом поручении не тащи старые отменённые пункты.";
  return chatWorkPlanPromptText(view);
}

/** Пункт, который роль обязана сдать: план активен, текущий пункт ни сдан, ни заблокирован, ни помечен. */
export function openChatPlanItem(chatId: string, roleId: string): ChatPlanViewItem | null {
  const plan = readChatWorkPlan(chatId, roleId);
  if (!plan) return null;
  const view = chatPlanViewOf(plan);
  if (view.status !== "active" || !view.current_item_id) return null;
  const item = view.items.find((i) => i.id === view.current_item_id);
  return item && (item.state === "in_progress" || item.state === "pending") ? item : null;
}

/** Роль закончила ход, не сдав пункт: сервер ставит отметку «не закрыт ролью». План выполненным не считается. */
export function markChatItemUnclosed(chatId: string, roleId: string, itemId: string): boolean {
  return db.transaction(() => {
    const plan = readChatWorkPlan(chatId, roleId);
    if (!plan) return false;
    const view = chatPlanViewOf(plan);
    if (view.status !== "active" || view.current_item_id !== itemId) return false;
    const now = new Date().toISOString();
    const outcomes: ChatPlanOutcomes = {
      ...plan.outcomes,
      [itemId]: {
        state: "unclosed", result: null, block_type: null, reason: "не закрыт ролью",
        submitted_at: now, submission_id: `server:${itemId}:unclosed:${now}`, session_generation: null,
        plan_revision: plan.revision + 1, stale: false,
      },
    };
    db.prepare("UPDATE chat_work_plans SET revision=?,outcomes_json=?,updated_at=? WHERE chat_id=? AND role_id=?")
      .run(plan.revision + 1, JSON.stringify(outcomes), now, plan.chat_id, roleId);
    return true;
  })();
}

export type ChatPlanProgress = { done: number; total: number; blocked: number; unclosed: number };
export type ChatPlanNode = ChatPlanView & {
  parent_role_id: string | null;
  question_id: string | null;
  progress: ChatPlanProgress;
  children: ChatPlanNode[];
};
const progressOf = (view: ChatPlanView): ChatPlanProgress => ({
  done: view.items.filter((i) => i.state === "done").length,
  total: view.items.length,
  blocked: view.items.filter((i) => i.state === "blocked").length,
  unclosed: view.items.filter((i) => i.state === "unclosed").length,
});
/** Планы чата вложенно: план вызвавшей роли, внутри — планы вызванных ролей (children). */
export function chatPlanTree(chatId: string): { flat: Array<ChatPlanView & { parent_role_id: string | null; question_id: string | null; progress: ChatPlanProgress }>; tree: ChatPlanNode[] } {
  const plans = readChatWorkPlans(chatId);
  const nodes = plans.map((plan) => ({
    ...chatPlanViewOf(plan), parent_role_id: plan.parent_role_id, question_id: plan.question_id, progress: progressOf(chatPlanViewOf(plan)), children: [] as ChatPlanNode[],
  }));
  const byRole = new Map(nodes.map((n) => [n.role_id, n]));
  const roots: ChatPlanNode[] = [];
  for (const node of nodes) {
    const parent = node.parent_role_id ? byRole.get(node.parent_role_id) : undefined;
    if (parent && parent !== node) parent.children.push(node); else roots.push(node);
  }
  return { flat: nodes.map(({ children: _c, ...rest }) => rest), tree: roots };
}
