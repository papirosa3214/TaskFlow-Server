import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { hermesProfileDocument, projectHermesSkills, projectHermesCapabilities, hermesTeamProfile } from "../src/runtime/hermesTeamProfile.js";

const scratch: string[] = [];
afterEach(async () => { for (const dir of scratch.splice(0)) await fs.rm(dir,{recursive:true,force:true}); });

describe("Hermes in Team", () => {
  it("reads only regular profile documents, preserving text exactly", async () => {
    const dir=await fs.mkdtemp(join(os.tmpdir(),"tf-hermes-docs-"));scratch.push(dir);
    const text="# identity\n\nТекст\n";
    await fs.writeFile(join(dir,"SOUL.md"),text);
    await fs.symlink(join(dir,"SOUL.md"),join(dir,"AGENTS.md"));
    expect(await hermesProfileDocument(dir,"SOUL.md")).toEqual({name:"SOUL.md",text});
    expect(await hermesProfileDocument(dir,"AGENTS.md")).toBeNull();
    await fs.writeFile(join(dir,"SOUL.md"),Buffer.alloc(131073));
    expect(await hermesProfileDocument(dir,"SOUL.md")).toBeNull();
  });
  it("projects only enabled names from the Hermes catalog", () => {
    expect(projectHermesSkills([{name:"private",enabled:false},{name:"codex",enabled:true},{name:"codex",enabled:true,config:"internal"}]))
      .toEqual([{skill_name:"codex",description:null}]);
    expect(() => projectHermesSkills(null)).toThrow();
  });
  it("preserves native MCP state and omits connection settings", () => {
    const configuration = {skills:[],toolsets:[{name:"web",enabled:true,token:"hidden"}],mcp_servers:[
      {name:"github",enabled:true,transport:"http",url:"private",token:"hidden"},
      {name:"linear",enabled:true,transport:"http"}, {name:"xcode",enabled:false}, {name:"unprobed",enabled:true},
    ]};
    const result = projectHermesCapabilities(configuration,{servers:[
      {name:"github",status:"connected",tools:4}, {name:"linear",status:"failed",needs_auth:true},
      {name:"xcode",status:"connected",tools:3}, {name:"foreign",status:"connected",tools:42},
    ]});
    expect(result.mcp.map(row=>[row.name,row.status,row.tool_count,row.needs_auth])).toEqual([
      ["github","connected",4,false],["linear","failed",null,true],
      ["xcode","disabled",null,false],["unprobed","unknown",null,false],
    ]);
    expect(result.toolsets).toMatchObject([{name:"web",enabled:true}]);
    expect(JSON.stringify(result)).not.toMatch(/hidden|private|foreign/);
    expect(projectHermesCapabilities(configuration,null).mcp[0].status).toBe("unknown");
  });
  it("keeps the native files private and leaves other role data unchanged", async () => {
    const hermes={role:"hermes",prompt:"",skills:[]};
    const other={role:"qa",prompt:"abc",skills:[]};
    expect(await hermesTeamProfile(hermes,false)).toBe(hermes);
    expect(await hermesTeamProfile(other,true)).toBe(other);
  });
  it("selecting Hermes opens the opted-in chat for its owner",async () => {
    const { buildApp }=await import("../src/index.js");
    const { default:db }=await import("../src/db.js");
    const app=await buildApp();
    const previous=process.env.TASKFLOW_HERMES_NATIVE_CHAT;
    try {
      const owner=await app.inject({method:"POST",url:"/api/auth/register",payload:{name:"Owner",email:"hermes-team@test.invalid",password:"team-test-password"}});
      expect(owner.statusCode).toBe(200);
      const {user,token}=owner.json();
      db.prepare("UPDATE users SET role='agent' WHERE id='u1'").run();
      db.prepare("UPDATE users SET role='owner' WHERE id=?").run(user.id);
      db.prepare("INSERT OR IGNORE INTO roles(key,title,runtime) VALUES ('hermes','Гермес','hermes')").run();
      db.prepare("INSERT OR IGNORE INTO users (id,name,email,password_hash,role,role_key,type,is_system_bot) VALUES ('role_hermes','Гермес','hermes@team.invalid','not-a-login','agent','hermes','ai',1)").run();
      (await import("../src/roleRouting.js")).refreshRoles();
      const headers={authorization:"Bearer "+token};
      const room=await app.inject({method:"POST",url:"/api/threads",headers,payload:{title:"Гермес · пилот",kind:"direct",member_ids:["role_hermes"]}});
      expect(room.statusCode).toBe(200);
      process.env.TASKFLOW_HERMES_NATIVE_CHAT=room.json().chat.id;
      const selected=await app.inject({method:"POST",url:"/api/threads/with-role",headers,payload:{role_id:"role_hermes"}});
      expect(selected.statusCode).toBe(200);
      expect(selected.json().chat.id).toBe(room.json().chat.id);
      if(process.env.TASKFLOW_HERMES_TEAM_LIVE_TEST==="1"){
        const detail=await app.inject({method:"GET",url:"/api/roles/hermes",headers});
        expect(detail.statusCode).toBe(200);
        const actual=detail.json();
        expect(actual.native_documents.map((item:{name:string})=>item.name)).toEqual(["AGENTS.md","SOUL.md"]);
        const soul=await fs.readFile(join(os.homedir(),".hermes/SOUL.md"),"utf8");
        expect(actual.native_documents.find((d:{name:string})=>d.name==="SOUL.md").text===soul).toBe(true);
        expect(actual.skills.length).toBeGreaterThan(0);
        expect(actual.native_memory.map((item:{name:string})=>item.name)).toEqual(["MEMORY.md","USER.md"]);
        const memory=await fs.readFile(join(os.homedir(),".hermes/memories/MEMORY.md"),"utf8");
        expect(actual.native_memory.find((d:{name:string})=>d.name==="MEMORY.md").text===memory).toBe(true);
        expect(actual.native_integrations.length).toBeGreaterThan(0);
        expect(actual.native_toolsets.length).toBeGreaterThan(0);
        const observer=await app.inject({method:"POST",url:"/api/auth/register",payload:{name:"Other",email:"hermes-observer@test.invalid",password:"observer-test-password"}});
        const unauthorized=await app.inject({method:"GET",url:"/api/roles/hermes",headers:{authorization:"Bearer "+observer.json().token}});
        expect(unauthorized.statusCode).toBe(200);
        expect(unauthorized.json().native_memory).toBeUndefined();
        expect(unauthorized.json().native_integrations).toBeUndefined();
        const list=await app.inject({method:"GET",url:"/api/roles?all=1&projection=list",headers});
        const entry=list.json().roles.find((r:{role:string})=>r.role==="hermes");
        expect(entry.native_documents).toBeUndefined();
        expect(entry.native_memory).toBeUndefined();
      }
    } finally {
      if(previous===undefined)delete process.env.TASKFLOW_HERMES_NATIVE_CHAT;else process.env.TASKFLOW_HERMES_NATIVE_CHAT=previous;
      vi.restoreAllMocks();
      await app.close();
    }
  },15000);
});
