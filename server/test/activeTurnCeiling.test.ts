import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActiveTurnCeiling, withoutOwnerWaitClock } from "../src/lib/activeTurnCeiling.js";
import { cancelQuestionWait, deliverAnswer, isWaiting, waitForAnswer } from "../src/lib/questionWait.js";

const answer = {answers:[{questionIndex:0,selected:["Yes"]}]};
const tick = (ms:number) => vi.advanceTimersByTimeAsync(ms);
let clock:ActiveTurnCeiling;
let expired:ReturnType<typeof vi.fn>;
beforeEach(()=>{
 vi.useFakeTimers({toFake:["setTimeout","clearTimeout","performance"]});
 expired=vi.fn();clock=new ActiveTurnCeiling(100,expired);
});
afterEach(()=>{clock.dispose();vi.useRealTimers();});

it("uses the cumulative remainder after multiple genuine owner waits",async()=>{
 await tick(25);
 clock.toolStarted("first");
 const first=clock.withTool("first",()=>waitForAnswer("q1"));
 await tick(400);
 expect(expired).not.toHaveBeenCalled();
 expect(deliverAnswer("q1",answer)).toBe(true);
 expect(await first).toEqual(answer);
 clock.toolFinished("first");
 await tick(35);
 clock.toolStarted("second");
 const second=clock.withTool("second",()=>waitForAnswer("q2"));
 await tick(200);
 expect(expired).not.toHaveBeenCalled();
 expect(deliverAnswer("q2",answer)).toBe(true);
 expect(await second).toEqual(answer);
 clock.toolFinished("second");
 await tick(39);expect(expired).not.toHaveBeenCalled();
 await tick(1);expect(expired).toHaveBeenCalledTimes(1);
});

it("keeps counting while a parallel tool is actually working",async()=>{
 clock.toolStarted("ask");clock.toolStarted("bash");
 const wait=clock.withTool("ask",()=>waitForAnswer("parallel"));
 await tick(60);
 expect(expired).not.toHaveBeenCalled();
 clock.toolFinished("bash");
 await tick(500);expect(expired).not.toHaveBeenCalled();
 deliverAnswer("parallel",answer);await wait;clock.toolFinished("ask");
 await tick(39);expect(expired).not.toHaveBeenCalled();
 await tick(1);expect(expired).toHaveBeenCalledTimes(1);
});

it("does not pause on a forged or unrelated wait outside this SDK execution",async()=>{
 const unrelated=waitForAnswer("unrelated");
 clock.toolStarted("bash");
 await tick(100);expect(expired).toHaveBeenCalledTimes(1);
 cancelQuestionWait("unrelated");expect(await unrelated).toBeNull();
});

it.each(["answer-timeout","cancel","abort"])("releases the pause on %s without authorizing the action",async(reason)=>{
 const abort=new AbortController();
 await tick(30);
 clock.toolStarted("approval");
 const wait=clock.withTool("approval",()=>waitForAnswer("q-cancel",{timeoutMs:200,signal:abort.signal}));
 await tick(150);expect(expired).not.toHaveBeenCalled();
 if(reason==="cancel")cancelQuestionWait("q-cancel");
 else if(reason==="abort")abort.abort();
 else await tick(50);
 expect(await wait).toBeNull();expect(isWaiting("q-cancel")).toBe(false);
 expect(deliverAnswer("q-cancel",answer)).toBe(false);
 clock.toolFinished("approval");
 await tick(69);expect(expired).not.toHaveBeenCalled();
 await tick(1);expect(expired).toHaveBeenCalledTimes(1);
});

it("serial remote service wait pauses the same clock, not a new budget",async()=>{
 await tick(80);
 const wait=clock.runRemoteTool(()=>waitForAnswer("remote"));
 await tick(500);expect(expired).not.toHaveBeenCalled();
 deliverAnswer("remote",answer);expect(await wait).toEqual(answer);
 await tick(19);expect(expired).not.toHaveBeenCalled();
 await tick(1);expect(expired).toHaveBeenCalledTimes(1);
});

it("does not let late wait callbacks pause a subsequent tool with the same id",async()=>{
 let release!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;});
 clock.toolStarted("reused");
 const late=clock.withTool("reused",async()=>{await gate;return waitForAnswer("late");});
 clock.toolFinished("reused");clock.toolStarted("reused");
 release();await Promise.resolve();
 await tick(100);expect(expired).toHaveBeenCalledTimes(1);
 cancelQuestionWait("late");expect(await late).toBeNull();
});

it("zero disables the work ceiling but preserves the independent owner deadline",async()=>{
 clock.dispose();clock=new ActiveTurnCeiling(0,expired);
 const wait=clock.runRemoteTool(()=>waitForAnswer("no-ceiling",{timeoutMs:300}));
 await tick(299);expect(isWaiting("no-ceiling")).toBe(true);
 await tick(1);expect(await wait).toBeNull();
 await tick(200);expect(expired).not.toHaveBeenCalled();
});

it("excludes only the overlap of parallel owner waits",async()=>{
 clock.toolStarted("a");clock.toolStarted("b");
 const a=clock.withTool("a",()=>waitForAnswer("q-a"));
 await tick(20);
 const b=clock.withTool("b",()=>waitForAnswer("q-b"));
 await tick(400);expect(expired).not.toHaveBeenCalled();
 deliverAnswer("q-a",answer);await a;
 await tick(20); // a is doing work, b still waits
 clock.toolFinished("a");
 await tick(400);expect(expired).not.toHaveBeenCalled();
 deliverAnswer("q-b",answer);await b;clock.toolFinished("b");
 await tick(59);expect(expired).not.toHaveBeenCalled();
 await tick(1);expect(expired).toHaveBeenCalledTimes(1);
});

it("rejects duplicate wait registration instead of stranding the original pause",async()=>{
 const first=clock.runRemoteTool(()=>waitForAnswer("duplicate"));
 await expect(waitForAnswer("duplicate")).rejects.toThrow("уже ожидается");
 await tick(500);expect(expired).not.toHaveBeenCalled();
 expect(deliverAnswer("duplicate",answer)).toBe(true);
 expect(await first).toEqual(answer);
 await tick(100);expect(expired).toHaveBeenCalledTimes(1);
});


it("nested role waits cannot pause the caller's independent work budget",async()=>{
 clock.toolStarted("delegate");
 const nested=clock.withTool("delegate",()=>withoutOwnerWaitClock(()=>waitForAnswer("child-role")));
 await tick(100);expect(expired).toHaveBeenCalledTimes(1);
 cancelQuestionWait("child-role");expect(await nested).toBeNull();
});
