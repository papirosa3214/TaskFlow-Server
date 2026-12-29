import { Type } from "typebox";
import db from "../db.js";
import { questionById, questionByMessageId, type AnswerPayload } from "../lib/chatQuestions.js";
import { approvedGoalDraft, goalClarificationAnswers, goalClarificationID, holdsClarifiedTurn } from "../lib/chatGeoClarification.js";
import { readChatWorkPlan, stopChatWorkPlan } from "../lib/subtaskWorkPlan.js";
import { roomAudience } from "../lib/chatAudience.js";
import { broadcastToUsers } from "../ws.js";
import type { Tool } from "./universalTaskflow.js";
import { GOAL_FIELDS, GOAL_LABELS } from "../lib/goalPlanDraft.js";
import { appendReviewEvidence, reviewEvidenceKey, type ReviewEvidence } from "../lib/reviewEvidence.js";

export type ChatGoalStatus = "active" | "waiting" | "completed" | "blocked" | "paused";
type Row = {
  id:string; chat_id:string; role_id:string; text:string; status:ChatGoalStatus;
  criterion:string|null; detail:string|null; updated_at:string; turns:number; turns_at_resume:number;
  plan_revision:number; question_id:string|null; attempt_id:string|null; dismissed_at:string|null;
};
type Report = { status:"progress"|"completed"|"blocked"; criterion?:string; detail:string; verification?:string };
export const goalStillOpen = (g: Pick<Row,"status"> | null) => !!g && g.status !== "completed";

function lastChatGoalRow(chatId:string): Row|null {
  return db.prepare("SELECT * FROM chat_goals WHERE chat_id=? ORDER BY rowid DESC LIMIT 1").get(chatId) as Row|undefined ?? null;
}
export function latestChatGoal(chatId:string): Row|null {
  const last = lastChatGoalRow(chatId);
  return last?.dismissed_at ? null : last;
}
export function dismissChatGoal(chatId: string, goalId: string) {
  return db.transaction(() => {
    const goal = lastChatGoalRow(chatId);
    if (!goal || goal.id !== goalId || !["paused", "blocked", "completed"].includes(goal.status))
      throw new ChatGoalConflict("Убрать можно только текущую приостановленную, заблокированную или завершённую цель.");
    if (goal.dismissed_at) return null;
    db.prepare("UPDATE chat_goals SET dismissed_at=datetime('now') WHERE id=?").run(goal.id);
    // Не очищаем весь чат: закрываем только чек-лист с доказанной связью.
    const plan = readChatWorkPlan(chatId, goal.role_id);
    const source = plan?.source_message_id;
    const linked = source && (source === goal.id || source === goal.attempt_id ||
      db.prepare("SELECT 1 FROM chat_goal_inputs WHERE goal_id=? AND message_id=?").get(goal.id, source));
    return linked && plan?.status === "active" ? stopChatWorkPlan(plan.chat_id, goal.role_id) : null;
  })();
}
export function chatGoalView(g:Row|null) {
  const phase=g && goalPreparation(g.id)?.phase;
  return g && { id:g.id, text:g.text, status:g.status, ...(phase ? {phase} : {}), ...(g.criterion ? {criterion:g.criterion} : {}),
    ...(g.detail ? {detail:g.detail} : {}), updated_at:g.updated_at };
}
export function publishChatGoal(chatId:string): void {
  broadcastToUsers(roomAudience(chatId), {type:"chat:goal",chat_id:chatId});
}
export class ChatGoalConflict extends Error {}
export function createChatGoal(input:{id:string;chatId:string;roleId:string;text:string;replaces?:string}): Row {
  const prior=latestChatGoal(input.chatId);
  if (prior?.id===input.id) return prior;
  if (input.replaces ? !prior || prior.id!==input.replaces || !goalStillOpen(prior) : goalStillOpen(prior))
    throw new ChatGoalConflict("В чате уже есть незавершённая цель. Чтобы заменить её, подтверди замену.");
  if (prior && input.replaces)
    db.prepare("UPDATE chat_goals SET status='paused',detail='Заменена владельцем',updated_at=datetime('now') WHERE id=?").run(prior.id);
  const old=readChatWorkPlan(input.chatId,input.roleId);
  db.prepare("INSERT INTO chat_goals(id,chat_id,role_id,text,status,plan_revision) VALUES(?,?,?,?,'active',?)")
    .run(input.id,input.chatId,input.roleId,input.text,old?.revision ?? 0);
  db.prepare("INSERT INTO chat_goal_preparation(goal_id,phase) VALUES(?,'work')").run(input.id);
  return latestChatGoal(input.chatId)!;
}
export function resumeChatGoal({chatId,roleId,goalId,messageId}: {chatId:string; roleId:string; goalId:string; messageId:string}): Row {
  const match=db.prepare(`UPDATE chat_goals SET status='active',detail=NULL,question_id=NULL,
    attempt_id=?,turns_at_resume=turns,updated_at=datetime('now')
    WHERE chat_id=? AND role_id=? AND id=? AND status IN ('paused','blocked')
    AND dismissed_at IS NULL AND id=(SELECT id FROM chat_goals WHERE chat_id=? ORDER BY rowid DESC LIMIT 1)`)
    .run(messageId,chatId,roleId,goalId,chatId);
  if (!match.changes) throw new ChatGoalConflict("Продолжить можно только текущую приостановленную или заблокированную цель.");
  db.prepare("INSERT OR IGNORE INTO chat_goal_inputs(goal_id,message_id) VALUES(?,?)").run(goalId,messageId);
  return latestChatGoal(chatId)!;
}
export function chatGoalForOwnerTurn(chatId:string,roleId:string) {
  const g=latestChatGoal(chatId);
  return g?.role_id===roleId && (g.status==="active" || g.status==="waiting") ? g : null;
}

