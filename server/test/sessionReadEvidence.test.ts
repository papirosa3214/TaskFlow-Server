import {expect,it} from "vitest";
import {ReadEvidenceCollector,mergeReadEvidence,sessionReadEvidence} from "../src/runtime/sessionReadEvidence.js";
import {attestAnswer,collectAnswerFacts,evaluateAnswer} from "../src/runtime/answerAttestation.js";
const call=(id:string,path:string)=>({type:"message",message:{role:"assistant",content:[{type:"toolCall",id,name:"read",arguments:{path,offset:1,limit:12}}]}});
const result=(toolCallId:string,isError:boolean)=>({type:"message",message:{role:"toolResult",toolCallId,toolName:"read",isError,content:[{type:"text",text:"data"}]}});
it("real SDK success from earlier turn overrides masked step, failed or unmatched call never counts",()=>{
 const evidence=sessionReadEvidence([call("a","/workspace/skills/claude-code-best-practice/SKILL.md"),result("a",false),
   {type:"message",message:{role:"user",content:"Продолжай"}},call("b","/workspace/fail.md"),result("b",true),call("c","/workspace/unread.md")]);
 expect(evidence.paths).toEqual(["/workspace/skills/claude-code-best-practice/SKILL.md"]);
 const facts=collectAnswerFacts({steps:[{tool:"read",args:{path:"•••.md"},status:"done"}],readEvidence:evidence});
 expect(attestAnswer(facts,"Источник: skills/claude-code-best-practice/SKILL.md:5.")).toEqual([]);
 expect(attestAnswer(facts,"Источник: /workspace/fail.md:1.").some(x=>x.rule==="read-source")).toBe(true);
});
it("compaction is incomplete evidence, do not claim a file was not read",()=>{
 const evidence=sessionReadEvidence([{type:"compaction"}]);
 expect(evidence.complete).toBe(false);
 expect(evaluateAnswer(collectAnswerFacts({readEvidence:evidence}),"Источник: /workspace/old.md:4.").status).toBe("incomplete");
});

const shell=(command:string,exit_code:number,output:string)=>{const c=new ReadEvidenceCollector();c.observe({type:"tool_execution_start",toolCallId:"a",toolName:"bash",args:{command}});c.observe({type:"tool_execution_end",toolCallId:"a",isError:exit_code!==0,result:{structuredContent:{exit_code,output}}});return c.snapshot();};
it("a native tool result is matched by call ID, and a real shell file read is accepted",()=>{
 const e=shell("sed -n '1,30p' /repo/src/a.ts",0,"export const a=1");
 expect(e.paths).toEqual(["/repo/src/a.ts"]);
 expect(evaluateAnswer(collectAnswerFacts({readEvidence:e}),"Источник: /repo/src/a.ts:1.").status).toBe("PASS");
 expect(shell("cat /repo/src/a.ts",1,"permission denied").paths).toEqual([]);
});
it("Git inventory verifies metadata, not content (actual audit regression)",()=>{
 const a=shell("git status --porcelain",0,"?? apps/web/src/probe-env.test.ts");
 const b=shell("git diff --stat",0," packages/frontend/@n8n/i18n/src/locales/en.json | 363 ++++----");
 const facts=collectAnswerFacts({readEvidence:mergeReadEvidence(a,b)});
 const answer="- notebook: неотслеживаемый `apps/web/src/probe-env.test.ts`.\n- n8n: незакоммиченные правки `packages/frontend/@n8n/i18n/src/locales/en.json` (174+/189-).";
 expect(evaluateAnswer(facts,answer)).toMatchObject({status:"PASS",verified:2,findings:[]});
 expect(evaluateAnswer(facts,"Источник: apps/web/src/probe-env.test.ts:1.").status).toBe("incomplete");
});
it("metadata in a recovered Git result is not a content read",()=>{
 const c=new ReadEvidenceCollector();
 c.call("git","bash",{command:"for d in repos; do git status --porcelain; done"});
 c.result("git",true,{content:[{type:"text",text:"Полный текст сохранён на сервере: артефакт 0123456789abcdef01234567"}]});
 c.call("artifact","taskflow_tool_result",{id:"0123456789abcdef01234567"});
 c.result("artifact",false,{content:[{type:"text",text:"?? apps/web/src/probe-env.test.ts"}]});
 expect(c.snapshot().metadataPaths).toEqual(["apps/web/src/probe-env.test.ts"]);
 expect(c.snapshot().paths).toEqual([]);
});
it("opaque scripts, failed calls, or names printed by echo never certify a read",()=>{
 for(const cmd of ["python3 /tmp/read.py","echo /repo/src/a.ts","cat /repo/src/a.ts || true"]){
  const facts=collectAnswerFacts({readEvidence:shell(cmd,0,"text")});
  expect(evaluateAnswer(facts,"Источник: /repo/src/a.ts:4.").status).toBe("incomplete");
 }
 expect(shell("echo 'git status'",0,"?? src/a.ts").metadataPaths).toEqual([]);
});
it("previous writes cannot confirm a new edit; incomparable absolute paths do not match",()=>{
 const c=new ReadEvidenceCollector();c.call("a","edit",{path:"/other/src/a.ts"});c.result("a",false,{});
 const facts=collectAnswerFacts({readEvidence:mergeReadEvidence(c.snapshot(),new ReadEvidenceCollector().snapshot())});
 expect(evaluateAnswer(facts,"Исправил парсер.").status).toBe("REWORK");
 expect(evaluateAnswer(collectAnswerFacts({readEvidence:{paths:["/other/src/a.ts"],complete:true}}),"Источник: /repo/src/a.ts:1.").status).toBe("incomplete");
});
it("external/remote tool events use the same receipt format; unknown result stays unknown",()=>{
 const c=new ReadEvidenceCollector();
 c.observe({type:"tool_execution_start",toolName:"read",toolCallId:"remote",args:{path:"/repo/src/a.ts"}});
 c.observe({type:"tool_execution_end",toolCallId:"remote",isError:false});
 expect(c.snapshot().paths).toEqual(["/repo/src/a.ts"]);
 c.observe({type:"tool_execution_start",toolName:"read",toolCallId:"lost",args:{path:"/repo/src/b.ts"}});
 expect(c.snapshot().complete).toBe(false);
});

it("Git state cannot prove untracked when it was tracked and modified",()=>{
 const facts=collectAnswerFacts({readEvidence:shell("git status --porcelain",0," M src/a.ts")});
 expect(evaluateAnswer(facts,"Неотслеживаемый файл src/a.ts.").status).toBe("incomplete");
});
it("same relative filename in different absolute repositories is not a unique source",()=>{
 const facts=collectAnswerFacts({readEvidence:{paths:["/repo1/src/a.ts","/repo2/src/a.ts"],complete:true}});
 expect(evaluateAnswer(facts,"Источник: src/a.ts:4.").status).toBe("incomplete");
});

it("a literal Python read and Mac shell exit receipt can prove a read",()=>{
 expect(shell(`python3 -c 'print(open("/repo/src/a.ts").read())'`,0,"content").paths).toEqual(["/repo/src/a.ts"]);
 const c=new ReadEvidenceCollector();c.call("a","bash",{machine:"mac",command:"cat /repo/src/a.ts"});
 c.result("a",false,{content:[{type:"text",text:"Машина: Mac\ncontent\nКод выхода: 0"}]});
 expect(c.snapshot().paths).toEqual(["/repo/src/a.ts"]);
});
