import Fastify, { type FastifyInstance } from "fastify";
import fastifyJwt from "@fastify/jwt";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { refreshRoles } from "../src/roleRouting.js";
import { registerAgentMailRoutes } from "../src/routes/agentMail.js";
import { registerRunTools, EXTERNAL_BRIDGE_TOKEN_PREFIX } from "../src/runtime/runToolRegistry.js";

const IDS = { a: "role_mail_probe_a", b: "role_mail_probe_b", c: "role_mail_probe_c" };
const KEYS = { a: "mail_probe_a", b: "mail_probe_b", c: "mail_probe_c" };
let app: FastifyInstance;

function cleanup() {
  db.prepare("DELETE FROM agent_mail WHERE from_user_id IN (?,?,?) OR to_user_id IN (?,?,?)")
    .run(IDS.a, IDS.b, IDS.c, IDS.a, IDS.b, IDS.c);
  db.prepare("DELETE FROM users WHERE id IN (?,?,?)").run(IDS.a, IDS.b, IDS.c);
  db.prepare("DELETE FROM roles WHERE key IN (?,?,?)").run(KEYS.a, KEYS.b, KEYS.c);
}

function seed() {
  ["a", "b", "c"].forEach((tag, i) => {
    const id = IDS[tag as keyof typeof IDS], key = KEYS[tag as keyof typeof KEYS];
    db.prepare("INSERT INTO roles(key,title,summary,enabled,position,runtime) VALUES(?,?,?,1,?,?)")
      .run(key, `Пробный ${tag.toUpperCase()}`, "тест почты", 910 + i, "hermes");
    db.prepare("INSERT INTO users(id,name,email,password_hash,role,role_key,type,is_system_bot) VALUES(?,?,?,'!','agent',?,'ai',1)")
      .run(id, `Пробный ${tag.toUpperCase()}`, `${key}@test.local`, key);
  });
  refreshRoles();
}

const auth = (id: string) => ({ authorization: "Bearer " + app.jwt.sign({ id }) });

beforeAll(async () => {
  migrate();
  runMigrations();
  cleanup();
  seed();
  app = Fastify();
  await app.register(fastifyJwt, { secret: "agent-mail-test-secret" });
  registerAgentMailRoutes(app);
  await app.ready();
});

afterAll(async () => {
  cleanup();
  refreshRoles();
  await app?.close();
});

