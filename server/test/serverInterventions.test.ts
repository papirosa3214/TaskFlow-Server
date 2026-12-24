import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import * as guidance from "../src/runtime/serverGuidance.js";
import { logGuardHit } from "../src/runtime/guardJournal.js";
let app: Awaited<ReturnType<typeof buildApp>>, owner:string, other:string;
const url="/api/admin/server-settings/interventions";
beforeAll(async()=>{
 app=await buildApp();
 for(const name of ["info-owner","info-viewer"]){
  const r=await app.inject({method:"POST",url:"/api/auth/register",payload:{name,email:name+Date.now()+"@test",password:"password123"}});
  const b=r.json();db.prepare("UPDATE users SET role=? WHERE id=?").run(name==="info-owner"?"owner":"viewer",b.user.id);
  if(name==="info-owner")owner=b.token;else other=b.token;
 }
});
afterAll(async()=>{await app.close();});
describe("owner-visible server interventions",()=>{
 it("returns mechanism explanations only to the owner",async()=>{
  const response=await app.inject({url,headers:{authorization:`Bearer ${owner}`}});
  expect(response.statusCode).toBe(200);
  expect(response.json().mechanisms.some((x:any)=>x.id==="statusRhythm"&&x.condition)).toBe(true);
  expect((await app.inject({url,headers:{authorization:`Bearer ${other}`}})).statusCode).toBe(403);
 });
 it("records queued guidance with exact text and scopes chat/task separately",async()=>{
  const bind=(guidance as any).setServerGuidanceContext;expect(bind).toBeTypeOf("function");
  const session={agent:{steer:()=>{}}};bind(session,{role:"secretary",chatId:"info-chat"});
  await guidance.sendServerGuidance(session,{source:"plan_hint",text:"Конкретная подсказка чату"});
  bind(session,{role:"builder",taskId:"info-task"});
  await guidance.sendServerGuidance(session,{source:"thinking_guard",text:"Конкретная подсказка задаче"});
  const response=await app.inject({url:url+"?scope=task",headers:{authorization:`Bearer ${owner}`}});
  const rows=response.json().events;
  expect(rows.some((x:any)=>x.scope==="task"&&x.status==="Передано в очередь сессии"&&x.text.includes("Конкретная подсказка задаче"))).toBe(true);
  expect(rows.every((x:any)=>x.scope==="task")).toBe(true);
 });
 it("records failed delivery without calling another transport",async()=>{
  const bind=(guidance as any).setServerGuidanceContext;expect(bind).toBeTypeOf("function");
  const session={agent:{steer:()=>{throw Error("closed");}}};bind(session,{role:"secretary",chatId:"info-failed"});
  await expect(guidance.sendServerGuidance(session,{source:"runtime_guards",text:"Не передана"})).rejects.toThrow("closed");
  const response=await app.inject({url:url+"?scope=chat",headers:{authorization:`Bearer ${owner}`}});
  expect(response.json().events.some((x:any)=>x.status==="Не удалось передать"&&x.text.includes("Не передана"))).toBe(true);
 });
 it("gives every mechanism its live state and lets the owner toggle hint settings",async()=>{
  const headers={authorization:`Bearer ${owner}`};
  let response=await app.inject({url,headers});
  const status=response.json().mechanisms.find((x:any)=>x.id==="statusRhythm");
  expect(status.settingKey).toBe("hint_status_rhythm_enabled");
  expect(status.enabled).toBe(false);
  const memory=response.json().mechanisms.find((x:any)=>x.id==="memoryConsultation");
  expect(memory.settingKey).toBe("hint_memory_consultation_enabled");
  expect(memory.enabled).toBe(true);
  const put=await app.inject({method:"PUT",url:"/api/admin/server-settings/hint_status_rhythm_enabled",headers,payload:{value:true}});
  expect(put.statusCode,put.body).toBe(200);
  response=await app.inject({url,headers});
  expect(response.json().mechanisms.find((x:any)=>x.id==="statusRhythm").enabled).toBe(true);
  await app.inject({method:"POST",url:"/api/admin/server-settings/hint_status_rhythm_enabled/reset",headers,payload:{}});
  response=await app.inject({url,headers});
  expect(response.json().mechanisms.find((x:any)=>x.id==="statusRhythm").enabled).toBe(false);
 });
 it("returns guardrail limits with live values from server settings",async()=>{
  const headers={authorization:`Bearer ${owner}`};
  let response=await app.inject({url,headers});
  const turn=response.json().limits.find((x:any)=>x.id==="turn_budget");
  expect(turn).toBeTruthy();
  expect(turn.current).toContain("20 вызовов");
  expect(turn.settingKeys).toContain("chat_work_max_tool_calls");
  expect(turn.group).toBe("ограничения");
  const skills=response.json().limits.find((x:any)=>x.id==="skills_per_turn");
  expect(skills.current).toContain("2 навыка");
  expect(skills.relatedMechanisms.some((x:any)=>x.id==="instructions")).toBe(true);
  const put=await app.inject({method:"PUT",url:"/api/admin/server-settings/chat_work_max_tool_calls",headers,payload:{value:7}});
  expect(put.statusCode,put.body).toBe(200);
  response=await app.inject({url,headers});
  expect(response.json().limits.find((x:any)=>x.id==="turn_budget").current).toContain("7 вызовов");
  await app.inject({method:"POST",url:"/api/admin/server-settings/chat_work_max_tool_calls/reset",headers,payload:{}});
 });
 it("adds an unknown guard from the journal to the catalog automatically",async()=>{
  logGuardHit({guard:"brandNewGuard" as any,role:"secretary",chatId:"info-new-guard",text:"Новый сторож"});
  const response=await app.inject({url,headers:{authorization:`Bearer ${owner}`}});
  const entry=response.json().mechanisms.find((x:any)=>x.id==="guard:brandNewGuard");
  expect(entry).toBeTruthy();
  expect(entry.title).toBe("brandNewGuard");
  expect(response.json().events.find((x:any)=>x.text==="Новый сторож")?.title).toBe("brandNewGuard");
 });
 it("does not claim legacy guard hits were delivered",async()=>{
  logGuardHit({guard:"statusRhythm",role:"secretary",chatId:"info-legacy",text:"Старое срабатывание"});
  const response=await app.inject({url,headers:{authorization:`Bearer ${owner}`}});
  expect(response.statusCode).toBe(200);
  expect(response.json().events.find((x:any)=>x.text==="Старое срабатывание")?.status).toBe("Сформировано; результат передачи не записан");
 });
});
