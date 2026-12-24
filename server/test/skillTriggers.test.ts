import { beforeAll, it, expect } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { logSkillUsage, triggerSkillNames } from "../src/lib/skillTriggers.js";

beforeAll(() => { migrate(); runMigrations(); });

it("фиксирует вызов навыка в журнале", () => {
  logSkillUsage("builder", "test-skill", "проверка очереди заданий ролей", { chatId: "chat-1", taskId: "task-1" });
  const row = db.prepare("SELECT COUNT(*) AS n FROM skill_usage_log WHERE role_key = 'builder' AND skill_name = 'test-skill'").get() as { n: number };
  expect(row.n).toBeGreaterThan(0);
});

it("совпавшие темы текста включают навык детерминированно", () => {
  logSkillUsage("builder", "queue-doctor", "проверить дикую очередь заданий ролей и журнал вызовов навыков");
  const names = triggerSkillNames("builder", "опять дикая очередь заданий ролей");
  expect(names).toContain("queue-doctor");
});

it("чужой текст навык не называет", () => {
  logSkillUsage("builder", "queue-doctor", "проверить очередь заданий ролей");
  expect(triggerSkillNames("builder", "совершенно посторонний разговор о погоде в горах")).not.toContain("queue-doctor");
});
