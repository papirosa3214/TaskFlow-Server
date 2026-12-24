import {beforeAll,beforeEach,afterEach,it,expect,vi} from "vitest";
import db,{migrate,withOwnerChatCreation} from "../src/db.js";
import {runMigrations} from "../src/migrations.js";
import {saveJevSettings,resetJevSettings,getJevSettings} from "../src/lib/jev.js";
import {createResultVersion} from "../src/resultVersions.js";
import {registerChatSteering,offerChatSteering} from "../src/runtime/chatSteering.js";
let assist:any={};
beforeAll(async()=>{
 migrate();runMigrations();
 try { assist=await import("../src/lib/jevAssist.js"); } catch(error:any) {if(!String(error).includes("Cannot find")&&!String(error).includes("Failed to load"))throw error;}
 db.prepare("INSERT INTO users(id,name,email,password_hash,role,type) VALUES('jev-owner','Owner','jev-owner@test','fixture','owner','human')").run();
 db.prepare("INSERT INTO tasks(id,title,description,creator_id) VALUES('jev-task','Fix chat','Show verified report','jev-owner')").run();
 db.prepare("UPDATE users SET role='agent' WHERE id='u1'").run();
 withOwnerChatCreation("jev-owner",()=>db.prepare("INSERT INTO chats(id,title,created_by) VALUES('jev-chat','Chat','jev-owner')").run());
});
beforeEach(()=>{resetJevSettings();saveJevSettings({apiKey:"fixture-jev-key",reportReviewEnabled:true,chatIntentEnabled:true});});
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});
const response=(answers:any)=>vi.stubGlobal("fetch",vi.fn(async()=>new Response(JSON.stringify({model:"jev-1.14.0",answers}))));
const intent=(choice:string,confidence=0.9)=>response({intent:{type:"choice",choice,confidence,probabilities:{[choice]:1}}});
it("exposes independent controls for the two advisory scenarios",()=>{
 expect(getJevSettings()).toMatchObject({reportReviewEnabled:true,chatIntentEnabled:true,chatIntentMinConfidence:0.7});
 saveJevSettings({reportReviewEnabled:false});expect(getJevSettings().chatIntentEnabled).toBe(true);
});
it("question guidance preserves the original request and asks for a verbal answer",async()=>{
 intent("question");const result=await assist.classifyChatIntent?.({message:"Почему ты это сделал?",history:"Роль сообщила о правке"});
 expect(result?.intent).toBe("question");const block=assist.chatIntentGuidance?.(result);
 expect(block).toContain("ответ словами");expect(block).toContain("не является разрешением");
 const sent=JSON.parse(String((fetch as any).mock.calls[0][1].body));expect(sent.state.message).toBe("Почему ты это сделал?");expect(sent.state.history).toContain("сообщила");
});
it("falls back on uncertain intent",async()=>{
 intent("execute",0.4);expect(await assist.classifyChatIntent?.({message:"Ну да"})).toBeNull();
});
it("keeps mixed requests distinct from a pure question",async()=>{
 intent("mixed");const result=await assist.classifyChatIntent?.({message:"Почему так? Исправь сортировку."});
 expect(result?.intent).toBe("mixed");expect(assist.chatIntentGuidance?.(result)).toContain("явно порученную");
});
it("does not call the provider when the scenario is disabled",async()=>{
 saveJevSettings({chatIntentEnabled:false});const network=vi.fn();vi.stubGlobal("fetch",network);
 expect(await assist.classifyChatIntent?.({message:"Что сделано?"})).toBeNull();expect(network).not.toHaveBeenCalled();
});
it("keeps ordinary chat intent inside the current room and role session",async()=>{
 withOwnerChatCreation("jev-owner",()=>db.prepare("INSERT INTO chats(id,title,created_by) VALUES('jev-foreign-chat','Other chat','jev-owner')").run());
 const insert=db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel,is_session_marker) VALUES(?,?, 'jev-owner',?, 'chat',?)");
 insert.run("intent-old","jev-chat","OLD_SESSION",0);
 insert.run("intent-foreign","jev-foreign-chat","OTHER_CHAT",0);
 insert.run("intent-boundary","jev-chat","SESSION_MARKER",1);
 insert.run("intent-current","jev-chat","CURRENT_HISTORY",0);
 insert.run("intent-question","jev-chat","Почему?",0);
 intent("question");
 expect(await assist.chatIntentBlockForMessage("jev-chat","intent-question","jev-owner")).toContain("ответ словами");
 const {state}=JSON.parse(String((fetch as any).mock.calls[0][1].body));
 expect(state.history).toContain("CURRENT_HISTORY");
 expect(state.history).not.toMatch(/OLD_SESSION|OTHER_CHAT|SESSION_MARKER/);
 expect(await assist.chatIntentBlockForMessage("jev-chat","intent-foreign","jev-owner")).toBe("");
 expect(fetch).toHaveBeenCalledTimes(1);
 expect(await assist.chatIntentBlockForMessage("jev-chat","intent-question","jev-owner",true)).toBe("Jev: question (0.9)");
});
it("preserves active chat input if Jev is unavailable",async()=>{
 const id="intent-unavailable";
 db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel) VALUES(?,'jev-chat','jev-owner','Исходный вопрос','chat')").run(id);
 vi.stubGlobal("fetch",vi.fn(async()=>new Response(null,{status:503})));
 const steer=vi.fn(async (_text:string)=>{});
 const run=registerChatSteering({chatId:"jev-chat",roleId:"fixture-role",steer,outcome:Promise.resolve(true)});
 try{
  const receipt=await offerChatSteering("jev-chat","fixture-role",id,{from:"Owner",chatId:"jev-chat",chatTitle:"Chat",body:"Исходный вопрос"});
  expect(receipt).not.toBeNull();
  expect(steer.mock.calls[0][0]).toContain("Исходный вопрос");
  expect(steer.mock.calls[0][0]).not.toContain("Ориентир JEV");
 }finally{run.close();}
});
it("delivers active input without automatic intent advice and preserves its receipt",async()=>{
 const id="intent-steer-clean";
 db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel) VALUES(?,'jev-chat','jev-owner','Почему так?','chat')").run(id);
 intent("question");
 const steer=vi.fn(async (_text:string)=>{});
 const run=registerChatSteering({chatId:"jev-chat",roleId:"fixture-role",steer,outcome:Promise.resolve(true)});
 try{
  const receipt=await offerChatSteering("jev-chat","fixture-role",id,{from:"Owner",chatId:"jev-chat",chatTitle:"Chat",body:"Почему так?"});
  const sent=steer.mock.calls[0]?.[0];
  expect(sent).toContain("Почему так?");
  expect(sent).not.toMatch(/Оценка намерения|ответ словами/);
  expect(fetch).not.toHaveBeenCalled();
  expect(receipt).not.toBeNull();
  run.observe({type:"message_start",message:{role:"user",content:sent}});
  run.close();
  expect(await receipt!.consumed).toBe(true);
 }finally{run.close();}
});
it("gives the critic specific concerns and does not create a verdict",async()=>{
 const answers=Object.fromEntries(["alignment","evidence","limitations"].map(name=>[name,{type:"choice",choice:name==="evidence"?"gap":"supported",confidence:0.9,probabilities:{[name==="evidence"?"gap":"supported"]:1}}]));
 response(answers);
 const block=await assist.reviewReportByJev?.({task:{title:"Fix chat"},reports:[{id:"report-1",text:"Исправлено. Тесты пройдены."}],evidence:[]});
 expect(block).toContain("Проверки и доказательства");expect(block).toContain("не является вердиктом");
 expect(db.prepare("SELECT count(*) n FROM reviews").get()).toEqual({n:0});
});
it("loads the current task result for pre-review without leaking another task",async()=>{
 db.prepare("INSERT INTO tasks(id,title,creator_id) VALUES('jev-foreign','Other task','jev-owner')").run();
 createResultVersion({taskId:"jev-foreign",createdBy:"jev-owner",result:"FOREIGN_PRIVATE_RESULT",evidence:[]});
 createResultVersion({taskId:"jev-task",createdBy:"jev-owner",result:"Current submitted result",evidence:[{test:"chat",status:"passed"}]});
 response(Object.fromEntries(["alignment","evidence","limitations"].map(name=>[name,{type:"choice",choice:"supported",confidence:0.9,probabilities:{supported:1}}])));
 const block=await assist.reportReviewBlockForTask?.("jev-task");expect(block).toContain("JEV");
 const sent=JSON.parse(String((fetch as any).mock.calls[0][1].body));expect(JSON.stringify(sent.state)).toContain("Current submitted result");expect(JSON.stringify(sent.state)).not.toContain("FOREIGN_PRIVATE_RESULT");
});
it("returns no invented pre-review when no report exists",async()=>{
 db.prepare("INSERT INTO tasks(id,title,creator_id) VALUES('jev-empty','Empty','jev-owner')").run();
 const network=vi.fn();vi.stubGlobal("fetch",network);expect(await assist.reportReviewBlockForTask?.("jev-empty")).toBe("");expect(network).not.toHaveBeenCalled();
});

