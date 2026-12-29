import { describe, it, expect } from "vitest";
import { readVisionConfig, createVisionTokens } from "../src/lib/visionTokens.js";
const env = { VISION_LIVEKIT_URL: "wss://vision.example-tailnet.ts.net:8443", VISION_LIVEKIT_ADMIN_URL: "http://127.0.0.1:17883", VISION_LIVEKIT_API_KEY:"vision-key", VISION_LIVEKIT_API_SECRET:"vision-only-secret-at-least-32-bytes", LIVEKIT_URL:"wss://voice.livekit.cloud", LIVEKIT_API_KEY:"voice-key", LIVEKIT_API_SECRET:"voice-only-secret-at-least-32-bytes" };
const decode = (token:string) => JSON.parse(Buffer.from(token.split(".")[1],"base64url").toString());
describe("private vision tokens",()=>{
 it("fails closed without explicit private configuration",()=>{
   expect(readVisionConfig({})).toBeNull();
   expect(readVisionConfig({...env,VISION_LIVEKIT_ADMIN_URL:"https://voice.livekit.cloud"})).toBeNull();
   expect(readVisionConfig({...env,VISION_LIVEKIT_ADMIN_URL:undefined})).toBeNull();
   for(const url of ["wss://vision.livekit.cloud","ws://vision.example-tailnet.ts.net","wss://evil.example/","wss://vision.example-tailnet.ts.net@evil.example/","wss://vision.example-tailnet.ts.net/path","wss://vision.example-tailnet.ts.net?token=x"]) expect(readVisionConfig({...env,VISION_LIVEKIT_URL:url})).toBeNull();
 });
 it("does not reuse the voice credentials or endpoint",()=>{
   expect(readVisionConfig({...env,VISION_LIVEKIT_API_KEY:env.LIVEKIT_API_KEY})).toBeNull();
   expect(readVisionConfig({...env,VISION_LIVEKIT_API_SECRET:env.LIVEKIT_API_SECRET})).toBeNull();
   expect(readVisionConfig({...env,LIVEKIT_URL:env.VISION_LIVEKIT_URL})).toBeNull();
 });
 it("grants only camera and analyzer access to a new room", async()=>{
   const config=readVisionConfig(env)!; const a=await createVisionTokens(config,"owner","chat"); const b=await createVisionTokens(config,"owner","chat");
   const camera=decode(a.cameraToken), analyzer=decode(a.analyzerToken);
   expect(a.room).toMatch(/^taskflow-vision-/); expect(a.room).not.toBe(b.room);
   expect(a.url).toBe(env.VISION_LIVEKIT_URL);
   expect(camera.video).toMatchObject({room:a.room,roomJoin:true,canPublish:true,canPublishSources:["camera"],canSubscribe:false,canPublishData:false});
   expect(analyzer.video).toMatchObject({room:a.room,roomJoin:true,canSubscribe:true,canPublish:false,canPublishData:true});
   expect(camera.sub).not.toBe(analyzer.sub); expect(camera.attributes.chat_id).toBe("chat");
   expect(camera.exp-camera.nbf).toBeLessThanOrEqual(300); expect(analyzer.exp-analyzer.nbf).toBeLessThanOrEqual(300);
 });
});
