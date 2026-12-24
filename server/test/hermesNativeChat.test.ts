import { describe, expect, it } from "vitest";
import { hermesPilotEnabled, hermesPilotKey, hermesGatewayAddress, hermesText, hermesToolProgress } from "../src/runtime/hermesNativeChat.js";

describe("Hermes native pilot boundary", () => {
  it("does not enable the native route with no configuration or for other roles", () => {
    expect(hermesPilotEnabled("a","secretary","a")).toBe(false);
    expect(hermesPilotEnabled("a","hermes","")).toBe(false);
  });
  it("keeps the session identity stable, scoped, and separate from message IDs", () => {
    expect(hermesPilotKey("a","b")).toBe(hermesPilotKey("a","b"));
    expect(hermesPilotKey("a","b")).not.toBe(hermesPilotKey("a","c"));
    expect(hermesPilotKey("a","b")).not.toBe(hermesPilotKey("b","a"));
  });
  it("keeps the gateway ticket on the loopback socket", () => {
    expect(hermesGatewayAddress("ws://127.0.0.1:33069/api/ws")).toContain("/api/ws");
    for (const address of ["ws://example.com/api/ws","ws://127.0.0.1:33069/other","ws://127.0.0.1/api/ws?ticket=wrong"])
      expect(() => hermesGatewayAddress(address)).toThrow();
  });
  it("projects stable tool lifecycle, not arguments, raw outputs or hidden thinking", () => {
    expect(hermesToolProgress("tool.start",{tool_id:"a",name:"execute_code",args:{token:"private"}}))
      .toEqual({id:"a",name:"execute_code",state:"running",label:"Выполняет скрипт"});
    expect(hermesToolProgress("tool.complete",{tool_id:"a",name:"execute_code",is_error:true,result:{stdout:"private"}}))
      .toEqual({id:"a",name:"execute_code",state:"error",label:"Выполняет скрипт"});
    expect(hermesToolProgress("tool.complete",{tool_id:"a",name:"execute_code",is_error:false}))
      .toEqual({id:"a",name:"execute_code",state:"done",label:"Выполняет скрипт"});
    expect(hermesToolProgress("thinking.delta",{text:"private"})).toBeNull();
    expect(hermesToolProgress("tool.start",{name:"x"})).toBeNull();
  });
  it("names a Hermes terminal action without emitting the command",()=>{
    const payload={tool_id:"terminal-a",name:"terminal",args:{command:"npm run test -- PRIVATE_ARG"},context:"PRIVATE_PREVIEW"};
    const step=hermesToolProgress("tool.start",payload);
    expect(step).toEqual({id:"terminal-a",name:"terminal",state:"running",label:"Запускает тесты",specific:true});
    expect(JSON.stringify(step)).not.toMatch(/PRIVATE_|npm/);
    expect(hermesToolProgress("tool.start",{tool_id:"x",name:"terminal",args:{command:"unknown PRIVATE_ARG"}})?.label).toBe("Выполняет команду в терминале");
  });
  it("uses only static labels, never public-looking previews, content or custom plugin names", () => {
    const payload={tool_id:"batch",name:"tool_call",context:"private context", args:{intent:"private intent"},
      labels:[
        {kind:"connector",name:"connectors__github__LIST_ISSUES",text:"private query",action:"private alias",preview:"private args"},
        {kind:"mcp",name:"mcp__linear__get_issue",app:"private app"},
        {kind:"mcp",name:"mcp__evil__secret",text:"private plugin"},
      ]};
    expect(hermesToolProgress("tool.start",payload)).toEqual({
      id:"batch",name:"tool_call",state:"running",label:"Работает через GitHub, Linear",
    });
    expect(hermesToolProgress("tool.start",{tool_id:"other",name:"unknown_plugin",context:"Private"}))
      .toMatchObject({label:"Выполняет действие инструментом"});
  });
  it("renders native persisted content without adding a TaskFlow prompt", () => {
    expect(hermesText({text:"ready"})).toBe("ready");
    expect(hermesText({content:[{type:"text",text:"A"},{type:"tool",text:"private"},{type:"text",text:"B"}]})).toBe("AB");
    expect(hermesText({content:[{type:"thinking",text:"private"}]})).toBe("");
  });
});

