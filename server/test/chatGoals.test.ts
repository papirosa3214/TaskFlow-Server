import { beforeAll, expect, it, vi } from "vitest";

vi.mock("../src/runtime/roleProjectContext.js", () => ({
  roleProjectContext: vi.fn(async () => ""),
}));
vi.mock("../src/runtime/PiRuntimeAdapter.js", async (orig) => ({
  ...(await orig<typeof import("../src/runtime/PiRuntimeAdapter.js")>()),
  startChatRun: vi.fn(async () => ({text:"Проверка маршрута без вызова модели.",sessionId:null})),
}));
vi.mock("../src/lib/goalPlanDraft.js",async original=>{
  const real=await original<typeof import("../src/lib/goalPlanDraft.js")>();
  return {...real,draftGoalIntake:async()=>({fields:{outcome:"Тестовый результат",scope:"Текущий тест",verification:"Контрольная проверка"},steps:["Проверить контрольный пример"],research:null})};
});
import db,{migrate,withOwnerChatCreation} from "../src/db.js";
import {runMigrations} from "../src/migrations.js";
import {seedRoleAccounts} from "./helpers/seedOwner.js";
import {roleUserId} from "../src/roleRouting.js";
import {ChatGoalConflict, createChatGoal, resumeChatGoal, latestChatGoal, goalAttempt, goalWaitsForQuestion, goalQuestionAnswered} from "../src/runtime/chatGoals.js";
import {createQuestionRow,answerQuestionRow} from "../src/lib/chatQuestions.js";

const owner="u1",role=roleUserId("secretary");
beforeAll(()=>{migrate();runMigrations();seedRoleAccounts(db);});
function setup(id:string){
  const chat="goal-chat-"+id, first="goal-message-"+id, follow=first+"-reply";
  withOwnerChatCreation(owner,()=>db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES(?,?,'direct',?)").run(chat,chat,owner));
  for (const user of [owner,role]) db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(chat,user);
  for (const message of [first,follow]) db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel) VALUES(?,?,?,?,'chat')").run(message,owner,chat,message);
  createChatGoal({id:first,chatId:chat,roleId:role,text:"Моя цель: проверить результат."});
  return {chat,first,follow};
}
it("keeps the original and replaces an open goal only on exact owner confirmation",()=>{
  const {chat,first,follow}=setup("replace");
  expect(()=>createChatGoal({id:follow,chatId:chat,roleId:role,text:"Другая цель"})).toThrow(ChatGoalConflict);
  expect(latestChatGoal(chat)).toMatchObject({id:first,text:"Моя цель: проверить результат."});
  expect(()=>createChatGoal({id:follow,chatId:chat,roleId:role,text:"Другая цель",replaces:"wrong"})).toThrow(ChatGoalConflict);
  const old=goalAttempt(chat,role,first,first,4)!;
  createChatGoal({id:follow,chatId:chat,roleId:role,text:"Явная замена",replaces:first});
  expect(old.begin()).toBe(false);
  expect(latestChatGoal(chat)).toMatchObject({id:follow,status:"active",text:"Явная замена"});
});
it("continues after plain acknowledgement, but stops honestly at the persisted budget",()=>{
  const {chat,first,follow}=setup("budget");
  const a=goalAttempt(chat,role,first,first,2)!;
  expect(a.begin()).toBe(true);
  expect(a.finish("Принял, продолжаю.")).toBe(true);
  const b=goalAttempt(chat,role,first,follow,2)!;
  expect(b.begin()).toBe(true);
  expect(b.finish("Готово")).toBe(false);
  expect(latestChatGoal(chat)).toMatchObject({id:first,status:"paused",turns:2});
});
it("waits for the actual question and resumes the same goal",()=>{
  const {chat,first,follow}=setup("question");
  const a=goalAttempt(chat,role,first,first,5)!;
  expect(a.begin()).toBe(true);
  const q=createQuestionRow({chatId:chat,roleId:role,payload:{questions:[{question:"Как продолжать?",options:[{label:"Дальше"},{label:"Стоп"}]}]}});
  goalWaitsForQuestion(chat,role,first,q.id);
  expect(latestChatGoal(chat)?.status).toBe("waiting");
  expect(a.finish("Жду ответа.")).toBe(false);
  expect(goalAttempt(chat,role,first,follow,5)).toBeNull();
  createQuestionRow({chatId:chat,roleId:role,payload:{questions:[{question:"Другой вопрос",options:[{label:"А"},{label:"Б"}]}]}});
  expect(goalAttempt(chat,role,first,follow,5)).toBeNull();
  goalQuestionAnswered(chat,q.id);
  expect(latestChatGoal(chat)?.status).toBe("waiting");
  goalQuestionAnswered(chat,"other");
  expect(latestChatGoal(chat)?.status).toBe("waiting");
  answerQuestionRow(q.id,{answers:[{questionIndex:0,selected:["Дальше"]}]});
  goalQuestionAnswered(chat,q.id);
  expect(goalAttempt(chat,role,first,follow,5)?.begin()).toBe(true);
  expect(latestChatGoal(chat)).toMatchObject({id:first,status:"active",turns:2});
});
it("does not accept a ticked checklist alone, requires explicit verification and evidence",async()=>{
  const {chat,first}=setup("verify");
  const a=goalAttempt(chat,role,first,first,6)!;
  expect(a.begin()).toBe(true);
  const result={status:"completed", criterion:"Сохранить проверенный файл",detail:"Тестовый блокнот удалён, соседний на месте.",verification:"Тест удаления в тестовом наборе."};
  expect((await a.tool.execute("no-plan",result)).isError).toBe(true);
  db.prepare("INSERT INTO chat_work_plans(chat_id,role_id,revision,items_json,source_message_id,updated_at) VALUES(?,?,1,?,?,datetime('now'))").run(chat,role,JSON.stringify([{id:"s1",title:"Проверить",state:"done"}]),first);
  expect((await a.tool.execute("no-evidence",{status:"completed",detail:"Готово"})).isError).toBe(true);
  expect((await a.tool.execute("result",result)).isError).toBeUndefined();
  expect(latestChatGoal(chat)?.status).toBe("active");
  expect(a.finish("Результат сохранён и проверен.")).toBe(false);
  expect(latestChatGoal(chat)).toMatchObject({status:"completed",criterion:result.criterion,detail:expect.stringContaining(result.verification)});
});

