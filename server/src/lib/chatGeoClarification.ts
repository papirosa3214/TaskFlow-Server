import {randomUUID} from "node:crypto";
import db from "../db.js";
import type {ChatClarification} from "./jevAssist.js";
import { validChatWorkspace } from "./chatWorkspace.js";
import {GOAL_FIELDS, GOAL_LABELS, type GoalField, type GoalDraft} from "./goalPlanDraft.js";
import {createQuestionRow, payloadOf, renderQuestionText, validateAnswerPayload, type AnswerPayload, type QuestionPayload, type QuestionRow} from "./chatQuestions.js";

// Narrow pilot: identify requests whose entire sentence is a ranking of places
// with no scope. Do not infer geographical names or intercept ordinary lessons,
// explicit filters, custom slash commands, or replies which may inherit context.
const bareRanking = /^(?:(?:покажи|найди|подбери|назови|выбери|дай|составь)(?:\s+мне)?\s+)?(?:(?:топ(?:\s*[-–—]\s*|\s*)\d{1,2}|\d{1,2}\s+лучших)\s+(?:(?:лучших|самых\s+красивых)\s+)?)(?:пляж(?:и|ей)|отел(?:и|ей)|ресторан(?:ы|ов)|достопримечательност(?:и|ей)|город(?:а|ов))(?:\s*,?\s+пожалуйста)?[.!?]?$/iu;
export function isBarePlaceRanking(text:string):boolean {
  return bareRanking.test(text.trim().replace(/\s+/gu," "));
}

// Recognize only standalone recommendation requests with an explicit destination.
// A custom criterion, another operation, or an uncertain suffix goes through
// normal intake; this fast path is not a general geographical name recognizer.
const scopedLead=/^(?:(?:покажи|найди|подбери|назови|выбери|дай|составь)(?:\s+мне)?\s+)?(?:топ(?:[-–— ]*\d{1,2})?|\d{1,2} лучших) /iu;
const scopedObject=/^(?:(?:главных|новогодних|лучших|самых красивых) )?(?:[её]лок|[её]лки|пляж(?:и|ей)|отел(?:и|ей)|ресторан(?:ы|ов)|достопримечательност(?:и|ей)|музе(?:и|ев)|катк(?:и|ов)|город(?:а|ов)) /iu;
const season = /^(?:на (?:нг|новый год|праздники|новогодние каникулы|выходные))(?: |$)/iu;
const knownScope = /^(?:по (?:всему миру|миру|россии|европе)|(?:в|на) (?:россии|москве|петербурге|санкт[-–]петербурге|рф|европе|сша|мире))$/iu;
const namedScope = /^(?:в|на) \p{Lu}\p{Ll}+(?:[-– ]\p{Lu}\p{Ll}+){0,2}$/u;
const notScope = /^(?:в|на) (?:новый год|нг|рождество|выходные|праздники|российском тв|ютубе|youtube)$/iu;
export function isScopedRankRecommendation(text:string):boolean {
  if(text.length>240)return false;
  const query=text.trim().replace(/\s+/gu," ").replace(/(?:,? пожалуйста)?[.!?]?$/iu,"").trim();
  if(!scopedLead.test(query))return false;
  const parts=query.replace(scopedLead,"");
  if(!scopedObject.test(parts))return false;
  const scope=parts.replace(scopedObject,"").replace(season,"")
    .replace(/ на (?:нг|новый год|праздники|новогодние каникулы|выходные)$/iu,"");
  // Keep the capitalization of unknown place names; known destinations are
  // accepted case-insensitively without accepting arbitrary lower-case nouns.
  return knownScope.test(scope) ||
    (!notScope.test(scope) && namedScope.test(scope.replace(/^(?:В|На) /u,m=>m.toLowerCase())));
}

