import {describe,expect,it,vi} from "vitest";
const {mode}=vi.hoisted(()=>({mode:{value:"off"}}));
vi.mock("../src/lib/serverSettings.js",()=>({getSetting:()=>mode.value}));
import {actionableApprovals,approvalFingerprint} from "../src/integrations/t3/approvals.js";
import {applyDelegationEvent,awaitDelegation,delegationView,stopLinkedRun,type DelegationLink} from "../src/integrations/t3/delegation.js";

const link:DelegationLink={delegationId:"task-a",hostId:"vm",hostLabel:"VM",threadId:"thread-a",userMessageId:"message-first",providerInstanceId:"pi",model:"fixture",title:"Delegated"};
const firstRun={id:"run-a",threadId:link.threadId,userMessageId:link.userMessageId,status:"running"};
const otherRun={id:"run-b",threadId:link.threadId,userMessageId:"another",status:"completed"};
const request={id:"request-a",kind:"command",nodeId:"node-a",status:"pending",responseCapability:{type:"live",providerSessionId:"session-a"}};
const approvalItem={id:"item-a",type:"approval_request",runId:firstRun.id,requestId:request.id,requestKind:"command",nodeId:"node-a",prompt:"exact command",options:[{decision:"accept",label:"Allow"},{decision:"decline",label:"No"},{decision:"acceptForSession",label:"Always this session"}]};
const base=()=>({runs:[firstRun,otherRun],messages:[{id:"msg-b",runId:"run-b",threadId:link.threadId,role:"assistant",streaming:false,text:"Other result"}],nodes:[{id:"node-a",runId:"run-a"}],runtimeRequests:[],turnItems:[],visibleTurnItems:[]});
const snapshot=(projection:any,seq=1)=>({projection,snapshotSequence:seq});
const event=(sequence:number,type:string,payload:unknown)=>({kind:"event",sequence,event:{type,payload}});
const final=(p:any)=>({...p,runs:[{...firstRun,status:"completed"},otherRun],runtimeRequests:[{...request,status:"resolved"}],messages:[...p.messages,{id:"msg-a",threadId:link.threadId,runId:"run-a",role:"assistant",streaming:false,text:"Exact delegated answer"}]});

