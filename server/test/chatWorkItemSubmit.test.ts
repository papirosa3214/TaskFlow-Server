// Явная сдача текущего пункта чатового чек-листа (карточка b504958a,
// контракт §5): идемпотентность, устаревший ход, отказ прямого перехода.
//
// RED на старом коде: маршрута сдачи не было вовсе — пункт закрывался
// переписыванием плана, а поздний ответ старого хода двигал состояние.
import { buildRoleToolCatalog } from "../src/runtime/roleToolCatalog.js";
import crypto from "node:crypto";
import { beforeAll, afterAll, it, expect } from "vitest";
import { buildApp } from "../src/index.js";
import db,{withOwnerChatCreation} from "../src/db.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";
import { chatPlanView, chatPlanProcedureFindings, readChatWorkPlan, saveChatWorkPlan, stopChatWorkPlan, submitChatWorkItem } from "../src/lib/subtaskWorkPlan.js";

let app: any;
const role = "role_builder";
const planItems = [
  { id: "impl", title: "Реализовать", state: "pending" as const },
  { id: "verify", title: "Проверить", state: "pending" as const },
  { id: "report", title: "Рассказать", state: "pending" as const },
];

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  seedRoleAccounts(db);
});
afterAll(async () => { await app.close(); });

/** Чат + живой ход роли: без живой доставки сдача не принимается. */
function chatWithRun(generation = 1, items=planItems, withSource=false, role = "role_builder") {
  const chatId = crypto.randomUUID();
  withOwnerChatCreation("u1",()=>db.prepare("INSERT INTO chats(id,kind,created_by) VALUES(?,'group','u1')").run(chatId));
  for (const member of ["u1", role])
    db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(chatId, member);
  db.prepare("INSERT INTO chat_session_generation(chat_id,role_id,generation) VALUES(?,?,?)").run(chatId, role, generation);
  const messageId = crypto.randomUUID();
  db.prepare(
    "INSERT INTO chat_messages(id,chat_id,from_user_id,text,created_at) VALUES(?,?,'u1','Сделай работу',datetime('now'))",
  ).run(messageId, chatId);
  const deliveryId = crypto.randomUUID();
  db.prepare(
    `INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,message_id,session_generation,payload_json,status,updated_at)
     VALUES(?,?,?,?,?,?,'{}','picked',datetime('now'))`,
  ).run(deliveryId, chatId, role, deliveryId, messageId, generation);
  saveChatWorkPlan(chatId, role, 0, items as any, withSource ? {sourceMessageId:messageId} : {});
  return { chatId, messageId, deliveryId };
}

/** Следующий ход той же роли в том же чате. */
function anotherRun(chatId: string) {
  const messageId = crypto.randomUUID();
  db.prepare(
    "INSERT INTO chat_messages(id,chat_id,from_user_id,text,created_at) VALUES(?,?,'u1','Продолжай',datetime('now'))",
  ).run(messageId, chatId);
  const deliveryId = crypto.randomUUID();
  db.prepare(
    `INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,message_id,session_generation,payload_json,status,updated_at)
     VALUES(?,?,?,?,?,1,'{}','picked',datetime('now'))`,
  ).run(deliveryId, chatId, role, deliveryId, messageId);
  return messageId;
}

it("видит вызов роли из другого хода и снимает ожидание делегирования", async () => {
  const { chatId, messageId } = chatWithRun(1, planItems, true);
  db.prepare("UPDATE chat_work_plans SET cycle_json=? WHERE chat_id=? AND role_id=?")
    .run(JSON.stringify({ flow: { phase: "work" }, items: ["impl"] }), chatId, role);
  const child = crypto.randomUUID();
  withOwnerChatCreation("u1", () => db.prepare("INSERT INTO chats(id,kind,created_by,branch_of_chat_id,call_role_id,call_state,created_at) VALUES(?,?,?,?,?,?,datetime('now'))")
    .run(child, "direct", "u1", chatId, "role_researcher", "finished"));
  const { chatCycleStore } = await import("../src/runtime/chatWorkCycleStore.js");
  const store = chatCycleStore(chatId, role, messageId);
  expect(store.state().delegate).toBe(false);
  expect(store.state().targets).toContain("chat:" + child);
});

