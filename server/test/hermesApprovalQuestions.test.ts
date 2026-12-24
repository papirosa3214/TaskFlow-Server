import {afterAll,beforeAll,expect,it,vi} from "vitest";
import type {FastifyInstance} from "fastify";
import {buildApp} from "../src/index.js";
import db from "../src/db.js";
import {seedRoleAccounts} from "./helpers/seedOwner.js";
import {discardOrphanHermesApprovals,presentHermesApproval} from "../src/runtime/hermesApprovalQuestions.js";
import {createQuestionRow,questionById} from "../src/lib/chatQuestions.js";
import type {HermesApproval} from "../src/runtime/hermesNativeChat.js";
import {enqueueMessageDelivery,claimMessageDelivery,startDeliveryHeartbeat,getMessageDelivery,finishMessageDelivery} from "../src/runtime/chatQueue.js";

let app:FastifyInstance,chatId:string;
const auth=()=>({authorization:"Bearer "+app.jwt.sign({id:"u1"})});
const fixture:HermesApproval={promptId:"native-1",generation:8,command:"ls -l /workspace",description:"Inspect directory",choices:["once","deny","session"],requiresDesktop:false};
const pending=async()=>(await app.inject({url:`/api/threads/${chatId}/composer-status`,headers:auth()})).json().question_state.pending?.question;
const inbox=async()=>(await app.inject({url:"/api/attention",headers:auth()})).json().tickets;
const reply=(id:string,label:string,fromInbox=false)=>app.inject({method:"POST",url:fromInbox?`/api/questions/${id}/answer`:`/api/threads/${chatId}/questions/${id}/answer`,headers:auth(),payload:{answers:[{questionIndex:0,selected:[label]}]}});
beforeAll(async()=>{
  vi.stubGlobal("fetch",async()=>{throw new Error("Network disabled in approval tests");});
  app=await buildApp();
  seedRoleAccounts(db);
  const created=await app.inject({method:"POST",url:"/api/threads",headers:auth(),payload:{kind:"direct",member_ids:["role_architect"]}});
  expect(created.statusCode).toBe(200);
  chatId=created.json().chat.id;
});
afterAll(async()=>{await app?.close();vi.unstubAllGlobals();});
it("one permission appears in composer and inbox, approval is sent once through chat",async()=>{
  const send=vi.fn(async()=>"resolved" as const);
  const close=presentHermesApproval(chatId,"role_architect",fixture,send);
  const q=await pending();
  expect(q.questions[0].question).toContain(fixture.command);
  expect((await inbox()).filter((x:any)=>x.id==="question:"+q.id)).toHaveLength(1);
  const response=await reply(q.id,"Разрешить один раз");
  expect(response.statusCode).toBe(200);
  expect(response.json().resumed).toBe(true);
  expect(send).toHaveBeenCalledExactlyOnceWith("once");
  expect(questionById(q.id)?.status).toBe("answered");
  expect(await pending()).toBeUndefined();
  expect((await inbox()).some((x:any)=>x.id==="question:"+q.id)).toBe(false);
  expect((await reply(q.id,"Разрешить один раз",true)).statusCode).toBe(400);
  close();
});
it("inbox denial returns to same operation; duplicate on desktop closes without RPC",async()=>{
  const send=vi.fn(async()=>"resolved" as const);
  const close=presentHermesApproval(chatId,"role_architect",fixture,send);
  const q=await pending();
  expect((await reply(q.id,"Отклонить",true)).statusCode).toBe(200);
  expect(send).toHaveBeenCalledExactlyOnceWith("deny");
  close();
  const close2=presentHermesApproval(chatId,"role_architect",fixture,send);
  const q2=await pending();
  close2();
  expect(questionById(q2.id)?.status).toBe("cancelled");
  expect((await inbox()).some((x:any)=>x.id==="question:"+q2.id)).toBe(false);
  expect((await reply(q2.id,"Разрешить один раз")).statusCode).toBe(400);
  expect(send).toHaveBeenCalledTimes(1);
});
it("already resolved/uncertain approvals cannot be replayed or start a new turn",async()=>{
  const send=vi.fn(async()=>"already_resolved" as const);
  const close=presentHermesApproval(chatId,"role_architect",fixture,send);
  const q=await pending();
  expect((await reply(q.id,"Разрешить один раз")).statusCode).toBe(409);
  expect(questionById(q.id)?.status).toBe("cancelled");
  expect((await reply(q.id,"Разрешить один раз",true)).statusCode).toBe(400);
  expect(send).toHaveBeenCalledTimes(1);
  close();
});
it("native-only details are not hidden behind a TaskFlow allow button",async()=>{
  const send=vi.fn(async()=>"resolved" as const);
  const close=presentHermesApproval(chatId,"role_architect",{...fixture,requiresDesktop:true},send);
  const q=await pending();
  expect(q.questions[0].options.map((x:any)=>x.label)).toEqual(["Решить в Hermes Desktop","Отклонить"]);
  expect((await reply(q.id,"Решить в Hermes Desktop")).statusCode).toBe(409);
  expect(send).not.toHaveBeenCalled();
  const r=await app.inject({method:"POST",url:`/api/threads/${chatId}/questions/${q.id}/answer`,headers:auth(),payload:{answers:[{questionIndex:0,selected:[],custom:"yes"}]}});
  expect(r.statusCode).toBe(400);
  expect(send).not.toHaveBeenCalled();
  close();
});
it("restart removes only orphan Hermes approvals",async()=>{
  const q=createQuestionRow({chatId,roleId:"role_architect",messageId:"orphan",payload:{presentation:"composer",externalApproval:"hermes",questions:[{question:"orphan",options:[{label:"yes"},{label:"no"}]}]}});
  const normal=createQuestionRow({chatId,roleId:"role_architect",messageId:"normal",payload:{presentation:"composer",questions:[{question:"normal",options:[{label:"yes"},{label:"no"}]}]}});
  discardOrphanHermesApprovals();
  expect(questionById(q.id)?.status).toBe("cancelled");
  expect(questionById(normal.id)?.status).toBe("open");
});

