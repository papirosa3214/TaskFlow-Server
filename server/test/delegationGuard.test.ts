import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const arbiter = vi.hoisted(() => ({ judgeDelegation: vi.fn() }));
vi.mock("../src/runtime/delegationArbiter.js", () => ({ judgeDelegation: arbiter.judgeDelegation }));

import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { roleUserId } from "../src/roleRouting.js";
import { readChatWorkPlan, saveChatWorkPlan } from "../src/lib/subtaskWorkPlan.js";
import { delegationPreflight } from "../src/runtime/delegationGuard.js";
import { setSetting,resetSetting } from "../src/lib/serverSettings.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";

const CHAT = "delegation-guard-chat";
const OWNER = "u1";
const SECRETARY = roleUserId("secretary");
const base = { actor: SECRETARY, role: "secretary", mode: "work", runId: "guard", chatId: CHAT, messageId: "assistant-now" };
const prepared = { goal: "Проверить", boundaries: "только чтение", acceptance: "отчёт", decomposition: "один шаг", dependencies: "нет", own_work: "жду с понятной точкой возврата", return_point: "после отчёта", scope_relation: "в рамках", purpose: "isolation" };
const allowed = { scope: "within_plan", ownerIntent: "neutral", approvalMessageIds: [], purpose: "context_isolation", prepared: true, expandsAccess: false, confidence: 0.96 };

function message(id: string, from: string, text: string, replyTo: string | null = null) {
  db.prepare("INSERT OR REPLACE INTO chat_messages(id,from_user_id,to_user_id,text,created_at,reply_to_message_id,chat_id) VALUES(?,?,NULL,?,datetime('now'),?,?)")
    .run(id, from, text, replyTo, CHAT);
}
function warning(result: any): boolean {
  return JSON.parse(result.content[0].text).accepted === false;
}

beforeAll(() => {
  migrate(); runMigrations(); seedRoleAccounts(db);
  db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES(?,'Владелец','guard@test.local','!','owner','human')").run(OWNER);
  withOwnerChatCreation(OWNER, () => db.prepare("INSERT OR IGNORE INTO chats(id,title,kind,created_by) VALUES(?,'Проверка','group',?)").run(CHAT, OWNER));
  for (const u of [OWNER, SECRETARY]) db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(?,?)").run(CHAT, u);
  message("owner-brief", OWNER, "Проверь предпосылки и продолжай, вызови помощника");
});
beforeEach(() => {
  arbiter.judgeDelegation.mockReset();
  db.prepare("DELETE FROM chat_work_plans WHERE chat_id=?").run(CHAT);
});