it("сдача текущего пункта открывает следующий и повышает версию", () => {
  const { chatId, messageId } = chatWithRun();
  const result = submitChatWorkItem({ chatId, roleId: role, itemId: "impl", result: "Сделал.", outcome: "done", messageId });
  expect(result.current_item_id).toBe("verify");
  expect(result.next_item?.id).toBe("verify");
  expect(result.item.state).toBe("done");
  expect(result.plan_revision).toBe(2);
  expect(chatPlanView(chatId, role)!.items.map((i) => i.state)).toEqual(["done", "in_progress", "pending"]);
});

it("прямой переход через несданный пункт отвергается и план не меняется", () => {
  const { chatId, messageId } = chatWithRun();
  expect(() =>
    submitChatWorkItem({ chatId, roleId: role, itemId: "report", result: "Готово.", outcome: "done", messageId }),
  ).toThrow(/только текущий пункт/);
  const view = chatPlanView(chatId, role)!;
  expect(view.current_item_id).toBe("impl");
  expect(view.revision).toBe(1);
  expect(view.items[0].state).toBe("in_progress");
});

it("повтор той же сдачи не создаёт второго эффекта, а другой итог отклоняется", () => {
  const { chatId, messageId } = chatWithRun();
  const first = submitChatWorkItem({ chatId, roleId: role, itemId: "impl", result: "Сделал.", outcome: "done", messageId });
  const again = submitChatWorkItem({ chatId, roleId: role, itemId: "impl", result: "Сделал.", outcome: "done", messageId });
  expect(again.idempotent).toBe(true);
  expect(again.plan_revision).toBe(first.plan_revision);
  expect(chatPlanView(chatId, role)!.revision).toBe(2);
  // Другой ход (новое сообщение) — другой ключ: пункт уже сдан, второй записи нет.
  const second = anotherRun(chatId);
  expect(() =>
    submitChatWorkItem({ chatId, roleId: role, itemId: "impl", result: "Другой итог.", outcome: "done", messageId: second }),
  ).toThrow(/уже сдан/);
  expect(chatPlanView(chatId, role)!.revision).toBe(2);
});

it("поздний ответ старого поколения пункт не двигает", () => {
  const { chatId, messageId } = chatWithRun();
  // Владелец прислал уточнение: поколение пары выросло, ход стал прежним.
  db.prepare("UPDATE chat_session_generation SET generation=? WHERE chat_id=? AND role_id=?").run(2, chatId, role);
  expect(() =>
    submitChatWorkItem({ chatId, roleId: role, itemId: "impl", result: "Сделал.", outcome: "done", messageId }),
  ).toThrow(/устаревшего|закрытого хода/);
  const view = chatPlanView(chatId, role)!;
  expect(view.current_item_id).toBe("impl");
  expect(view.items[0].state).toBe("in_progress");
});

it("блокировка без причины и сдача без итога отвергаются", () => {
  const { chatId, messageId } = chatWithRun();
  expect(() =>
    submitChatWorkItem({ chatId, roleId: role, itemId: "impl", result: "Сделал.", outcome: "done", messageId }),
  ).not.toThrow();
  expect(() =>
    submitChatWorkItem({ chatId, roleId: role, itemId: "verify", outcome: "blocked", messageId }),
  ).toThrow(/block_type/);
  const blocked = submitChatWorkItem({
    chatId, roleId: role, itemId: "verify", outcome: "blocked", blockType: "needs_input", reason: "Жду ответ", messageId,
  });
  expect(blocked.item.state).toBe("blocked");
  // Блокированный пункт остаётся текущим: следующий не допускается.
  expect(blocked.current_item_id).toBe("verify");
  expect(blocked.view.items[2].state).toBe("pending");
});

