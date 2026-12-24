import { beforeAll, expect, it, vi } from "vitest";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";
import { buildRoleToolCatalog } from "../src/runtime/roleToolCatalog.js";
import { saveChatWorkPlan, stopChatWorkPlan } from "../src/lib/subtaskWorkPlan.js";
import { ChatWorkCycle } from "../src/runtime/chatWorkCycle.js";
import { Type } from "typebox";

const chat = "cycle",
  role = "u-secretary";
beforeAll(() => {
  migrate();
  runMigrations();
  seedRoleAccounts(db);
  withOwnerChatCreation("u1", () =>
    db.prepare("INSERT INTO chats(id,title,created_by,room_kind) VALUES(?,'Цикл','u1','dm')").run(chat),
  );
});
it("не позволяет выполнить запись через batch до плана", async () => {
  const execute = vi.fn(async () => ({ content: [] }));
  const cycle = new ChatWorkCycle(() => ({ item: "", revision: 0, waiting: false, blocked: false }));
  const catalog = buildRoleToolCatalog(
    { role: "secretary", mode: "work", chatId: chat, runId: "cycle" },
    [{ name: "test_write", parameters: Type.Object({}), description: "write", execute }],
    cycle,
  );
  const batch = catalog.customTools.find((t) => t.name === "taskflow_batch")!;
  const result = await batch.execute("attempt", { ops: [{ action: "test_write" }] });
  expect(execute).not.toHaveBeenCalled();
  expect(JSON.stringify(result.content)).toContain("taskflow_work_plan");
  expect(
    catalog.customTools.find((t) => t.name === "taskflow_work_item_submit")?.parameters.properties
      .verification,
  ).toBeDefined();
});
it("помнит делегирование после нового хода и сбрасывает при новом плане", async () => {
  const { chatCycleStore } = await import("../src/runtime/chatWorkCycleStore.js");
  const items = [
    { id: "a", title: "A", state: "in_progress" as const },
    { id: "b", title: "B", state: "pending" as const },
  ];
  saveChatWorkPlan(chat, role, 0, items);
  const store = chatCycleStore(chat, role);
  store.schedule(["a", "b"]);
  store.target("a", "file:artifact");
  store.started("a", "child");
  withOwnerChatCreation("u1", () =>
    db
      .prepare(
        "INSERT INTO chats(id,title,created_by,room_kind,call_state) VALUES('child','Коллега','u1','dm','open')",
      )
      .run(),
  );
  expect(chatCycleStore(chat, role).state().pending).toBe(true);
  expect(chatCycleStore(chat, role).state().targets).toEqual(["file:artifact"]);
  db.prepare("UPDATE chats SET call_state='finished' WHERE id='child'").run();
  expect(store.state()).toMatchObject({ pending: false, delegate: false });
  const resumed = new ChatWorkCycle(store.state, store);
  await resumed.run("read", { path: "artifact" }, async () => ({}));
  const submit = () =>
    resumed.run("taskflow_work_item_submit", { item_id: "a", verification: "проверено" }, async () => ({}));
  await expect(submit()).rejects.toThrow("child");
  await resumed.run("taskflow_chat_read", { chat_id: "child" }, async () => ({}));
  await submit();
  stopChatWorkPlan(chat, role, "budget_exhausted");
  saveChatWorkPlan(chat, role, 0, items);
  expect(store.state()).toMatchObject({ pending: false, delegate: false });
});

it("MAK-288 восстанавливает маршрут и ревизию после новой сессии", async () => {
  const { chatCycleStore } = await import("../src/runtime/chatWorkCycleStore.js");
  const store = chatCycleStore(chat, role);
  expect(store.intake("request", "PLAN")).toBe("PLAN");
  expect(chatCycleStore(chat, role).intake("request", "QUICK")).toBe("PLAN");
  const snap = store.snapshot();
  store.save(snap.revision, { attempts: 1 });
  expect(chatCycleStore(chat, role).snapshot().flow.attempts).toBe(1);
  stopChatWorkPlan(chat, role);
  expect(() => store.save(snap.revision, { attempts: 2 })).toThrow();
});

it("MAK-287 восстанавливает только нужную дочернюю комнату без повторного вызова", async () => {
  const { chatCycleStore } = await import("../src/runtime/chatWorkCycleStore.js");
  const { ChatWorkflow } = await import("../src/runtime/chatWorkflow.js");
  const { roleUserId } = await import("../src/roleRouting.js");
  const store = chatCycleStore(chat, role);
  saveChatWorkPlan(chat, role, 0, [{ id: "work", title: "Сверка", state: "in_progress" }]);
  const job = {
    role: "analyst",
    question: "Сравнить",
    scope: "docs",
    item: "work",
    acceptance: "Сводка",
    after: [],
    status: "reserved" as const,
    cursor: store.cursor(),
  };
  store.save(store.state().revision, { phase: "work", jobs: [job] });
  withOwnerChatCreation("u1", () =>
    db
      .prepare(
        "INSERT INTO chats(id,title,created_by,branch_of_chat_id,call_role_id,call_state) VALUES('verify-room','Проверка','u1',?,?,'finished')",
      )
      .run(chat, roleUserId("analyst")),
  );
  db.prepare(
    "INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES('verify-question',?,?,'chat','verify-room')",
  ).run(role, "Сравнить\nОбласть: docs\nКритерий: Сводка");
  const call = vi.fn();
  const workflow = new ChatWorkflow(chatCycleStore(chat, role));
  await workflow.dispatch(call);
  expect(call).not.toHaveBeenCalled();
  expect(store.state().targets).toContain("chat:verify-room");
  expect(workflow.issue()).toBeNull();
});
