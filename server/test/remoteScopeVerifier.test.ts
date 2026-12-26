import {describe,it,expect} from "vitest";
import {createRemoteScopeVerifier} from "../src/runtime/remoteScopeVerifier.js";
import {createScopeProposal,type ApprovedScope} from "../src/runtime/changeScopePolicy.js";
const binding={chatId:"c",roleId:"u-secretary",requestId:"msg",machineId:"mac",root:"/Users/taskflow/Projects/app"};
const base={revision:"abc",files:[["src/a.ts",{text:"first\nsecond\nthird\n",mode:420}]]};
const stage=(text:string)=>({...base,files:[["src/a.ts",{text,mode:420}]]});
const signal=new AbortController().signal;
function fixture(){
 let permission=true,grant:ApprovedScope|undefined,asked=0;
 const verifier=createRemoteScopeVerifier(binding,{confirmed:()=>permission,async ask(ctx,goal,rules,snapshot,related){
  asked++;grant={proposal:createScopeProposal(ctx,goal,rules,snapshot,related),questionId:"verified-owner-question",approvedAt:Date.now()};return grant;
 },grant:()=>{if(!grant)throw Error("not approved");return grant;},judge:async()=>null});
 return {verifier,get asked(){return asked},setConfirmation:(v:boolean)=>permission=v};
}
describe("remote staged diff requires the same exact owner ranges",()=>{
 it("approves one original range and rejects unrelated edits",async()=>{
  const f=fixture();
  expect(await f.verifier.execute({action:"propose",goal:"update second",files:[{path:"src/a.ts",type:"modify",ranges:[{start:2,end:2}]}],base},signal)).toMatchObject({status:"approved"});
  expect(f.asked).toBe(1);
  expect(await f.verifier.execute({action:"apply",base,stage:stage("FIRST\nsecond changed\nthird\n"),live:base},signal)).toMatchObject({status:"rejected"});
  expect(await f.verifier.execute({action:"apply",base,stage:stage("first\nsecond changed\nthird\n"),live:base},signal)).toMatchObject({status:"verified"});
  expect(f.asked).toBe(1);
 });
 it("allows owner-approved related extra existing files but never rebinds the original snapshot",async()=>{
  let grant:ApprovedScope|undefined,asked=0,judged=0;
  const verifier=createRemoteScopeVerifier(binding,{confirmed:()=>true,async ask(ctx,goal,rules,snapshot,related){asked++;grant={proposal:createScopeProposal(ctx,goal,rules,snapshot,related),questionId:"q",approvedAt:Date.now()};return grant;},grant:()=>grant!,judge:async e=>{judged++;return e.candidates.map(c=>({id:c.id,verdict:"related",reason:"Necessary dependency",confidence:0.99}));}});
  expect(await verifier.execute({action:"propose",goal:"update second",files:[{path:"src/a.ts",type:"modify",ranges:[{start:2,end:2}]}],base},signal)).toMatchObject({status:"approved"});
  const moreBase={revision:"abc",files:[...base.files,["src/b.ts",{text:"old\n",mode:420}]]};
  const moreStage={revision:"abc",files:[...stage("first\nsecond changed\nthird\n").files,["src/b.ts",{text:"new\n",mode:420}]]};
  await expect(verifier.execute({action:"apply",base:{revision:"abc",files:[["src/a.ts",{text:"fake\n",mode:420}],moreBase.files[1]]},stage:moreStage,live:moreBase,reason:"dependency"},signal)).rejects.toThrow();
  expect(await verifier.execute({action:"apply",base:moreBase,stage:moreStage,live:moreBase,reason:"dependency"},signal)).toMatchObject({status:"verified"});
  expect(asked).toBe(1);expect(judged).toBe(1);
 });
 it("asks once for an exact unresolved hunk and preserves the same grant",async()=>{
  let grant:ApprovedScope|undefined,extraQuestions=0;
  const verifier=createRemoteScopeVerifier(binding,{confirmed:()=>true,async ask(ctx,goal,rules,snapshot,related){grant={proposal:createScopeProposal(ctx,goal,rules,snapshot,related),questionId:"q",approvedAt:Date.now()};return grant;},grant:()=>grant!,judge:async()=>null,async askExtension(receipt,candidates){expect(receipt.proposal.id).toBe(grant!.proposal.id);expect(candidates.map(c=>c.path)).toEqual(["src/a.ts"]);extraQuestions++;return true;}});
  await verifier.execute({action:"propose",goal:"update second",related:true,files:[{path:"src/a.ts",type:"modify",ranges:[{start:2,end:2}]}],base},signal);
  expect(await verifier.execute({action:"apply",base,live:base,stage:stage("FIRST\nsecond changed\nthird\n"),reason:"need first line"},signal)).toMatchObject({status:"verified"});expect(extraQuestions).toBe(1);
 });
 it("detects changed live file, mismatched base and disallows protected writes without grant",async()=>{
  const f=fixture();expect(await f.verifier.execute({action:"apply",base,stage:stage("first\nsecond changed\nthird\n"),live:base,freePaths:["src/a.ts"]},signal)).toMatchObject({status:"rejected"});
  await expect(f.verifier.execute({action:"apply",base,stage:stage("first\nsecond changed\nthird\n"),live:stage("first\nanother change\nthird\n")},signal)).rejects.toThrow();
 });
 it("rejects secret snapshot before approval or application",async()=>{
  const f=fixture();
  await expect(f.verifier.execute({action:"apply",base:{revision:"abc",files:[[".env",{text:"fixture",mode:420}]]},stage:base,live:base},signal)).rejects.toThrow("Защищённый");
 });
});