it("последняя сдача закрывает план целиком", () => {
  const { chatId, messageId } = chatWithRun();
  for (const [itemId, text] of [["impl", "Сделал."], ["verify", "Проверил."], ["report", "Рассказал."]] as const)
    submitChatWorkItem({ chatId, roleId: role, itemId, result: text, outcome: "done", messageId });
  const view = chatPlanView(chatId, role)!;
  expect(view.status).toBe("finished");
  expect(view.current_item_id).toBeNull();
  expect(view.items.map((i) => i.state)).toEqual(["done", "done", "done"]);
});

it("маршрут сдачи отвечает кодом отказа и отдаёт следующий пункт", async () => {
  const { chatId, messageId } = chatWithRun();
  const token = app.jwt.sign({ id: role });
  const early = await app.inject({
    method: "POST",
    url: `/api/threads/${chatId}/work-plan/submit`,
    headers: { authorization: "Bearer " + token },
    payload: { item_id: "report", result: "Готово", message_id: messageId },
  });
  expect(early.statusCode).toBe(409);
  expect(JSON.parse(early.body).code).toBe("item_not_current");

  const ok = await app.inject({
    method: "POST",
    url: `/api/threads/${chatId}/work-plan/submit`,
    headers: { authorization: "Bearer " + token },
    payload: { item_id: "impl", result: "Сделал.", message_id: messageId },
  });
  expect(ok.statusCode, ok.body).toBe(200);
  expect(JSON.parse(ok.body).next_item.id).toBe("verify");
});


it("нативная операция из ядра сдает пункты через настоящий HTTP-маршрут и хранит итог", async () => {
  const {chatId,messageId}=chatWithRun();
  const catalog=buildRoleToolCatalog({role:"builder",mode:"work",runId:crypto.randomUUID(),chatId,messageId});
  expect(catalog.activeNames).toContain("taskflow_work_item_submit");
  const submit=catalog.customTools.find(tool=>tool.name==="taskflow_work_item_submit")!;
  await expect(submit.execute("skip",{item_id:"report",result:"Прыжок"})).rejects.toThrow(/текущий пункт/);
  expect(chatPlanView(chatId,role)!.current_item_id).toBe("impl");
  const first=await submit.execute("one",{item_id:"impl",result:"Сделал"});
  expect(JSON.parse(first.content[0].text).current_item_id).toBe("verify");
  const revision=chatPlanView(chatId,role)!.revision;
  await submit.execute("one",{item_id:"impl",result:"Сделал"});
  expect(chatPlanView(chatId,role)!.revision).toBe(revision);
  await submit.execute("two",{item_id:"verify",result:"Проверил"});
  await submit.execute("three",{item_id:"report",result:"Итог сохранён"});
  expect(chatPlanView(chatId,role)!.status).toBe("finished");
  expect(chatPlanView(chatId,role)!.items.map(item=>item.result)).toEqual(["Сделал","Проверил","Итог сохранён"]);
});


it("поздняя запись плана старым нативным ходом не снимает стоп", async()=>{
 const {chatId,messageId}=chatWithRun();
 const catalog=buildRoleToolCatalog({role:"builder",mode:"work",runId:crypto.randomUUID(),chatId,messageId});
 await app.inject({method:"POST",url:`/api/threads/${chatId}/stop`,headers:{authorization:"Bearer "+app.jwt.sign({id:"u1"})},payload:{role_id:role}});
 const write=catalog.customTools.find(tool=>tool.name==="taskflow_work_plan")!;
 await expect(write.execute("late-plan",{base_revision:0,items:[{id:"new",title:"Позднее продолжение",state:"pending"}]})).rejects.toThrow(/устаревш/);
 expect(chatPlanView(chatId,role)).toMatchObject({status:"finished",stop_reason:"owner_stop"});
});


