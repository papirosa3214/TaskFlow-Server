import {ordinaryRoleThread,assistantExecutionThread} from "../src/lib/threadRoleAccess.js";
import {assertScopeOwnerRequest} from "../src/runtime/changeScopeApprovalStore.js";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveChatWorkspace } from "../src/lib/chatWorkspace.js";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
const delegationMock = vi.hoisted(() => ({ judgeDelegation: vi.fn() }));
vi.mock("../src/runtime/delegationArbiter.js", () => ({ judgeDelegation: delegationMock.judgeDelegation }));

const wsMock = vi.hoisted(() => ({ broadcastToUsers: vi.fn() }));
vi.mock("../src/ws.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ws.js")>()),
  broadcastToUsers: wsMock.broadcastToUsers,
}));

import { buildRoleToolCatalog } from "../src/runtime/roleToolCatalog.js";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";
import { roleUserId } from "../src/roleRouting.js";
import {setSetting,resetSetting} from "../src/lib/serverSettings.js";
import {voiceToolManifest,runVoiceTool} from "../src/lib/secretaryVoiceTools.js";
import { registerVoiceCall, clearVoiceCall } from "../src/lib/voiceCallRegistry.js";
import { ensureRoleCallCard } from "../src/runtime/chatCoordination.js";
import { startLiveTurn } from "../src/runtime/chatLiveTurn.js";
import {
  createRoleCallTool,
  pendingRoleCallRuns,
  resetAllRoleCallCounters,
  type RoleCallRunner,
} from "../src/runtime/roleCallTool.js";

const RESEARCHER_ID = roleUserId("researcher");

const SECRETARY_ID = roleUserId("secretary");
const OWNER_ID = "u1";
const PARENT_ID = "voice-branch-parent";
const BRIEF = "Собери план на четверг";

beforeAll(() => {
  migrate();
  runMigrations();
  seedRoleAccounts(db);
  db.prepare(
    "INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES(?,?,?,'!','owner','human')",
  ).run(OWNER_ID, "Владелец", "voice-branch-owner@test.local");
  db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES(?,?,?,'!','agent','ai')")
    .run(SECRETARY_ID, "Секретарь", "voice-branch-secretary@test.local");
  withOwnerChatCreation(OWNER_ID, () => db.prepare("INSERT OR IGNORE INTO chats(id,title,kind,created_by) VALUES(?,?,'direct',?)").run(
    PARENT_ID,
    "Помощник",
    OWNER_ID,
  ));
  for (const member of [OWNER_ID, SECRETARY_ID, RESEARCHER_ID]) {
    db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(?,?)").run(PARENT_ID, member);
  }
  db.prepare("INSERT OR IGNORE INTO chat_messages(id,from_user_id,text,chat_id) VALUES(?,?,'Открой ветку для проверки',?)").run("voice-subagent-message", "u1", PARENT_ID);
});

beforeEach(() => {
  delegationMock.judgeDelegation.mockResolvedValue({scope:"within_plan",ownerIntent:"approved",approvalMessageIds:["voice-subagent-message"],purpose:"context_isolation",prepared:true,expandsAccess:false,confidence:0.99});
  resetAllRoleCallCounters();
  clearVoiceCall(PARENT_ID);
});

function stubRunner(answer = "Разбор готов.") {
  const runner: RoleCallRunner = async () => ({ text: answer, sessionId: "pi-session-stub" });
  return runner;
}

const waitFor = async (predicate: () => boolean, ms = 8000) => {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
};

function secretaryTool(runner: RoleCallRunner) {
  return createRoleCallTool(
    {
      actor: SECRETARY_ID,
      role: "secretary",
      mode: "work",
      runId: "voice-role-call",
      chatId: PARENT_ID,
      messageId: "voice-subagent-message",
    },
    runner,
  );
}

function latestDigest() {
  return db
    .prepare(
      "SELECT id, text FROM chat_messages WHERE chat_id=? AND text LIKE 'Ответ вызванной роли%' ORDER BY rowid DESC LIMIT 1",
    )
    .get(PARENT_ID) as { id: string; text: string } | undefined;
}

function queueStatus(messageId: string) {
  return db
    .prepare("SELECT status FROM chat_message_queue WHERE message_id=?")
    .get(messageId) as { status: string } | undefined;
}

