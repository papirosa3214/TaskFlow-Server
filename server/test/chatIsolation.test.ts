import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import * as homes from "../src/runtime/roleHome.js";
import { SessionManager } from "@earendil-works/pi-coding-agent";

describe("chat file isolation", () => {
  it("does not reintroduce the shared cwd through AGENTS resource loading", async () => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"chat-prompt-"));
    const before=process.env.TASKFLOW_ROLES_DIR;process.env.TASKFLOW_ROLES_DIR=root;
    try {
      const {chatSystemPrompt,createTaskResourceLoader}=await import("../src/runtime/instructionResources.js");
      const home=homes.ensureRoleHome("secretary");
      fs.writeFileSync(home.agents,`UNIQUE_CHAT_INSTRUCTION\nРабочие файлы чата храни в ${home.workspace}.\n`);
      const cwd=(homes as any).prepareChatWorkspace("secretary","prompt-chat");
      const prompt=await chatSystemPrompt("secretary","work",cwd,"prompt-chat");
      const loader=await createTaskResourceLoader("secretary",cwd,prompt,undefined,false,[],{skillIndex:false});
      try {
        expect(prompt).toContain(`Рабочие файлы этого чата храни в ${cwd}.`);
        expect(loader.getAgentsFiles().agentsFiles).toEqual([]);
      } finally {loader.disposeResources();}
    } finally {if(before===undefined)delete process.env.TASKFLOW_ROLES_DIR;else process.env.TASKFLOW_ROLES_DIR=before;fs.rmSync(root,{recursive:true,force:true});}
  });
  it("gives each chat a stable private cwd, preserving legacy files", () => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"chat-isolation-"));
    const before=process.env.TASKFLOW_ROLES_DIR; process.env.TASKFLOW_ROLES_DIR=root;
    try {
      const home=homes.ensureRoleHome("secretary");
      fs.writeFileSync(path.join(home.workspace,"legacy.txt"),"keep");
      const prepare=(homes as any).prepareChatWorkspace;
      expect(prepare).toBeTypeOf("function");
      const a=prepare("secretary","one"),b=prepare("secretary","two");
      expect(a).not.toBe(b);expect(a).not.toBe(home.workspace);
      fs.writeFileSync(path.join(a,"mine.txt"),"one");
      expect(fs.existsSync(path.join(b,"mine.txt"))).toBe(false);
      expect(prepare("secretary","one")).toBe(a);
      expect(fs.readFileSync(path.join(home.workspace,"legacy.txt"),"utf8")).toBe("keep");
    } finally { if(before===undefined)delete process.env.TASKFLOW_ROLES_DIR;else process.env.TASKFLOW_ROLES_DIR=before;fs.rmSync(root,{recursive:true,force:true}); }
  });
  it("rebinds an existing session cwd while retaining id, transcript and backup", async () => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"chat-rebind-"));
    const before=process.env.TASKFLOW_ROLES_DIR;process.env.TASKFLOW_ROLES_DIR=root;
    try {
      const home=homes.ensureRoleHome("secretary"),id=crypto.randomUUID();
      const directory=await homes.prepareChatSessionDirectory("secretary","one");
      const manager=SessionManager.create(home.workspace,directory,{id});
      manager.appendMessage({role:"user",content:"Сохранить этот контекст",timestamp:Date.now()});
      const file=manager.getSessionFile()!;const original=fs.readFileSync(file,"utf8");
      const target=path.join(root,"explicit");fs.mkdirSync(target);
      await (homes.prepareChatSessionDirectory as any)("secretary","one",id,undefined,undefined,target);
      const migrated=fs.readFileSync(file,"utf8");
      expect(JSON.parse(migrated.split("\n")[0]).cwd).toBe(target);
      expect(JSON.parse(migrated.split("\n")[0]).id).toBe(id);
      expect(migrated.slice(migrated.indexOf("\n"))).toBe(original.slice(original.indexOf("\n")));
      expect(fs.readFileSync(file+".before-chat-workspace","utf8")).toBe(original);
    } finally { if(before===undefined)delete process.env.TASKFLOW_ROLES_DIR;else process.env.TASKFLOW_ROLES_DIR=before;fs.rmSync(root,{recursive:true,force:true}); }
  });
});
