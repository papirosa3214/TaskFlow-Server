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
 it("detects changed live file, mismatched base and disallows protected writes without grant",async()=>{
  const f=fixture();expect(await f.verifier.execute({action:"apply",base,stage:stage("first\nsecond changed\nthird\n"),live:base,freePaths:["src/a.ts"]},signal)).toMatchObject({status:"rejected"});
  await expect(f.verifier.execute({action:"apply",base,stage:stage("first\nsecond changed\nthird\n"),live:stage("first\nanother change\nthird\n")},signal)).rejects.toThrow();
 });
 it("rejects secret snapshot before approval or application",async()=>{
  const f=fixture();
  await expect(f.verifier.execute({action:"apply",base:{revision:"abc",files:[[".env",{text:"fixture",mode:420}]]},stage:base,live:base},signal)).rejects.toThrow("Защищённый");
 });
});
