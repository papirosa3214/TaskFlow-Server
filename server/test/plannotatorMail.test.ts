import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { buildApp } from "../src/index.js";
import db, { hashApiToken } from "../src/db.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";

let app: Awaited<ReturnType<typeof buildApp>>;
// Порт 45703 — прежний зашитый; задаём явный пустой inbox.json, чтобы тест
// не зависел от настоящего файла Plannotator на машине.
const previousStateFile = process.env.PLANNOTATOR_INBOX_STATE_FILE;
process.env.PLANNOTATOR_INBOX_STATE_FILE = "/nonexistent/taskflow-test-inbox.json";
const thread = "msg_thread";
const url = "/api/attention/plannotator/" + thread;
const requestKey = "00000000-0000-4000-8000-000000000001";
const reply = {message_id: "msg_agent", body: "Мой ответ", request_id: requestKey};
const person = {id:"msg_person", body:"Принято", author:{kind:"person"}, created_at:"2026-12-12T08:30:01Z"};
const payload = (session = "pi-active") => ({
  serverSession:"nonce", thread:{thread_id:thread, subject:"Договор", project:{id:"prj_demo", name:"Проект", root:"/not-shared"}, messages:[
    {id:"msg_agent", body:"**Письмо целиком**", author:{kind:"agent", name:"Pi", session}, created_at:"2026-12-12T08:30:00Z"},
  ]},
});
const wire = (body:unknown, status=200) => Response.json(body,{status});
const identity = (id="u1") => ({authorization:`Bearer ${app.jwt.sign({id})}`});
beforeAll(async()=>{app=await buildApp(); seedRoleAccounts(db);});
afterAll(async()=>{
  await app.close();
  if (previousStateFile === undefined) delete process.env.PLANNOTATOR_INBOX_STATE_FILE;
  else process.env.PLANNOTATOR_INBOX_STATE_FILE = previousStateFile;
});
afterEach(()=>vi.unstubAllGlobals());

