import {expect,it} from "vitest";
import {sessionReadEvidence} from "../src/runtime/sessionReadEvidence.js";
import {attestAnswer,collectAnswerFacts} from "../src/runtime/answerAttestation.js";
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
 expect(attestAnswer(collectAnswerFacts({readEvidence:evidence}),"Источник: /workspace/old.md:4.")).toEqual([]);
});