it("тот же пункт доступен из ветки разговора, и сдача изменяет общий план",()=>{
 const {chatId}=chatWithRun();const branch=crypto.randomUUID();
 withOwnerChatCreation("u1",()=>db.prepare("INSERT INTO chats(id,kind,created_by,branch_of_chat_id) VALUES(?,?,?,?)").run(branch,"direct","u1",chatId));
 const messageId=crypto.randomUUID(),deliveryId=crypto.randomUUID();
 db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel) VALUES(?,?,?,?,?)").run(messageId,branch,"u1","Уточнение из ветки","chat");
 db.prepare("INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,message_id,session_generation,payload_json,status) VALUES(?,?,?,?,?,1,?,?)").run(deliveryId,branch,role,deliveryId,messageId,"{}","picked");
 expect(chatPlanView(branch,role)?.current_item_id).toBe("impl");
 const result=submitChatWorkItem({chatId:branch,roleId:role,itemId:"impl",result:"Учёл уточнение",outcome:"done",messageId});
 expect(result.current_item_id).toBe("verify");expect(chatPlanView(chatId,role)!.items[0].result).toBe("Учёл уточнение");
});

it("рабочий цикл Pi проверяет фактическую сдачу через API и переходит к следующему пункту", async()=>{
  const {chatId,messageId}=chatWithRun();
  const {ChatWorkCycle}=await import("../src/runtime/chatWorkCycle.js");
  const {chatCycleStore}=await import("../src/runtime/chatWorkCycleStore.js");
  const store=chatCycleStore(chatId,role);
  const cycle=new ChatWorkCycle(store.state,store);
  const catalog=buildRoleToolCatalog({role:"builder",mode:"work",runId:crypto.randomUUID(),chatId,messageId},[],cycle);
  const submit=catalog.customTools.find(tool=>tool.name==="taskflow_work_item_submit")!;
  const args={item_id:"impl",result:"Изменено",verification:"Сверил записанный текст"};
  await expect(submit.execute("early",args)).rejects.toThrow("проверк");
  expect(store.state().item).toBe("impl");
  await cycle.run("read",{},async()=>({content:[{type:"text",text:"Изменено"}]}));
  await submit.execute("accepted",args);
  expect(store.state().item).toBe("verify");
  await expect(submit.execute("reused",{...args,item_id:"verify"})).rejects.toThrow("проверк");
});

it("сдача без проверки закрывает план, а итоговый ответ не подменяется",async()=>{
 const {chatId,messageId}=chatWithRun(1,[planItems[0]]);
 db.prepare("UPDATE chat_work_plans SET source_message_id=? WHERE chat_id=?").run(messageId,chatId);
 const {ChatWorkCycle}=await import("../src/runtime/chatWorkCycle.js");
 const {ChatWorkflow}=await import("../src/runtime/chatWorkflow.js");
 const {chatCycleStore}=await import("../src/runtime/chatWorkCycleStore.js");
 const store=chatCycleStore(chatId,role,messageId);
 const workflow=new ChatWorkflow(store);
 const cycle=new ChatWorkCycle(store.state,store,"PLAN",workflow);
 const catalog=buildRoleToolCatalog({role:"builder",mode:"work",runId:crypto.randomUUID(),chatId,messageId},[],cycle);
 const submit=catalog.customTools.find(tool=>tool.name==="taskflow_work_item_submit")!;
 await cycle.run("read",{path:"a"},async()=>({content:[{type:"text",text:"результат"}]}));
 await submit.execute(crypto.randomUUID(),{item_id:"impl",result:"Выполнено",verification:"Сверено"});
 expect(chatPlanView(chatId,role)!.status).toBe("finished");
 expect(store.state().approved).toBe(true);
 expect(new ChatWorkCycle(store.state,store).finalNotice()).toBeNull();
});

it("сданный пункт без проверки закрывается своим результатом",async()=>{
  const {chatId,messageId}=chatWithRun(1,[planItems[0]],true);
  const {chatCycleStore}=await import("../src/runtime/chatWorkCycleStore.js");
  const {ChatWorkCycle}=await import("../src/runtime/chatWorkCycle.js");
  const store=chatCycleStore(chatId,role,messageId);
  const done=submitChatWorkItem({chatId,roleId:role,itemId:"impl",result:"Текущий результат",outcome:"done",messageId});
  expect(done.status).toBe("finished");
  expect(done.item.state).toBe("done");
  expect(()=>submitChatWorkItem({chatId,roleId:role,itemId:"impl",result:"Текущий результат",outcome:"done",messageId})).toThrow("План закрыт");
  expect(store.state().approved).toBe(true);
  expect(new ChatWorkCycle(store.state,store).finalNotice()).toBeNull();
});