describe("T3 delegation follows the native run and request identities",()=>{
 it("extracts only exact actionable approval options, never broad session grants or a blind accept",()=>{
  const valid=actionableApprovals({...base(),runtimeRequests:[request],turnItems:[approvalItem]})[0];
  expect(valid.decisions).toEqual(["accept","decline"]);
  expect(actionableApprovals({...base(),runtimeRequests:[request],turnItems:[{...approvalItem,nodeId:"different"}]})[0].decisions).toEqual([]);
  expect(actionableApprovals({...base(),runtimeRequests:[request],turnItems:[{...approvalItem,prompt:undefined}]})[0].decisions).toEqual(["decline"]);
  expect(approvalFingerprint(valid)).not.toBe(approvalFingerprint({...valid,item:{...approvalItem,prompt:"changed command"}}));
 });
 it("reads only the linked first run, not the latest completed conversation",()=>{
  expect(delegationView(link,base())).toMatchObject({runId:"run-a",status:"running"});
  expect(delegationView(link,final(base()))).toMatchObject({runId:"run-a",status:"completed",result:"Exact delegated answer"});
  expect(delegationView(link,{...base(),runs:[otherRun]})).toMatchObject({status:"unknown"});
 });
 it("waits for the operation details, projects the request once and returns the actual terminal reply",async()=>{
  let p:any=base();const close=vi.fn();const present=vi.fn(()=>close);
  const api:any={snapshot:vi.fn(async()=>snapshot(p)),stop:vi.fn(),async *events(){
   p=applyDelegationEvent(p,{type:"runtime-request.updated",payload:request});yield event(2,"runtime-request.updated",request);
   p=applyDelegationEvent(p,{type:"turn-item.updated",payload:approvalItem});yield event(3,"turn-item.updated",approvalItem);
   yield event(3,"turn-item.updated",approvalItem);
   p=applyDelegationEvent(p,{type:"runtime-request.updated",payload:{...request,status:"resolved"}});yield event(4,"runtime-request.updated",{...request,status:"resolved"});
   p=final(p);yield event(5,"run.updated",{...firstRun,status:"completed"});
  }};
  const result=await awaitDelegation(api,link,{signal:new AbortController().signal,present});
  expect(result).toMatchObject({status:"completed",result:"Exact delegated answer"});
  expect(present).toHaveBeenCalledTimes(1);expect(close).toHaveBeenCalledTimes(1);
  expect(api.snapshot).toHaveBeenCalledTimes(2);expect(api.stop).not.toHaveBeenCalled();
 });
 it("reconnects only the read stream and returns unknown when transport cannot be recovered",async()=>{
  const api:any={snapshot:vi.fn(async()=>snapshot(base())),stop:vi.fn(),events:vi.fn(async function*(){throw Error("disconnect");})};
  const result=await awaitDelegation(api,link,{signal:new AbortController().signal,present:vi.fn()});
  expect(result.status).toBe("unknown");expect(api.events).toHaveBeenCalledTimes(2);
  expect(api.snapshot).toHaveBeenCalledTimes(2);expect(api.stop).not.toHaveBeenCalled();
 });
 it("a parent cancellation stops only the linked active run",async()=>{
  const controller=new AbortController();
  const api:any={snapshot:vi.fn(async()=>snapshot(base())),stop:vi.fn(),async *events(){controller.abort();throw Error("cancel");}};
  const result=await awaitDelegation(api,link,{signal:controller.signal,present:vi.fn()});
  expect(result.status).toBe("unknown");
  expect(api.stop).toHaveBeenCalledWith(link.threadId,"run-a",expect.any(AbortSignal));
  api.snapshot.mockResolvedValue(snapshot(final(base())));
  api.stop.mockClear();expect(await stopLinkedRun(api,link)).toBe(false);expect(api.stop).not.toHaveBeenCalled();
 });
 it("non-approval question remains in T3 and is not fabricated into an allow button",async()=>{
  const present=vi.fn();const api:any={snapshot:vi.fn(async()=>snapshot({...base(),runtimeRequests:[{...request,kind:"user_input"}]})),events:vi.fn(),stop:vi.fn()};
  const result=await awaitDelegation(api,link,{signal:new AbortController().signal,present});
  expect(result.notice).toContain("исходном треде T3");expect(present).not.toHaveBeenCalled();expect(api.events).not.toHaveBeenCalled();
 });
 it("preserves live accept policy for the exact approval and continues the linked run",async()=>{
  mode.value="accept";
  try {
   let p:any={...base(),runtimeRequests:[request],turnItems:[approvalItem]};
   const present=vi.fn(()=>vi.fn());
   const api:any={snapshot:vi.fn(async()=>snapshot(p)),stop:vi.fn(),respond:vi.fn(async()=>{}),async *events(){p=final(p);yield event(2,"run.updated",{...firstRun,status:"completed"});}};
   expect(await awaitDelegation(api,link,{signal:new AbortController().signal,present})).toMatchObject({status:"completed",result:"Exact delegated answer"});
   const approval=actionableApprovals({...base(),runtimeRequests:[request],turnItems:[approvalItem]})[0];
   expect(api.respond).toHaveBeenCalledWith(link.threadId,request.id,"accept",expect.any(AbortSignal),approvalFingerprint(approval));
   expect(present).not.toHaveBeenCalled();expect(api.stop).not.toHaveBeenCalled();
  } finally {mode.value="off";}
 });
 it("falls back to the owner question if live automatic acceptance fails",async()=>{
  mode.value="accept";
  try {
   let p:any={...base(),runtimeRequests:[request],turnItems:[approvalItem]};
   const present=vi.fn(()=>vi.fn());
   const api:any={snapshot:vi.fn(async()=>snapshot(p)),stop:vi.fn(),respond:vi.fn(async()=>{throw Error("synthetic refusal");}),async *events(){p=final(p);yield event(2,"run.updated",{...firstRun,status:"completed"});}};
   expect(await awaitDelegation(api,link,{signal:new AbortController().signal,present})).toMatchObject({status:"completed"});
   expect(api.respond).toHaveBeenCalledTimes(1);expect(present).toHaveBeenCalledTimes(1);
  } finally {mode.value="off";}
 });

});
