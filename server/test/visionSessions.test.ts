import {describe,it,expect,vi} from "vitest";
import {VisionSessions} from "../src/lib/visionSessions.js";
const config = {url:"wss://vision.example-tailnet.ts.net",apiKey:"vision-key",apiSecret:"vision-only-secret-at-least-32-bytes"};
function fixture(){let now=1000;const remove=vi.fn(async(_room:string)=>{});const sessions=new VisionSessions(config,remove,()=>now);return{sessions,remove,advance:(ms:number)=>{now+=ms;}};}
describe("private vision session lifecycle",()=>{
 it("returns only the camera token, and gives the analyzer token once",async()=>{
  const {sessions}=fixture();const start=await sessions.start("owner","chat");
  expect(start).not.toHaveProperty("analyzerToken");expect(start.cameraToken).toBeTruthy();
  const job=await sessions.claim();expect(job?.room).toBe(start.room);expect(job?.analyzerToken).toBeTruthy();expect(job).not.toHaveProperty("cameraToken");expect(await sessions.claim()).toBeNull();
 });
 it("rejects wrong owner/chat and closes the room on owner stop",async()=>{
  const {sessions,remove}=fixture();const a=await sessions.start("owner","chat");
  expect(await sessions.stop("other","chat",a.room)).toBe(false);expect(await sessions.stop("owner","other",a.room)).toBe(false);expect(remove).not.toHaveBeenCalled();
  expect(await sessions.stop("owner","chat",a.room)).toBe(true);expect(remove).toHaveBeenCalledWith(a.room);expect(await sessions.claim()).toBeNull();expect(await sessions.heartbeat("owner","chat",a.room)).toBe(false);
 });
 it("expires the lease, but continuous heartbeats allow indefinite user-controlled capture",async()=>{
  const {sessions,remove,advance}=fixture();const a=await sessions.start("owner","chat");await sessions.claim();
  for(let i=0;i<30;i++){advance(10_000);expect(await sessions.heartbeat("owner","chat",a.room)).toBe(true);}
  expect(remove).not.toHaveBeenCalled();advance(31_000);await sessions.sweep();expect(remove).toHaveBeenCalledWith(a.room);expect(await sessions.claim()).toBeNull();
 });
 it("rejects concurrent sessions, and does not issue a replacement until shutdown succeeds",async()=>{
  const {sessions,remove}=fixture();const both=await Promise.allSettled([sessions.start("owner","chat"),sessions.start("owner","chat")]);expect(both.filter(x=>x.status==="fulfilled")).toHaveLength(1);
  const a=both.find(x=>x.status==="fulfilled")!;if(a.status!=="fulfilled")throw Error();remove.mockRejectedValueOnce(Error("unavailable"));await expect(sessions.stop("owner","chat",a.value.room)).rejects.toThrow();await expect(sessions.start("owner","chat")).rejects.toThrow();await sessions.sweep();expect((await sessions.start("owner","chat")).room).not.toBe(a.value.room);
 });
});
