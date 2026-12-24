import {beforeAll,expect,it,vi} from "vitest";
import db,{migrate,withOwnerChatCreation} from "../src/db.js";
import {runMigrations} from "../src/migrations.js";
import {seedRoleAccounts} from "./helpers/seedOwner.js";
import {withChatModelRequestScope,withModelPurpose,isModelInferencePost} from "../src/runtime/chatModelRequests.js";
import {installProviderDiagnostics} from "../src/runtime/providerDiagnostics.js";

beforeAll(()=>{
  migrate(); runMigrations(); seedRoleAccounts(db);
  for (const id of ["budget-a","budget-b"]) withOwnerChatCreation("u1",()=>
    db.prepare("INSERT INTO chats(id,title,created_by,room_kind) VALUES(?,'Бюджет','u1','dm')").run(id));
});
const rows=(chat:string)=>db.prepare("SELECT turn_id,message_id,purpose,kind,provider,model,source FROM chat_model_request_events WHERE chat_id=? ORDER BY rowid").all(chat) as Array<Record<string,string>>;
const model={provider:"test",id:"observer",api:"openai-codex-responses"};
function fixture(network:typeof fetch){
  const rt={streamSimple(_m:any,_c:any,option:any){return {option,result:()=>Promise.resolve({stopReason:"stop",content:[]})}}};
  installProviderDiagnostics(rt,{fetch:network,emit:()=>{}});
  return ()=>rt.streamSimple(model,{},{}).option;
}
it("counts two actual model attempts but no batch operations or OAuth",async()=>{
  const io=vi.fn<typeof fetch>().mockImplementation(async()=>new Response(null,{status:200}));
  const opts=fixture(io);
  await withChatModelRequestScope({chatId:"budget-a",messageId:"100-reads",role:"architect"},async()=>{
    const first=opts();
    await first.fetch("https://example.test/oauth/token",{method:"POST",body:"{}"});
    await first.fetch("https://example.test/backend-api/codex/responses",{method:"POST",body:"{}"});
    await Promise.all(Array.from({length:100},(_,i)=>Promise.resolve(i)));
    await withModelPurpose("review",async()=>{
      await opts().fetch("https://example.test/v1/responses",{method:"POST",body:"{}"});
    });
  });
  const a=rows("budget-a");
  expect(io).toHaveBeenCalledTimes(3);
  expect(a).toHaveLength(2);
  expect(a).toMatchObject([
    {message_id:"100-reads",purpose:"role",kind:"request",provider:"test",model:"observer",source:"http"},
    {message_id:"100-reads",purpose:"review",kind:"request"},
  ]);
  expect(a[0].turn_id).toBe(a[1].turn_id);
});
it("counts rejected requests and retries separately with isolated concurrent turns",async()=>{
  const io=vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null,{status:429}))
    .mockResolvedValue(new Response(null,{status:200}));
  const opts=fixture(io);
  await Promise.all(["first","second"].map(messageId=>withChatModelRequestScope({chatId:"budget-b",messageId,role:"builder"},async()=>{
    const o=opts();
    const result=await o.fetch("https://example.test/v1/responses",{method:"POST",body:"{}"});
    if (result.status===429) await o.fetch("https://example.test/v1/responses",{method:"POST",body:"{}"});
  })));
  const list=rows("budget-b");
  expect(list.filter(r=>r.message_id==="first")).toHaveLength(2);
  expect(list.filter(r=>r.message_id==="second")).toHaveLength(1);
  expect(new Set(list.map(r=>r.turn_id)).size).toBe(2);
});
it("excludes WebSocket handshakes and token introspection",()=>{
  expect(isModelInferencePost("GET","wss://example.test/responses")).toBe(false);
  expect(isModelInferencePost("POST","https://example.test/oauth/token")).toBe(false);
  expect(isModelInferencePost("POST","https://example.test/v1/messages/count_tokens")).toBe(false);
  expect(isModelInferencePost("POST","https://example.test/v1beta/models/model:streamGenerateContent?alt=sse")).toBe(true);
});
it("blocks a third provider request without charging internal operations or losing the existing result",async()=>{
  const io=vi.fn<typeof fetch>().mockImplementation(async()=>new Response("verified data"));
  const opts=fixture(io);
  const a=await withChatModelRequestScope({chatId:"budget-a",messageId:"cap-two",role:"architect"},async()=>{
    const first=await opts().fetch("https://example.test/v1/responses",{method:"POST",body:"{}"});
    await Promise.all(Array.from({length:100},()=>Promise.resolve()));
    const next=await withModelPurpose("review",()=>opts().fetch("https://example.test/v1/responses",{method:"POST",body:"{}"}));
    await expect(opts().fetch("https://example.test/v1/responses",{method:"POST",body:"{}"})).rejects.toMatchObject({code:"CHAT_MODEL_REQUEST_BUDGET"});
    const {blockedChatModelRequest}=await import("../src/runtime/chatModelRequests.js");
    expect(blockedChatModelRequest()?.message).toContain("2 из 2");
    return [await first.text(),await next.text()];
  },2);
  expect(a).toEqual(["verified data","verified data"]);
  expect(io).toHaveBeenCalledTimes(2);
  expect(rows("budget-a").filter(r=>r.message_id==="cap-two").map(r=>r.kind)).toEqual(["request","request","budget_block"]);
});
it("refuses an unsafe transport before attempting to submit a model request when the cap is on",()=>{
  const io=vi.fn();
  const original=vi.fn(); const native={streamSimple:original};
  installProviderDiagnostics(native,{fetch:io,emit:()=>{}});
  withChatModelRequestScope({chatId:"budget-b",messageId:"unsupported",role:"builder"},()=>{
    expect(()=>native.streamSimple({api:"native-unknown",provider:"test",id:"model"},{})).toThrow("Запрос не отправлен");
  },3);
  expect(original).not.toHaveBeenCalled();
  expect(io).not.toHaveBeenCalled();
  expect(rows("budget-b").filter(r=>r.message_id==="unsupported").map(r=>r.kind)).toEqual(["coverage_gap"]);
});
it("observes and denies on the broker transport, without bypassing the broker",async()=>{
  const {installSecretBrokerRuntime}=await import("../src/runtime/secretBrokerRuntime.js");
  const outbound=vi.fn<typeof fetch>().mockImplementation(async()=>new Response("ok"));
  const runtime:any={streamSimple(_m:any,_c:any,opts:any){return {opts,result:()=>Promise.resolve({stopReason:"stop",content:[]})}}};
  installProviderDiagnostics(runtime,{emit:()=>{}});
  installSecretBrokerRuntime(runtime,[{provider:"openai-codex",alias:"account",brokerUrl:"http://127.0.0.1:8081",
    tokenPath:"/test-only",authKind:"oauth",accountId:"fixture"}],{fetch:outbound,readToken:()=>"synthetic-token"});
  await withChatModelRequestScope({chatId:"budget-a",messageId:"broker-cap",role:"architect"},async()=>{
    const active=runtime.streamSimple({api:"openai-codex-responses",provider:"openai-codex",id:"fixture"}, {}, {}).opts;
    expect(active.transport).toBe("sse");
    const url="http://127.0.0.1:8081/proxy/account/codex/responses";
    expect((await active.fetch(url,{method:"POST",body:"{}"})).status).toBe(200);
    await expect(active.fetch(url,{method:"POST",body:"{}"})).rejects.toMatchObject({code:"CHAT_MODEL_REQUEST_BUDGET"});
  },1);
  expect(outbound).toHaveBeenCalledTimes(1);
  expect(rows("budget-a").filter(r=>r.message_id==="broker-cap").map(r=>r.kind)).toEqual(["request","budget_block"]);
});
it("reserves the final request from optional routing for the role",async()=>{
  const io=vi.fn<typeof fetch>().mockResolvedValue(new Response(null,{status:200}));
  const opts=fixture(io);
  await withChatModelRequestScope({chatId:"budget-a",messageId:"cap-one",role:"architect"},async()=>{
    await expect(withModelPurpose("routing",()=>opts().fetch("https://example.test/v1/responses",{method:"POST",body:"{}"}))).rejects.toThrow("Последний запрос");
    expect((await opts().fetch("https://example.test/v1/responses",{method:"POST",body:"{}"})).status).toBe(200);
    const {blockedChatModelRequest}=await import("../src/runtime/chatModelRequests.js");
    expect(blockedChatModelRequest()).toBeUndefined();
  },1);
  expect(io).toHaveBeenCalledTimes(1);
});