it.each([false,true])("keeps earlier goal proof only for the same accepted plan (changed=%s)",async changed=>{
  const {chat,first}=setup("evidence-"+changed);
  const a=goalAttempt(chat,role,first,first,6)!;
  expect(a.begin()).toBe(true);
  db.prepare("INSERT INTO chat_work_plans(chat_id,role_id,revision,items_json,source_message_id,updated_at) VALUES(?,?,1,?,?,datetime('now'))")
    .run(chat,role,JSON.stringify([{id:"s1",title:"Проверить",state:"done"}]),first);
  await a.tool.execute("seen-a",{status:"progress",detail:"Первый факт проверен.",verification:"Первый фрагмент: контрольная сумма."});
  expect(a.finish("Первый фрагмент проверен.")).toBe(true);
  expect(a.begin()).toBe(true);
  if(changed) db.prepare("UPDATE chat_work_plans SET revision=2 WHERE chat_id=?").run(chat);
  const completed=await a.tool.execute("seen-b",{status:"completed",detail:"Условия выполнения выполнены.",verification:"Второй фрагмент: фактический вывод."});
  expect(completed.isError).toBeUndefined();
  expect(a.finish("Результат готов.")).toBe(false);
  const row=latestChatGoal(chat)!;
  expect(row.status).toBe("completed");
  expect(row.detail).toContain("Второй фрагмент");
  if(changed)expect(row.detail).not.toContain("Первый фрагмент");
  else expect(row.detail).toContain("Первый фрагмент");
});

it("does not close a goal when the plan changes after the completion report",async()=>{
  const {chat,first}=setup("stale-report");
  const a=goalAttempt(chat,role,first,first,6)!;
  expect(a.begin()).toBe(true);
  db.prepare("INSERT INTO chat_work_plans(chat_id,role_id,revision,items_json,source_message_id,updated_at) VALUES(?,?,1,?,?,datetime('now'))")
    .run(chat,role,JSON.stringify([{id:"s1",title:"Проверить",state:"done"}]),first);
  expect((await a.tool.execute("report",{status:"completed",detail:"Файл проверен и готов.",verification:"Проверен текущий файл."})).isError).toBeUndefined();
  db.prepare("UPDATE chat_work_plans SET revision=2 WHERE chat_id=?").run(chat);
  expect(a.finish("Ответ готов.")).toBe(true);
  expect(latestChatGoal(chat)?.status).toBe("active");
});

