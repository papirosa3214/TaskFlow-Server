import {expect,it} from "vitest";
import {MemoryConsultationGuard,memoryReminderForChat} from "../src/runtime/memoryConsultationGuard.js";
it("reminds exactly on tenth call and only once",()=>{
 const g=new MemoryConsultationGuard();
 for(let i=1;i<10;i++) expect(g.observe("read",{})).toBeNull();
 expect(g.observe("read",{})).toContain("10");
 for(let i=0;i<30;i++) expect(g.observe("read",{})).toBeNull();
});
for(const tool of ["taskflow_recall","taskflow_kb_search"]) it(tool+" suppresses reminder including tenth call",()=>{
 const g=new MemoryConsultationGuard();
 for(let i=0;i<9;i++)g.observe("read",{});
 expect(g.observe(tool,{query:"queue"})).toBeNull();
 expect(g.observe("read",{})).toBeNull();
});
it("gateway invoke counts but describe and discover do not",()=>{
 for(const action of ["describe","discover","invoke"]){
 const g=new MemoryConsultationGuard();
 g.observe("taskflow",{action,operation:"taskflow_recall"});
 for(let i=0;i<8;i++)g.observe("read",{});
 expect(Boolean(g.observe("read",{}))).toBe(action!=="invoke");
 }
});
it("writing memory and mentioning recall in shell text are not consultations",()=>{
 const g=new MemoryConsultationGuard();
 g.observe("taskflow_remember",{});
 g.observe("bash",{command:"echo taskflow_recall"});
 for(let i=0;i<7;i++)g.observe("read",{});
 expect(g.observe("read",{})).toBeTruthy();
});
it("new turn has its own budget",()=>{
 const g=new MemoryConsultationGuard();g.observe("taskflow_recall",{});
 const next=new MemoryConsultationGuard();
 for(let i=0;i<9;i++)next.observe("read",{});
 expect(next.observe("read",{})).toBeTruthy();
});
it("lookup inside taskflow_batch counts as consultation",()=>{
 for(const action of ["recall","kb_search","taskflow_recall"]){
  const g=new MemoryConsultationGuard();
  for(let i=0;i<9;i++)g.observe("read",{});
  expect(g.observe("taskflow_batch",{ops:[{action:"plan_read",args:{}},{action,args:{query:"корзина"}}]})).toBeNull();
  expect(g.observe("read",{})).toBeNull();
 }
});
it("batch without lookup neither counts as consultation nor resets the budget",()=>{
 const g=new MemoryConsultationGuard();
 for(let i=0;i<8;i++)g.observe("read",{});
 g.observe("taskflow_batch",{ops:[{action:"thread_send"},{action:"task"}]});
 expect(g.observe("read",{})).toBeTruthy();
});
it("reminder text no longer sends the role to the retired gateway",()=>{
 const g=new MemoryConsultationGuard();
 for(let i=0;i<9;i++)g.observe("read",{});
 const text=String(g.observe("read",{}));
 expect(text).toContain("taskflow_recall");
 expect(text).toContain("taskflow_batch");
 expect(text).not.toContain("discover/describe");
});

it("keeps the tenth-call hit for audit but suppresses its text only in ordinary work chat",()=>{
 const guard=new MemoryConsultationGuard();
 for(let i=0;i<9;i++)expect(guard.observe("read",{})).toBeNull();
 const hit=guard.observe("read",{});
 expect(hit).toContain("10");
 const ordinary={workMode:"work",executionMode:"chat" as const,activeGoal:false,compactOnly:false};
 expect(memoryReminderForChat(hit,ordinary)).toBeNull();
 expect(memoryReminderForChat(hit,{...ordinary,activeGoal:true})).toBe(hit);
 expect(memoryReminderForChat(hit,{...ordinary,executionMode:"card"})).toBe(hit);
  expect(memoryReminderForChat(hit,{...ordinary,workMode:"plan"})).toBe(hit);
 expect(memoryReminderForChat(hit,{...ordinary,compactOnly:true})).toBe(hit);
 expect(guard.observe("read",{})).toBeNull();
});