it("Помощник принимает результат 411 символов без повторного вызова и не раздувает представление", () => {
  const assistant = "u-secretary";
  const {chatId,messageId}=chatWithRun(1,planItems,true,assistant);
  const text="а".repeat(411);
  const r=submitChatWorkItem({chatId,roleId:assistant,itemId:"impl",outcome:"done",result:text,messageId});
  expect(r.item.state).toBe("done");
  expect(r.item.result!.length).toBeLessThanOrEqual(400);
  expect(readChatWorkPlan(chatId,assistant)!.outcomes.impl.result).toBe(text);
});
it("Помощник сдаёт пункт вне очереди, замечание остаётся для проверяющего", () => {
  const assistant = "u-secretary";
  const {chatId,messageId}=chatWithRun(1,planItems,true,assistant);
  const r=submitChatWorkItem({chatId,roleId:assistant,itemId:"report",outcome:"done",result:"Отчёт подготовлен раньше.",messageId});
  expect(r.item.state).toBe("done");
  expect(r.current_item_id).toBe("impl");
  expect(readChatWorkPlan(chatId,assistant)!.outcomes.report).toMatchObject({procedure_warnings:[expect.stringContaining("вне очереди")],source_message_id:messageId});
  expect(chatPlanProcedureFindings(chatId,assistant,messageId)).toEqual([expect.stringContaining("вне очереди")]);
  expect(chatPlanProcedureFindings(chatId,assistant,"other")).toEqual([]);
});
it("Помощник закрывает пункт через запись плана с пояснением без 409", async () => {
  const assistant = "u-secretary";
  const {chatId,messageId}=chatWithRun(1,planItems,true,assistant);
  const response=await app.inject({method:"PUT",url:`/api/threads/${chatId}/work-plan`,headers:{authorization:"Bearer "+app.jwt.sign({id:assistant})},payload:{base_revision:1,message_id:messageId,items:planItems.map((item,i)=>i===0?{...item,state:"done",result:"Реализовал."}:item)}});
  expect(response.statusCode,response.body).toBe(200);
  expect(JSON.parse(response.body).current_item_id).toBe("verify");
  expect(readChatWorkPlan(chatId,assistant)!.outcomes.impl.result).toBe("Реализовал.");
});

it("Помощник принимает отметку без пояснения, но проверяющий видит пропуск", () => {
  const assistant="u-secretary";
  const {chatId,messageId}=chatWithRun(1,planItems,true,assistant);
  expect(submitChatWorkItem({chatId,roleId:assistant,itemId:"impl",outcome:"done",messageId}).item.state).toBe("done");
  expect(chatPlanProcedureFindings(chatId,assistant,messageId)).toEqual([expect.stringContaining("без пояснения")]);
});
it("Устаревший ход Помощника по-прежнему не закрывает пункт", () => {
  const assistant="u-secretary";
  const {chatId,messageId}=chatWithRun(1,planItems,true,assistant);
  db.prepare("UPDATE chat_session_generation SET generation=2 WHERE chat_id=? AND role_id=?").run(chatId,assistant);
  expect(()=>submitChatWorkItem({chatId,roleId:assistant,itemId:"report",outcome:"done",result:"Готово",messageId})).toThrow(/устаревшего/);
  expect(chatPlanView(chatId,assistant)!.items[2].state).toBe("pending");
});