it("POST returns the saved goal to the client and rejects implicit replacement",async()=>{
  const { buildApp } = await import("../src/index.js");
  const app=await buildApp();
  try {
    const reg=await app.inject({method:"POST",url:"/api/auth/register",payload:{name:"Цель",email:"goal-http@test.local",password:"password-test-only"}});
    expect(reg.statusCode).toBe(200);
    const {user,token}=reg.json();
    db.prepare("UPDATE users SET role='owner' WHERE id=?").run(user.id);
    const chat="goal-chat-http";
    withOwnerChatCreation(user.id,()=>db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES(?,?,'direct',?)").run(chat,chat,user.id));
    for (const id of [user.id,role]) db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(chat,id);
    const headers={authorization:"Bearer "+token};
    const url="/api/threads/"+chat;
    const goal="Результат: Проверить отмену и успешное удаление. Проверка: сверить с контрольными примерами.";
    const accepted=await app.inject({method:"POST",url:url+"/messages",headers,payload:{text:goal,work_mode:"goal"}});
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().goal).toMatchObject({id:accepted.json().message.id,text:goal,status:"active"});
    const get=await app.inject({method:"GET",url:url+"/goal",headers});
    expect(get.json().goal.id).toBe(accepted.json().goal.id);
    const second=await app.inject({method:"POST",url:url+"/messages",headers,payload:{text:"Не заменяй исходную цель",work_mode:"goal"}});
    expect(second.statusCode).toBe(409);
    expect(second.json().goal.id).toBe(accepted.json().goal.id);
    const followup=await app.inject({method:"POST",url:url+"/messages",headers,payload:{text:"Уточнение к работе",work_mode:"work"}});
    expect(followup.statusCode).toBe(200);
    expect(followup.json().goal).toBeUndefined();
    expect((await app.inject({method:"GET",url:url+"/goal",headers})).json().goal.id).toBe(accepted.json().goal.id);
    const replaced=await app.inject({method:"POST",url:url+"/messages",headers,payload:{text:"Результат: Явная новая цель. Проверка: сверить с контрольными примерами.",work_mode:"goal",replace_goal_id:accepted.json().goal.id}});
    expect(replaced.statusCode).toBe(200);
    expect(replaced.json().goal).toMatchObject({id:replaced.json().message.id,text:"Результат: Явная новая цель. Проверка: сверить с контрольными примерами.",status:"active"});
    expect(replaced.json().goal.id).not.toBe(accepted.json().goal.id);
    const resumable=setup("http-resume");
    db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(?,?)").run(resumable.chat,user.id);
    db.prepare("UPDATE chat_goals SET status='paused', turns=10 WHERE id=?").run(resumable.first);
    const resumeUrl="/api/threads/"+resumable.chat+"/messages";
    const stale=await app.inject({method:"POST",url:resumeUrl,headers,payload:{text:"Продолжи",work_mode:"work",resume_goal_id:"stale"}});
    expect(stale.statusCode).toBe(409);
    expect(latestChatGoal(resumable.chat)?.status).toBe("paused");
    const resume=await app.inject({method:"POST",url:resumeUrl,headers,payload:{text:"Продолжи",work_mode:"work",resume_goal_id:resumable.first}});
    expect(resume.statusCode).toBe(200);
    expect(resume.json().goal).toMatchObject({id:resumable.first,text:"Моя цель: проверить результат.",status:"active"});
    expect(resume.json().message.id).not.toBe(resumable.first);
    expect(latestChatGoal(resumable.chat)).toMatchObject({id:resumable.first,turns_at_resume:10});
    const duplicate=await app.inject({method:"POST",url:resumeUrl,headers,payload:{text:"Продолжи",work_mode:"work",resume_goal_id:resumable.first}});
    expect(duplicate.statusCode).toBe(409);
  } finally { await app.close(); }
});

