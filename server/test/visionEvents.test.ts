import {describe,it,expect} from "vitest";
import {parseVisionFrame} from "../src/lib/visionEvents.js";
import {VisionSessions} from "../src/lib/visionSessions.js";
const config={url:"wss://vision.example-tailnet.ts.net",apiKey:"vision-key",apiSecret:"vision-only-secret-at-least-32-bytes"};
const frame={sequence:1,width:640,height:480,objects:[{label:"speaker",confidence:.8,x:.2,y:.3,w:.1,h:.4}]};
describe("bounded vision events",()=>{
 it("accepts only normalized, bounded fields without raw frame data",()=>{expect(parseVisionFrame(frame)).toEqual(frame);expect(parseVisionFrame({...frame,video:"base64"})).toBeNull();expect(parseVisionFrame({...frame,objects:[{...frame.objects[0],x:.9,w:.2}]})).toBeNull();expect(parseVisionFrame({...frame,objects:Array(33).fill(frame.objects[0])})).toBeNull();});
 it("stores only newest valid frame for original chat and clears on stop",async()=>{const s=new VisionSessions(config,async()=>{});const a=await s.start("owner","chat");expect(s.record(a.room,frame)).toBe(false);await s.claim();expect(s.record("wrong",frame)).toBe(false);expect(s.record(a.room,frame)).toBe(true);expect(s.record(a.room,frame)).toBe(false);expect(s.latest("other","chat")).toBeNull();expect(s.latest("owner","other")).toBeNull();expect(s.latest("owner","chat")).toEqual(frame);expect(s.record(a.room,{...frame,sequence:2})).toBe(true);expect(s.latest("owner","chat")?.sequence).toBe(2);await s.stop("owner","chat",a.room);expect(s.latest("owner","chat")).toBeNull();});
});
