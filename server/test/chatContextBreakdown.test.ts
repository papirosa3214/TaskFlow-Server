import { describe, expect, it } from "vitest";
import { estimateTokens } from "../src/runtime/tokenEstimate.js";
import { contextBreakdown } from "../src/runtime/chatContextUsage.js";

const session = (messages: any[]) => ({
  systemPrompt: "x".repeat(400),
  getActiveToolNames: () => ["read"],
  getAllTools: () => [
    { name: "read", description: "d", parameters: {} },
    { name: "write", description: "не активен", parameters: {} },
  ],
  state: { messages },
});

describe("разбивка занятого окна контекста", () => {
  it("части по ролям сообщений, сумма равна настоящему итогу", () => {
    const b = contextBreakdown(session([
      { role: "user", content: [{ type: "text", text: "y".repeat(80) }] },
      { role: "assistant", content: [{ type: "text", text: "z".repeat(40) }] },
      { role: "toolResult", content: [{ type: "text", text: "w".repeat(40) }] },
    ]), 1000)!;
    expect(b.system).toBe(100);
    expect(b.user).toBeGreaterThan(0);
    expect(b.assistant).toBeGreaterThan(0);
    expect(b.toolResults).toBeGreaterThan(0);
    expect(b.system + b.tools + b.user + b.assistant + b.toolResults + b.other).toBe(1000);
  });

  it("не подгоняет длинный вывод инструмента под меньший итог", () => {
    const s = session([{ role: "toolResult", content: [{ type: "text", text: "x".repeat(40_000) }] }]);
    expect(contextBreakdown(s, 1000)).toBeNull();
  });

  it("длина истории не меняет независимую оценку инструкций и схем", () => {
    const short = session([{ role: "toolResult", content: [{ type: "text", text: "ok" }] }]);
    const long = session([{ role: "toolResult", content: [{ type: "text", text: "x".repeat(40_000) }] }]);
    const baseline = contextBreakdown(short, 20_000)!;
    const b = contextBreakdown(long, 20_000)!;
    expect(b.system).toBe(100);
    expect(b.tools).toBe(baseline.tools);
    expect(b.toolResults).toBe(10_000);
    expect(Object.values(b).reduce((a, n) => a + n, 0)).toBe(20_000);
  });

  it("использует общий оценщик кириллицы для инструкций", () => {
    const s = { ...session([]), systemPrompt: "я".repeat(1200) };
    expect(contextBreakdown(s, 1000)?.system).toBe(estimateTokens(s.systemPrompt));
  });

  it("не показывает выдуманную разбивку, если обязательные части не помещаются в итог", () => {
    expect(contextBreakdown(session([]), 50)).toBeNull();
  });

  it("берёт активную проекцию после компакции, а не архивные сообщения состояния", () => {
    const s = {
      ...session([{ role: "toolResult", content: [{ type: "text", text: "ARCHIVE".repeat(1000) }] }]),
      sessionManager: { buildSessionContext: () => ({ messages: [{ role: "user", content: "current" }] }) },
    };
    const b = contextBreakdown(s, 1000)!;
    expect(b.toolResults).toBe(0);
    expect(b.user).toBeGreaterThan(0);
  });

  it("обновления системной инструкции не попадают в вывод инструментов и не меняют её размер", () => {
    const b = contextBreakdown(session([
      { role: "system", content: "", sections: { preamble: "old".repeat(5000) } },
    ]), 1000)!;
    expect(b.system).toBe(100);
    expect(b.toolResults).toBe(0);
  });

  it("выжимка относится к прочему, а не к результатам инструментов", () => {
    const b = contextBreakdown(session([{ role: "compactionSummary", summary: "previous decisions" }]), 1000)!;
    expect(b.toolResults).toBe(0);
    expect(b.other).toBeGreaterThan(0);
  });

  it("не масштабирует историю даже ради небольшого несовпадения с итогом", () => {
    const s = { ...session([
      { role: "user", content: "x".repeat(4) },
      { role: "assistant", content: [{ type: "text", text: "y".repeat(4) }] },
      { role: "toolResult", content: [{ type: "text", text: "z".repeat(4) }] },
    ]), getActiveToolNames: () => [], getAllTools: () => [] };
    expect(contextBreakdown(s, 102)).toBeNull();
    const b = contextBreakdown(s, 103)!;
    expect(b).toEqual({ system: 100, tools: 0, user: 1, assistant: 1, toolResults: 1, other: 0 });
  });

  it.each([NaN, Infinity, -1, 0.5])("не строит разбивку для некорректного итога %s", total => {
    expect(contextBreakdown(session([]), total)).toBeNull();
  });
});

