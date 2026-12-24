import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../src/index.js";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";
import { legacyTaskWorkEnabled } from "../src/lib/legacyTaskPolicy.js";
import { autoProposeCollaborationPlanWithJev } from "../src/routes/task-collaboration-plans.js";
import { routinesEnabled } from "../src/runtime/schedules/feature.js";

let app: Awaited<ReturnType<typeof buildApp>>;
let token: string;
const post = (url: string, payload = {}) => app.inject({ method: "POST", url, headers: { authorization: `Bearer ${token}` }, payload });
const get = (url: string) => app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });
const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

beforeAll(async () => {
  migrate(); runMigrations(); seedRoleAccounts(db);
  db.prepare("INSERT INTO tasks(id,title,status,creator_id) VALUES ('old-card','Старая карточка','active','u1')").run();
  db.prepare("INSERT INTO task_collaboration_plans(id,task_id,revision,status,profile,created_by) VALUES ('old-plan','old-card',1,'draft','delivery','u1')").run();
  withOwnerChatCreation("u1", () => db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES ('legacy-test-chat','Обычный чат','direct','u1')").run());
  db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES ('legacy-test-chat','u1')").run();
  db.prepare("INSERT INTO chat_questions(id,chat_id,role_id,payload_json,status) VALUES ('real-question','legacy-test-chat','role_qa',?,'open')").run(JSON.stringify({ questions: [{ question: "Продолжить?", options: [{ label: "Да" }, { label: "Нет" }] }] }));
  app = await buildApp();
  token = app.jwt.sign({ id: "u1" });
});
afterAll(async () => { await app?.close(); });

it("stops old card POST before a model or DB write", async () => {
  expect(legacyTaskWorkEnabled()).toBe(false);
  const before = count("tasks"); const observations = count("context_operations");
  const res = await post("/api/tasks", { title: "Не заводить карточку" });
  expect(res.statusCode).toBe(410); expect(res.json().code).toBe("legacy_task_work_retired");
  expect(count("tasks")).toBe(before); expect(count("context_operations")).toBe(observations);
  expect(await autoProposeCollaborationPlanWithJev("old-card")).toBeNull();
  expect(count("context_operations")).toBe(observations);
});
it("old plans and task-backed schedules cannot be started, but historical rows remain", async () => {
  expect((await post("/api/tasks/old-card/collaboration-plans/old-plan/approve")).statusCode).toBe(410);
  expect((await post("/api/schedules", { title: "Не заводить рутину-колодку" })).statusCode).toBe(410);
  expect(routinesEnabled()).toBe(false);
  expect(db.prepare("SELECT status FROM task_collaboration_plans WHERE id='old-plan'").get()).toEqual({status:"draft"});
});
it("connection guard catches internal task and plan inserts; does not drop history", () => {
  expect(() => db.prepare("INSERT INTO tasks(id,title,creator_id) VALUES ('hidden-card','Не создавать','u1')").run()).toThrow(/legacy_task_work_retired/);
  expect(() => db.prepare("INSERT INTO task_collaboration_plans(id,task_id,revision,status,profile,created_by) VALUES ('hidden-plan','old-card',2,'draft','delivery','u1')").run()).toThrow(/legacy_task_work_retired/);
  expect(db.prepare("SELECT id FROM tasks WHERE id='old-card'").get()).toEqual({id:"old-card"});
});
it("filters the obsolete plan out of Inbox but keeps real chat questions", async () => {
  const response = await get("/api/attention"); expect(response.statusCode).toBe(200);
  const ids = response.json().tickets.map((ticket: any) => ticket.id);
  expect(ids).not.toContain("plan:old-plan"); expect(ids).toContain("question:real-question");
});
