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
import {
  completeSecretaryBranch,
  openSecretaryVoiceBranch,
  readVoiceJob,
  shouldMirrorBranchResult,
} from "../src/runtime/secretaryVoiceBranch.js";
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

describe("openSecretaryVoiceBranch", () => {
  it("фоновый исполнитель доступен с начала личного разговора", () => {
    const catalog = buildRoleToolCatalog({ role: "secretary", mode: "work", runId: "voice-start", chatId: PARENT_ID, executionMode: "chat" });
    expect(catalog.activeNames).toContain("taskflow_chat_open_branch");
  });

  it("после результата архивирует только рабочую ветку и сохраняет историю", () => {
    const result = openSecretaryVoiceBranch({ parentChatId: PARENT_ID, brief: "Фоновое поручение с уборкой", ownerId: OWNER_ID });
    const status = () => db.prepare("SELECT archived_at, closed_at FROM chats WHERE id=?").get(result.branchId) as { archived_at: string | null; closed_at: string | null };
    expect(status().archived_at).toBeNull();
    expect(completeSecretaryBranch(result.branchId, "Работа завершена")).toBe(true);
    expect(status().archived_at).toBeTruthy();
    expect(status().closed_at).toBeTruthy();
    expect((db.prepare("SELECT archived_at FROM chats WHERE id=?").get(PARENT_ID) as any).archived_at).toBeNull();
    expect((db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id=?").get(result.branchId) as any).n).toBeGreaterThan(0);
    expect(readVoiceJob(result.questionId)).toMatchObject({ terminal: true, spoken_text: "Работа завершена" });
  });

  it("служебная ветка того же помощника обновляет карточку и архивируется после записи ответа", () => {
    const job = openSecretaryVoiceBranch({ parentChatId: PARENT_ID, brief: "Сделай фоновую работу", ownerId: OWNER_ID });
    const row = () => db.prepare("SELECT call_role_id,call_state,archived_at FROM chats WHERE id=?").get(job.branchId);
    expect(row()).toMatchObject({call_role_id: SECRETARY_ID, call_state: "open", archived_at: null});
    expect(readVoiceJob(job.questionId).status).toBe("queued");
    const turn = startLiveTurn({chatId: job.branchId,userId: SECRETARY_ID,name:"Помощник",audience:()=>[]});
    try {
      expect(readVoiceJob(job.questionId).status).toBe("working");
    } finally {
      turn.finish();
    }
    db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel) VALUES(?,?,?,?,'chat')")
      .run("background-answer-already-saved", SECRETARY_ID, job.branchId, "Вот результат");
    expect(completeSecretaryBranch(job.branchId,"Вот результат")).toBe(true);
    expect(completeSecretaryBranch(job.branchId,"Вот результат")).toBe(false);
    expect(row()).toMatchObject({call_state:"finished"});
    expect((row() as {archived_at:string|null}).archived_at).toBeTruthy();
    expect(wsMock.broadcastToUsers).toHaveBeenCalledWith(
      expect.arrayContaining([OWNER_ID]), {type:"chat:room_closed",chat_id:job.branchId});
    expect(readVoiceJob(job.questionId)).toMatchObject({terminal:true,status:"answered",spoken_text:"Вот результат"});
  });

  it("прерванный ответ закрывает запуск как ошибку, а не успешное поручение", () => {
    const result = openSecretaryVoiceBranch({ parentChatId: PARENT_ID, brief: "Длительное поручение", ownerId: OWNER_ID });
    expect(completeSecretaryBranch(result.branchId, "Сделана только часть", false, true)).toBe(true);
    expect(readVoiceJob(result.questionId).terminal).toBe(true);
    expect((db.prepare("SELECT archived_at FROM chats WHERE id=?").get(result.branchId) as any).archived_at).not.toBeNull();
    expect((db.prepare("SELECT call_state FROM chats WHERE id=?").get(result.branchId) as any).call_state).toBe("failed");
  });

  it("живой голос получает итог без оставшейся текстовой очереди", () => {
    registerVoiceCall(PARENT_ID, "voice-completion");
    const result = openSecretaryVoiceBranch({ parentChatId: PARENT_ID, brief: "Фоновый ответ в звонке", ownerId: OWNER_ID });
    completeSecretaryBranch(result.branchId, "Итог готов");
    const digest = db.prepare("SELECT id FROM chat_messages WHERE chat_id=? AND text LIKE 'Результат фоновой ветки%' ORDER BY rowid DESC LIMIT 1").get(PARENT_ID) as { id: string };
    expect(digest).toBeTruthy();
    expect(queueStatus(digest.id)).toBeUndefined();
    expect(readVoiceJob(result.questionId)).toMatchObject({ terminal: true, spoken_text: "Итог готов" });
  });

  it("фоновый исполнитель наследует выбранную папку исходного чата", () => {
    const root = mkdtempSync(join(tmpdir(), "voice-workspace-"));
    const prior = process.env.TASKFLOW_PROJECTS_ROOT;
    process.env.TASKFLOW_PROJECTS_ROOT = root;
    mkdirSync(join(root, "project"));
    db.prepare("UPDATE chats SET workspace='project' WHERE id=?").run(PARENT_ID);
    try {
      const result = openSecretaryVoiceBranch({ parentChatId: PARENT_ID, brief: "Работа в выбранном проекте", ownerId: OWNER_ID });
      const message = db.prepare("SELECT id FROM chat_messages WHERE chat_id=? ORDER BY rowid ASC LIMIT 1").get(result.branchId) as { id: string };
      expect(resolveChatWorkspace(result.branchId, message.id)?.cwd).toBe(join(root, "project"));
    } finally {
      db.prepare("UPDATE chats SET workspace=NULL WHERE id=?").run(PARENT_ID);
      if (prior === undefined) delete process.env.TASKFLOW_PROJECTS_ROOT;
      else process.env.TASKFLOW_PROJECTS_ROOT = prior;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("использует исходную реплику владельца без второго сообщения от его имени", () => {
    const sourceId = "voice-original-owner-message";
    db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES(?,?,?,'chat',?)").run(sourceId, OWNER_ID, "Сделай фоном", PARENT_ID);
    const count = () => (db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id=? AND from_user_id=?").get(PARENT_ID, OWNER_ID) as any).n;
    const before = count();
    const result = openSecretaryVoiceBranch({ parentChatId: PARENT_ID, brief: "Полный бриф из разговора", ownerId: OWNER_ID, originMessageId: sourceId });
    expect(count()).toBe(before);
    expect((db.prepare("SELECT branch_of_message_id FROM chats WHERE id=?").get(result.branchId) as any).branch_of_message_id).toBe(sourceId);
  });

  it("возвращает accepted до конца хода и кладёт бриф в ветку", () => {
    const result = openSecretaryVoiceBranch({
      parentChatId: PARENT_ID,
      brief: BRIEF,
      ownerId: OWNER_ID,
    });
    expect(result.accepted).toBe(true);
    expect(result.branchId).toBeTruthy();
    const copied = db
      .prepare("SELECT text FROM chat_messages WHERE chat_id=? ORDER BY rowid ASC LIMIT 1")
      .get(result.branchId) as { text: string };
    expect(copied.text).toContain(BRIEF);
    const queued = db
      .prepare("SELECT COUNT(*) AS n FROM chat_message_queue WHERE chat_id=? AND role_id=?")
      .get(result.branchId, SECRETARY_ID) as { n: number };
    expect(queued.n).toBeGreaterThan(0);
  });

  it("в родителе карточка с child_chat_id, без дайджеста Ветка — готово", () => {
    const result = openSecretaryVoiceBranch({
      parentChatId: PARENT_ID,
      brief: BRIEF,
      ownerId: OWNER_ID,
    });
    const rows = db
      .prepare("SELECT steps FROM chat_messages WHERE chat_id=? AND json_valid(steps)")
      .all(PARENT_ID) as Array<{ steps: string }>;
    const card = rows
      .map((row) => JSON.parse(row.steps).coordination)
      .find((c) => c?.child_chat_id === result.branchId);
    expect(card?.child_chat_id).toBe(result.branchId);
    expect(card?.recipient_id).toBe(SECRETARY_ID);
    const digests = db
      .prepare(
        "SELECT text FROM chat_messages WHERE chat_id=? AND text LIKE 'Ветка%' AND text LIKE '%готово%'",
      )
      .all(PARENT_ID) as Array<{ text: string }>;
    expect(digests).toHaveLength(0);
    expect(shouldMirrorBranchResult(result.branchId)).toBe(false);
  });

  it("обычная ветка POST /chats/:id/branch по-прежнему зеркалит итог", () => {
    const sourceId = "manual-branch-src";
    db.prepare(
      "INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id) VALUES (?, ?, ?, 'chat', ?)",
    ).run(sourceId, OWNER_ID, "Ручная ветка", PARENT_ID);
    const branchId = "manual-branch-chat";
    withOwnerChatCreation(OWNER_ID, () => db.prepare(
      "INSERT INTO chats (id, title, kind, created_by, branch_of_chat_id, branch_of_message_id) VALUES (?, ?, 'direct', ?, ?, ?)",
    ).run(branchId, "Ветка: Ручная ветка", OWNER_ID, PARENT_ID, sourceId));
    db.prepare("INSERT INTO chat_members (chat_id, member_id) VALUES (?, ?)").run(branchId, OWNER_ID);
    expect(shouldMirrorBranchResult(branchId)).toBe(true);
  });

  it("readVoiceJob отдаёт пустой spoken_text пока live пуст, без подставной фразы", () => {
    const result = openSecretaryVoiceBranch({
      parentChatId: PARENT_ID,
      brief: BRIEF,
      ownerId: OWNER_ID,
    });
    const job = readVoiceJob(result.questionId);
    expect(job.terminal).toBe(false);
    expect(job.spoken_text).toBe("");
  });

  it("завершение ветки закрывает карточку и ставит результат в очередь родительскому Помощнику", () => {
    const result = openSecretaryVoiceBranch({
      parentChatId: PARENT_ID,
      brief: "Проверь доставку результата ветки",
      ownerId: OWNER_ID,
    });

    expect(completeSecretaryBranch(result.branchId, "Готово: результат опубликован.")).toBe(true);
    expect(readVoiceJob(result.questionId)).toMatchObject({
      terminal: true,
      status: "answered",
      spoken_text: "Готово: результат опубликован.",
    });

    const digest = db.prepare(
      "SELECT id,text FROM chat_messages WHERE chat_id=? AND text LIKE 'Результат фоновой ветки%' ORDER BY rowid DESC LIMIT 1",
    ).get(PARENT_ID) as { id: string; text: string } | undefined;
    expect(digest?.text).toContain("Готово: результат опубликован.");
    expect(queueStatus(digest!.id)?.status).toBe("pending");
    expect(completeSecretaryBranch(result.branchId, "Повтор")).toBe(false);
  });

  it("итог ветки сразу рассылается участникам родительского чата", () => {
    const result = openSecretaryVoiceBranch({
      parentChatId: PARENT_ID,
      brief: "Проверь рассылку итога ветки",
      ownerId: OWNER_ID,
    });
    wsMock.broadcastToUsers.mockClear();

    expect(completeSecretaryBranch(result.branchId, "Итог для открытого чата")).toBe(true);

    const sent = wsMock.broadcastToUsers.mock.calls.find(
      ([, event]) => event?.type === "chat:new" && String(event.message?.text ?? "").includes("Итог для открытого чата"),
    );
    expect(sent?.[0]).toEqual(expect.arrayContaining([OWNER_ID, SECRETARY_ID]));
  });

  it("ответ в обычной комнате не закрывает чужое обращение к Помощнику", () => {
    const roomId = "voice-branch-plain-room";
    const originId = "voice-branch-plain-origin";
    withOwnerChatCreation(OWNER_ID, () => db.prepare("INSERT OR IGNORE INTO chats(id,title,kind,created_by) VALUES(?,?,'direct',?)").run(roomId, "Переговорка", OWNER_ID));
    db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(?,?)").run(roomId, SECRETARY_ID);
    db.prepare("INSERT OR IGNORE INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES(?,?,?,'chat',?)")
      .run(originId, RESEARCHER_ID, "Вопрос Помощнику", PARENT_ID);
    const questionId = ensureRoleCallCard({
      chatId: PARENT_ID,
      requesterId: RESEARCHER_ID,
      recipientId: SECRETARY_ID,
      question: "Вопрос Помощнику",
      originMessageId: originId,
      roomChatId: roomId,
    }) ?? "";
    expect(questionId).not.toBe("");

    expect(completeSecretaryBranch(roomId, "Ответ владельцу на другую тему")).toBe(false);
    expect(readVoiceJob(questionId).terminal).toBe(false);
  });
});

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

it("owner delegate-only voice mode launches the same text Assistant branch, not another role",async()=>{
  const voiceChatId="mak506-owner-voice-chat";
  withOwnerChatCreation(OWNER_ID,()=>db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES(?,?,'direct',?)").run(voiceChatId,"Voice fixture",OWNER_ID));
  for(const id of [OWNER_ID,SECRETARY_ID])db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(voiceChatId,id);
  db.prepare("INSERT INTO chat_messages(id,from_user_id,channel,chat_id,text) VALUES(?,?,'chat',?,?)").run("mak506-origin",OWNER_ID,voiceChatId,"Проверь напоминания");
  const context={chatId:voiceChatId,messageId:"mak506-origin",sessionId:"mak506-voice-fixture"};
  setSetting("delegation_arbiter_enabled",false,OWNER_ID,"fixture");
  setSetting("voice_delegate_only",true,OWNER_ID,"fixture");
  delegationMock.judgeDelegation.mockClear();
  try{
    const manifest=await voiceToolManifest(OWNER_ID,context);
    expect(manifest.map(t=>t.name).sort()).toEqual(["taskflow_chat_open_branch","taskflow_tools","taskflow_vision_snapshot"].sort());
    const branch=manifest.find(t=>t.name==="taskflow_chat_open_branch")!;
    expect(branch.parameters.properties.delegation).toBeUndefined();
    expect(branch.parameters.properties.model).toBeUndefined();
    expect(branch.description).not.toContain("Сначала согласуй");
    const loader=await runVoiceTool(OWNER_ID,"taskflow_tools",{names:["taskflow_call_role","taskflow_tasks"]},context);
    expect((loader as any).tools.map((t:any)=>t.name).sort()).toEqual(manifest.map(t=>t.name).sort());
    await expect(runVoiceTool(OWNER_ID,"taskflow_call_role",{role:"researcher",question:"Не запускать"},context)).rejects.toThrow(/текстовому Помощнику/);
    await expect(runVoiceTool("not-owner","taskflow_chat_open_branch",{brief:BRIEF},context)).rejects.toThrow(/владелец/);
    const receipt=await runVoiceTool(OWNER_ID,"taskflow_chat_open_branch",{brief:"Проверь, как работают напоминания"},context);
    expect(receipt.ok).toBe(true);
    const opened=JSON.parse(receipt.result);
    expect(opened).toMatchObject({accepted:true,branchId:expect.any(String),question_id:expect.any(String)});
    const branchRow=db.prepare("SELECT call_role_id,branch_of_chat_id,branch_of_message_id FROM chats WHERE id=?").get(opened.branchId) as any;
    expect(branchRow).toMatchObject({call_role_id:SECRETARY_ID,branch_of_chat_id:voiceChatId});
    expect(branchRow.branch_of_message_id).not.toBe("mak506-origin");
    expect(db.prepare("SELECT text FROM chat_messages WHERE id=? AND chat_id=?").get(branchRow.branch_of_message_id,voiceChatId)).toEqual({text:"Проверь, как работают напоминания"});
    expect(db.prepare("SELECT role_id,status FROM chat_message_queue WHERE chat_id=?").get(opened.branchId)).toMatchObject({role_id:SECRETARY_ID,status:"pending"});
    expect(delegationMock.judgeDelegation).not.toHaveBeenCalled();
    expect(readVoiceJob(opened.question_id).status).toBe("queued");
    expect(completeSecretaryBranch(opened.branchId,"Ответ текстового помощника")).toBe(true);
    expect(readVoiceJob(opened.question_id)).toMatchObject({terminal:true,spoken_text:"Ответ текстового помощника"});
    // The global setting does not remove other role-call permissions and limits.
    const roleTool=secretaryTool(stubRunner());
    expect(roleTool.parameters.properties.delegation).toBeUndefined();
    await expect(roleTool.execute("self",{role:"secretary",question:"Себя"})).rejects.toThrow(/САМОЙ СЕБЯ/);
    setSetting("delegation_arbiter_enabled",true,OWNER_ID,"fixture restore");
    expect(secretaryTool(stubRunner()).parameters.properties.delegation).toBeDefined();
  }finally{resetSetting("voice_delegate_only",OWNER_ID);resetSetting("delegation_arbiter_enabled",OWNER_ID);}
});