it("restores the same role's last measured context in the composer after a server restart", async () => {
  const { buildApp } = await import("../src/index.js");
  const { default: db } = await import("../src/db.js");
  const { _clearChatContextForTests, openChatSession, closeChatSession, resetChatContext } = await import("../src/runtime/chatContextUsage.js");
  const app = await buildApp();
  try {
    const owner=await app.inject({method:"POST",url:"/api/auth/register",payload:{name:"Context owner",email:"context-cold@test.invalid",password:"context-test-password"}});
    expect(owner.statusCode).toBe(200);
    const {user,token}=owner.json();
    db.prepare("UPDATE users SET role='agent' WHERE id='u1'").run();
    db.prepare("UPDATE users SET role='owner' WHERE id=?").run(user.id);
    db.prepare("INSERT OR IGNORE INTO roles(key,title) VALUES ('builder','Builder')").run();
    db.prepare("INSERT OR IGNORE INTO users (id,name,email,password_hash,role,role_key,type,is_system_bot) VALUES ('role_builder','Builder','context-builder@test.invalid','not-a-login','agent','builder','ai',1)").run();
    (await import("../src/roleRouting.js")).refreshRoles();
    const headers={authorization:"Bearer "+token};
    const chat=await app.inject({method:"POST",url:"/api/threads",headers,payload:{title:"Context cold",kind:"direct",member_ids:["role_builder"]}});
    expect(chat.statusCode).toBe(200);
    const id=chat.json().chat.id, role="role_builder";
    const read=async()=>{
      const res=await app.inject({method:"GET",url:"/api/threads/"+id+"/controls?role_id="+role,headers});
      expect(res.statusCode).toBe(200);
      return res.json().context;
    };
    db.prepare("INSERT INTO chat_sessions(chat_id,role_id,pi_session_id,generation) VALUES(?,?,?,1)").run(id,role,"pi-same");
    db.prepare("INSERT INTO chat_session_details(chat_id,role_id,session_id,model,updated_at) VALUES(?,?,?,?,?)").run(id,role,"pi-same","opencode-go/deepseek-v4.1-flash","2026-12-08 10:00:00");
    db.prepare("INSERT INTO chat_context_usage(chat_id,role_id,tokens,context_window,measured_at) VALUES(?,?,?,?,?)").run(id,role,12345,1000000,"2026-12-08 10:05:00");
    _clearChatContextForTests();
    expect(await read()).toMatchObject({status:"measured",tokens:12345,contextWindow:1000000,
      sessionID:"pi-same",provider:"opencode-go",model:"deepseek-v4.1-flash",isEstimate:true,breakdown:null});
    db.prepare("UPDATE chat_session_details SET updated_at=? WHERE chat_id=? AND role_id=?").run("2026-12-08 10:06:00",id,role);
    expect(await read()).toMatchObject({status:"no_session",tokens:null});
    db.prepare("UPDATE chat_session_details SET updated_at=? WHERE chat_id=? AND role_id=?").run("2026-12-08 10:00:00",id,role);
    db.prepare("UPDATE chat_sessions SET pi_session_id=? WHERE chat_id=? AND role_id=?").run("pi-other",id,role);
    expect(await read()).toMatchObject({status:"no_session",tokens:null});
    db.prepare("UPDATE chat_sessions SET pi_session_id=? WHERE chat_id=? AND role_id=?").run("pi-same",id,role);
    db.prepare("INSERT INTO chat_session_generation(chat_id,role_id,generation) VALUES(?,?,2)").run(id,role);
    expect(await read()).toMatchObject({status:"no_session",tokens:null});
    db.prepare("DELETE FROM chat_session_generation WHERE chat_id=? AND role_id=?").run(id,role);
    // A prior estimated row can be upgraded from the same canonical Pi transcript,
    // but not from a previous generation, an unmeasured pending turn or compaction.
    const { sessionHistoryFile } = await import("../src/runtime/roleHome.js");
    const { activeSessionIdOf, sessionWorkspaceKey } = await import("../src/lib/chatSessionModel.js");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    const { readChatListContext } = await import("../src/runtime/chatContextUsage.js");
    const active = activeSessionIdOf(id);
    const file = sessionHistoryFile("builder",active ? sessionWorkspaceKey(id,active) : id,id);
    mkdirSync(dirname(file),{recursive:true});
    const header = {type:"session",id:"pi-same"};
    const answer = {type:"message",message:{role:"assistant",provider:"opencode-go",model:"deepseek-v4.1-flash",
      timestamp:Date.parse("2026-12-08T10:04:59.500Z"),stopReason:"stop",usage:{input:400,cacheRead:5000,cacheWrite:200,output:20}}};
    const save = (...rows:any[]) => writeFileSync(file,rows.map(row=>JSON.stringify(row)).join("\n")+"\n");
    save(header,answer);
    db.prepare("UPDATE chat_context_usage SET pi_estimate=1 WHERE chat_id=? AND role_id=?").run(id,role);
    expect(await read()).toMatchObject({tokens:5600,isEstimate:false,measuredAt:"2026-12-08T10:04:59.500Z"});
    expect(readChatListContext(id)).toMatchObject({tokens:5600,measured_at:"2026-12-08T10:04:59.500Z"});
    save(header,answer,{type:"message",message:{role:"user",timestamp:Date.parse("2026-12-08T10:05:01Z"),content:"pending"}});
    expect(await read()).toMatchObject({tokens:12345,isEstimate:true});
    save(header,answer,{type:"message",message:{role:"toolResult",timestamp:Date.parse("2026-12-08T10:05:01Z"),content:[]}});
    expect(await read()).toMatchObject({tokens:12345,isEstimate:true});
    save(header,answer,{type:"compaction",summary:"new context"});
    expect(await read()).toMatchObject({tokens:12345,isEstimate:true});
    save(header,{...answer,message:{...answer.message,stopReason:"toolUse"}});
    expect(await read()).toMatchObject({tokens:12345,isEstimate:true});
    save({type:"session",id:"other-pi"},answer);
    expect(await read()).toMatchObject({tokens:12345,isEstimate:true});
    save(header,{...answer,message:{...answer.message,timestamp:Date.parse("2026-12-08T09:59:59Z")}});
    expect(await read()).toMatchObject({tokens:12345,isEstimate:true});
    save(header,{...answer,message:{...answer.message,timestamp:Date.parse("2026-12-08T10:05:01Z")}});
    expect(await read()).toMatchObject({tokens:12345,isEstimate:true});
    save(header,{...answer,message:{...answer.message,model:"other-model"}});
    expect(await read()).toMatchObject({tokens:12345,isEstimate:true});
    save(header,answer);
    // A user turn queued but not yet appended to the transcript is still pending.
    db.prepare("INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,session_generation,payload_json,status) VALUES(?,?,?,?,1,'{}','pending')")
      .run("context-pending",id,role,"context-pending");
    expect(await read()).toMatchObject({tokens:12345,isEstimate:true});
    db.prepare("UPDATE chat_message_queue SET status='picked' WHERE id='context-pending'").run();
    expect(await read()).toMatchObject({tokens:12345,isEstimate:true});
    db.prepare("DELETE FROM chat_message_queue WHERE id='context-pending'").run();
    db.prepare("UPDATE chat_context_usage SET pi_estimate=NULL WHERE chat_id=? AND role_id=?").run(id,role);
    expect(await read()).toMatchObject({tokens:5600,isEstimate:false});
    // The existing controls endpoint serves the fresh source without an iOS change.
    const { installContextHygiene } = await import("../src/runtime/contextHygiene.js");
    const measured={...session([{role:"user",content:"x".repeat(800)}]),agent:{},model:{contextWindow:1_000_000}};
    installContextHygiene(measured);
    openChatSession({chatId:id,roleId:role,session:measured,sessionId:"pi-same",model:"deepseek-v4.1-flash",provider:"opencode-go"});
    const projected=await read();
    expect(projected).toMatchObject({status:"measured",contextWindow:1_000_000,isEstimate:true,breakdown:{user:200}});
    expect(projected.tokens).toBeLessThan(400);
    closeChatSession(id,role);
    expect((await read()).tokens).toBe(projected.tokens);
    const exact={...session([{role:"assistant",provider:"opencode-go",model:"deepseek-v4.1-flash",
      timestamp:Date.now(),stopReason:"stop",content:[{type:"text",text:"answer"}],
      usage:{input:400,cacheRead:5000,cacheWrite:200,output:20}}]),agent:{},model:{contextWindow:1_000_000}};
    installContextHygiene(exact);
    openChatSession({chatId:id,roleId:role,session:exact,sessionId:"pi-same",model:"deepseek-v4.1-flash",provider:"opencode-go"});
    closeChatSession(id,role);
    _clearChatContextForTests();
    expect(await read()).toMatchObject({tokens:5600,isEstimate:false,sessionID:"pi-same"});
    resetChatContext(id,role);
    expect(db.prepare("SELECT 1 FROM chat_context_usage WHERE chat_id=? AND role_id=?").get(id,role)).toBeUndefined();
  } finally { await app.close(); }
},15000);

