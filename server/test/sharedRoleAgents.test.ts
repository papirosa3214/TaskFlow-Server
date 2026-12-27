import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { roleHome, roleAgentsText, writeRoleAgents, importRoleResources } from "../src/runtime/roleHome.js";
import { applyRoleFilePrompt, initializeRoleInstructionFiles, readRoleFilePrompt, readRoleInstructionDocument, writeRoleInstructionDocument } from "../src/runtime/roleFilePrompt.js";

let root:string;
beforeEach(()=>{
  root=fs.mkdtempSync(join(os.tmpdir(),"tf-shared-agents-"));
  vi.stubEnv("TASKFLOW_ROLES_DIR",root);
  for(const role of ["secretary","researcher"]){
    fs.mkdirSync(join(root,role));
    fs.writeFileSync(join(root,role,"SYSTEM.md"),role+" system");
    fs.writeFileSync(join(root,role,"ROLE.md"),role+" identity");
    fs.writeFileSync(join(root,role,"AGENTS.md"),role+" old rules");
  }
  fs.writeFileSync(join(root,"AGENTS.md"),"COMMON_RULES");
});
afterEach(()=>{fs.rmSync(root,{recursive:true,force:true});vi.unstubAllEnvs();});

it("loads one common source without the other role's identity or legacy instructions",()=>{
  for(const role of ["secretary","researcher"]){
    const other=role==="secretary"?"researcher":"secretary";
    expect(roleHome(role).agents).toBe(join(root,"AGENTS.md"));
    expect(roleAgentsText(role)).toBe("COMMON_RULES");
    const prompt=readRoleFilePrompt(role);
    const wire=applyRoleFilePrompt([{role:"system",content:"OLD_SYSTEM"},{role:"user",content:"owner question"}],prompt,"turn");
    const json=JSON.stringify(wire);
    expect(json.match(/COMMON_RULES/g)).toHaveLength(1);
    expect(json).not.toContain("old rules");
    expect(json).not.toContain("OLD_SYSTEM");
    expect(json).not.toContain(other+" identity");
    expect(json).toContain(role+" identity");
  }
});
it("owner edits are shared, stale revisions rejected, and history commits the root only",()=>{
  execFileSync("git",["init","-q",root]);
  const a=readRoleInstructionDocument("secretary","AGENTS.md")!;
  const b=readRoleInstructionDocument("researcher","AGENTS.md")!;
  expect(a).toEqual(b);
  expect(a.shared).toBe(true);
  expect(writeRoleInstructionDocument("secretary","AGENTS.md","NEXT",a.revision)?.shared).toBe(true);
  expect(readRoleInstructionDocument("researcher","AGENTS.md")?.text).toBe("NEXT");
  expect(()=>writeRoleInstructionDocument("researcher","AGENTS.md","stale",b.revision)).toThrow();
  expect(fs.readFileSync(join(root,"secretary","AGENTS.md"),"utf8")).toBe("secretary old rules");
  expect(execFileSync("git",["-C",root,"show","--format=","--name-only","HEAD"],{encoding:"utf8"}).trim()).toBe("AGENTS.md");
});
it("rejects a shared symlink, including a dangling one, without reading legacy instructions",()=>{
  const common=join(root,"AGENTS.md");
  fs.unlinkSync(common);
  fs.symlinkSync(join(root,"secretary","AGENTS.md"),common);
  expect(()=>readRoleFilePrompt("researcher")).toThrow();
  fs.unlinkSync(common);
  fs.symlinkSync(join(root,"nonexistent"),common);
  expect(()=>readRoleFilePrompt("researcher")).toThrow();
});
it("new role gets only personal specialization, never a local copy",()=>{
  initializeRoleInstructionFiles("new_agent","New agent","Mission","Special instruction");
  expect(readRoleFilePrompt("new_agent").sections).toMatchObject({agents_file:"COMMON_RULES",role_file:expect.stringContaining("Special instruction")});
  expect(fs.existsSync(join(root,"new_agent","AGENTS.md"))).toBe(false);
  expect(()=>writeRoleAgents("new_agent","old api","test")).toThrow();
  const legacy=join(root,"legacy");fs.mkdirSync(legacy);fs.writeFileSync(join(legacy,"AGENTS.md"),"OLD IMPORT");
  importRoleResources("new_agent",legacy);
  expect(fs.readFileSync(join(root,"AGENTS.md"),"utf8")).toBe("COMMON_RULES");
});