it("preserves FIFO when the first SDK input is slow",async()=>{
 let release!:()=>void;
 const gate=new Promise<void>(resolve=>release=resolve);
 const steer=vi.fn(async(text:string)=>{if(text.includes("fifo-1"))await gate;});
 const run=registerChatSteering({chatId:"jev-chat",roleId:"fifo-role",steer,outcome:Promise.resolve(true)});
 const source={from:"Owner",chatId:"jev-chat",chatTitle:"Chat"};
 try{
  const first=offerChatSteering("jev-chat","fifo-role","fifo-1",{...source,body:"fifo-1"});
  const second=offerChatSteering("jev-chat","fifo-role","fifo-2",{...source,body:"fifo-2"});
  await vi.waitFor(()=>expect(steer).toHaveBeenCalledTimes(1));
  expect(steer.mock.calls[0][0]).toContain("fifo-1");
  release();await Promise.all([first,second]);
  expect(steer.mock.calls[1][0]).toContain("fifo-2");
 }finally{release();run.close();}
});

it("passes report uncertainty to the critic rather than silently dropping all checks",async()=>{
 response(Object.fromEntries(["alignment","evidence","limitations"].map(name=>[name,{type:"choice",choice:"unclear",confidence:0.3,probabilities:{unclear:0.6,gap:0.4}}])));
 const block=await assist.reviewReportByJev({task:{title:"Fix"},reports:[{id:"r",text:"Done"}],evidence:[]});
 expect(block).toContain("недостаточно уверенности");expect(block).toContain("не является вердиктом");
});

