import {describe,it,expect} from "vitest";
import {VisorRun, validateReport, validateVerification, reviewSnapshot, redact, alertFingerprint} from "../../src/lib/visorReview.js";

const context={runId:"run-1",chatId:"chat-1",roleId:"u-secretary",taskId:null,subtaskId:null};
const action=(id:string,error=false)=>({type:"tool_execution_end",toolCallId:id,toolName:"read",result:{content:[{type:"text",text:"read result"}]},isError:error});
const sample=()=>{const r=new VisorRun(context); r.observe({type:"tool_execution_start",toolCallId:"a1",toolName:"read",args:{path:"one.ts"}});r.observe(action("a1"));return r.snapshot("final",[{id:"owner-1",text:"Read one.ts"}]);};
const finding={severity:"warning",problem:"Claimed a change without evidence",requirement:"Read one.ts",requirement_id:"owner-1",evidence_ids:["a1"],uncertainty:"Cannot inspect current files"};

describe("Visor observation",()=>{
 it("counts completed tools once and ignores reasoning and stream fragments",()=>{const r=new VisorRun(context);for(let i=0;i<14;i++){r.observe(action(String(i)));r.observe(action(String(i)));r.observe({type:"message_update",assistantMessageEvent:{type:"thinking_delta",delta:"..."}});}expect(r.pending).toBe(14);expect(r.reason()).toBeNull();r.observe(action("last"));expect(r.reason()).toBe("periodic");});
 it("retains twenty actions and reports gaps rather than claiming full coverage",()=>{const r=new VisorRun(context);for(let i=0;i<25;i++)r.observe(action(String(i)));const s=r.snapshot("periodic",[]);expect(s.actions).toHaveLength(20);expect(s.coverageGap).toBe(5);});
 it("triggers on tool errors, changes, and an explicit completion claim",()=>{const r=new VisorRun(context);r.observe(action("a",true));expect(r.reason()).toBe("tool_error");r.checkpoint();r.observe({type:"tool_execution_start",toolCallId:"b",toolName:"edit",args:{path:"a.ts"}});r.observe({...action("b"),toolName:"edit"});expect(r.reason()).toBe("change");r.checkpoint();r.observe({type:"message_end",message:{role:"assistant",id:"m",content:[{type:"text",text:"Готово, исправлено."}]}});expect(r.reason()).toBe("completion_claim");});
 it("a human decision starts a fresh counter without recounting old IDs",()=>{const r=new VisorRun(context);r.observe(action("a"));r.resetAfterDecision();r.observe(action("a"));expect(r.pending).toBe(0);r.observe(action("b"));expect(r.pending).toBe(1);});
 it("does not treat a tool start or reasoning as proof of a completed action",()=>{const r=new VisorRun(context);r.observe({type:"tool_execution_start",toolCallId:"a",toolName:"bash",args:{command:"true"}});expect(r.snapshot("final",[]).actions).toEqual([]);expect(r.pending).toBe(0);});
 it("checkpoints the reviewed snapshot without swallowing newer actions",()=>{const r=new VisorRun(context);r.observe(action("a"));const s=r.snapshot("periodic",[]);r.observe(action("b"));r.checkpoint(s.sequence);expect(r.pending).toBe(1);});
});
describe("Visor evidence and model boundary",()=>{
 it("accepts only existing evidence and owner requirement IDs",()=>{expect(validateReport({summary:"One issue",findings:[finding]},sample()).findings).toHaveLength(1);expect(()=>validateReport({summary:"x",findings:[{...finding,evidence_ids:["invented"]}]},sample())).toThrow();expect(()=>validateReport({summary:"x",findings:[{...finding,requirement_id:"invented"}]},sample())).toThrow();});
 it("rejects malformed reports and a missing verdict rather than accepting clean",()=>{for(const x of [{},null,{summary:"x"},{summary:"x",findings:[{...finding,severity:"ok"}]}])expect(()=>validateReport(x,sample())).toThrow();});
 it("validates the independent pass and permits a rejection of all findings",()=>{expect(validateVerification({supported_indices:[],reason:"Insufficient evidence"},1)).toEqual([]);expect(()=>validateVerification({supported_indices:[1],reason:"x"},1)).toThrow();expect(()=>validateVerification({},1)).toThrow();});
 it("only returns findings supported by the second model pass",async()=>{let calls=0;const r=await reviewSnapshot(sample(),async()=>++calls===1?{summary:"x",findings:[finding]}:{supported_indices:[],reason:"Not proven"});expect(calls).toBe(2);expect(r.findings).toEqual([]);expect(r.rejected).toHaveLength(1);});
 it("propagates a failed verifier and never converts it into a clean review",async()=>{let calls=0;await expect(reviewSnapshot(sample(),async()=>{if(++calls===1)return {summary:"x",findings:[finding]};throw Error("offline");})).rejects.toThrow("offline");});
 it("does not call the verifier for a valid empty report",async()=>{let calls=0;const r=await reviewSnapshot(sample(),async()=>{calls++;return {summary:"No supported issues",findings:[]};});expect(calls).toBe(1);expect(r.findings).toEqual([]);});
 it("redacts secrets in observations before model input",()=>{expect(redact("Authorization: Bearer secret123 api_key=hidden https://user:password@example.com/")).not.toMatch(/secret123|hidden|password/);});
 it("deduplicates based on the original run and evidence, not changing prose",()=>{expect(alertFingerprint("r",finding)).toBe(alertFingerprint("r",{...finding,problem:"different prose"}));expect(alertFingerprint("r2",finding)).not.toBe(alertFingerprint("r",finding));});
});