function updateGoal(g:Row,status:ChatGoalStatus,detail:string|null,questionId:string|null=null) {
  if (db.prepare(`UPDATE chat_goals SET status=?,detail=?,question_id=?,updated_at=datetime('now')
    WHERE id=? AND status IN ('active','waiting') AND attempt_id IS ?
    AND dismissed_at IS NULL AND id=(SELECT id FROM chat_goals WHERE chat_id=? ORDER BY rowid DESC LIMIT 1)`)
    .run(status,detail,questionId,g.id,g.attempt_id,g.chat_id).changes) publishChatGoal(g.chat_id);
}
export function pauseChatGoalForFreshSession(chatId:string,roleId:string):void {
  const goal=chatGoalForOwnerTurn(chatId,roleId);
  if(goal)updateGoal(goal,"paused","Открыта новая сессия; цель можно продолжить явно.");
}
export function goalWaitsForQuestion(chatId:string,roleId:string,messageId:string|undefined,questionId:string) {
  const g=chatGoalForOwnerTurn(chatId,roleId);
  if (g && g.attempt_id===messageId) updateGoal(g,"waiting","Жду ответа владельца",questionId);
}
type GoalPhase = "plan" | "deep_research" | "work";
export function goalPreparation(goalId:string) {
  return db.prepare("SELECT phase,research FROM chat_goal_preparation WHERE goal_id=?").get(goalId) as
    {phase:GoalPhase;research:string|null}|undefined;
}
export function goalQuestionAnswered(chatId:string,questionId:string) {
  const g=latestChatGoal(chatId);
  if(g?.status!=="waiting" || g.question_id!==questionId)return;
  const q=questionById(questionId);
  if(q?.status!=="answered" || q.chat_id!==chatId)return;
  const held=goalClarificationID(q)===g.id && q.answer_json &&
    holdsClarifiedTurn(q,JSON.parse(q.answer_json) as AnswerPayload);
  updateGoal(g,held?"paused":"active",held?"Владелец отложил уточнение цели.":null);
}

