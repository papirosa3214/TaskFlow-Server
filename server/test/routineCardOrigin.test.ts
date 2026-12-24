import {beforeAll,afterAll,it,expect} from "vitest";
import {buildApp} from "../src/index.js";
import db from "../src/db.js";
let app:Awaited<ReturnType<typeof buildApp>>;
beforeAll(async()=>{app=await buildApp();});
afterAll(async()=>{await app.close();});
it("returns the source routine for an existing run and null for a regular task",async()=>{
  const headers={authorization:`Bearer ${app.jwt.sign({id:"u1"})}`};
  db.exec("INSERT INTO tasks(id,title,creator_id) VALUES ('routine-origin-card','Из рутины','u1'),('plain-card','Обычная','u1')");
  // Расписание теперь живёт в карточке-шаблоне (владелец 05.12.2026).
  db.exec("INSERT INTO tasks(id,title,creator_id,routine_rule_kind,routine_time_local,routine_timezone,routine_status) VALUES ('origin-schedule','Утренний отчёт','u1','daily','09:00','Europe/Moscow','active')");
  db.exec("INSERT INTO schedule_runs(id,schedule_id,run_at,task_id,status) VALUES ('origin-run','origin-schedule','2026-11-28T06:00:00Z','routine-origin-card','created')");
  const card=await app.inject({method:"GET",url:"/api/tasks/routine-origin-card",headers});
  expect(card.statusCode).toBe(200);
  expect(card.json().routine_title).toBe("Утренний отчёт");
  const regular=await app.inject({method:"GET",url:"/api/tasks/plain-card",headers});
  expect(regular.json().routine_title).toBeNull();
});