it("resumes paused and blocked goals without resetting progress or total turns",async()=>{
  const {chat,first,follow}=setup("resume");
  const a=goalAttempt(chat,role,first,first,1)!;
  expect(a.begin()).toBe(true);
  expect(a.finish("Первый этап проверен")).toBe(false);
  db.prepare("UPDATE chat_goals SET criterion=? WHERE id=?").run("Проверить все записи",first);
  db.prepare("INSERT INTO chat_work_plans(chat_id,role_id,revision,items_json,source_message_id,updated_at) VALUES(?,?,1,?,?,datetime('now'))").run(chat,role,JSON.stringify([{id:"s1",title:"Этап 1",state:"done"}]),first);
  expect(()=>resumeChatGoal({chatId:chat,roleId:role,goalId:"wrong",messageId:follow})).toThrow(ChatGoalConflict);
  expect(resumeChatGoal({chatId:chat,roleId:role,goalId:first,messageId:follow})).toMatchObject({
    id:first,text:"Моя цель: проверить результат.", criterion:"Проверить все записи",status:"active",turns:1,turns_at_resume:1
  });
  expect(a.begin()).toBe(false);
  expect(()=>resumeChatGoal({chatId:chat,roleId:role,goalId:first,messageId:follow})).toThrow(ChatGoalConflict);
  const b=goalAttempt(chat,role,first,follow,1)!;
  expect(b.begin()).toBe(true);
  await b.tool.execute("blocked",{status:"blocked",detail:"Нужен доступ."});
  expect(b.finish("Нужен доступ.")).toBe(false);
  expect(latestChatGoal(chat)).toMatchObject({status:"blocked",turns:2});
  const newMessage=follow+"-2";
  db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel) VALUES(?,?,?,?,'chat')").run(newMessage,owner,chat,newMessage);
  expect(resumeChatGoal({chatId:chat,roleId:role,goalId:first,messageId:newMessage})).toMatchObject({id:first,status:"active",turns:2,turns_at_resume:2});
  expect(db.prepare("SELECT revision,source_message_id FROM chat_work_plans WHERE chat_id=?").get(chat)).toMatchObject({revision:1,source_message_id:first});
  expect(goalAttempt(chat,role,first,newMessage,1)?.begin()).toBe(true);
});

it("dismisses only the current inactive goal, without exposing its predecessor", async () => {
  const { buildApp } = await import("../src/index.js");
  const { runningOfChat } = await import("../src/runtime/chatQueued.js");
  const app = await buildApp();
  try {
    const reg = await app.inject({method:"POST",url:"/api/auth/register",payload:{name:"Цель",email:"goal-dismiss@test.local",password:"password-test-only"}});
    expect(reg.statusCode).toBe(200);
    const {user,token}=reg.json();
    const {chat,first,follow}=setup("dismiss");
    db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(chat,user.id);
    const headers={authorization:"Bearer "+token};
    const url="/api/threads/"+chat+"/goal";
    const remove=(id:string)=>app.inject({method:"DELETE",url:url+"/"+id,headers});
    expect((await remove(first)).statusCode).toBe(403);
    db.prepare("UPDATE users SET role='owner' WHERE id=?").run(user.id);
    expect((await remove(first)).statusCode).toBe(409);
    createChatGoal({id:follow,chatId:chat,roleId:role,text:"Новая цель",replaces:first});
    db.prepare("UPDATE chat_goals SET status='blocked' WHERE id=?").run(follow);
    expect((await remove(first)).statusCode).toBe(409);
    db.prepare("INSERT INTO chat_work_plans(chat_id,role_id,revision,items_json,source_message_id,updated_at) VALUES(?,?,1,?,?,datetime('now'))").run(chat,role,JSON.stringify([{id:"s1",title:"Этап 1",state:"blocked"},{id:"s2",title:"Этап 2",state:"todo"},{id:"s3",title:"Этап 3",state:"todo"}]),follow);
    withOwnerChatCreation(owner,()=>db.prepare("INSERT INTO chats(id,title,kind,created_by,branch_of_chat_id,call_role_id,call_state,closed_at) VALUES(?,?,'direct',?,?,?,'open',datetime('now'))").run("goal-dismiss-old-call","Closed call",owner,chat,role));
    expect(runningOfChat(chat)).toEqual([]);
    const receipt=await remove(follow);
    expect(receipt.statusCode).toBe(200);
    expect(receipt.json()).toEqual({goal:null});
    expect((await app.inject({method:"GET",url,headers})).json()).toEqual({goal:null});
    expect((await remove(follow)).statusCode).toBe(200);
    expect(()=>resumeChatGoal({chatId:chat,roleId:role,goalId:follow,messageId:first})).toThrow(ChatGoalConflict);
    expect(db.prepare("SELECT status,stop_reason FROM chat_work_plans WHERE chat_id=?").get(chat)).toEqual({status:"finished",stop_reason:"owner_stop"});
    expect(db.prepare("SELECT id FROM chat_messages WHERE id=?").get(follow)).toEqual({id:follow});

    const next=follow+"-new";
    db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel) VALUES(?,?,?,?,'chat')").run(next,user.id,chat,next);
    expect(createChatGoal({id:next,chatId:chat,roleId:role,text:"Новая цель без замены"}).id).toBe(next);
    db.prepare("UPDATE chat_goals SET status='paused' WHERE id=?").run(next);
    db.prepare("UPDATE chat_work_plans SET status='active',stop_reason=NULL,source_message_id=? WHERE chat_id=?").run(first,chat);
    expect((await remove(next)).statusCode).toBe(200);
    expect(db.prepare("SELECT status FROM chat_work_plans WHERE chat_id=?").get(chat)).toEqual({status:"active"});
    const planUrl="/api/threads/"+chat+"/work-plans/"+role;
    expect((await app.inject({method:"DELETE",url:planUrl,headers})).statusCode).toBe(200);
    expect(db.prepare("SELECT 1 FROM chat_work_plans WHERE chat_id=?").get(chat)).toBeUndefined();
  } finally { await app.close(); }
});

