import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { ensureRoleHome } from "../src/runtime/roleHome.js";
import { applyRoleFilePrompt, readRoleFilePrompt, readVoiceFilePrompt, readRoleInstructionDocument, writeRoleInstructionDocument } from "../src/runtime/roleFilePrompt.js";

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

describe("MAK-513: independent voice source",()=>{
  it("uses only ROLE.md and VOICE.md, and keeps text unchanged",()=>{
    const dir=seed("secretary");
    fs.writeFileSync(join(dir,"SYSTEM.md"),"Text only");
    fs.writeFileSync(join(dir,"ROLE.md"),"Shared role");
    fs.writeFileSync(join(dir,"AGENTS.md"),"Agent only");
    fs.writeFileSync(join(dir,"VOICE.md"),"Voice only");
    expect(readRoleFilePrompt("secretary").text).toBe("Text only\n\nShared role\n\nAgent only");
    expect(readVoiceFilePrompt("secretary").text).toBe("Shared role\n\nVoice only");
    const doc=readRoleInstructionDocument("secretary","VOICE.md")!;
    writeRoleInstructionDocument("secretary","VOICE.md","New voice",doc.revision);
    expect(readVoiceFilePrompt("secretary").text).toBe("Shared role\n\nNew voice");
    expect(readRoleFilePrompt("secretary").text).not.toContain("New voice");
    expect(()=>readVoiceFilePrompt("researcher")).toThrow();
    expect(readRoleInstructionDocument("researcher","VOICE.md")).toBeNull();
  });
});
