import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildApp } from "../src/index.js";
import db, { withOwnerChatCreation } from "../src/db.js";
import { isQuietSystemMessage } from "../src/lib/serviceNoise.js";
import type { FastifyInstance } from "fastify";
let app: FastifyInstance; let token: string; let owner: string;
beforeAll(async()=>{
  app=await buildApp();
  owner=(db.prepare("SELECT id FROM users WHERE role='owner' LIMIT 1").get() as {id:string}).id;
  token=app.jwt.sign({id:owner});
  withOwnerChatCreation(owner,()=>db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES(?,?,'group',?)").run("quiet-chat","Quiet",owner));
  db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run("quiet-chat",owner);
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel) VALUES(?,?,?,?,'chat')").run("chat-work","quiet-chat",owner,"Исследуй");
});
afterAll(async()=>{await app?.close()});

it("projects a native subagent result once, keeps the digest and its evidence for the parent", async()=>{
  const {visibleChatSql}=await import("../src/lib/serviceNoise.js");
  const {loadChatMessage}=await import("../src/lib/chatMessages.js");
  const parent="quiet-chat", child="quiet-subagent-child", card="quiet-subagent-card", digest="quiet-subagent-digest";
  const evidence={room_chat_id:child,session_id:"sess:"+child,tools:{web_search:{ok:7,error:1},taskflow_doc_write:{ok:1,error:0}},document_write_status:"saved",documents:[{id:"saved-note",title:"Исследование",ref:"note://saved-note"}],errors:[{tool:"web_search",error:"Ошибка: long private technical report"}]};
  const raw="Ответ роли «Исследователь» на вопрос «Нужно исследование»:\n"+
    'Дочерняя сессия: '+child+'. Прочитать исходный ответ: taskflow_chat_read(chat_id="'+child+'").\n'+
    "Проверяемые данные сервера (конец хода не доказывает выполнение задачи; качество исследования отдельно не проверено):\n"+
    JSON.stringify(evidence)+"\nТекст ответа роли (её утверждения сверяй с данными сервера):\n"+"Подробный результат ".repeat(200);
  const coordination={question_id:"subagent:quiet",recipient_id:owner,requester_name:"Помощник",recipient_name:"Исследователь",question:"Исследуй",child_chat_id:child,origin_message_id:"chat-work",status:"answered",activity:"Ответ получен",created_at:"2026-10-26T00:00:00Z",last_activity_at:"2026-10-26T00:00:01Z",answer:"Подробный результат ".repeat(200),terminal:true,call_kind:"subagent"};
  withOwnerChatCreation(owner,()=>db.prepare("INSERT INTO chats(id,title,kind,created_by,branch_of_chat_id,call_role_id,call_state) VALUES(?,?,'group',?,?,?,'finished')").run(child,"Child",owner,parent,owner));
  db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES('taskflow_system','Система','system@test.local','!','agent','ai')").run();
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel,message_type,steps) VALUES(?,?,?,?,'chat','system',?)").run(card,parent,owner,"Помощник → Исследователь: Ответ получен",JSON.stringify({duration_ms:0,items:[],coordination}));
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel,message_type) VALUES(?,?,?,?,'chat','system')").run(digest,parent,"taskflow_system",raw);
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel,reply_to_message_id) VALUES(?,?,?,?,'chat',?)").run("quiet-subagent-final",parent,owner,"Итог Помощника",digest);
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel) VALUES(?,?,?,?,'chat')").run("quiet-subagent-child-answer",child,owner,coordination.answer);
  try{
    const response=await app.inject({method:"GET",url:"/api/threads/quiet-chat/messages",headers:{authorization:`Bearer ${token}`}});
    const messages=response.json().messages;
    expect(messages.find((m:any)=>m.id===digest)).toBeUndefined();
    const projected=messages.find((m:any)=>m.id===card);
    expect(projected.coordination).toMatchObject({status:"answered",child_chat_id:child});
    expect(projected.coordination.answer).toContain("note://saved-note");
    expect(JSON.stringify(projected.coordination.answer_blocks)).toContain("note://saved-note");
    const {addClient,removeClient,broadcast}=await import("../src/ws.js");
    const sent:string[]=[];
    const socket={readyState:1,send:(line:string)=>sent.push(line)} as any;
    addClient(owner,socket);
    try{
      broadcast(owner,{type:"chat:new",message:loadChatMessage(digest)});
      broadcast(owner,{type:"chat:new",message:loadChatMessage(card)});
      broadcast(owner,{type:"chat:new",message:{id:"actual-warning",from_user_id:"taskflow_system",kind:"system",text:"Ошибка: нужна проверка владельца"}});
      const events=sent.map(s=>JSON.parse(s)).filter(e=>e.type==="chat:new");
      expect(events.map(e=>e.message.id)).toEqual([card,"actual-warning"]);
      expect(events[0].message.coordination.answer).toBe(projected.coordination.answer);
    }finally{removeClient(owner,socket);}
    const reopened=await app.inject({method:"GET",url:"/api/threads/quiet-chat/messages",headers:{authorization:`Bearer ${token}`}});
    expect(reopened.json().messages.map((m:any)=>m.id)).toEqual(messages.map((m:any)=>m.id));
    const after=await app.inject({method:"GET",url:`/api/threads/quiet-chat/messages?after=${projected.sequence}`,headers:{authorization:`Bearer ${token}`}});
    expect(after.json().messages.map((m:any)=>m.id)).toEqual(["quiet-subagent-final"]);
    expect(projected.coordination.answer.length).toBeLessThan(800);
    expect(projected.coordination.answer).not.toContain("long private technical");
    expect(messages.find((m:any)=>m.id==="quiet-subagent-final").reply_to_message_id).toBe(card);
    expect(db.prepare(`SELECT id FROM chat_messages m WHERE m.id=? AND ${visibleChatSql("m")}`).get(digest)).toBeUndefined();
    expect(isQuietSystemMessage(loadChatMessage(digest))).toBe(true);
    expect((db.prepare("SELECT text FROM chat_messages WHERE id=?").get(digest) as any).text).toBe(raw);
    expect((db.prepare("SELECT text FROM chat_messages WHERE id=?").get("quiet-subagent-child-answer") as any).text).toBe(coordination.answer);
    // A paused/failed child can have a saved document; the link does not
    // relabel the terminal failure as success.
    db.prepare("UPDATE chats SET call_state='failed' WHERE id=?").run(child);
    db.prepare("UPDATE chat_messages SET steps=? WHERE id=?").run(JSON.stringify({duration_ms:0,items:[],coordination:{...coordination,answer:"Ход роли не состоялся: Исследование приостановлено: бюджет исчерпан",status:"error"}}),card);
    const failed=loadChatMessage(card) as any;
    expect(failed.coordination.status).toBe("error");
    expect(failed.coordination.answer).toContain("Исследование приостановлено");
    expect(failed.coordination.answer).toContain("note://saved-note");
    // A true failed write does not create a false saved-document claim.
    db.prepare("UPDATE chat_messages SET text=? WHERE id=?").run(raw.replace(JSON.stringify(evidence),JSON.stringify({...evidence,document_write_status:"failed",documents:[]})),digest);
    const failedWrite=loadChatMessage(card) as any;
    expect(failedWrite.coordination.answer).toContain("Документ не сохранён");
    expect(failedWrite.coordination.answer).not.toContain("note://saved-note");
    expect(failedWrite.coordination.status).toBe("error");
    // Fallback when no observable card exists: never hide an orphan digest.
    db.prepare("DELETE FROM chat_messages WHERE id=?").run(card);
    expect(isQuietSystemMessage(loadChatMessage(digest))).toBe(false);
  } finally{
    db.prepare("DELETE FROM chat_messages WHERE id IN (?,?,?)").run("quiet-subagent-final",digest,card);
    db.prepare("DELETE FROM chats WHERE id=?").run(child);
  }
});