it.each(["dismiss", "replace", "replace-in-queue", "active"] as const)("recovers a saved explicit goal only if it still owns the delivery (%s)", async scenario=>{
  const {chat,first,follow}=setup("recovery-"+scenario);
  const {recoverAgentDelivery}=await import("../src/routes/chats.js");
  const {dismissChatGoal}=await import("../src/runtime/chatGoals.js");
  const {currentChatGeneration}=await import("../src/runtime/chatQueue.js");
  const {startChatRun}=await import("../src/runtime/PiRuntimeAdapter.js");
  const run=vi.mocked(startChatRun);
  run.mockClear();
  db.prepare("UPDATE chat_messages SET work_mode='work',chat_mode='goal',execution_mode='chat' WHERE id=?").run(first);
  const generation=currentChatGeneration(chat,role);
  db.prepare("INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,message_id,session_generation,payload_json,status) VALUES(?,?,?,?,?,?,?,'pending')")
    .run(first,chat,role,first,first,generation,JSON.stringify({mode:"goal",hop:0}));
  if(scenario==="dismiss"){
    db.prepare("UPDATE chat_goals SET status='blocked' WHERE id=?").run(first);
    dismissChatGoal(chat,first);
  } else if(scenario==="replace"){
    createChatGoal({id:follow,chatId:chat,roleId:role,text:"Новая цель",replaces:first});
  }
  expect(currentChatGeneration(chat,role)).toBe(generation);
  const input={chatId:chat,roleId:role,queueRowId:first};
  const recovery = async () => {
    if(scenario!=="replace-in-queue") return recoverAgentDelivery(input);
    const {enqueueChatReply}=await import("../src/runtime/chatSession.js");
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const blocker=enqueueChatReply(chat,role,()=>gate);
    try {
      const queued=recoverAgentDelivery(input);
      createChatGoal({id:follow,chatId:chat,roleId:role,text:"Новая цель пока старая ждёт",replaces:first});
      release();
      return await queued;
    } finally { release(); await blocker; }
  };
  const result=await recovery();
  if(scenario==="active"){
    expect(result.status).toBe("done");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toMatchObject({mode:"goal",messageId:first,goalId:first});
  } else {
    expect(result).toEqual({status:"fenced",replyId:null});
    expect(run).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status FROM chat_message_queue WHERE id=?").get(first)).toEqual({status:"superseded"});
    expect(latestChatGoal(chat)?.id).toBe(scenario==="dismiss" ? undefined : follow);
  }
});