it("Нативный инструмент Помощника не возвращает весь длинный результат или план", async () => {
  const assistant="u-secretary";
  const {chatId,messageId}=chatWithRun(1,planItems,true,assistant);
  const catalog=buildRoleToolCatalog({role:"secretary",mode:"work",runId:crypto.randomUUID(),chatId,messageId});
  const submit=catalog.customTools.find(tool=>tool.name==="taskflow_work_item_submit")!;
  expect(submit.description).toContain("желательно");
  const receipt=await submit.execute("long",{item_id:"impl",result:"а".repeat(411)});
  const parsed=JSON.parse(receipt.content[0].text);
  expect(parsed).toMatchObject({item:{id:"impl",state:"done"},current_item_id:"verify"});
  expect(parsed.view).toBeUndefined();
  expect(parsed.item.result).toBeUndefined();
  expect(readChatWorkPlan(chatId,assistant)!.outcomes.impl.result).toHaveLength(411);
});

it("Помощник отменяет несколько пунктов одной записью и выбирает исследование, без ложного done", async () => {
  const assistant="u-secretary";
  const {chatId,messageId}=chatWithRun(1,planItems,true,assistant);
  const auth={authorization:"Bearer "+app.jwt.sign({id:assistant})};
  const items=[
    ...planItems.map(item=>({...item,state:"cancelled",reason:"Владелец отменил задачу"})),
    {id:"research",title:"Исследование",state:"in_progress"},
    {id:"review",title:"Проверка",state:"pending"},
  ];
  const response=await app.inject({method:"PUT",url:`/api/threads/${chatId}/work-plan`,headers:auth,payload:{message_id:messageId,items}});
  expect(response.statusCode,response.body).toBe(200);
  expect(response.json().current_item_id).toBe("research");
  expect(response.json().items.slice(0,3).map((i:any)=>[i.state,i.cancelled])).toEqual([["stopped",true],["stopped",true],["stopped",true]]);
  expect(readChatWorkPlan(chatId,assistant)!.outcomes.impl.state).toBe("cancelled");
  expect(chatPlanProcedureFindings(chatId,assistant,messageId)).toEqual([]);
});

it("Помощник свободно переставляет текущий пункт и блокирует вне очереди, чужие правила unchanged", async () => {
  const assistant="u-secretary";
  const {chatId,messageId}=chatWithRun(1,planItems,true,assistant);
  const auth={authorization:"Bearer "+app.jwt.sign({id:assistant})};
  const response=await app.inject({method:"PUT",url:`/api/threads/${chatId}/work-plan`,headers:auth,payload:{message_id:messageId,base_revision:1,items:
    [ {...planItems[2],state:"in_progress"},planItems[0],planItems[1] ]}});
  expect(response.statusCode,response.body).toBe(200);
  expect(response.json().current_item_id).toBe("report");
  const block=await app.inject({method:"POST",url:`/api/threads/${chatId}/work-plan/submit`,headers:auth,payload:{message_id:messageId,item_id:"verify",outcome:"blocked",block_type:"dependency",reason:"ждём результат"}});
  expect(block.statusCode,block.body).toBe(200);
  expect(block.json().current_item_id).toBe("report");
  const cancel=await app.inject({method:"POST",url:`/api/threads/${chatId}/work-plan/submit`,headers:auth,payload:{message_id:messageId,item_id:"impl",outcome:"cancelled",reason:"Владелец отменил"}});
  expect(cancel.statusCode,cancel.body).toBe(200);
  expect(cancel.json().item).toMatchObject({state:"stopped",cancelled:true});
  expect(cancel.json().current_item_id).toBe("report");
});

it("Помощник может заменить устаревшие пункты новым заданием; пропущенное проверяет наблюдатель",async()=>{
  const assistant="u-secretary";
  const {chatId,messageId}=chatWithRun(1,planItems,true,assistant);
  const response=await app.inject({method:"PUT",url:`/api/threads/${chatId}/work-plan`,headers:{authorization:"Bearer "+app.jwt.sign({id:assistant})},payload:{message_id:messageId,items:[{id:"research",title:"Новое исследование",state:"in_progress"}]}});
  expect(response.statusCode,response.body).toBe(200);
  expect(response.json().current_item_id).toBe("research");
  expect(response.json().items.map((i:any)=>i.id)).toEqual(["research"]);
  expect(chatPlanProcedureFindings(chatId,assistant,messageId)).toHaveLength(3);
  expect(readChatWorkPlan(chatId,assistant)!.outcomes.impl.state).toBe("cancelled");
});

