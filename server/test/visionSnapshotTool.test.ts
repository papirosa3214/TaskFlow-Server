import {describe,it,expect} from "vitest";
import {VisionSessions} from "../src/lib/visionSessions.js";
import {createVisionSnapshotTool} from "../src/runtime/visionSnapshotTool.js";
const config={url:"wss://vision.example-tailnet.ts.net",apiKey:"vision-key",apiSecret:"vision-only-secret-at-least-32-bytes"};
describe("vision query is session-bound and returns summaries only",()=>{
 it("answers only original chat, never joint coordinates or raw data",async()=>{
 const s=new VisionSessions(config,async()=>{});const a=await s.start("owner","chat");await s.claim();s.record(a.room,{sequence:1,width:640,height:480,objects:[{label:"speaker",confidence:.8,x:.2,y:.2,w:.2,h:.2}]});s.recordPose("owner","chat",a.room,{sequence:1,width:640,height:480,observations:[{kind:"hand",gesture:"open_palm",joints:[{name:"wrist",x:.4,y:.3,confidence:.9}]}]});
 const deps={sessions:()=>s,ownerForChat:(chat:string)=>chat==="chat"?"owner":null};const result=await createVisionSnapshotTool("chat",deps).execute("x",{});const data=JSON.parse(result.content[0].text);expect(data).toMatchObject({active:true,objects:[{label:"speaker",count:1}],poses:[{kind:"hand",gesture:"open_palm"}]});expect(result.content[0].text).not.toContain("wrist");expect(result.content[0].text).not.toContain("confidence\":0.9");
 const other=await createVisionSnapshotTool("other",deps).execute("x",{});expect(JSON.parse(other.content[0].text).active).toBe(false);await s.stop("owner","chat",a.room);expect(JSON.parse((await createVisionSnapshotTool("chat",deps).execute("x",{})).content[0].text).active).toBe(false);
 });
});