it.each([true,false])("starts only the replacement goal from the live FIFO (journal=%s)", async journal=>{
  const {registerChatSteering}=await import("../src/runtime/chatSteering.js");
  const {setSetting}=await import("../src/lib/serverSettings.js");
  const {buildApp}=await import("../src/index.js");
  const {enqueueChatReply}=await import("../src/runtime/chatSession.js");
  const {startChatRun}=await import("../src/runtime/PiRuntimeAdapter.js");
  const run=vi.mocked(startChatRun);
  run.mockClear();
  const app=await buildApp();
  const {chat,first}=setup("live-fifo-replace-"+journal);
  setSetting("chat_delivery_journal_enabled",journal,null);
  db.prepare("DELETE FROM chat_goals WHERE id=?").run(first);
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const blocker=enqueueChatReply(chat,role,()=>gate);
  const steer=vi.fn(async()=>{});
  const previousRun=registerChatSteering({chatId:chat,roleId:role,executionMode:"chat",workMode:"goal",steer,outcome:Promise.resolve(true)});
  try {
    const reg=await app.inject({method:"POST",url:"/api/auth/register",payload:{name:"Цель",email:"goal-live-fifo-"+journal+"@test.local",password:"password-test-only"}});
    expect(reg.statusCode).toBe(200);
    const {user,token}=reg.json();
    db.prepare("UPDATE users SET role='owner' WHERE id=?").run(user.id);
    db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(chat,user.id);
    const headers={authorization:"Bearer "+token};
    const url="/api/threads/"+chat+"/messages";
    const original=await app.inject({method:"POST",url,headers,payload:{text:"Результат: Проверить оригинальную цель. Проверка: сверить с контрольными примерами.",work_mode:"goal"}});
    expect(original.statusCode).toBe(200);
    const firstId=latestChatGoal(chat)!.id;
    const replacement=await app.inject({method:"POST",url,headers,payload:{text:"Результат: Проверить новую цель. Проверка: сверить с контрольными примерами.",work_mode:"goal",replace_goal_id:firstId}});
    expect(replacement.statusCode).toBe(200);
    const secondId=latestChatGoal(chat)!.id;
    expect(secondId).not.toBe(firstId);
    expect(run).not.toHaveBeenCalled();
    previousRun.close();
    expect(steer).not.toHaveBeenCalled();
    release();
    let approval:any;
    await vi.waitFor(async()=>{
      approval=(await app.inject({url:"/api/threads/"+chat+"/composer-status",headers})).json().question_state.pending?.question;
      expect(approval?.questions[0]?.header).toBe("План цели");
    });
    expect(run).not.toHaveBeenCalled();
    const approved=await app.inject({method:"POST",url:"/api/threads/"+chat+"/questions/"+approval.id+"/answer",headers,
      payload:{answers:[{questionIndex:0,selected:["Утвердить план"]}]}});
    expect(approved.statusCode).toBe(200);
    await vi.waitFor(()=>expect(run.mock.calls.some(([call])=>call.goalId===secondId)).toBe(true));
    await enqueueChatReply(chat,role,async()=>null);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toMatchObject({mode:"goal",messageId:approved.json().message.id,goalId:secondId});
    expect(db.prepare("SELECT status FROM chat_message_queue WHERE message_id=?").get(firstId)).toEqual(journal ? {status:"superseded"} : undefined);
  } finally { previousRun.close(); release(); await blocker; await app.close(); setSetting("chat_delivery_journal_enabled",true,null); }
});

it.each(["before-recovery","while-queued"] as const)("never restarts an explicit goal after its author loses owner rights (%s)", async scenario=>{
  const {chat,first}=setup("revoked-goal-author-"+scenario);
  const {recoverAgentDelivery}=await import("../src/routes/chats.js");
  const {enqueueChatReply}=await import("../src/runtime/chatSession.js");
  const {currentChatGeneration}=await import("../src/runtime/chatQueue.js");
  const {startChatRun}=await import("../src/runtime/PiRuntimeAdapter.js");
  const run=vi.mocked(startChatRun);
  run.mockClear();
  db.prepare("UPDATE chat_messages SET work_mode='work',chat_mode='goal',execution_mode='chat' WHERE id=?").run(first);
  db.prepare("INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,message_id,session_generation,payload_json,status) VALUES(?,?,?,?,?,?,?,'pending')")
    .run(first,chat,role,first,first,currentChatGeneration(chat,role),JSON.stringify({mode:"goal",hop:0}));
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const blocker=scenario==="while-queued" ? enqueueChatReply(chat,role,()=>gate) : null;
  try {
    const start=()=>recoverAgentDelivery({chatId:chat,roleId:role,queueRowId:first});
    const waiting=blocker ? start() : null;
    db.prepare("UPDATE users SET role='viewer' WHERE id=?").run(owner);
    release();
    expect(await (waiting ?? start())).toEqual({status:"fenced",replyId:null});
    expect(run).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status FROM chat_message_queue WHERE id=?").get(first)).toEqual({status:"superseded"});
  } finally {
    release();
    await blocker;
    db.prepare("UPDATE users SET role='owner' WHERE id=?").run(owner);
  }
});
