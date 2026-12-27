import { beforeAll, describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import db, {migrate} from "../src/db.js";
import {runMigrations} from "../src/migrations.js";
import {seedRoleAccounts} from "./helpers/seedOwner.js";
import {buildRoleToolCatalog} from "../src/runtime/roleToolCatalog.js";
beforeAll(()=>{migrate();runMigrations();seedRoleAccounts(db);});
import { runAsRoleCall } from "../src/runtime/roleCallTool.js";
import { withTurnBudget, turnBudgetUsed, resetTurnBudget, researchBudgetIncompleteReason, isTurnBudgetErrorResult, usesResearchTurnBudget } from "../src/runtime/turnBudget.js";

const success = {content:[{type:"text",text:"source"}]};
const search = {name:"web_search",execute:async (_id:string,_args:unknown)=>success};
const save = {name:"taskflow_doc_write",execute:async (_id:string,_args:unknown)=>success};
const caps = {name:"status",execute:async (_id:string,_args:unknown)=>success};
const searchError = {name:"web_get",execute:async (_id:string,_args:unknown)=>({isError:true,content:[{type:"text",text:"error"}]})};

describe("MAK-447 research child budget",()=>{
  it("native researcher gets the same adaptive budget in work/research modes regardless of caller",()=>{
    const input={role:"researcher",mode:"work",budgetId:"run"};
    expect(usesResearchTurnBudget(input)).toBe(true);
    expect(usesResearchTurnBudget({...input,mode:"deep_research"})).toBe(true);
    expect(usesResearchTurnBudget({...input,budgetId:undefined})).toBe(false);
    expect(usesResearchTurnBudget({...input,role:"builder"})).toBe(false);
    expect(usesResearchTurnBudget({...input,mode:"plan"})).toBe(false);
    expect(usesResearchTurnBudget({...input,mode:"goal"})).toBe(false);
    for(const requesterRole of ["secretary","architect"]){
      runAsRoleCall({requesterRole,recipientRole:"researcher"},()=>{
        expect(usesResearchTurnBudget(input)).toBe(true);
      });
    }
  });
  it("ordinary work still stops at the configured 20 even on productive work",async()=>{
    const run="ordinary-productive";
    const [tool]=withTurnBudget([search],run,"work");
    for(let i=0;i<20;i++) await tool.execute(String(i),{q:i});
    await expect(tool.execute("21",{q:20})).rejects.toThrow(/бюджет 20/);
    resetTurnBudget(run);
  });
  it("more than 20 distinct successful research calls execute in the same run; nested layers count once",async()=>{
    const run="research-progress";
    const inner=withTurnBudget([search],run,"work",true)[0];
    const outer=withTurnBudget([inner],run,"work",true)[0];
    for(let i=0;i<45;i++) await outer.execute(String(i),{q:"source "+i});
    expect(turnBudgetUsed(run)).toBe(45);
    expect(researchBudgetIncompleteReason(run)).toBeNull();
    resetTurnBudget(run);
  });
  it("repeated identical success and errors are not progress; reserve permits actual document save",async()=>{
    const run="research-stalled";
    const [tool,error,document,status]=withTurnBudget([search,searchError,save,caps],run,"work",true);
    for(let i=0;i<20;i++){
      if(i%2===0) await tool.execute(String(i),{q:"same",request_id:String(i)});
      else await error.execute(String(i),{url:i});
    }
    await expect(status.execute("21",{})).rejects.toThrow(/исчерпан бюджет/);
    expect(researchBudgetIncompleteReason(run)).toContain("прогресса");
    await expect(document.execute("22",{title:"Partial"})).resolves.toBeTruthy();
    await expect(document.execute("23",{title:"Partial2"})).resolves.toBeTruthy();
    await expect(document.execute("24",{title:"Partial3"})).rejects.toThrow(/исчерпан бюджет/);
    resetTurnBudget(run);
  });
  it("actual child and direct researcher catalogs use adaptive budget; non-researcher stays ordinary",async()=>{
    const run="catalog-research";
    const fakeSearch={name:"web_search",description:"Fixture; no network",parameters:Type.Object({query:Type.String()}),
      execute:vi.fn(async()=>success)};
    const scope={requesterRole:"secretary",recipientRole:"researcher"};
    const base={role:"researcher",mode:"work",runId:"research-session",chatId:"research-test",roleCallChild:true};
    const catalog=runAsRoleCall(scope,()=>buildRoleToolCatalog({...base,budgetId:run},[fakeSearch]));
    expect(catalog.researchBudget).toBe(true);
    expect(catalog.registeredNames).not.toContain("taskflow_call_role");
    expect(catalog.registeredNames).not.toContain("taskflow_batch");
    expect(catalog.activeNames).toContain("taskflow_doc_read");
    expect(runAsRoleCall(scope,()=>buildRoleToolCatalog(base,[fakeSearch])).researchBudget).toBe(false);
    const directRun="direct-research-catalog";
    const direct=buildRoleToolCatalog({...base,roleCallChild:false,budgetId:directRun},[fakeSearch]);
    expect(direct.researchBudget).toBe(true);
    expect(buildRoleToolCatalog({...base,role:"builder",roleCallChild:false,budgetId:"ordinary-catalog"},[fakeSearch]).researchBudget).toBe(false);
    const [directTool]=withTurnBudget(direct.customTools.filter(t=>t.name==="web_search"),directRun,"work",direct.researchBudget);
    for(let i=0;i<20;i++) {
      const result=await directTool.execute(String(i),{query:"direct source "+i});
      expect(JSON.stringify(result)).not.toContain("20 из 20");
    }
    const next=await directTool.execute("21",{query:"next direct source"});
    expect(JSON.stringify(next)).toContain("Следующая контрольная точка");
    expect(turnBudgetUsed(directRun)).toBe(21);
    resetTurnBudget(directRun);
    fakeSearch.execute.mockClear();
    const [tool]=withTurnBudget(catalog.customTools.filter(t=>t.name==="web_search"),run,"work",catalog.researchBudget);
    for(let i=0;i<43;i++) await tool.execute(String(i),{query:"source "+i});
    expect(fakeSearch.execute).toHaveBeenCalledTimes(43);
    expect(turnBudgetUsed(run)).toBe(43);
    resetTurnBudget(run);
  });
  it("at a boundary waits for in-flight progress, and a cancelled pending action never executes",async()=>{
    const run="parallel-research";
    let release!:()=>void;
    const gate=new Promise<void>(r=>release=r);
    const execute=vi.fn(async()=>{await gate;return success;});
    const [tool,status]=withTurnBudget([{name:"web_search",execute},caps],run,"work",true);
    for(let i=0;i<18;i++) await status.execute(String(i),{});
    const first=tool.execute("19",{q:"first"});
    const second=tool.execute("20",{q:"second"});
    const controller=new AbortController();
    const waiting:Promise<unknown>=(tool.execute as any)("21",{q:"third"},controller.signal);
    controller.abort(new Error("Stop"));
    release();
    await Promise.all([first,second]);
    await expect(waiting).rejects.toThrow("Stop");
    expect(execute).toHaveBeenCalledTimes(2);
    // Previous two successful distinct calls allow the next window.
    await tool.execute("22",{q:"fourth"});
    expect(execute).toHaveBeenCalledTimes(3);
    resetTurnBudget(run);
  });
  it("replays the observed failed-turn sequence with dummy inputs, permits the frontier document write",async()=>{
    // Real audit order: 6 successful bash, 7 successful search, 4 malformed
    // search inputs, 3 failed bash, skills + recall, and failed document.
    const run="observed-research-shape";
    const names=["bash","taskflow_skills","taskflow_recall","web_search","taskflow_doc_write"];
    const tools=withTurnBudget(names.map(name=>({name,execute:async (_id:string,args:any)=>{
      if(args.fail) throw new Error("fixture tool failure");
      return success;
    }})),run,"work",true);
    const [bash,skills,recall,web,doc]=tools;
    const sequence=[
      [bash,false],[skills,false],[recall,false],[bash,false],
      ...Array.from({length:4},()=>[web,true]),
      ...Array.from({length:7},()=>[web,false]),
      [bash,true],[bash,true],[bash,false],[bash,true],[bash,false],[bash,false],[bash,false],[doc,true],
    ] as Array<[typeof bash,boolean]>;
    for(const [i,[tool,fail]] of sequence.entries()){
      if(fail) await expect(tool.execute(String(i),{q:i,fail})).rejects.toThrow("fixture tool failure");
      else await tool.execute(String(i),{q:i,fail});
    }
    await expect(doc.execute("save",{q:"complete"})).resolves.toBeTruthy();
    expect(turnBudgetUsed(run)).toBe(24);
    expect(researchBudgetIncompleteReason(run)).toBeNull();
    resetTurnBudget(run);
  });
  it("absolute safety cap permits final document write and reports an incomplete research run",async()=>{
    const run="research-safety";
    const [tool,document]=withTurnBudget([search,save],run,"work",true);
    for(let i=0;i<120;i++) {
      const result = await tool.execute(String(i),{q:i});
      if(i===99) expect(JSON.stringify(result)).toContain("сохрани частичный документ");
      if(i===117) expect(JSON.stringify(result)).toContain("Не ищи новые источники");
    }
    let failure="";
    try{await tool.execute("121",{q:120});}catch(e){failure=String(e);}
    expect(isTurnBudgetErrorResult({content:[{type:"text",text:failure}]})).toBe(true);
    expect(researchBudgetIncompleteReason(run)).toContain("120");
    await expect(document.execute("122",{title:"Partial"})).resolves.toBeTruthy();
    resetTurnBudget(run);
  });
});
