import {beforeAll,expect,it,vi} from "vitest";
import db,{migrate,withOwnerChatCreation} from "../src/db.js";
import {runMigrations} from "../src/migrations.js";
import {withChatModelRequestScope, currentModelRequestScope} from "../src/runtime/chatModelRequests.js";
import {installProviderDiagnostics} from "../src/runtime/providerDiagnostics.js";
import {createRemoteRoleModelRelay} from "../src/runtime/remoteRoleModelRelay.js";

const ownerTurn={chatId:"relay-chat",messageId:"relay-message",role:"u-secretary"};
const attemptId="dcdb5484-e5ab-4761-be59-56b467aef28f";
const socket={};
const body=(sequence:number)=>({attemptId,sequence,messages:[{role:"user",content:"fixture"}]});
beforeAll(()=>{
  migrate();runMigrations();
  withOwnerChatCreation("u1",()=>db.prepare("INSERT INTO chats(id,title,created_by,room_kind) VALUES(?,'Relay','u1','dm')").run(ownerTurn.chatId));
});
it("counts actual HTTP attempts on the original turn even when requests arrive outside its scope",async()=>{
  const io=vi.fn<typeof fetch>().mockImplementation(async()=>new Response("fixture"));
  const model={provider:"test",id:"allowed-on-vm",api:"openai-codex-responses"};
  const rt={streamSimple(_m:any,_c:any,option:any){return {option,result:()=>Promise.resolve({stopReason:"stop",content:[]})}}};
  installProviderDiagnostics(rt,{fetch:io,emit:()=>{}});
  const result=withChatModelRequestScope(ownerTurn,()=>({
    turnId:currentModelRequestScope()!.turnId,
    relay:createRemoteRoleModelRelay({
      ...ownerTurn,attemptId,socket,isActive:()=>true,transform:messages=>({messages,systemPrompt:"Rules on VM"}),
      run:async({context,signal},emit)=>{
        const options=rt.streamSimple(model,context,{signal}).option;
        await (await options.fetch("https://example.test/v1/responses",{method:"POST",body:"{}",signal})).text();
        emit({type:"fixture"});
      }
    })
  }),2);
  expect(currentModelRequestScope()).toBeUndefined();
  const events:any[]=[];
  const emit=(event:any)=>events.push(event);
  await expect(result.relay.request(socket,body(1),emit)).resolves.toEqual({state:"complete"});
  await expect(result.relay.request(socket,body(1),emit)).resolves.toEqual({state:"invalid"});
  await withChatModelRequestScope({...ownerTurn,messageId:"unrelated"},async()=>{
    await expect(result.relay.request(socket,body(2),emit)).resolves.toEqual({state:"complete"});
    await expect(result.relay.request(socket,body(3),emit)).resolves.toEqual({state:"budget"});
  },9);
  expect(io).toHaveBeenCalledTimes(2);
  expect(events).toHaveLength(2);
  expect(db.prepare("SELECT turn_id,kind,purpose,model FROM chat_model_request_events WHERE message_id=? ORDER BY rowid")
    .all(ownerTurn.messageId)).toEqual([
      {turn_id:result.turnId,kind:"request",purpose:"role",model:"allowed-on-vm"},
      {turn_id:result.turnId,kind:"request",purpose:"role",model:"allowed-on-vm"},
      {turn_id:result.turnId,kind:"budget_block",purpose:"role",model:"allowed-on-vm"},
    ]);
});
it("rejects foreign connections, remote model/URL/tool schema overrides and system messages",async()=>{
  const run=vi.fn(async()=>{});
  const relay=withChatModelRequestScope(ownerTurn,()=>createRemoteRoleModelRelay({
    ...ownerTurn,attemptId,socket,isActive:()=>true,transform:messages=>messages,run,
  }));
  for (const [source,frame] of [
    [{},body(1)], [socket,{...body(1),attemptId:"other"}], [socket,body(2)],
    [socket,{...body(1),model:"other"}], [socket,{...body(1),url:"http://other"}],
    [socket,{...body(1),tools:[{name:"unapproved"}]}], [socket,{...body(1),messages:[{role:"system",content:"override"}]}],
  ] as const) {
    await expect(relay.request(source,frame,()=>{})).resolves.toEqual({state:"invalid"});
  }
  expect(run).not.toHaveBeenCalled();
  await expect(relay.request(socket,body(1),()=>{})).resolves.toEqual({state:"complete"});
});
it("stop cancels the scoped transport and never forwards late events",async()=>{
  const controller=new AbortController();
  const emitted=vi.fn();
  let signal:AbortSignal|undefined, done!:()=>void;
  const relay=withChatModelRequestScope(ownerTurn,()=>createRemoteRoleModelRelay({
    ...ownerTurn,attemptId,socket,isActive:()=>true,signal:controller.signal,transform:m=>m,
    run:async({signal:active},emit)=>{
      signal=active;
      await new Promise<void>(r=>{done=r;});
      emit("late");
    },
  }));
  const pending=relay.request(socket,body(1),emitted);
  await expect(relay.request(socket,body(2),emitted)).resolves.toEqual({state:"invalid"});
  controller.abort();
  expect(signal?.aborted).toBe(true);
  done();
  await expect(pending).resolves.toEqual({state:"stopped"});
  expect(emitted).not.toHaveBeenCalled();
  await expect(relay.request(socket,body(2),emitted)).resolves.toEqual({state:"stopped"});
});
it("refuses to create a relay without the matching budget scope",()=>{
  const args={...ownerTurn,attemptId,socket,isActive:()=>true,transform:(m:unknown[])=>m,run:async()=>{}};
  expect(()=>createRemoteRoleModelRelay(args)).toThrow("budget scope");
  expect(()=>withChatModelRequestScope({...ownerTurn,role:"different"},()=>createRemoteRoleModelRelay(args))).toThrow("budget scope");
});