it("measures the current session independently of the previous provider usage", async () => {
  const { openChatSession, readChatContext, closeChatSession, markChatContextCompacted, resetChatContext } = await import("../src/runtime/chatContextUsage.js");
  const { installContextHygiene } = await import("../src/runtime/contextHygiene.js");
  const chatId="window-meter", roleId="agent";
  let messages:any[]=[{role:"user",content:"x".repeat(400)}];
  const s={
    ...session([]),agent:{},sessionManager:{buildSessionContext:()=>({messages})},
    getContextUsage:()=>({tokens:89997,contextWindow:1_000_000}),
  };
  installContextHygiene(s);
  try {
    openChatSession({chatId,roleId,session:s,sessionId:"current",model:"model",provider:"provider"});
    const baseline=readChatContext(chatId,roleId);
    expect(baseline.tokens).toBeLessThan(500);
    messages=[...messages,{role:"user",content:"z".repeat(4000)}];
    const grown=readChatContext(chatId,roleId);
    expect(grown.tokens!-baseline.tokens!).toBe(1000);
    expect(Object.values(grown.breakdown!).reduce((a,b)=>a+b,0)).toBe(grown.tokens);
    messages=[{role:"compactionSummary",summary:"kept decisions"}];
    closeChatSession(chatId,roleId);
    markChatContextCompacted(chatId,roleId);
    expect(readChatContext(chatId,roleId)).toMatchObject({status:"measured",isEstimate:true,contextWindow:1_000_000});
    expect(readChatContext(chatId,roleId).tokens).toBeLessThan(baseline.tokens!);
  } finally { resetChatContext(chatId,roleId); }
});