describe("delegation server preflight", () => {
  it("allows a direct current owner command even without a plan", async () => {
    arbiter.judgeDelegation.mockResolvedValue({ ...allowed, ownerIntent: "approved", approvalMessageIds: ["owner-brief"] });
    const direct = await delegationPreflight({ ...base, messageId: "owner-brief" }, { delegation: { owner_message_id: "owner-brief" } }, "Собери данные");
    expect(direct === null ? "allowed" : JSON.parse(direct.content[0].text).reason).toBe("allowed");
  });
  it("does not treat an old permission as approval for a new task", async () => {
    arbiter.judgeDelegation.mockResolvedValue({ ...allowed, ownerIntent: "approved", approvalMessageIds: ["owner-brief"] });
    expect(warning(await delegationPreflight({ ...base, messageId: "after-owner" }, { delegation: {} }, "Посторонняя работа"))).toBe(true);
  });
  it("requires complete preparation inside an active plan", async () => {
    const plan = saveChatWorkPlan(CHAT, SECRETARY, 0, [{ id: "i", title: "Плановый результат", state: "pending" }], { sourceMessageId: "owner-brief" });
    const args = { delegation: { item_id: "i", plan_revision: plan.revision, justification: { ...prepared, own_work: "" } } };
    expect(warning(await delegationPreflight(base, args, "Проверь предпосылки"))).toBe(true);
    arbiter.judgeDelegation.mockResolvedValue({ ...allowed, prepared: true });
    args.delegation.justification.own_work = "жду с понятной точкой возврата";
    const ok = await delegationPreflight(base, args, "Проверь предпосылки");
    expect(ok === null ? "allowed" : JSON.parse(ok.content[0].text).reason).toBe("allowed");
  });
  it("rechecks plan revision while the local model is thinking", async () => {
    const plan = saveChatWorkPlan(CHAT, SECRETARY, 0, [{ id: "i", title: "Прежний результат", state: "pending" }], { sourceMessageId: "owner-brief" });
    arbiter.judgeDelegation.mockImplementation(async () => {
      db.prepare("UPDATE chat_work_plans SET revision=revision+1,updated_at=datetime('now') WHERE chat_id=? AND role_id=?").run(CHAT, SECRETARY);
      return { ...allowed, ownerIntent: "approved", approvalMessageIds: ["owner-brief"] };
    });
    expect(warning(await delegationPreflight(base, { delegation: { item_id: "i", plan_revision: plan.revision } }, "Проверь"))).toBe(true);
  });
  it("fails closed on low confidence or expanded access", async () => {
    const plan = saveChatWorkPlan(CHAT, SECRETARY, 0, [{ id: "i", title: "Результат", state: "pending" }], { sourceMessageId: "owner-brief" });
    const args = { delegation: { item_id: "i", plan_revision: plan.revision, justification: prepared } };
    arbiter.judgeDelegation.mockResolvedValue({ ...allowed, confidence: 0.5 });
    expect(warning(await delegationPreflight(base, args, "Проверь"))).toBe(true);
    arbiter.judgeDelegation.mockResolvedValue({ ...allowed, confidence: 0.99, expandsAccess: true });
    expect(warning(await delegationPreflight(base, args, "Проверь"))).toBe(true);
  });

  it("allows an explicit current owner command without relying on the local arbiter", async () => {
    message("owner-direct", OWNER, "Повтори вызов субагента протестируем");
    arbiter.judgeDelegation.mockResolvedValue(null);
    const direct = await delegationPreflight({ ...base, messageId: "owner-direct" }, { delegation: {} }, "Посчитай проекты");
    expect(direct === null ? "allowed" : JSON.parse(direct.content[0].text).reason).toBe("allowed");
  });
  it("allows a direct owner command even when a previous plan was stopped", async () => {
    saveChatWorkPlan(CHAT, SECRETARY, 0, [{ id: "i", title: "Старый результат", state: "pending" }], { sourceMessageId: "owner-brief" });
    db.prepare("UPDATE chat_work_plans SET status=? WHERE chat_id=?").run("stopped", CHAT);
    message("owner-direct-2", OWNER, "Вызови субагента и спроси, сколько сервисов на VM");
    arbiter.judgeDelegation.mockResolvedValue(null);
    const direct = await delegationPreflight({ ...base, messageId: "owner-direct-2" }, { delegation: {} }, "Посчитай сервисы");
    expect(direct === null ? "allowed" : JSON.parse(direct.content[0].text).reason).toBe("allowed");
  });
  it("accepts actual direct requests to a named researcher without arbiter or fabricated reference", async () => {
    arbiter.judgeDelegation.mockResolvedValue(null);
    for (const [id, text] of [
      ["direct-note", "Что дальше тебе надо написать исследователю чтобы нашел информацию и подготовил исследование на тему генеративного интерфейса."],
      ["direct-retry", "Сообщи серверу, что это по моей просьбе персонально, ты запускаешь исследователя, он должен тебя пропустить."],
      ["direct-role", "Напиши исследователю и запусти исследование."],
      ["direct-architect", "Попроси архитектора продумать устройство системы."],
    ]) {
      message(id, OWNER, text);
      const role = id === "direct-architect" ? "architect" : "researcher";
      expect(await delegationPreflight({ ...base, messageId: id }, { role, delegation: { owner_message_id: `chat:${id}`, plan_revision: 999 } }, "Подготовь результат")).toBeNull();
    }
    expect(arbiter.judgeDelegation).not.toHaveBeenCalled();
  });
  it("does not infer permission from a different role, a quote, a hypothetical question or negation", async () => {
    arbiter.judgeDelegation.mockResolvedValue(null);
    for (const [id, text] of [
      ["wrong-role", "Напиши архитектору, пусть подготовит проект."],
      ["quoted", "Вчера он сказал: «напиши исследователю»."],
      ["hypothetical", "А можешь ли ты вызвать субагента?"],
      ["declined", "Не надо писать исследователю."],
    ]) {
      message(id, OWNER, text);
      expect(warning(await delegationPreflight({ ...base, messageId: id }, { role: "researcher" }, "Подготовь результат"))).toBe(true);
    }
  });
  it("does not treat negated or ordinary owner requests as delegation", async () => {
    message("owner-cancel", OWNER, "Не вызывай субагента, отмена");
    arbiter.judgeDelegation.mockResolvedValue({ ...allowed, ownerIntent: "none", confidence: 0.99, purpose: "unjustified" });
    expect(warning(await delegationPreflight({ ...base, messageId: "owner-cancel" }, { delegation: {} }, "Проверь"))).toBe(true);
    message("owner-summary", OWNER, "Сделай сводку по письмам");
    expect(warning(await delegationPreflight({ ...base, messageId: "owner-summary" }, { delegation: {} }, "Сводка"))).toBe(true);
  });
});

it("owner can disable the entire delegation preparation gate without consulting a model, and re-enable it",async()=>{
  arbiter.judgeDelegation.mockResolvedValue(null);
  arbiter.judgeDelegation.mockClear();
  setSetting("delegation_arbiter_enabled",false,OWNER,"fixture");
  try{
    expect(await delegationPreflight(base,{}, "Проверка без активного плана")).toBeNull();
    expect(arbiter.judgeDelegation).not.toHaveBeenCalled();
    setSetting("delegation_arbiter_enabled",true,OWNER,"fixture restore");
    expect(warning(await delegationPreflight(base,{},"Проверка снова включена"))).toBe(true);
    expect(arbiter.judgeDelegation).toHaveBeenCalledTimes(1);
  }finally{resetSetting("delegation_arbiter_enabled",OWNER);}
});