it("routes the owner's actual chat message without TaskFlow wrappers and keeps the reply", async () => {
  const { vi } = await import("vitest");
  const runtime = await import("../src/runtime/hermesNativeChat.js");
  const { buildApp } = await import("../src/index.js");
  const { default: db } = await import("../src/db.js");
  const app = await buildApp();
  const live = process.env.TASKFLOW_HERMES_NATIVE_LIVE_TEST === "1";
  const realTurn = runtime.nativeHermesTurn;
  const {liveTurnsOfChat}=await import("../src/runtime/chatLiveTurn.js");
  const wire = vi.spyOn(await import("../src/ws.js"),"broadcastToUsers");
  const display = "⁣Запускает тесты";
  let release: () => void = () => {};
  const waitForFinal = new Promise<void>(resolve => { release = resolve; });
  let mockTurnCount = 0;
  const turn = vi.spyOn(runtime, "nativeHermesTurn").mockImplementation(async options => {
    if (live) return realTurn(options);
    options.onTool(runtime.hermesToolProgress("tool.start",{tool_id:"native-step-1",name:"terminal",args:{command:"npm run test -- PRIVATE_CODE_MARKER"}})!);
    await waitForFinal;
    options.onTool(runtime.hermesToolProgress("tool.complete",{tool_id:"native-step-1",name:"terminal",result:"PRIVATE_OUTPUT_MARKER"})!);
    options.onInterim("Hermes public note");
    options.onDelta("Hermes reply");
    mockTurnCount++;
    return { sessionId:"native-session-"+mockTurnCount, text:"Hermes reply",
      context:runtime.hermesContextUsage({context_used:1200*mockTurnCount,context_max:12000,
        context_estimated:mockTurnCount===2,model:"native-test",total:99555})! };
  });
  const prev = process.env.TASKFLOW_HERMES_NATIVE_CHAT;
  try {
    const owner = await app.inject({method:"POST", url:"/api/auth/register", payload:{name:"Pilot owner",email:"hermes-pilot@test.invalid",password:"pilot-password"}});
    expect(owner.statusCode).toBe(200);
    const { user, token } = owner.json();
    db.prepare("UPDATE users SET role='agent' WHERE id='u1'").run();
    db.prepare("UPDATE users SET role='owner' WHERE id=?").run(user.id);
    db.prepare("INSERT OR IGNORE INTO roles(key,title,runtime) VALUES ('hermes','Гермес','hermes')").run();
    db.prepare("INSERT OR IGNORE INTO users (id,name,email,password_hash,role,role_key,type,is_system_bot) VALUES ('role_hermes','Гермес','hermes@pilot.invalid','not-a-login','agent','hermes','ai',1)").run();
    (await import("../src/roleRouting.js")).refreshRoles();
    const headers = {authorization:"Bearer "+token};
    const chat = await app.inject({method:"POST",url:"/api/threads",headers,payload:{title:"Hermes pilot",kind:"direct",member_ids:["role_hermes"]}});
    expect(chat.statusCode).toBe(200);
    const id = chat.json().chat.id;
    process.env.TASKFLOW_HERMES_NATIVE_CHAT=id;
    const readControls = async (roomId: string) => {
      const result = await app.inject({method:"GET",url:"/api/threads/"+roomId+"/controls?role_id=role_hermes",headers});
      expect(result.statusCode).toBe(200);
      return result.json().context;
    };
    if (!live) expect(await readControls(id)).toMatchObject({status:"unavailable",tokens:null,sessionID:null});
    const send = async (text: string, marker: string, n: number, roomId = id) => {
      const sent = await app.inject({method:"POST",url:"/api/threads/"+roomId+"/messages",headers,payload:{text,execution_mode:"chat"}});
      expect(sent.statusCode).toBe(200);
      const messageId = sent.json().message.id;
      if (!live && n === 1) {
        try {
          await vi.waitFor(() => {
            expect(liveTurnsOfChat(roomId).flatMap(turn => turn.items)).toContainEqual(
              expect.objectContaining({kind:"step",id:"native-step-1",status:"running",detail:display}));
            const frames = wire.mock.calls.map(([, event]) => event as any);
            const block = frames.find(frame => frame.type === "chats:v1:event" &&
              frame.chat_id === roomId && frame.event.type === "block.start" &&
              frame.event.payload.block.block_id === "native-step-1");
            expect(block?.event.payload.block.detail).toBe(display);
            expect(JSON.stringify(block)).not.toContain("PRIVATE_CODE_MARKER");
            expect(db.prepare("SELECT 1 FROM chat_messages WHERE reply_to_message_id=? AND from_user_id='role_hermes'").get(messageId)).toBeUndefined();
          },{timeout:5000});
        } finally { release(); }
      }
      await vi.waitFor(() => {
        expect(turn).toHaveBeenCalledTimes(n);
        expect(turn.mock.calls[n-1][0].text).toBe(text);
        const answer=db.prepare("SELECT text,steps FROM chat_messages WHERE chat_id=? AND from_user_id='role_hermes' AND reply_to_message_id=?").get(roomId,messageId) as {text:string;steps:string}|undefined;
        expect(answer).toMatchObject({text:expect.stringContaining(marker)});
        if (!live) {
          expect(answer?.steps).toContain("native-step-1");
          expect(answer?.steps).toContain(display);
          expect(answer?.steps).not.toContain("PRIVATE_");
          expect(answer?.steps).toContain("Hermes public note");
          expect(answer?.steps).toContain("done");
        }
      },{timeout:live?35000:8000,interval:100});
      if (!live) {
        const saved = db.prepare("SELECT id FROM chat_messages WHERE chat_id=? AND from_user_id='role_hermes' AND reply_to_message_id=?")
          .get(roomId,messageId) as {id:string};
        const detail = await app.inject({method:"GET",url:`/api/threads/${roomId}/messages/${saved.id}/steps/native-step-1`,headers});
        expect(detail.statusCode).toBe(200);
        expect(detail.json().step).toMatchObject({detail:display,status:"done"});
        expect(detail.body).not.toContain("PRIVATE_");
      }
    };
    await send(live ? "Запомни код LIME_772. Ответь только ACK_NATIVE. Не используй инструменты." : "Проверка без чужой инструкции",
      live ? "ACK_NATIVE" : "Hermes reply",1);
    if (live) {
      await send("Повтори только код из прошлого сообщения. Не используй инструменты.","LIME_772",2);
      expect(turn.mock.calls[0][0].key).toBe(turn.mock.calls[1][0].key);
    } else {
      const fork = await app.inject({method:"POST",url:"/api/threads",headers,payload:{title:"Hermes fork",kind:"direct",member_ids:["role_hermes"]}});
      expect(fork.statusCode).toBe(200);
      const forkId = fork.json().chat.id;
      db.prepare("UPDATE chats SET branch_of_chat_id=? WHERE id=?").run(id,forkId);
      const usage = await import("../src/runtime/chatContextUsage.js");
      usage._clearChatContextForTests();
      expect(await readControls(id)).toMatchObject({
        status:"measured",tokens:1200,contextWindow:12000,model:"native-test",sessionID:"native-session-1",
        isEstimate:false,breakdown:null,
      });
      expect(await readControls(forkId)).toMatchObject({status:"unavailable",tokens:null});
      await send("Текст только этой ветки","Hermes reply",2,forkId);
      expect(await readControls(forkId)).toMatchObject({status:"measured",tokens:2400,sessionID:"native-session-2",isEstimate:true});
      expect(await readControls(id)).toMatchObject({status:"measured",tokens:1200});
      const former = db.prepare("SELECT active_session_id FROM chats WHERE id=?").get(id) as {active_session_id:string};
      db.prepare("UPDATE chats SET active_session_id=? WHERE id=?").run("context-snapshot-new-session",id);
      usage.recordHermesChatContext(id,"role_hermes",former.active_session_id,"stale-worker",
        {tokens:8900,contextWindow:12000,model:"stale",isEstimate:false});
      expect(await readControls(id)).toMatchObject({status:"unavailable",tokens:null});
      expect(usage.readChatListContext(id)).toBeNull();
      expect(await readControls(forkId)).toMatchObject({status:"measured",tokens:2400});

      expect(turn.mock.calls[0][0].key).not.toBe(turn.mock.calls[1][0].key);
      db.prepare("UPDATE chats SET archived_at=datetime('now') WHERE id=?").run(forkId);
      expect(hermesPilotEnabled(forkId,"hermes")).toBe(false);
      db.prepare("UPDATE chats SET kind='group' WHERE id=?").run(id);
      expect(hermesPilotEnabled(id,"hermes")).toBe(true);
      db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?, 'u-secretary')").run(id);
      expect(hermesPilotEnabled(id,"hermes")).toBe(false);
      db.prepare("DELETE FROM chat_members WHERE chat_id=? AND member_id='u-secretary'").run(id);
      db.prepare("UPDATE users SET role='agent' WHERE id=?").run(user.id);
      expect(hermesPilotEnabled(id,"hermes")).toBe(false);
    }
  } finally {
    if(prev === undefined) delete process.env.TASKFLOW_HERMES_NATIVE_CHAT; else process.env.TASKFLOW_HERMES_NATIVE_CHAT=prev;
    turn.mockRestore();
    wire.mockRestore();
    await app.close();
  }
}, process.env.TASKFLOW_HERMES_NATIVE_LIVE_TEST === "1" ? 80000 : 15000);

it("takes Hermes occupied context only, not billing counters or a cold window", async () => {
  const {hermesContextUsage} = await import("../src/runtime/hermesNativeChat.js");
  expect(hermesContextUsage({input:123,calls:9,total:99999,context_max:12000})).toBeNull();
  expect(hermesContextUsage({context_used:0,context_max:12000})).toBeNull();
  expect(hermesContextUsage({context_used:12001,context_max:12000})).toBeNull();
  expect(hermesContextUsage({context_used:"5",context_max:12000})).toBeNull();
  expect(hermesContextUsage({context_used:1200,context_max:12000,context_estimated:false,model:"native",total:99555}))
    .toEqual({tokens:1200,contextWindow:12000,model:"native",isEstimate:false});
});