it("keeps all live pairs in the meter and only the budgeted history when idle", async () => {
  const { currentWindowContext, installContextHygiene } = await import("../src/runtime/contextHygiene.js");
  const key={chatId:"meter",messageId:"current"};
  const user={role:"user",content:JSON.stringify({chat_id:key.chatId,reply_to:key.messageId,now:"today"})+"\nquestion"};
  const toolPairs=Array.from({length:12},(_,i)=>[
    {role:"assistant",content:[{type:"toolCall",id:`t${i}`,name:"read",arguments:{}}]},
    {role:"toolResult",toolCallId:`t${i}`,content:[{type:"text",text:"x".repeat(100)}]},
  ]).flat();
  const messages=[user,...toolPairs,{role:"assistant",stopReason:"stop",content:[{type:"text",text:"Done"}]}];
  const s={agent:{},isStreaming:true,state:{messages},sessionManager:{buildSessionContext:()=>({messages})}};
  installContextHygiene(s,{historyToolBudget:key});
  expect(currentWindowContext(s)!.filter(m=>m.role==="toolResult")).toHaveLength(12);
  s.isStreaming=false;
  const idle=currentWindowContext(s)!;
  expect(idle.filter(m=>m.role==="toolResult")).toHaveLength(6);
  expect(idle.filter(m=>m.role==="user")).toEqual([user]);
  expect(messages).toHaveLength(26);
});