it("does not block a clear request, a weak clarification or classifier outage",async()=>{
 const id="intent-general-clarification";
 db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel) VALUES(?,'jev-chat','jev-owner','Сравни цены двух указанных тарифов за месяц','chat')").run(id);
 const intentAnswer={type:"choice",choice:"execute",confidence:0.92,probabilities:{execute:1}};
 response({intent:intentAnswer,clarification:{type:"choice",choice:"none",confidence:0.99,probabilities:{none:1}}});
 expect(await assist.assessChatInputForMessage("jev-chat",id,"jev-owner",true)).toEqual({intent:{intent:"execute",confidence:0.92},clarification:null,clarificationChecked:true});
 response({intent:intentAnswer,clarification:{type:"choice",choice:"target",confidence:0.75,probabilities:{target:1}}});
 expect((await assist.assessChatInputForMessage("jev-chat",id,"jev-owner",true)).clarification).toBeNull();
 vi.stubGlobal("fetch",vi.fn(async()=>new Response(null,{status:503})));
 expect(await assist.assessChatInputForMessage("jev-chat",id,"jev-owner",true)).toEqual({intent:null,clarification:null,clarificationChecked:false});
});

it("MAK-285 оценивает масштаб и уточнения одним запросом Jev",async()=>{
 const id="intent-work-route";
 db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel) VALUES(?,'jev-chat','jev-owner','Исправь и проверь','chat')").run(id);
 const pick=(choice:string,confidence=0.95)=>({type:"choice",choice,confidence,probabilities:{[choice]:1}});
 for(const [kind,size,gap,expected] of [
  ["execute","multi","none","PLAN"],["mixed","single","none","QUICK"],
  ["question","multi","none","ANSWER"],["execute","single","target","CLARIFY"],
  ["stop","multi","none",undefined],["execute","weak","none",undefined],
 ]){
  response({intent:pick(kind!),scope:pick(size==="weak"?"multi":size!,size==="weak"?0.2:0.95),clarification:pick(gap!)});
  const result=await assist.assessChatInputForMessage("jev-chat",id,"jev-owner",true);
  expect(result.route).toBe(expected);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse((fetch as any).mock.calls[0][1].body).questions.scope).toBeDefined();
 }
});