// Closed grammar for a local calendar query without an explicit destination:
// don't infer location from a profile, and never match an extra location suffix.
const eventLead=/^(?:скажи|покажи|найди|подскажи|расскажи|подбери|дай)(?: мне)?[ ,]+/iu;
const eventTail=/(?:,? пожалуйста)?[.!?]?$/iu;
const eventRequests=[
  /^какие (?:новогодние |рождественские )?(?:мероприятия|события|концерты|ярмарки) (?:(?:ожидаются|будут|пройдут|планируются|есть)(?: (?:на праздники|на праздниках|на новый год|на новогодних каникулах|в новогодние каникулы|в этом году|в ближайшие дни))?|(?:на праздники|на новый год|в новогодние каникулы))$/iu,
  /^(?:афишу|афиша|расписание мероприятий) (?:на праздники|на новый год|на новогодние каникулы|на выходные)$/iu,
  /^куда сходить (?:на праздники|на праздниках|на новый год|на новогодних каникулах|в новогодние каникулы|на выходных)$/iu,
  /^(?:куда сходить на (?:новогоднюю )?[её]лку(?: с реб[её]нком| с детьми)?|куда сводить (?:реб[её]нка|детей) на (?:новогоднюю )?[её]лку)$/iu,
  /^где посмотреть (?:новогодние )?[её]лки(?: на новый год| на праздниках| на выходных)?$/iu,
  /^(?:какие )?новогодние мероприятия для детей(?: (?:будут|пройдут))?(?: на выходные| на праздники| на новый год)?$/iu,
];
export function isBareLocalEventRequest(text:string):boolean {
  if(text.length>240)return false;
  const query=text.trim().replace(/\s+/gu," ").replace(eventLead,"").replace(eventTail,"");
  return eventRequests.some(pattern=>pattern.test(query));
}
type GoalClarificationKind="goal-contract" | "goal-approval";
type ServerClarificationKind=ChatClarification | "event-geography" | "workspace" | GoalClarificationKind;

const origin = "chat-geo-ranking-v1";
const generalOrigin = "chat-required-input-v1";
type GatePayload = QuestionPayload & {
  serverOrigin: typeof origin | typeof generalOrigin;
  serverReason: ServerClarificationKind;
  serverGoalId?: string;
  originalRequest?: string;
  goalFields?: GoalField[];
  goalDraft?: GoalDraft;
  serverSource: "local_rule" | "ranking_rule" | "assessment";
};
const holdOptions = new Set(["Уточню позже","Не продолжать"]);
const postpone={label:"Уточню позже"}, stop={label:"Не продолжать"};
const approve="Утвердить план";
const questionText:Record<GoalField,string>={
 outcome:"Что должно получиться в итоге?",
 scope:"К чему относится работа? Укажи нужный объект, данные или границы.",
 verification:"Как проверить, что получился нужный результат?",
};
const questions:Record<ServerClarificationKind,QuestionPayload> = {
 "goal-contract": {questions:[{header:"Цель",question:"Какой результат нужен и как проверить, что цель достигнута?",
   options:[{label:"Уточню позже"},{label:"Не продолжать"}]}],
   note:"Можно написать: «Результат: … . Проверка: …»."},
 "goal-approval": {questions:[]},
 "event-geography": {
  questions:[{header:"Место",question:"В каком городе или регионе искать мероприятия?",
    options:[{label:"Уточню позже"},{label:"Не продолжать"}]}],
  note:"Укажи город или регион своим ответом. Место проживания не подставляю.",
 },
 geography: {
  questions:[{header:"География",question:"Где искать: по всему миру или в конкретной стране?",
    options:[{label:"По всему миру"},{label:"По Европе"}]}],
  note:"Если нужна конкретная страна или город, напиши название своим ответом.",
 },
 period: {
  questions:[{header:"Период",question:"За какой период брать данные?",
    options:[{label:"Последние 7 дней"},{label:"Последние 30 дней"}]}],
  note:"Другой период можно написать своим ответом.",
 },
 comparison: {
  questions:[{header:"Приоритет",question:"Что важнее при выборе?",
    options:[{label:"Ниже цена"},{label:"Выше качество"}]}],
  note:"Если главный критерий другой, напиши его своим ответом.",
 },
 workspace: {
  questions:[{header:"Рабочая папка",question:"В какой папке выполнить поручение? Напиши название уже существующей рабочей папки.",
    options:[{label:"Без рабочей папки"},postpone,stop]}],
 },
 target: {
  questions:[{header:"К чему применить",question:"К какому объекту относится действие? Укажи точное название или ссылку.",
    options:[{label:"Уточню позже"},{label:"Не продолжать"}]}],
 },
 constraint: {
  questions:[{header:"Условие",question:"Какое условие или ограничение нужно учесть, чтобы выполнить запрос?",
    options:[{label:"Уточню позже"},{label:"Не продолжать"}]}],
 },
};
export function isServerClarification(row:QuestionRow):boolean {
  const value=(payloadOf(row) as Partial<GatePayload>).serverOrigin;
  return value===origin || value===generalOrigin;
}