it("Помощник не расходует новые вызовы на отменённый пункт; нативные инструменты видят cancelled",async()=>{
  const assistant="u-secretary";
  const {chatId,messageId}=chatWithRun(1,planItems,true,assistant);
  const catalog=buildRoleToolCatalog({role:"secretary",mode:"work",runId:crypto.randomUUID(),chatId,messageId});
  const update=catalog.customTools.find(tool=>tool.name==="taskflow_work_plan")!;
  const submit=catalog.customTools.find(tool=>tool.name==="taskflow_work_item_submit")!;
  const result=await update.execute("cancel-batch",{items:planItems.map(i=>({...i,state:"cancelled",reason:"Владелец отменил"}))});
  const view=JSON.parse(result.content[0].text);
  expect(view.items.map((i:any)=>i.state)).toEqual(["cancelled","cancelled","cancelled"]);
  expect(view.status).toBe("finished");
  const repeat=await submit.execute("repeat",{item_id:"impl",outcome:"done",result:"ошибочная повторная сдача"});
  const receipt=JSON.parse(repeat.content[0].text);
  expect(receipt).toMatchObject({item:{id:"impl",state:"cancelled"},idempotent:true,status:"finished"});
  expect(readChatWorkPlan(chatId,assistant)!.outcomes.impl.state).toBe("cancelled");
});

it("Помощник принимает неполную блокировку как временную и оставляет замечание проверяющему",async()=>{
  const assistant="u-secretary";
  const {chatId,messageId}=chatWithRun(1,planItems,true,assistant);
  const response=await app.inject({method:"POST",url:`/api/threads/${chatId}/work-plan/submit`,headers:{authorization:"Bearer "+app.jwt.sign({id:assistant})},payload:{message_id:messageId,item_id:"report",outcome:"blocked",block_type:"deferred",reason:"Уточнить позже"}});
  expect(response.statusCode,response.body).toBe(200);
  expect(readChatWorkPlan(chatId,assistant)!.outcomes.report.block_type).toBe("transient");
  expect(chatPlanProcedureFindings(chatId,assistant,messageId)).toEqual([expect.stringContaining("Тип блокировки")]);
});
it("Серверный план цели Помощника может быть создан до сообщения-хода",()=>{
  const assistant="u-secretary";
  const {chatId}=chatWithRun(1,planItems,true,assistant);
  db.prepare("DELETE FROM chat_work_plans WHERE chat_id=? AND role_id=?").run(chatId,assistant);
  const plan=saveChatWorkPlan(chatId,assistant,0,planItems,{sourceMessageId:"approved-goal-id"});
  expect(plan.source_message_id).toBe("approved-goal-id");
  expect(chatPlanView(chatId,assistant)!.current_item_id).toBe("impl");
});

it("Стоп владельца не превращается в процедурный совет: прежний ход не возобновляет план",async()=>{
  const assistant="u-secretary";
  const {chatId,messageId}=chatWithRun(1,planItems,true,assistant);
  expect(stopChatWorkPlan(chatId,assistant,"owner_stop")?.status).toBe("finished");
  const auth={authorization:"Bearer "+app.jwt.sign({id:assistant})};
  const attempt=await app.inject({method:"PUT",url:`/api/threads/${chatId}/work-plan`,headers:auth,payload:{message_id:messageId,items:[{id:"again",title:"Продолжать",state:"in_progress"}]}});
  expect(attempt.statusCode).toBe(409);
  expect(chatPlanView(chatId,assistant)?.stop_reason).toBe("owner_stop");
  expect(()=>submitChatWorkItem({chatId,roleId:assistant,itemId:"impl",outcome:"cancelled",reason:"поздно",messageId})).toThrow(/План закрыт/);
});