it("counts the real provider input including cache, and estimates instruction revisions after compaction", async () => {
  const { openChatSession, readChatContext, closeChatSession, resetChatContext } = await import("../src/runtime/chatContextUsage.js");
  const { installContextHygiene } = await import("../src/runtime/contextHygiene.js");
  const chatId="full-meter", roleId="agent", provider="openai-codex", model="codex";
  const instr={role:"system",content:"",sections:{preamble:"d".repeat(32_000)},timestamp:20};
  const answer={role:"assistant",provider,model,stopReason:"stop",timestamp:30,content:[{type:"text",text:"Done"}],
    usage:{input:563,cacheRead:106880,cacheWrite:0,output:74,totalTokens:107517}};
  let messages:any[]=[{role:"user",content:"question",timestamp:10},instr,answer];
  const s={...session([]),agent:{},isStreaming:false,
    model:{contextWindow:500_000,compat:{supportsMidConvoSystemMessages:true}},
    sessionManager:{buildSessionContext:()=>({messages})}};
  installContextHygiene(s,{provider});
  try {
    openChatSession({chatId,roleId,session:s,sessionId:"current",model,provider});
    expect(readChatContext(chatId,roleId)).toMatchObject({tokens:107443,isEstimate:false});
    messages=[{role:"compactionSummary",summary:"kept decisions",timestamp:40},instr,answer];
    const compacted=readChatContext(chatId,roleId);
    expect(compacted).toMatchObject({isEstimate:true,breakdown:{system:expect.any(Number)}});
    expect(compacted.breakdown!.system).toBeGreaterThan(8000);
    expect(compacted.tokens).toBeLessThan(11000);
    closeChatSession(chatId,roleId);
  } finally { resetChatContext(chatId,roleId); }
});

