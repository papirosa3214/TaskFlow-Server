import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import * as homes from "../src/runtime/roleHome.js";

const withRoot = async (body: (root: string) => Promise<void>) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "layout-"));
  const before = process.env.TASKFLOW_ROLES_DIR;
  process.env.TASKFLOW_ROLES_DIR = root;
  try {
    await body(root);
  } finally {
    if (before === undefined) delete process.env.TASKFLOW_ROLES_DIR;
    else process.env.TASKFLOW_ROLES_DIR = before;
    fs.rmSync(root, { recursive: true, force: true });
  }
};

describe("единое дерево тредов для новых сессий", () => {
  it("совмещает историю, рабочие файлы и один снимок контекста", async () => {
    await withRoot(async (root) => {
      const session = "sess:chat-1";
      const dir = await homes.prepareChatSessionDirectory("secretary", "chat-1", "provider-id", undefined, undefined, undefined, session);
      expect(dir).toBe(path.join(root, "secretary", "workspace", "threads", "thread-chat-1", "sessions", session));
      expect(homes.chatSessionCwd("secretary","chat-1",session)).toBe(path.join(dir,"files"));
      expect(homes.sessionHistoryFile("secretary",session,"chat-1")).toBe(path.join(dir,"messages.jsonl"));
      expect(fs.readdirSync(dir).sort()).toEqual(["context","files","session.json"]);
      homes.touchSessionContext("secretary",session,{model:"m2"},"chat-1");
      expect(homes.readSessionContext("secretary",session,"chat-1")).toMatchObject({session_id:session,model:"m2"});
      expect(homes.readSessionContext("secretary",session,"another-chat")).toBeNull();
      expect(fs.existsSync(path.join(root,"secretary","workspace","sessions"))).toBe(false);
    });
  });
  it("Pi открывает журнал в той же папке с отличающимся ID провайдера", async () => {
    await withRoot(async () => {
      const role="secretary", chat="chat-1", key="sess:db";
      const cwd=homes.chatSessionCwd(role,chat,key);
      const dir=await homes.prepareChatSessionDirectory(role,chat,null,undefined,undefined,cwd,key);
      const file=homes.sessionHistoryFile(role,key,chat);
      const manager=SessionManager.create(cwd,dir);
      manager.setSessionFile(file);
      const providerId=manager.getSessionId();
      manager.appendMessage({role:"user",content:"Обычный вопрос",timestamp:1});
      manager.appendMessage({role:"assistant",content:[{type:"text",text:"Ответ"}],timestamp:2} as any);
      expect(fs.existsSync(file)).toBe(true);
      expect(await homes.prepareChatSessionDirectory(role,chat,providerId,undefined,undefined,cwd,key)).toBe(dir);
      expect((await SessionManager.list(cwd,dir)).find(s=>s.id===providerId)?.path).toBe(file);
    });
  });
  it("для фона без пользовательского чата использует технический тред, не плоскую папку", async () => {
    await withRoot(async (root) => {
      homes.writeSessionContext("researcher","sess:bg:1",{kind:"background"});
      const dir=homes.sessionPath("researcher","sess:bg:1");
      expect(dir).toBe(path.join(root,"researcher","workspace","threads","session-sess:bg:1","sessions","sess:bg:1"));
      expect(homes.readSessionContext("researcher","sess:bg:1")).toMatchObject({kind:"background"});
    });
  });
  it("не читает старый каталог и не создаёт его для новой сессии", async () => {
    await withRoot(async (root) => {
      const old=path.join(root,"secretary","workspace","sessions","s1");
      fs.mkdirSync(old,{recursive:true});
      const previous=path.join(old,"context.json");
      fs.writeFileSync(previous,'{"old":true}');
      expect(homes.readSessionContext("secretary","s1","chat-3")).toBeNull();
      await homes.prepareChatSessionDirectory("secretary","chat-3",null,undefined,undefined,undefined,"s1");
      expect(fs.readFileSync(previous,"utf8")).toBe('{"old":true}');
    });
  });
  it("не смешивает роли, треды и соседние сессии и отклоняет компоненты пути", async () => {
    await withRoot(async () => {
      const get=homes.sessionPath;
      expect(new Set([get("secretary","s1","chat-1"),get("architect","s1","chat-1"),get("secretary","s2","chat-1"),get("secretary","s1","chat-2")]).size).toBe(4);
      expect(()=>get("secretary","../../etc","chat-1")).toThrow();
      expect(()=>get("secretary","s1","../other")).toThrow();
    });
  });
});
