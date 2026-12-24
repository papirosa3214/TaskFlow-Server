import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { ensureRoleHome } from "../src/runtime/roleHome.js";
import { applyRoleFilePrompt, readRoleFilePrompt } from "../src/runtime/roleFilePrompt.js";

const temporary: string[]=[];
afterEach(()=> { for (const dir of temporary.splice(0)) fs.rmSync(dir,{recursive:true,force:true}); vi.unstubAllEnvs(); });
function seed(role="builder") {
  const root=fs.mkdtempSync(join(os.tmpdir(),"tf-role-files-"));temporary.push(root);
  vi.stubEnv("TASKFLOW_ROLES_DIR",root);
  const dir=join(root,role);fs.mkdirSync(dir);
  return dir;
}

describe("три файла роли",()=>{
  it("uses only the selected role's files, verbatim, without expanding server templates",()=>{
    const dir=seed();
    fs.writeFileSync(join(dir,"SYSTEM.md"),"S {{OPENUI_COMPONENTS}}\n");
    fs.writeFileSync(join(dir,"ROLE.md"),"R\n");
    fs.writeFileSync(join(dir,"AGENTS.md"),"A\n");
    fs.writeFileSync(join(dir,"EXTRA.md"),"not an instruction");
    expect(readRoleFilePrompt("builder")?.sections).toEqual({preamble:"S {{OPENUI_COMPONENTS}}\n",role_file:"R\n",agents_file:"A\n"});
    fs.writeFileSync(join(dir,"AGENTS.md"),"next");
    ensureRoleHome("builder",{refreshSystem:true});
    expect(readRoleFilePrompt("builder")?.sections.agents_file).toBe("next");
    expect(readRoleFilePrompt("builder")?.sections.preamble).toBe("S {{OPENUI_COMPONENTS}}\n");
  });
  it("does not fall back to shared rules after cutover and never overrides native Hermes",()=>{
    const dir=seed();
    fs.writeFileSync(join(dir,"ROLE.md"),"role");
    expect(()=>readRoleFilePrompt("builder")).toThrow("SYSTEM.md");
    const external=seed("hermes");
    fs.writeFileSync(join(external,"ROLE.md"),"role");
    expect(readRoleFilePrompt("hermes")).toBeNull();
  });
  it("drops legacy system text only from the wire, and preserves both the old messages and tool deltas",()=>{
    const dir=seed();
    fs.writeFileSync(join(dir,"SYSTEM.md"),"S");
    fs.writeFileSync(join(dir,"ROLE.md"),"R");
    fs.writeFileSync(join(dir,"AGENTS.md"),"A");
    const p=readRoleFilePrompt("builder")!;
    const user={role:"user",content:"owner"};
    const tool={role:"toolResult",content:"output",toolCallId:"result"};
    const old=[{role:"system",sections:{preamble:"old full text"},toolsAdded:[{name:"read"}]},user,
      {role:"system",content:"old dynamic data",sections:{preamble:"old again"},toolsRemoved:[{name:"read"}]},tool];
    expect(applyRoleFilePrompt(old,p,"only today's data")).toEqual([
      {role:"system",content:"",timestamp:0,sections:{preamble:"S",role_file:"R",agents_file:"A"},toolsAdded:[{name:"read"}]},
      user,
      {role:"system",content:"",toolsRemoved:[{name:"read"}]},tool,
      {role:"user",content:"only today's data",timestamp:0},
    ]);
    expect(old[0].sections!.preamble).toBe("old full text");
    expect(old[2].content).toBe("old dynamic data");
  });
});

describe("MAK-339: projection of the voice worker suffix",()=>{
  const section=(voice:string)=>"Чат\n\n<!-- taskflow:voice-only -->\n"+voice+"\n<!-- /taskflow:voice-only -->\n";
  const mark="<!-- taskflow:voice-worker -->";
  const write=(text:string)=>{
    const dir=seed("secretary");
    fs.writeFileSync(join(dir,"SYSTEM.md"),text);
    fs.writeFileSync(join(dir,"ROLE.md"),"R");
    fs.writeFileSync(join(dir,"AGENTS.md"),"A");
  };
  it("preserves chat bytes and splits the two independent voice segments",()=>{
    write(section("Мост\n"+mark+"\nПорядок доставки"));
    const p=readRoleFilePrompt("secretary")!;
    expect(p.sections.preamble).toBe("Чат\n");
    expect(p.text).toBe("Чат\n\n\nR\n\nA");
    expect(p.voiceOnly).toBe("Мост");
    expect(p.voiceWorkerSuffix).toBe("Порядок доставки");
  });
  it("keeps the existing bridge-only format unchanged",()=>{
    write(section("Мост"));
    const p=readRoleFilePrompt("secretary")!;
    expect(p.voiceOnly).toBe("Мост");
    expect(p).not.toHaveProperty("voiceWorkerSuffix");
  });
  it.each(["Мост\n"+mark,"Мост\n"+mark+"\n"+mark+"\nВоркер","Мост "+mark+"\nВоркер"])("rejects malformed or repeated separators: %s",(voice)=>{
    write(section(voice));
    expect(()=>readRoleFilePrompt("secretary")).toThrow("воркера");
  });
  it("rejects a worker suffix leaking into chat",()=>{
    write("Чат\n"+mark+"\nВоркер");
    expect(()=>readRoleFilePrompt("secretary")).toThrow("воркера");
  });
});