type GoalIdentity = Pick<Row,"id"|"attempt_id"|"text"|"criterion">;
export function goalCompletion(g:GoalIdentity, report:Report|null): boolean {
  return report?.status==="completed" && !!(g.criterion??report.criterion)?.trim()
    && report.detail.trim().length>=12 && (report.verification?.trim().length??0)>=8;
}
function goalReviewEvidenceKey(g: GoalIdentity): string {
  return reviewEvidenceKey({
    surface:"goal",subject:JSON.stringify([g.id,g.attempt_id]),revision:0,
    criteria:JSON.stringify([g.text,g.criterion??null]),result:g.text,
  });
}

/** One owner turn controls one saved goal. Old runs cannot overwrite a replacement. */
export function goalAttempt(chatId:string, roleId:string, goalId:string, attemptId:string, limit:number) {
  const g=chatGoalForOwnerTurn(chatId,roleId);
  if (!g || g.id!==goalId) return null;
  if (g.status==="waiting" && g.question_id && questionById(g.question_id)?.status==="open") return null;
  // Existing paused/clarified goals enter the independent lifecycle only on
  // an authorized owner turn. Keep old approvals and research as historical facts.
  const legacyDraft=approvedGoalDraft(chatId,roleId,g.id);
  db.transaction(()=>{
    db.prepare(`UPDATE chat_goals SET attempt_id=?,status='active',question_id=NULL,updated_at=datetime('now')
      WHERE id=?`).run(attemptId,g.id);
    db.prepare("UPDATE chat_goal_preparation SET phase='work' WHERE goal_id=?").run(g.id);
    if(legacyDraft?.fields.verification && !g.criterion){
      db.prepare("UPDATE chat_goals SET criterion=? WHERE id=? AND criterion IS NULL").run(legacyDraft.fields.verification,g.id);
    }
  })();
  db.prepare("INSERT OR IGNORE INTO chat_goal_inputs(goal_id,message_id) VALUES(?,?)").run(g.id,attemptId);
  g.attempt_id=attemptId;
  publishChatGoal(chatId);
  let report:Report|null=null;
  let reportKey:string|null=null;
  let evidence:ReviewEvidence<string>|undefined;
  let previous="";
  const same = () => {
    const current=latestChatGoal(chatId);
    return current?.id===goalId && current.attempt_id===attemptId ? current : null;
  };
  const publishReport = () => {
    if (report?.criterion && !same()?.criterion) {
      if(db.prepare("UPDATE chat_goals SET criterion=?,updated_at=datetime('now') WHERE id=? AND criterion IS NULL AND attempt_id=?")
        .run(report.criterion,g.id,attemptId).changes) publishChatGoal(chatId);
    }
  };
  const tool:Tool = {
    name:"taskflow_goal_report",
    description:"Состояние текущей цели. progress: зафиксируй критерий приёмки, затем прогресс. completed: только когда выполнена вся цель, с наблюдаемым результатом и способом его проверки по критериям. blocked: реальный блокер. Чек-лист необязателен. Чтобы спросить владельца, используй taskflow_ask_user_question.",
    parameters:Type.Object({
      status:Type.Union([Type.Literal("progress"),Type.Literal("completed"),Type.Literal("blocked")]),
      criterion:Type.Optional(Type.String({maxLength:1000,description:"Измеримые критерии приёмки исходной цели. Задай до работы; уже записанные критерии не меняй."})),
      detail:Type.String({minLength:1,maxLength:2000,description:"Наблюдаемый результат проверки, прогресс или блокер."}),
      verification:Type.Optional(Type.String({maxLength:1000,description:"Для completed обязательно: чем именно проверен результат (тест, проверка артефакта или иной способ)."})),
    }),
    async execute(_id,args) {
      if(same()?.status!=="active" || !["progress","completed","blocked"].includes(args?.status) || typeof args.detail!=="string" || !args.detail.trim())
        return {content:[{type:"text",text:"Статус не принят: нет текущей цели или конкретного результата."}],isError:true};
      const next:Report={status:args.status,detail:args.detail.trim().slice(0,2000),
        ...(typeof args.verification==="string"?{verification:args.verification.trim().slice(0,1000)}:{}),
        ...(typeof args.criterion==="string" && args.criterion.trim()?{criterion:args.criterion.trim().slice(0,1000)}:{})};
      const currentBefore=same()!;
      if(currentBefore.criterion && next.criterion && currentBefore.criterion!==next.criterion)
        return {content:[{type:"text",text:"Критерии уже зафиксированы. Не подменяй исходную цель; при необходимости запроси уточнение владельца."}],isError:true};
      if(next.status==="completed" && !goalCompletion(currentBefore,next)) {
        return {content:[{type:"text",text:"Завершение не принято: нужны критерии приёмки, конкретный результат и подтверждение проверки всей цели."}],isError:true};
      }
      report=next;
      publishReport();
      const current=same();
      reportKey=current ? goalReviewEvidenceKey(current) : null;
      if(reportKey && next.verification && next.verification.length>=8 && next.status!=="blocked"){
        const added=appendReviewEvidence(evidence,reportKey,[next.verification]);
        evidence={...added,items:added.items.slice(-6)};
      }
      return {content:[{type:"text",text:"Статус принят для сверки после текущего хода."}]};
    },
  };
  return {
    tool,
    prompt(continuing = false): string {
      const clarification = goalClarificationAnswers(chatId,roleId,g.id);
      const draft=legacyDraft;
      const approved=draft ? "\nРанее согласованная владельцем постановка:\n"+
        GOAL_FIELDS.map(key=>GOAL_LABELS[key]+": "+draft.fields[key]).join("\n") : "";
      const current=same();
      const facts = "Активная цель владельца (формулировка неизменна):\n" + g.text +
        (clarification ? "\nУточнения владельца к исходной цели:\n" + clarification : "") + approved +
        (current?.criterion?"\nКритерии приёмки: "+current.criterion:"");
      const continuation = continuing ? "Состояние: продолжение активной цели.\n" : "";
      return continuation + facts + "\nРежим цели: установи проверяемые критерии приёмки через taskflow_goal_report; добивайся всей цели и проверяй результат по каждому критерию. Продолжай делать конкретный прогресс, пока цель активна. Завершай её только после проверки, а не после плана или обещания. Чек-лист используй по общему правилу сложности, он необязателен. При существенной неопределённости спроси владельца; реальные блокеры сообщай. Разрешения и ограничения действуют как обычно.";
    },
    begin(): boolean {
      report=null;
      reportKey=null;
      const current=same();
      if (!current || current.status!=="active") return false;
      if (current.turns-current.turns_at_resume>=limit) {
        updateGoal(g,"paused","Достигнут лимит ходов. Цель не завершена.");
        return false;
      }
      return !!db.prepare("UPDATE chat_goals SET turns=turns+1 WHERE id=? AND attempt_id=? AND status='active'").run(g.id,attemptId).changes;
    },
    finish(text:string): boolean {
      const current=same();
      if(!current || current.status!=="active") return false;
      const activeKey=goalReviewEvidenceKey(current);
      if(activeKey===reportKey && goalCompletion(current,report) && text.trim()){
        const supporting = appendReviewEvidence(evidence,activeKey,[report!.verification!]).items;
        // The latest explicit verification remains mandatory and visible. Older
        // snippets are supplementary, not a substitute for the latest proof.
        const earlier=supporting.filter(x=>x!==report!.verification).join("\n").slice(0,2000);
        const detail=[report!.verification+" — "+report!.detail,earlier].filter(Boolean).join("\n");
        updateGoal(g,"completed",detail);return false;
      }
      if(report?.status==="blocked"){updateGoal(g,"blocked",report.detail);return false;}
      if(current.turns-current.turns_at_resume>=limit){updateGoal(g,"paused","Достигнут лимит ходов. Цель не завершена.");return false;}
      const signature=JSON.stringify([current.criterion,report?.detail,text.trim()]);
      if(signature===previous){updateGoal(g,"paused","Ходы повторяются без нового результата.");return false;}
      previous=signature;
      if (report?.status==="progress") updateGoal(g,"active",report.detail);
      return true;
    },
    interrupt(failed:boolean){
      const current=same();
      if(current?.status==="active")updateGoal(g,failed?"blocked":"paused",failed?"Ход прервался ошибкой; цель не завершена.":"Ход остановлен; цель не завершена.");
    },
  };
}
