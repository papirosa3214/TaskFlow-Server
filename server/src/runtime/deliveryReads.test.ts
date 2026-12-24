import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { createDeliveryReads } from "./deliveryReads.js";
import { assembleChatFacts, decideDelivery } from "../chat-core/context/deliveryDecision.js";
import { roleUserId } from "../roleRouting.js";
import type { DeliveryTrigger } from "../chat-core/ports/delivery.js";

/**
 * Приёмка шага 1 (`chat-core/PLAN.md`, §5) на живом SQL, без сервера.
 *
 * Проверяем то, ради чего переносили: роль, которая сейчас НЕ работает, больше
 * не теряет сообщение молча — ветка старта слота читается, решение выходит
 * `queued`, а план требует положить сообщение в инбокс слота и поставить
 * координацию. В черновике 01.12.2026 эта ветка отсутствовала: свободная роль
 * падала или возвращала `idle`.
 */
describe("deliveryReads + решение: роль без активного хода", () => {
  const role = "secretary";
  const roleId = roleUserId(role);
  const trigger: DeliveryTrigger = {
    entry: "chat",
    messageId: "msg-1",
    chatId: "dm:chat-1",
    roleId: role,
    text: "привет",
  };

  function memoryDb() {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE tasks(id TEXT PRIMARY KEY, status TEXT, archived_at TEXT);
      CREATE TABLE subtasks(id TEXT PRIMARY KEY, task_id TEXT, agent_id TEXT, done INTEGER, agent_state TEXT, plan_node_key TEXT);
      CREATE TABLE role_run_jobs(task_id TEXT, status TEXT);
    `);
    return db;
  }

  function activeTask(db: InstanceType<typeof Database>, taskId: string) {
    db.prepare("INSERT INTO tasks(id,status,archived_at) VALUES(?, 'active', NULL)").run(taskId);
  }

  function startingSlot(db: InstanceType<typeof Database>, subtaskId: string, taskId: string) {
    db.prepare(
      "INSERT INTO subtasks(id,task_id,agent_id,done,agent_state,plan_node_key) VALUES(?,?,?,0,'in_progress','dev')"
    ).run(subtaskId, taskId, roleId);
    db.prepare("INSERT INTO role_run_jobs(task_id,status) VALUES(?, 'queued')").run(taskId);
  }

  it("роль свободна, один слот в старте — queued, инбокс слота и координация", () => {
    const db = memoryDb();
    activeTask(db, "task-1");
    startingSlot(db, "sub-1", "task-1");

    const start = createDeliveryReads(db).startingSlots({ roleId: role, runsActive: false });
    const facts = assembleChatFacts({ runs: [], alreadyInRun: false, starting: start });
    const plan = decideDelivery(trigger, facts);

    expect(start).toEqual({ count: 1, slot: { subtaskId: "sub-1", taskId: "task-1" } });
    expect(plan.decision).toBe("queued");
    expect(plan.effects).toEqual([
      { kind: "inbox", subtaskId: "sub-1" },
      { kind: "coordination", taskId: "task-1", subtaskId: "sub-1" },
    ]);
  });

  it("роль свободна, слота в старте нет — idle, маршрут разбудит сам", () => {
    const db = memoryDb();
    activeTask(db, "task-1");

    const start = createDeliveryReads(db).startingSlots({ roleId: role, runsActive: false });
    const plan = decideDelivery(trigger, assembleChatFacts({ runs: [], alreadyInRun: false, starting: start }));

    expect(start).toEqual({ count: 0, slot: null });
    expect(plan).toEqual({ decision: "idle", effects: [] });
  });

  it("два слота в старте — busy: класть в один наугад нельзя", () => {
    const db = memoryDb();
    activeTask(db, "task-1");
    activeTask(db, "task-2");
    startingSlot(db, "sub-1", "task-1");
    startingSlot(db, "sub-2", "task-2");

    const start = createDeliveryReads(db).startingSlots({ roleId: role, runsActive: false });
    const plan = decideDelivery(trigger, assembleChatFacts({ runs: [], alreadyInRun: false, starting: start }));

    expect(start).toEqual({ count: 2, slot: null });
    expect(plan).toEqual({ decision: "busy", effects: [] });
  });

  it("слот без задачи в очереди не считается стартом: роль не ждёт эту работу", () => {
    const db = memoryDb();
    activeTask(db, "task-1");
    db.prepare(
      "INSERT INTO subtasks(id,task_id,agent_id,done,agent_state,plan_node_key) VALUES('sub-1','task-1',?,0,'in_progress','dev')"
    ).run(roleId);

    expect(createDeliveryReads(db).startingSlots({ roleId: role, runsActive: false })).toEqual({
      count: 0,
      slot: null,
    });
  });

  it("архивная задача не считается стартом", () => {
    const db = memoryDb();
    db.prepare("INSERT INTO tasks(id,status,archived_at) VALUES('task-1','active','2026-12-01T00:00:00Z')").run();
    startingSlot(db, "sub-1", "task-1");

    expect(createDeliveryReads(db).startingSlots({ roleId: role, runsActive: false })).toEqual({
      count: 0,
      slot: null,
    });
  });

  it("роль в ходе — ветка старта не читается вовсе", () => {
    const db = memoryDb();
    activeTask(db, "task-1");
    startingSlot(db, "sub-1", "task-1");

    expect(createDeliveryReads(db).startingSlots({ roleId: role, runsActive: true })).toEqual({
      count: 0,
      slot: null,
    });
  });

  it("комната сообщения берётся из сообщения, без комнаты — задача", () => {
    const db = memoryDb();
    db.exec("CREATE TABLE chat_messages(id TEXT PRIMARY KEY, chat_id TEXT)");
    db.prepare("INSERT INTO chat_messages(id,chat_id) VALUES('msg-1','dm:chat-1')").run();

    const reads = createDeliveryReads(db);
    expect(reads.messageChatId("msg-1", "task-1")).toBe("dm:chat-1");
    expect(reads.messageChatId("msg-нет", "task-1")).toBe("task-1");
  });
});