it("publishes the terminal native card only after the actual digest is saved, and wakes the parent on the exact raw row",async()=>{
  const {seedRoleAccounts}=await import("./helpers/seedOwner.js");
  seedRoleAccounts(db);
  const routes=await import("../src/routes/chats.js");
  const delivery=vi.spyOn(routes,"recoverAgentDelivery").mockResolvedValue(undefined as any);
  vi.stubGlobal("fetch",async()=>{throw Error("Network disabled in fixture");});
  const {createRoleCallTool,pendingRoleCallRuns,resetAllRoleCallCounters}=await import("../src/runtime/roleCallTool.js");
  const {addClient,removeClient}=await import("../src/ws.js");
  const actor="u-secretary", parent="native-role-call-presentation";
  withOwnerChatCreation(owner,()=>db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES(?,?,'direct',?)").run(parent,"Fixture",owner));
  for(const id of [owner,actor]) db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(parent,id);
  const source="native-role-call-source";
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel) VALUES(?,?,?,?,'chat')").run(source,parent,owner,"Изучи репозиторий в паре с исследователем и сохрани отчёт");
  resetAllRoleCallCounters();
  const sent:string[]=[];
  const socket={readyState:1,send:(line:string)=>sent.push(line)} as any;
  addClient(owner,socket);
  const answer="Проверенный результат исследования ".repeat(100);
  try{
    const runner=vi.fn(async()=>({text:answer,sessionId:"fixture"}));
    const tool=createRoleCallTool({actor,role:"secretary",mode:"work",runId:"fake",chatId:parent,messageId:source},runner);
    const started:any=await tool.execute("call-fixture",{role:"researcher",question:"Исследуй"});
    expect(started.details.started).toBe(true);
    await pendingRoleCallRuns();
    expect(runner).toHaveBeenCalledTimes(1);
    const child=started.details.room_chat_id;
    const messages=sent.map(t=>JSON.parse(t)).filter(e=>e.type==="chat:new"&&e.message.chat_id===parent);
    const terminal=messages.filter(e=>e.message.coordination?.terminal);
    expect(terminal).toHaveLength(1);
    expect(terminal[0].message.coordination).toMatchObject({status:"answered",child_chat_id:child});
    expect(terminal[0].message.coordination.answer.length).toBeLessThan(400);
    expect(messages.every(e=>!e.message.text.includes("Проверяемые данные сервера"))).toBe(true);
    const digest=db.prepare("SELECT id,text FROM chat_messages WHERE chat_id=? AND from_user_id='taskflow_system' AND text LIKE 'Ответ роли «%'").get(parent) as {id:string;text:string};
    expect(digest.text).toContain(answer.trim());
    const queue=db.prepare("SELECT id,message_id FROM chat_message_queue WHERE chat_id=? AND message_id=?").get(parent,digest.id) as {id:string;message_id:string};
    expect(queue.message_id).toBe(digest.id);
    await vi.waitFor(()=>expect(delivery).toHaveBeenCalledWith({chatId:parent,roleId:actor,queueRowId:queue.id}));
    const response=await app.inject({method:"GET",url:`/api/threads/${parent}/messages`,headers:{authorization:`Bearer ${token}`}});
    const history=response.json().messages;
    expect(history.find((m:any)=>m.id===digest.id)).toBeUndefined();
    expect(history.find((m:any)=>m.id===terminal[0].message.id).coordination.answer).toBe(terminal[0].message.coordination.answer);
  }finally{delivery.mockRestore();vi.unstubAllGlobals();removeClient(owner,socket);}
});