describe("выжимка call_role во время звонка", () => {
  it("живой звонок: выжимка call_role не будит текстовый ход", async () => {
    registerVoiceCall(PARENT_ID, "call-1");
    const tool = secretaryTool(stubRunner("Выжимка: план готов."));
    const result: any = await tool.execute("voice-live", { role: "researcher", question: "Собери план?" });
    await pendingRoleCallRuns();
    const digest = latestDigest();
    expect(digest).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(queueStatus(digest!.id)).toBeUndefined();
    const card = db
      .prepare(
        "SELECT steps FROM chat_messages WHERE chat_id=? AND message_type='system' AND json_extract(steps,'$.coordination.question_id')=?",
      )
      .get(PARENT_ID, result.details.question_id) as { steps: string };
    const coordination = JSON.parse(card.steps).coordination;
    expect(coordination.status === "answered" || coordination.answered === true || coordination.terminal === true).toBe(true);
  });

  it("звонка нет: выжимка по-прежнему будит текстовый ход", async () => {
    clearVoiceCall(PARENT_ID);
    const tool = secretaryTool(stubRunner("Выжимка: план готов."));
    await tool.execute("voice-idle", { role: "researcher", question: "Собери план?" });
    await pendingRoleCallRuns();
    const digest = latestDigest();
    expect(digest).toBeTruthy();
    const settled = await waitFor(() => {
      const status = queueStatus(digest!.id)?.status;
      return status !== "pending" && status !== "picked";
    }, 15000);
    expect(settled).toBe(true);
  });
});

it("voice uses canonical delegate, selects a role and keeps owner scope",async()=>{
  const voiceChatId="mak511-owner-voice-chat";
  withOwnerChatCreation(OWNER_ID,()=>db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES(?,?,'direct',?)").run(voiceChatId,"Voice fixture",OWNER_ID));
  for(const id of [OWNER_ID,SECRETARY_ID])db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(voiceChatId,id);
  const context={chatId:voiceChatId,sessionId:"mak511-voice-fixture"};
  setSetting("delegation_arbiter_enabled",false,OWNER_ID,"fixture");
  setSetting("voice_delegate_only",true,OWNER_ID,"fixture");
  try{
    const manifest=await voiceToolManifest(OWNER_ID,context);
    expect(manifest.map(t=>t.name).sort()).toEqual(["taskflow_delegate","taskflow_delegate_steer","taskflow_delegate_status","taskflow_tools","taskflow_vision_snapshot"].sort());
    const delegate=manifest.find(t=>t.name==="taskflow_delegate")!;
    expect(delegate.parameters.properties.role.enum).toContain("secretary");
    expect(delegate.parameters.properties.role.enum).toContain("researcher");
    expect(delegate.parameters.properties.model).toBeUndefined();
    expect(delegate.parameters.properties.external).toBeUndefined();
    await expect(runVoiceTool("not-owner","taskflow_delegate",{role:"secretary",question:"Test"},context,stubRunner())).rejects.toThrow(/владелец/);
    await expect(runVoiceTool(OWNER_ID,"taskflow_delegate",{role:"secretary",question:"Test",model:"bad"},context,stubRunner())).rejects.toThrow(/модел/);
    const runner:RoleCallRunner=async input=>{
      expect(input.role).toBe("secretary");
      expect(assistantExecutionThread(input.chatId,input.roleId,OWNER_ID)).toBe(true);
      expect(ordinaryRoleThread(input.chatId,input.roleId)).toBe(false);
      expect(()=>assertScopeOwnerRequest({chatId:input.chatId,roleId:input.roleId,requestId:input.messageId!,machineId:"server-110",root:"/tmp",baseRevision:"fixture"})).not.toThrow();
      return {text:"Готово",sessionId:"pi-voice-stub"};
    };
    const receipt=await runVoiceTool(OWNER_ID,"taskflow_delegate",{role:"secretary",question:"Проверить счётчик"},context,runner);
    expect(receipt.ok).toBe(true);
    const opened=JSON.parse(receipt.result);
    expect(opened).toMatchObject({accepted:true,room_chat_id:expect.any(String),question_id:expect.any(String),role:"secretary"});
    await pendingRoleCallRuns();
    const status=await runVoiceTool(OWNER_ID,"taskflow_delegate_status",{question_id:opened.question_id},context);
    expect(JSON.parse(status.result)).toMatchObject({terminal:true,spoken_text:"Готово"});
    const other=await runVoiceTool(OWNER_ID,"taskflow_delegate",{role:"researcher",question:"Проверить исследование"},context,stubRunner("Исследователь ответил"));
    expect(JSON.parse(other.result)).toMatchObject({accepted:true,role:"researcher"});
    await pendingRoleCallRuns();
    await expect(secretaryTool(stubRunner()).execute("self",{role:"secretary",question:"Себя"})).rejects.toThrow(/САМОЙ СЕБЯ/);
  }finally{resetSetting("voice_delegate_only",OWNER_ID);resetSetting("delegation_arbiter_enabled",OWNER_ID);}
});
