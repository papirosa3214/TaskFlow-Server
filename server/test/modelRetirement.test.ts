import Database from "better-sqlite3";
import {describe,it,expect,vi,beforeAll} from "vitest";
import db,{migrate} from "../src/db.js";
import {createModelRetirementRegistry,isConfirmedModelRetirement,isModelRetired} from "../src/runtime/modelRetirement.js";
import {installProviderDiagnostics} from "../src/runtime/providerDiagnostics.js";
import {filterByLiveCatalog} from "../src/lib/liveModelCatalog.js";

function fixture(){
 const d=new Database(":memory:");
 d.exec(`CREATE TABLE users(id TEXT, role TEXT, type TEXT); INSERT INTO users VALUES('owner','owner','human'),('agent','agent','ai');
 CREATE TABLE notifications(id TEXT,user_id TEXT,type TEXT,text TEXT);`);
 const publish=vi.fn();return {d,publish,registry:createModelRetirementRegistry(d,publish)};
}
const retired={type:"ModelDeprecated",message:"Model is retired"};
describe("confirmed retirement",()=>{
 it("only explicit HTTP 410 model retirement, never quota/auth/generic 404",()=>{
  expect(isConfirmedModelRetirement(410,retired)).toBe(true);
  expect(isConfirmedModelRetirement(410,JSON.stringify(retired))).toBe(true);
  for(const s of [400,401,403,404,429,500,503])expect(isConfirmedModelRetirement(s,retired)).toBe(false);
  expect(isConfirmedModelRetirement(410,{type:"Gone"})).toBe(false);
  expect(isConfirmedModelRetirement(410,{message:"model name unavailable"})).toBe(false);
 });
 it("persists exact provider/model plus one owner notice across restarts, not all provider models",()=>{
  const {d,publish,registry}=fixture();
  expect(registry.note("opencode-go","retired-free",410,retired)).toBe(true);
  expect(registry.retired("opencode-go","retired-free")).toBe(true);
  expect(registry.retired("opencode-go","other-free")).toBe(false);
  expect(registry.retired("opencode","retired-free")).toBe(false);
  const restarted=createModelRetirementRegistry(d,publish);
  expect(restarted.retired("opencode-go","retired-free")).toBe(true);
  restarted.note("opencode-go","retired-free",410,retired);
  expect(d.prepare("SELECT user_id,type,text FROM notifications").all()).toEqual([expect.objectContaining({user_id:"owner",type:"model_catalog_watch",text:expect.stringContaining("retired-free")})]);
  expect(publish).toHaveBeenCalledTimes(1);d.close();
 });
});

describe("SDK transport stops before second request",()=>{
 beforeAll(()=>{migrate();db.prepare("INSERT OR IGNORE INTO users (id,name,role,type) VALUES('retirement-owner-test','Owner','owner','human')").run();});
 it("observes real 410 response body, then blocks all retries and hides model from picker",async()=>{
  const network=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(JSON.stringify(retired),{status:410})).mockResolvedValue(new Response("ok"));
  let opts:any;
  const rt={streamSimple(_m:any,_c:any,o:any){opts=o;return {result:()=>Promise.resolve({stopReason:"stop",content:[]})}}};
  installProviderDiagnostics(rt,{fetch:network,emit:()=>{}});
  const model={provider:"opencode-go",id:"fixture-retired-model",api:"openai-completions"};
  rt.streamSimple(model,{},{});
  const request=()=>opts.fetch("https://example.test/v1/chat/completions",{method:"POST",body:"{}"});
  expect((await request()).status).toBe(410);
  expect(isModelRetired(model.provider,model.id)).toBe(true);
  await expect(request()).rejects.toThrow("model_not_available");
  expect(()=>rt.streamSimple(model,{},{})).toThrow("model_not_available");
  expect(network).toHaveBeenCalledTimes(1);
  expect(filterByLiveCatalog([model,{...model,id:"fixture-active"}],new Map())).toEqual([{...model,id:"fixture-active"}]);
  rt.streamSimple({...model,id:"fixture-active"},{},{});
  expect((await request()).status).toBe(200);
  expect(network).toHaveBeenCalledTimes(2);
 });
});
