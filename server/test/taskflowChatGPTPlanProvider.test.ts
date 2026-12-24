import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { TaskFlowChatGPTPlanAuth } from "../src/lib/taskflowChatGPTPlanAuth.js";
import { shapePlanRequest } from "../src/runtime/taskflowChatGPTPlanProvider.js";
import { providerOfModel } from "../src/roleRouting.js";

describe("official TaskFlow ChatGPT turn", () => {
  it("uses a separate provider and strips fields OpenAI disallows", () => {
    expect(providerOfModel("chatgpt-plan/gpt-fixture")).toBe("chatgpt-plan");
    const result = shapePlanRequest({model:"gpt-fixture",input:[{type:"message",role:"system",content:"fixture"},{role:"user",content:"hello"}],
      store:true,stream:false,previous_response_id:"old",max_output_tokens:100,temperature:0.3,prompt_cache_retention:"24h",metadata:{opaque:true},
      tools:[{type:"function",name:"fixture"}]});
    expect(result).toEqual({model:"gpt-fixture",input:[{type:"message",role:"developer",content:"fixture"},{role:"user",content:"hello"}],
      store:false,stream:true,tools:[{type:"function",name:"fixture"}]});
    expect(()=>shapePlanRequest({input:[],tools:[{type:"mcp"}]})).toThrow();
  });

  it("never sends subscription OAuth outside the Responses endpoint or follows a redirect", async () => {
    const dir = await mkdtemp(join(os.tmpdir(),"tf-plan-fetch-test-"));
    await mkdir(dir,{recursive:true});
    await writeFile(join(dir,"account.json"),JSON.stringify({subject:"fixture",clientId:"oaiapp_fixture",access:"fixture-access",
      refresh:"fixture-refresh",expiresAt:Date.now()+600000,scopes:["chatgpt.tokens.use.direct","resource.invoke"]}),{mode:0o600});
    const transport = vi.fn<typeof fetch>(async () => Response.json({fixture:true}));
    try {
      const fixture = new TaskFlowChatGPTPlanAuth(dir);
      await expect(fixture.responsesFetch("https://chatgpt.com/backend-api/codex/responses",{method:"POST"},transport)).rejects.toThrow();
      expect(transport).not.toHaveBeenCalled();
      await fixture.responsesFetch("https://api.openai.com/v1/responses",{method:"POST",headers:{authorization:"Bearer placeholder",Cookie:"not-forwarded"},body:"{}"},transport);
      const req=transport.mock.calls[0][0] as Request;
      expect(req.headers.get("authorization")).toBe("Bearer fixture-access");
      expect(req.headers.has("cookie")).toBe(false);
      expect(req.redirect).toBe("error");
      const html = await fixture.responsesFetch("https://api.openai.com/v1/responses",{method:"POST",body:"{}"},
        async () => new Response("<html>Blocked</html>",{status:403,headers:{"content-type":"text/html"}}));
      expect(html.status).toBe(403);
      expect(await html.json()).toMatchObject({error:{type:"chatgpt_plan_unexpected_html"}});

    } finally { await rm(dir,{recursive:true,force:true}); }
  });
});

it("streams a real Pi turn through the separate official subscription route", async () => {
  const d = await mkdtemp(join(os.tmpdir(),"tf-plan-sdk-test-"));
  vi.stubEnv("TASKFLOW_CHATGPT_PLAN_TLS_HOST", "taskflow.example.ts.net:8451");
  vi.stubEnv("TASKFLOW_CHATGPT_PLAN_STATE_DIR", d);
  await writeFile(join(d,"account.json"),JSON.stringify({subject:"fixture",clientId:"oaiapp_fixture",access:"fixture-access",
    refresh:"fixture-refresh",expiresAt:Date.now()+600000,scopes:["chatgpt.tokens.use.direct","resource.invoke"]}),{mode:0o600});
  try {
    const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
    const { syncTaskFlowChatGPTPlanProvider } = await import("../src/runtime/taskflowChatGPTPlanProvider.js");
    const rt = await ModelRuntime.create();
    const id = "gpt-6.1-sol";
    expect(rt.getModels().some(m => (m.provider==="openai" || m.provider==="openai-codex") && m.id===id)).toBe(true);
    const catalogFetch = vi.fn<typeof fetch>(async (url) => {
      expect(url).toBe("https://api.openai.com/v1/models");
      return Response.json({models:[{visibility:"list",slug:id},{visibility:"hidden",slug:"never-listed"}]});
    });
    vi.stubGlobal("fetch",catalogFetch);
    await syncTaskFlowChatGPTPlanProvider(rt);
    const model = rt.getModel("chatgpt-plan",id);
    expect(model).toBeDefined();
    expect((await rt.getAvailable()).some(m=>m.provider==="chatgpt-plan"&&m.id===id)).toBe(true);
    const actualFetch = vi.fn<typeof fetch>(async (input,init) => {
      const req = new Request(input,init);
      const body = await req.json();
      expect(req.url).toBe("https://api.openai.com/v1/responses");
      expect(req.headers.get("authorization")).toBe("Bearer fixture-access");
      expect(body.model).toBe(id);
      expect(body.store).toBe(false);
      expect(body.stream).toBe(true);
      expect(body.input.some((x:{role:string})=>x.role==="system")).toBe(false);
      expect(body.max_output_tokens).toBeUndefined();
      return new Response("data: "+JSON.stringify({type:"response.completed",
        response:{id:"resp_fixture",status:"completed",output:[],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}})+"\n\n",
        {headers:{"content-type":"text/event-stream"}});
    });
    const run = () => rt.streamSimple(model!,{systemPrompt:"fixture instructions",messages:[
      {role:"user",timestamp:Date.now(),content:"fixture user"},
    ]},{maxTokens:99,fetch:actualFetch}).result();
    const denied = await run();
    expect(denied.stopReason).toBe("error");
    expect(actualFetch).not.toHaveBeenCalled();

    const { default: db, migrate, withOwnerChatCreation } = await import("../src/db.js");
    const { runMigrations } = await import("../src/migrations.js");
    migrate(); runMigrations();
    const { seedRoleAccounts } = await import("./helpers/seedOwner.js");
    const { withChatModelRequestScope } = await import("../src/runtime/chatModelRequests.js");
    seedRoleAccounts(db);
    withOwnerChatCreation("u1",()=>db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES ('tf-plan-fixture','fixture','group','u1')").run());
    db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES ('tf-plan-fixture','u1'),('tf-plan-fixture','u-secretary')").run();
    db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel,model) VALUES (?,?,?,?,?,?)")
      .run("tf-plan-trigger","u1","tf-plan-fixture","fixture user","chat","chatgpt-plan/"+id);
    const output = await withChatModelRequestScope({chatId:"tf-plan-fixture",messageId:"tf-plan-trigger",role:"secretary"}, run);
    expect(actualFetch).toHaveBeenCalledTimes(1);
    expect(output.stopReason,output.errorMessage).toBe("stop");
  } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await rm(d,{recursive:true,force:true}); }
});
