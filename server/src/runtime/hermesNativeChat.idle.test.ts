import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { nativeHermesTurn } from "./hermesNativeChat.js";

vi.mock("../db.js", () => ({ default: {} }));
const idleMs = 120_000;
class Gateway extends EventTarget {
  readyState = WebSocket.OPEN;
  calls: Array<{method:string; params:Record<string,unknown>}> = [];
  closed = false;
  interruptReplies = true;
  send(raw:string) {
    const {id,method,params} = JSON.parse(raw);
    this.calls.push({method,params});
    if (method === "session.interrupt" && !this.interruptReplies) return;
    const result = method === "session.create" ? {session_id:"s1"} :
      method === "session.resume" ? {execution_generation:7} :
      method === "prompt.submit" ? {admission_id:"a1",status:"accepted",execution_generation:7} :
      method === "approval.respond" ? {status:"resolved",prompt_id:params.prompt_id} : {};
    queueMicrotask(() => this.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({id,result})})));
  }
  emit(type:string, payload:Record<string,unknown>={}, session_id="s1",admission_id?:string) {
    this.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({method:"event",params:{session_id,type,payload,admission_id}})}));
  }
  close() { this.closed=true; this.dispatchEvent(new Event("close")); }
}

async function begin(gateway=new Gateway(),onApproval?: (request:any,respond:any)=>()=>void) {
  const controller = new AbortController();
  const promise = nativeHermesTurn({
    key:"test",messageId:"m1",text:"test",signal:controller.signal,
    onDelta:vi.fn(),onTool:vi.fn(),onInterim:vi.fn(),onApproval,
  }, async () => {
    setTimeout(() => gateway.dispatchEvent(new Event("open")), 0);
    return gateway as unknown as WebSocket;
  });
  const result = promise.then(value=>({value}),error=>({error}));
  await vi.advanceTimersByTimeAsync(1);
  expect(gateway.calls.at(-1)?.method).toBe("prompt.submit");
  return {gateway,result,controller};
}

beforeEach(()=>vi.useFakeTimers());
afterEach(()=>vi.useRealTimers());

test("a silent turn interrupts its own session, ignores late output and closes", async ()=>{
  const {gateway,result}=await begin();
  await vi.advanceTimersByTimeAsync(idleMs-2);
  gateway.emit("session.info",{execution_generation:7});
  gateway.emit("message.delta",{text:"other request",admission_id:"other"});
  gateway.emit("message.delta",{text:"other session"},"s2");
  await vi.advanceTimersByTimeAsync(3);
  expect(gateway.calls.at(-1)).toEqual({method:"session.interrupt",params:{session_id:"s1",execution_generation:7}});
  expect(await result).toMatchObject({error:{code:"HERMES_IDLE_TIMEOUT"}});
  expect(gateway.closed).toBe(true);
});

test("real output resets silence timer and the successful turn clears it",async()=>{
  const {gateway,result}=await begin();
  await vi.advanceTimersByTimeAsync(idleMs-10);
  gateway.emit("message.delta",{text:"Живой ответ",admission_id:"a1"});
  await vi.advanceTimersByTimeAsync(50);
  expect(gateway.calls.at(-1)?.method).toBe("prompt.submit");
  gateway.emit("message.complete",{status:"ok",text:"Готово",admission_id:"a1"});
  expect(await result).toMatchObject({value:{text:"Готово"}});
  await vi.advanceTimersByTimeAsync(idleMs);
  expect(gateway.calls.some(x=>x.method==="session.interrupt")).toBe(false);
  expect(gateway.closed).toBe(true);
});

test("no interrupt acknowledgement cannot keep local turn open",async()=>{
  const gateway = new Gateway();
  gateway.interruptReplies=false;
  const {result}=await begin(gateway);
  await vi.advanceTimersByTimeAsync(idleMs+12_001);
  expect(await result).toMatchObject({error:{code:"HERMES_IDLE_TIMEOUT"}});
  expect(gateway.closed).toBe(true);
});

test("approval pauses idle and responds via exact native request; desktop settlement clears it",async()=>{
  let choose:any;
  const close=vi.fn();
  const show=vi.fn((_request:any,respond:any)=>{choose=respond;return close;});
  const {gateway,result}=await begin(new Gateway(),show);
  const request={kind:"approval",prompt_id:"p1",execution_generation:7,command:"ls",description:"Inspect",choices:["once","deny"],admission_id:"a1"};
  gateway.emit("approval.request",request,"s1","other");
  gateway.emit("approval.request",{...request,execution_generation:6});
  expect(show).not.toHaveBeenCalled();
  gateway.emit("approval.request",request);
  gateway.emit("approval.request",request);
  expect(show).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(idleMs*2);
  expect(gateway.calls.at(-1)?.method).toBe("prompt.submit");
  expect(await choose("once")).toBe("resolved");
  expect(gateway.calls.at(-1)).toEqual({method:"approval.respond",params:{session_id:"s1",execution_generation:7,prompt_id:"p1",choice:"once"}});
  gateway.emit("approval.settled",{prompt_id:"p1",execution_generation:7});
  expect(close).toHaveBeenCalledTimes(1);
  gateway.emit("message.complete",{status:"ok",text:"Готово",admission_id:"a1"});
  expect(await result).toMatchObject({value:{text:"Готово"}});
});

test("desktop settlement and abort remove pending questions; never apply stale approval",async()=>{
  let choose:any;
  const close=vi.fn();
  const {gateway,result,controller}=await begin(new Gateway(),(_request,respond)=>{choose=respond;return close;});
  gateway.emit("approval.request",{kind:"approval",prompt_id:"p1",execution_generation:7,description:"Inspect",choices:["once","deny"]});
  gateway.emit("approval.settled",{prompt_id:"p1",execution_generation:7});
  expect(close).toHaveBeenCalledTimes(1);
  await expect(choose("once")).rejects.toThrow();
  expect(gateway.calls.some(x=>x.method==="approval.respond")).toBe(false);
  gateway.emit("approval.request",{kind:"approval",prompt_id:"p2",execution_generation:7,description:"Inspect",choices:["once","deny"]});
  controller.abort();
  await result;
  expect(close).toHaveBeenCalledTimes(2);
});