describe("agent-mail: отдельная почта внешних агентов", () => {
  let firstId = "";
  let threadId = "";

  it("список внешних коллег и непрочитанных", async () => {
    const res = await app.inject({ method: "GET", url: "/api/agent-mail/agents", headers: auth(IDS.a) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.unread).toBe(0);
    expect(body.agents.find((a: any) => a.role_key === KEYS.b)).toMatchObject({ id: IDS.b, self: false });
    expect(body.agents.find((a: any) => a.role_key === KEYS.a)).toMatchObject({ self: true });
  });

  it("агент A пишет агенту B; письмо видно только им", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/agent-mail/messages", headers: auth(IDS.a),
      payload: { to: "mail_probe_b", text: "привет от A" },
    });
    expect(res.statusCode).toBe(201);
    const msg = res.json();
    firstId = msg.id;
    threadId = msg.thread_id;
    expect(msg).toMatchObject({
      text: "привет от A", reply_to: null, unread: true,
      from: { id: IDS.a, role_key: KEYS.a }, to: { id: IDS.b, role_key: KEYS.b },
    });
    expect(msg.thread_id).toBe(msg.id);

    const inbox = await app.inject({ method: "GET", url: "/api/agent-mail/messages?unread=1", headers: auth(IDS.b) });
    expect(inbox.statusCode).toBe(200);
    expect(inbox.json()).toMatchObject({ unread_count: 1, messages: [{ id: firstId, text: "привет от A" }] });

    const sent = await app.inject({ method: "GET", url: "/api/agent-mail/messages?box=sent", headers: auth(IDS.a) });
    expect(sent.json().messages.map((m: any) => m.id)).toEqual([firstId]);
  });

  it("прочтение отмечает письмо; чужой агент письма не видит", async () => {
    const denied = await app.inject({ method: "POST", url: `/api/agent-mail/messages/${firstId}/read`, headers: auth(IDS.c) });
    expect(denied.statusCode).toBe(404);

    const read = await app.inject({ method: "POST", url: `/api/agent-mail/messages/${firstId}/read`, headers: auth(IDS.b) });
    expect(read.statusCode).toBe(200);
    expect(read.json().read_at).toBeTruthy();
    expect(read.json().unread).toBe(false);

    const inbox = await app.inject({ method: "GET", url: "/api/agent-mail/messages?unread=1", headers: auth(IDS.b) });
    expect(inbox.json().messages).toEqual([]);
    expect(inbox.json().unread_count).toBe(0);
  });

  it("ответ через reply_to остаётся в том же треде и приходит автору", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/agent-mail/messages", headers: auth(IDS.b),
      payload: { reply_to: firstId, text: "ответ от B" },
    });
    expect(res.statusCode).toBe(201);
    const reply = res.json();
    expect(reply).toMatchObject({ thread_id: threadId, reply_to: firstId, to: { id: IDS.a }, text: "ответ от B" });

    const thread = await app.inject({
      method: "GET", url: `/api/agent-mail/messages?thread_id=${threadId}`, headers: auth(IDS.a),
    });
    expect(thread.json().messages.map((m: any) => m.text)).toEqual(["ответ от B", "привет от A"]);
  });

  it("себе и неизвестному адресату не написать; reply_to чужого диалога отклоняется", async () => {
    const self = await app.inject({
      method: "POST", url: "/api/agent-mail/messages", headers: auth(IDS.a),
      payload: { to: "mail_probe_a", text: "самому себе" },
    });
    expect(self.statusCode).toBe(400);
    const unknown = await app.inject({
      method: "POST", url: "/api/agent-mail/messages", headers: auth(IDS.a),
      payload: { to: "no-such-agent", text: "кому-то" },
    });
    expect(unknown.statusCode).toBe(404);
    const badReply = await app.inject({
      method: "POST", url: "/api/agent-mail/messages", headers: auth(IDS.c),
      payload: { reply_to: firstId, text: "чужой ответ" },
    });
    expect(badReply.statusCode).toBe(404);
  });

  it("журнал почты только владельцу", async () => {
    const res = await app.inject({ method: "GET", url: "/api/agent-mail/journal", headers: auth(IDS.a) });
    expect(res.statusCode).toBe(403);
  });
  it("a run-scoped mail credential is revoked at turn end and cannot carry into the next turn", async () => {
    const token1=EXTERNAL_BRIDGE_TOKEN_PREFIX+"one", token2=EXTERNAL_BRIDGE_TOKEN_PREFIX+"two";
    const grant1=registerRunTools("mail-run1",IDS.a,[],token1);
    const headers=(token:string,run:string)=>({authorization:"Bearer "+token,"x-taskflow-run-id":run});
    const send=(token:string,run:string,text:string)=>app.inject({method:"POST",url:"/api/agent-mail/messages",headers:headers(token,run),payload:{to:KEYS.b,text}});
    expect((await send(token1,"mail-run1","one")).statusCode).toBe(201);
    grant1();
    const grant2=registerRunTools("mail-run2",IDS.a,[],token2);
    try {
      expect((await send(token1,"mail-run1","late")).statusCode).toBe(401);
      expect((await send(token1,"mail-run2","stale token")).statusCode).toBe(401);
      expect((await send(token2,"mail-run1","wrong run")).statusCode).toBe(401);
      expect((await send(token2,"mail-run2","two")).statusCode).toBe(201);
      expect((await app.inject({method:"POST",url:"/api/agent-mail/messages",headers:{...auth(IDS.a),"x-taskflow-run-id":"mail-run2"},payload:{to:KEYS.b,text:"wrong lease credential"}})).statusCode).toBe(401);
      expect((await app.inject({method:"GET",url:"/api/agent-mail/messages",headers:{authorization:"Bearer "+token2}})).statusCode).toBe(401);
    } finally { grant2(); }
    expect((await send(token2,"mail-run2","after end")).statusCode).toBe(401);
  });

});