export function goalClarificationID(row:QuestionRow):string|undefined {
  const value=(payloadOf(row) as Partial<GatePayload>).serverGoalId;
  return isServerClarification(row) && typeof value==="string" ? value : undefined;
}

export function goalClarificationAnswers(chatId:string,roleId:string,goalId:string):string {
  const rows=db.prepare(`SELECT * FROM chat_questions WHERE chat_id=? AND role_id=? AND status='answered'
    AND json_valid(payload_json) AND json_extract(payload_json,'$.serverGoalId')=? ORDER BY rowid DESC LIMIT 6`).all(chatId,roleId,goalId) as QuestionRow[];
  const answers=new Map<GoalField,string>();
  const extra:string[]=[];
  for(const row of rows.reverse()){
    if(goalClarificationID(row)!==goalId || !row.answer_json)continue;
    const payload=payloadOf(row) as GatePayload;
    const answer=JSON.parse(row.answer_json) as AnswerPayload;
    for(const entry of answer.answers){
      const value=entry.custom?.trim();
      if(!value)continue;
      const field=payload.goalFields?.[entry.questionIndex];
      if(field && GOAL_FIELDS.includes(field))answers.set(field,value.replace(/\s+/gu," ").slice(0,600));
      else extra.push(value.slice(0,1200));
    }
  }
  return [...extra,...[...answers].map(([field,text])=>GOAL_LABELS[field]+": "+text)].join("\n").slice(-6000);
}

export function approvedGoalDraft(chatId:string,roleId:string,goalId:string):GoalDraft|undefined {
  const row=db.prepare(`SELECT * FROM chat_questions WHERE chat_id=? AND role_id=?
    AND json_valid(payload_json) AND json_extract(payload_json,'$.serverGoalId')=?
    AND json_extract(payload_json,'$.serverReason')='goal-approval' ORDER BY rowid DESC LIMIT 1`).get(chatId,roleId,goalId) as QuestionRow|undefined;
  if(row?.status!=="answered" || !row.answer_json || goalClarificationID(row)!==goalId)return undefined;
  const answer=JSON.parse(row.answer_json) as AnswerPayload;
  const entry=answer.answers[0];
  return answer.answers.length===1 && entry.questionIndex===0 && entry.selected.length===1 &&
    entry.selected[0]===approve && !entry.custom && !answer.note ? (payloadOf(row) as GatePayload).goalDraft : undefined;
}

export function isGoalDraftApproval(row:QuestionRow):boolean {
  return !!goalClarificationID(row) && (payloadOf(row) as GatePayload).serverReason==="goal-approval";
}

export function holdsClarifiedTurn(row:QuestionRow, answer:AnswerPayload):boolean {
  return isServerClarification(row) && answer.answers.some(a=>!a.custom && a.selected.some(s=>holdOptions.has(s)));
}

