import { describe, expect, it } from "vitest";
import { projectHermesModels, hermesNativeModels, resolveHermesModelSelection, nativeHermesChoiceId } from "../src/runtime/hermesModelCatalog.js";

describe("Hermes models", () => {
  it("uses only the authenticated native providers without leaking their config", () => {
    const data={provider:"custom:open",model:"m/1",providers:[
      {slug:"open",name:"Open",authenticated:true,models:["m/1","bad"],unavailable_models:["bad"],api_url:"private",api_key:"secret"},
      {slug:"other",authenticated:false,models:["wrong"]},
    ]};
    const catalog=projectHermesModels(data,"qwen:9b");
    expect(catalog.current).toBe("hermes:local-ollama/qwen:9b");
    expect(catalog.models.map(x=>x.id)).toEqual(["hermes:local-ollama/qwen:9b","hermes:open/m/1"]);
    expect(projectHermesModels(data,null).current).toBe("hermes:open/m/1");
    expect(JSON.stringify(catalog)).not.toMatch(/secret|private|wrong|bad/);
  });
  it("maps old refs only to the same provider and model", () => {
    expect(nativeHermesChoiceId("custom:opencode-console:opencode-go/deepseek-v4.1-flash")).toBe("hermes:opencode-console/opencode-go/deepseek-v4.1-flash");
    expect(nativeHermesChoiceId("hermes:modelgo/jev-1.13.0")).toBe("hermes:modelgo/jev-1.13.0");
  });
  it("keeps the existing local default and rejects a made-up model",async () => {
    const old=process.env.TASKFLOW_HERMES_PILOT_OLLAMA_MODEL;
    process.env.TASKFLOW_HERMES_PILOT_OLLAMA_MODEL="qwen3.5:9b-omb-64k";
    try {
      expect(await resolveHermesModelSelection(undefined)).toBeUndefined();
      expect(await resolveHermesModelSelection("hermes:local-ollama/qwen3.5:9b-omb-64k")).toBeUndefined();
      if(process.env.TASKFLOW_HERMES_TEAM_LIVE_TEST==="1"){
        const models=await hermesNativeModels();
        expect(models.current).toBe("hermes:local-ollama/qwen3.5:9b-omb-64k");
        const external=models.models.find(x=>x.providerSlug!=="local-ollama");
        expect(external).toBeDefined();
        expect(await resolveHermesModelSelection(external?.id)).toEqual({model:external?.modelId,provider:external?.providerSlug});
        await expect(resolveHermesModelSelection("not-a-real-model")).rejects.toThrow("недоступна");
      }
    } finally {
      if(old===undefined)delete process.env.TASKFLOW_HERMES_PILOT_OLLAMA_MODEL;else process.env.TASKFLOW_HERMES_PILOT_OLLAMA_MODEL=old;
    }
  },15000);
});

it("validates the owner's native picker and saves only the current chat", async () => {
  const { buildApp } = await import("../src/index.js");
  const { default: db } = await import("../src/db.js");
  const app = await buildApp();
  const oldChat=process.env.TASKFLOW_HERMES_NATIVE_CHAT;
  const oldModel=process.env.TASKFLOW_HERMES_PILOT_OLLAMA_MODEL;
  process.env.TASKFLOW_HERMES_PILOT_OLLAMA_MODEL="qwen3.5:9b-omb-64k";
  try {
    const owner=await app.inject({method:"POST",url:"/api/auth/register",payload:{name:"Model Owner",email:"hermes-model@test.invalid",password:"team-test-password"}});
    expect(owner.statusCode).toBe(200);
    const {user,token}=owner.json();
    db.prepare("UPDATE users SET role='agent' WHERE id='u1'").run();
    db.prepare("UPDATE users SET role='owner' WHERE id=?").run(user.id);
    db.prepare("INSERT OR IGNORE INTO roles(key,title,runtime) VALUES ('hermes','Гермес','hermes')").run();
    db.prepare("INSERT OR IGNORE INTO users (id,name,email,password_hash,role,role_key,type,is_system_bot) VALUES ('role_hermes','Гермес','hermes@models.invalid','not-a-login','agent','hermes','ai',1)").run();
    (await import("../src/roleRouting.js")).refreshRoles();
    const headers={authorization:"Bearer "+token};
    const payload={title:"Native picker",kind:"direct",member_ids:["role_hermes"]};
    const room=await app.inject({method:"POST",url:"/api/threads",headers,payload});
    const oldRoom=await app.inject({method:"POST",url:"/api/threads",headers,payload});
    expect(room.statusCode).toBe(200);
    const id=room.json().chat.id;
    process.env.TASKFLOW_HERMES_NATIVE_CHAT=id;
    const listed=await app.inject({method:"GET",url:"/api/roles/hermes/models?chat_id="+id,headers});
    expect(listed.statusCode).toBe(200);
    expect(listed.json().hermesNative).toBe(true);
    const model=listed.json().current;
    expect(model).toBe("hermes:local-ollama/qwen3.5:9b-omb-64k");
    const saved=await app.inject({method:"PUT",url:"/api/threads/"+id+"/session-preferences",headers,payload:{model,thinkingLevel:null}});
    expect(saved.statusCode).toBe(200);
    expect(saved.json().model).toBe(model);
    const rejected=await app.inject({method:"PUT",url:"/api/threads/"+id+"/session-preferences",headers,payload:{model:"fake/model",thinkingLevel:null}});
    expect(rejected.statusCode).toBe(400);
    const otherId=oldRoom.json().chat.id;
    const listedOther=await app.inject({method:"GET",url:"/api/roles/hermes/models?chat_id="+otherId,headers});
    expect(listedOther.statusCode).toBe(200);
    expect(listedOther.json().hermesNative).toBe(true);
    const untouched=await app.inject({method:"GET",url:"/api/threads/"+oldRoom.json().chat.id+"/session-preferences",headers});
    expect(untouched.json().configured).toBe(false);
  } finally {
    if(oldChat===undefined)delete process.env.TASKFLOW_HERMES_NATIVE_CHAT;else process.env.TASKFLOW_HERMES_NATIVE_CHAT=oldChat;
    if(oldModel===undefined)delete process.env.TASKFLOW_HERMES_PILOT_OLLAMA_MODEL;else process.env.TASKFLOW_HERMES_PILOT_OLLAMA_MODEL=oldModel;
    await app.close();
  }
},15000);