it("recovers an existing session without treating a different session, model or compaction as fresh usage", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readLastProviderContext } = await import("../src/runtime/chatContextMeasurement.js");
  const dir=mkdtempSync(join(tmpdir(),"taskflow-context-"));
  const file=join(dir,"messages.jsonl");
  const header={type:"session",id:"expected-id"};
  const assistant={type:"message",message:{role:"assistant",provider:"openai-codex",model:"sol",
    timestamp:Date.now(),stopReason:"stop",usage:{input:563,cacheRead:106880,cacheWrite:0,output:74}}};
  const write=(...rows:any[])=>writeFileSync(file, rows.map(row=>JSON.stringify(row)).join("\n")+"\n");
  try {
    write(header,{type:"message",message:{role:"user",content:"x".repeat(90_000)}},assistant);
    expect(readLastProviderContext(file,"expected-id","openai-codex","sol")?.tokens).toBe(107443);
    expect(readLastProviderContext(file,"other-id","openai-codex","sol")).toBeNull();
    expect(readLastProviderContext(file,"expected-id","openai-codex","other-model")).toBeNull();
    write(header,assistant,{type:"compaction",summary:"kept decisions"});
    expect(readLastProviderContext(file,"expected-id","openai-codex","sol")).toBeNull();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

it("estimates only the instructions the selected transport actually retains", async () => {
  const { estimateSystemContext } = await import("../src/runtime/chatContextMeasurement.js");
  const base={role:"system",content:"",sections:{preamble:"a".repeat(400)},timestamp:1,
    toolsAdded:[{name:"read",description:"example",parameters:{type:"object"}}]};
  const update={role:"system",content:"",sections:{preamble:"b".repeat(400)},timestamp:2};
  const transcript=[base,{role:"user",content:"test"},update];
  const folded=estimateSystemContext("not in request".repeat(9000),[],transcript,false);
  const inline=estimateSystemContext("not in request".repeat(9000),[],transcript,true);
  expect(folded.system).toBe(100);
  expect(inline.system).toBeGreaterThan(200);
  expect(inline.system).toBeLessThan(220);
  expect(inline.tools).toBe(folded.tools);
});


it("uses the last real provider input despite synthetic role checklist, not an unmeasured new request", async () => {
  const { openChatSession, readChatContext, resetChatContext } = await import("../src/runtime/chatContextUsage.js");
  const { installContextHygiene } = await import("../src/runtime/contextHygiene.js");
  const chatId="checklist-meter",roleId="agent",provider="minimax",model="MiniMax-M3.1-Flash";
  const user={role:"user",content:"question",timestamp:10};
  const answer={role:"assistant",provider,model,stopReason:"stop",timestamp:20,
    content:[{type:"text",text:"answer"}],usage:{input:1504,cacheRead:85717,cacheWrite:0,output:313}};
  let messages:any[]=[user,answer];
  let invalidatingEntry:any=null;
  let sessionID="current";
  const s={...session([]),agent:{},isStreaming:false,model:{contextWindow:1_000_000},
    sessionManager:{buildSessionContext:()=>({messages}),getSessionId:()=>sessionID,
      getBranch:()=>[{type:"message",message:messages.at(-1)},...(invalidatingEntry?[invalidatingEntry]:[])]}};
  installContextHygiene(s,{provider,roleFiles:{prompt:{sections:{preamble:"rules",role_file:"",agents_file:""},text:"rules"},
    turnData:()=> "Чек-лист: completed"}});
  try {
    openChatSession({chatId,roleId,session:s,sessionId:"current",model,provider});
    expect(readChatContext(chatId,roleId)).toMatchObject({tokens:87221,isEstimate:false,measuredAt:new Date(20).toISOString()});
    const later={...answer,timestamp:21,usage:{...answer.usage,cacheRead:86600}};
    messages=[user,answer,{role:"user",content:"next",timestamp:20},later];
    expect(readChatContext(chatId,roleId)).toMatchObject({tokens:88104,isEstimate:false});
    messages=[user,answer,{role:"user",content:"pending",timestamp:22}];
    expect(readChatContext(chatId,roleId)).toMatchObject({isEstimate:true});
    messages=[user,answer,{role:"toolResult",content:[{type:"text",text:"pending"}],timestamp:22}];
    expect(readChatContext(chatId,roleId)).toMatchObject({isEstimate:true});
    messages=[{role:"compactionSummary",summary:"kept",timestamp:22},answer];
    expect(readChatContext(chatId,roleId)).toMatchObject({isEstimate:true});
    messages=[user,{...answer,stopReason:"toolUse"}];
    expect(readChatContext(chatId,roleId)).toMatchObject({isEstimate:true});
    messages=[user,{...answer,model:"different"}];
    expect(readChatContext(chatId,roleId)).toMatchObject({isEstimate:true});
    messages=[user,answer];
    invalidatingEntry={type:"context_edit"};
    expect(readChatContext(chatId,roleId)).toMatchObject({isEstimate:true});
    invalidatingEntry={type:"compaction"};
    expect(readChatContext(chatId,roleId)).toMatchObject({isEstimate:true});
    invalidatingEntry={type:"session_info"};
    expect(readChatContext(chatId,roleId)).toMatchObject({isEstimate:false,tokens:87221});
    invalidatingEntry=null;
    sessionID="wrong-session";
    expect(readChatContext(chatId,roleId)).toMatchObject({isEstimate:true});
    sessionID="current";
    s.isStreaming=true;
    expect(readChatContext(chatId,roleId)).toMatchObject({isEstimate:true});
  } finally {resetChatContext(chatId,roleId);}
});