export function storeChatClarification(chatId:string,roleId:string,triggerId:string,kind:ServerClarificationKind="geography",geographyRule=false,goalId?:string,goal?:{fields?:GoalField[];draft?:GoalDraft},originalRequest?:string):{messageId:string;fresh:boolean} {
  const draft=goal?.draft;
  const goalQuestions:QuestionPayload = draft ? {
    questions:[{header:"План цели",question:[
      ...GOAL_FIELDS.map(key=>GOAL_LABELS[key]+": "+draft.fields[key]),
      "Предлагаемые шаги:",
      ...draft.steps.map((step,i)=>(i+1)+". "+step),
      "Утвердить этот план и начать работу?",
    ].join("\n"),options:[{label:approve},postpone,stop]}],
    note:"Если я понял цель не так или нужно поменять шаг, напиши уточнение вместо утверждения.",
  } : goal?.fields?.length ? {
    questions:goal.fields.map(key=>({header:GOAL_LABELS[key],question:questionText[key],options:[postpone,stop]})),
  } : questions[kind];
  const payload:GatePayload = {...goalQuestions,serverOrigin:geographyRule?origin:generalOrigin,
    ...(goalId?{serverGoalId:goalId}:{}),...(goal?.fields?{goalFields:goal.fields}:{}),...(draft?{goalDraft:draft}:{}),
    ...(originalRequest ? {originalRequest} : {}),
    serverReason:kind,serverSource:kind==="event-geography"?"local_rule":geographyRule?"ranking_rule":"assessment"};
  return db.transaction(()=>{
    const prior=(db.prepare(`SELECT q.* FROM chat_questions q JOIN chat_messages m ON m.id=q.message_id
      WHERE q.chat_id=? AND q.role_id=? AND m.reply_to_message_id=? AND m.chat_id=?`).all(chatId,roleId,triggerId,chatId) as QuestionRow[])
      .find(q=>isServerClarification(q) && goalClarificationID(q)===goalId);
    if(prior?.message_id)return {messageId:prior.message_id,fresh:false};
    const messageId=randomUUID();
    db.prepare(`INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id, reply_to_message_id)
      VALUES (?, ?, ?, 'chat', ?, ?)`).run(messageId,roleId,renderQuestionText(payload),chatId,triggerId);
    createQuestionRow({chatId,roleId,payload,messageId});
    db.prepare("UPDATE chats SET updated_at=datetime('now') WHERE id=?").run(chatId);
    return {messageId,fresh:true};
  })();
}

export function serverClarificationPlainAnswer(chatId:string,replyTo:string|null,text:string) {
  const value = text.trim();
  if (!value || value.startsWith("/") || value.length>120 || /^[\d. )-]+$/.test(value)) return null;
  let row: QuestionRow | undefined;
  if (replyTo) {
    row=db.prepare("SELECT * FROM chat_questions WHERE chat_id=? AND message_id=? AND status='open'").get(chatId,replyTo) as QuestionRow|undefined;
  } else {
    // A standalone exact folder name can answer the latest folder question.
    const latest=db.prepare(`SELECT q.* FROM chat_questions q
      WHERE q.chat_id=? AND q.status='open' AND q.message_id=(
        SELECT m.id FROM chat_messages m JOIN users u ON u.id=m.from_user_id
        WHERE m.chat_id=? AND u.type='ai' ORDER BY m.rowid DESC LIMIT 1
      )`).get(chatId,chatId) as QuestionRow|undefined;
    if(latest && (payloadOf(latest) as Partial<GatePayload>).serverReason==="workspace" &&
       (value==="Без рабочей папки" || validChatWorkspace(value)))row=latest;
  }
  if(!row || !isServerClarification(row))return null;
  const payload=payloadOf(row);
  if(goalClarificationID(row) && payload.questions.length!==1)return null;
  return {questionId:row.id,payload,answer:validateAnswerPayload(payload,[{questionIndex:0,selected:[],custom:text}])};
}

// Resume after a persisted answer without leaning on the history window:
// if a prior Pi session exists, the original question may not be in the window.
export function clarifiedChatRequest(chatId:string, roleId:string, userId:string, answerMessageId:string):{text:string;kind:ServerClarificationKind;answer:string|null}|null {
  const match=db.prepare(`SELECT q.*, original.text AS original_text
    FROM chat_messages answer
    JOIN chat_questions q ON q.message_id=answer.reply_to_message_id AND q.chat_id=answer.chat_id
    JOIN chat_messages question ON question.id=q.message_id AND question.chat_id=answer.chat_id
    JOIN chat_messages original ON original.id=question.reply_to_message_id AND original.chat_id=answer.chat_id
    WHERE answer.id=? AND answer.chat_id=? AND answer.from_user_id=? AND original.from_user_id=?
      AND q.role_id=? AND q.status='answered'`).get(answerMessageId,chatId,userId,userId,roleId) as (QuestionRow&{original_text:string})|undefined;
  if (!match || !isServerClarification(match)) return null;
  const payload = payloadOf(match) as GatePayload;
  const answer = match.answer_json ? (JSON.parse(match.answer_json) as AnswerPayload).answers[0] : undefined;
  return {text:payload.originalRequest ?? match.original_text,kind:payload.serverReason,
    answer:answer?.custom ?? answer?.selected[0] ?? null};
}

export function originalRequestOfClarification(chatId:string,roleId:string,userId:string,answerMessageId:string):string|null {
  return clarifiedChatRequest(chatId,roleId,userId,answerMessageId)?.text ?? null;
}