it("returns the original Plannotator inbox to the owner even when no letters are pending", async () => {
  vi.stubEnv("PLANNOTATOR_INBOX_WEB_URL", "https://review.private.example/editor/#thread=old");
  const send = vi.fn().mockResolvedValue(wire({sections: []}));
  vi.stubGlobal("fetch", send);
  try {
    const owner=await app.inject({url:"/api/attention",headers:identity()});
    expect(owner.statusCode).toBe(200);
    expect(owner.json().plannotator_url).toBe("https://review.private.example/editor/");
    expect(owner.json().tickets.filter((t: {id:string}) => t.id.startsWith("plannotator:"))).toEqual([]);
    const role=await app.inject({url:"/api/attention",headers:identity("role_architect")});
    expect(role.statusCode).toBe(200);
    expect(role.json().plannotator_url).toBeNull();
  } finally { vi.unstubAllEnvs(); }
});
it("returns the full letter, but not project paths, server nonce or agent session", async()=>{
  const send=vi.fn().mockResolvedValue(wire(payload()));
  vi.stubGlobal("fetch",send);
  const given=await app.inject({url,headers:identity()});
  expect(given.statusCode).toBe(200);
  expect(given.json()).toMatchObject({id:thread,title:"Договор",project:"Проект",reply_to:"msg_agent",messages:[
    {id:"msg_agent",body:"**Письмо целиком**",author:"Pi",from_owner:false},
  ]});
  expect(given.body).not.toMatch(/not-shared|nonce|pi-active/);
  expect(send.mock.calls[0][0]).toBe("http://127.0.0.1:45703/api/inbox/threads/msg_thread");
});
it("denies role JWTs, owner service key and anonymous callers before contacting Plannotator",async()=>{
  const send=vi.fn();
  vi.stubGlobal("fetch",send);
  const key="owner-static-key-in-fixture";
  db.prepare("UPDATE users SET api_token=? WHERE id='u1'").run(hashApiToken(key));
  try {
    expect((await app.inject({url,headers:identity("u-secretary")})).statusCode).toBe(403);
    expect((await app.inject({method:"POST",url,headers:{authorization:"Bearer "+key},payload:reply})).statusCode).toBe(403);
    expect((await app.inject({url})).statusCode).toBe(401);
    expect(send).not.toHaveBeenCalled();
  } finally {db.prepare("UPDATE users SET api_token=NULL WHERE id='u1'").run();}
});
it("recognizes the paired iPhone token, including rejection after revocation",async()=>{
  const send=vi.fn().mockImplementation(()=>Promise.resolve(wire(payload())));
  vi.stubGlobal("fetch",send);
  const token="tf-test-device-283";
  db.prepare("INSERT INTO devices(id,user_id,install_id,name,token_hash,token_prefix,created_at) VALUES('device-283','u1','fixture','iPhone',?,?,datetime('now'))").run(hashApiToken(token),token.slice(0,8));
  const headers={authorization:"Bearer "+token};
  try {
    expect((await app.inject({url,headers})).statusCode).toBe(200);
    db.prepare("UPDATE devices SET revoked_at=datetime('now') WHERE id='device-283'").run();
    expect((await app.inject({url,headers})).statusCode).toBe(401);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {db.prepare("DELETE FROM devices WHERE id='device-283'").run();}
});
it("forwards the exact text to the selected letter and preserves the retry key without forwarding credentials",async()=>{
  const send=vi.fn()
    .mockResolvedValueOnce(wire(payload()))
    .mockResolvedValueOnce(wire({reply:person,replayed:true}));
  vi.stubGlobal("fetch",send);
  const result=await app.inject({method:"POST",url,headers:identity(),payload:reply});
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({message:{id:"msg_person",from_owner:true},replayed:true});
  const [path,opts]=send.mock.calls[1];
  expect(path).toBe("http://127.0.0.1:45703/api/inbox/messages/msg_agent/reply");
  expect(opts).toMatchObject({method:"POST",headers:{"content-type":"application/json"},redirect:"error"});
  expect(opts.headers).toEqual({"content-type":"application/json"});
  expect(JSON.parse(opts.body)).toEqual({words:"Мой ответ",questions:[],idempotency_key:requestKey,serverSession:"nonce"});
});
it("never forwards a foreign ID, a permission response, or data beyond plain text",async()=>{
  const send=vi.fn().mockImplementation(()=>Promise.resolve(wire(payload("perm:window-only"))));
  vi.stubGlobal("fetch",send);
  async function post(data:Record<string,unknown>){return app.inject({method:"POST",url,headers:identity(),payload:{...reply,...data}});}
  expect((await post({questions:[{key:"approve"}]})).statusCode).toBe(400);
  expect((await post({message_id:"msg_other"})).statusCode).toBe(409);
  expect((await post({})).statusCode).toBe(409);
  expect(send.mock.calls.every(([,opts])=>opts.method!=="POST")).toBe(true);
});
it("does not turn a protected upstream decision into a successful send",async()=>{
  const send=vi.fn().mockResolvedValueOnce(wire(payload())).mockResolvedValueOnce(wire({error:"unanswered",code:"unanswered_questions"},409));
  vi.stubGlobal("fetch",send);
  const res=await app.inject({method:"POST",url,headers:identity(),payload:reply});
  expect(res.statusCode).toBe(409);
  expect(res.json().error).toMatch(/Plannotator/);
});

it("leaves ambiguous recipients in the original app instead of waking the wrong agent", async()=>{
  const data = payload();
  data.thread.messages.push({...data.thread.messages[0],id:"msg_other",author:{kind:"agent",name:"Codex",session:"other"}});
  const send=vi.fn().mockImplementation(()=>Promise.resolve(wire(data)));
  vi.stubGlobal("fetch",send);
  const view=await app.inject({url,headers:identity()});
  expect(view.json().reply_to).toBeNull();
  const post=await app.inject({method:"POST",url,headers:identity(),payload:reply});
  expect(post.statusCode).toBe(409);
  expect(send.mock.calls.every(([,opts])=>opts.method==="GET")).toBe(true);
});