it("two clients racing while Hermes settles before ACK can only submit one decision",async()=>{
  let finish!:(value:"resolved")=>void;
  let entered!:()=>void;
  const started=new Promise<void>(r=>entered=r);
  const send=vi.fn(()=>{entered();return new Promise<"resolved">(r=>finish=r);});
  const close=presentHermesApproval(chatId,"role_architect",fixture,send);
  const q=await pending();
  const first=reply(q.id,"Разрешить один раз");
  await started;
  close();
  const second=await reply(q.id,"Отклонить",true);
  expect(second.statusCode).toBe(409);
  expect(questionById(q.id)?.status).toBe("open");
  finish("resolved");
  expect((await first).statusCode).toBe(200);
  expect(send).toHaveBeenCalledExactlyOnceWith("once");
  expect(questionById(q.id)?.status).toBe("answered");
});

it("waiting for native approval renews existing delivery lease; closure releases it",async()=>{
  const row=enqueueMessageDelivery({chatId,roleId:"role_architect",deliveryId:"hermes-approval-lease-fixture"});
  expect(claimMessageDelivery(row.id)).toBe(true);
  vi.useFakeTimers({toFake:["Date","setInterval","clearInterval"]});
  const stop=startDeliveryHeartbeat(row.id,60_000);
  const close=presentHermesApproval(chatId,"role_architect",fixture,vi.fn(async()=>"resolved" as const));
  try{
    db.prepare("UPDATE chat_message_queue SET updated_at='2000-01-01 00:00:00' WHERE id=?").run(row.id);
    await vi.advanceTimersByTimeAsync(7*60_000);
    expect(getMessageDelivery(row.id)?.updated_at).not.toBe("2000-01-01 00:00:00");
    db.prepare("UPDATE chat_message_queue SET updated_at='2000-01-01 00:00:00' WHERE id=?").run(row.id);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getMessageDelivery(row.id)?.updated_at).not.toBe("2000-01-01 00:00:00");
    close();
    await vi.advanceTimersByTimeAsync(6*60_000);
    db.prepare("UPDATE chat_message_queue SET updated_at='2000-01-01 00:00:00' WHERE id=?").run(row.id);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getMessageDelivery(row.id)?.updated_at).toBe("2000-01-01 00:00:00");
  }finally{close();stop();vi.useRealTimers();finishMessageDelivery(row.id,true);}
});
