// «Входящие» — центр всего, что требует владельца (решение 19.11.2026):
// вопрос роли, заблокированная задача и системная тревога TaskFlow в одном
// формате. Файл нарочно не заводит чатов: в дереве на .110 триггер «создавать
// чаты может только владелец» ещё не пропускает служебные вставки
// (test/ownerInbox.test.ts падает на этом на beforeAll и на HEAD), а вопрос
// роли проверяется без чата — источник правды в таблице chat_questions.
import { afterAll, beforeAll, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { raiseAlert, resolveAlert } from "../src/lib/systemAlerts.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";

let app: FastifyInstance;
const auth = () => ({ authorization: "Bearer " + app.jwt.sign({ id: "u1" }) });
const read = async () => (await app.inject({ method: "GET", url: "/api/attention", headers: auth() })).json();
const payload = JSON.stringify({ questions: [{ question: "Выдать права?", options: [{ label: "Да" }, { label: "Нет" }] }] });

beforeAll(async () => {
  app = await buildApp();
  seedRoleAccounts(db);
  db.prepare("DELETE FROM system_alerts WHERE key = 'kinds-alert'").run();
});
afterAll(async () => {
  // task_events без ON DELETE CASCADE: журнал убираем до самих карточек.
  db.prepare("DELETE FROM task_events WHERE task_id IN ('kinds-blocked','kinds-clar','kinds-reason','kinds-reason-step')").run();
  db.prepare("DELETE FROM tasks WHERE id IN ('kinds-blocked','kinds-clar','kinds-reason','kinds-reason-step')").run();
  db.prepare("DELETE FROM chat_questions WHERE id = 'kinds-question'").run();
  resolveAlert("kinds-alert", "тест закончен");
  db.prepare("DELETE FROM system_alerts WHERE key = 'kinds-alert'").run();
  await app.close();
});

it("вопрос роли приходит как question", async () => {
  db.prepare("INSERT INTO chat_questions(id,chat_id,role_id,payload_json,status) VALUES ('kinds-question','','role_qa',?,'open')").run(payload);
  const ticket = ((await read()).tickets as any[]).find((t) => t.id === "question:kinds-question");
  expect(ticket).toBeTruthy();
  expect(ticket.kind).toBe("question");
  expect(ticket.title).toBe("Выдать права?");
  expect(typeof ticket.role).toBe("string");
});

it("заблокированная задача приходит как blocked с причиной", async () => {
  db.prepare(
    "INSERT INTO tasks(id,title,status,creator_id,agent_state,blocked_reason) VALUES ('kinds-blocked','Проверить окно','active','u1','blocked',?)",
  ).run("Нужен доступ к роутеру");
  const ticket = ((await read()).tickets as any[]).find((t) => t.id === "blocked:kinds-blocked");
  expect(ticket).toBeTruthy();
  expect(ticket.kind).toBe("blocked");
  expect(ticket.title).toBe("Нужен доступ к роутеру");
  expect(ticket.body).toContain("остановлена");
  expect(ticket.task_id).toBe("kinds-blocked");
  db.prepare("UPDATE tasks SET agent_state='in_progress' WHERE id='kinds-blocked'").run();
  expect(((await read()).tickets as any[]).map((t) => t.id)).not.toContain("blocked:kinds-blocked");
});

it("тревога TaskFlow приходит как alert и уходит после закрытия", async () => {
  raiseAlert({
    key: "kinds-alert",
    title: "Автослияние стоит: ветка роли не закрыта",
    description: "## Что случилось\nВетка висит три дня.\n\n## Что делать\nСлить ветку в main руками.",
  });
  const ticket = ((await read()).tickets as any[]).find((t) => t.kind === "alert") as any;
  expect(ticket).toBeTruthy();
  expect(ticket.title).toContain("Автослияние стоит");
  expect(ticket.body).toContain("Что делать");
  resolveAlert("kinds-alert", "очередь разошлась");
  expect(((await read()).tickets as any[]).some((t) => t.kind === "alert")).toBe(false);
});

it("уточнение задачи важнее блокировки карточки", async () => {
  db.prepare(
    "INSERT INTO tasks(id,title,status,creator_id,agent_state,blocked_reason,needs_clarification,clarification_question) VALUES ('kinds-clar','Уточнить','active','u1','blocked','жду','1','Какой проект?')",
  ).run();
  const ids = ((await read()).tickets as any[]).map((t) => t.id);
  expect(ids).toContain("clarification:kinds-clar");
  expect(ids).not.toContain("blocked:kinds-clar");
});

// Причина блокировки живёт не в tasks.blocked_reason (у реальных задач он
// NULL), а в журнале карточки: исход шага, итог шага, комментарий роли.
// Владелец 19.11.2026: во «Входящих» вместо названия задачи должна быть
// причина — в заголовке короткая суть, в тексте причина целиком.
it("без blocked_reason причина берётся из step_outcome и комментария роли", async () => {
  db.prepare(
    "INSERT INTO tasks(id,title,status,creator_id,agent_state) VALUES ('kinds-reason','Доработать Telegram до уровня Hermes','active','u1','blocked')",
  ).run();
  db.prepare(
    "INSERT INTO task_events(id,task_id,actor_id,kind,field,to_value,created_at) VALUES ('kinds-reason-e1','kinds-reason','role_builder','step_outcome','assemble',?,'2026-11-11 21:35:32')",
  ).run(
    JSON.stringify({
      outcome: "blocked",
      code: "unknown",
      label: "причина не распознана",
      message:
        "Итог собрать нельзя: ветка карточки не в main, шлюз на .110 без флагов, а у ролей нет канала записи на сервер. Нужно решение владельца: запустить готовые команды на .110 самому.",
    }),
  );
  db.prepare(
    "INSERT INTO comments(id,task_id,user_id,text,created_at) VALUES ('kinds-reason-c1','kinds-reason','role_critic_verifier',?,'2026-11-11 21:40:00')",
  ).run("Дать роли доступ записи на сервер или выложить ветку карточки самому.");
  const ticket = ((await read()).tickets as any[]).find((t) => t.id === "blocked:kinds-reason");
  expect(ticket).toBeTruthy();
  expect(ticket.kind).toBe("blocked");
  expect(ticket.title).not.toBe("Доработать Telegram до уровня Hermes");
  expect(ticket.title).toContain("Итог собрать нельзя");
  expect(ticket.title.length).toBeLessThanOrEqual(120);
  expect(ticket.body).toContain("ветка карточки не в main");
  expect(ticket.body).toContain("Дать роли доступ записи на сервер");
  expect(ticket.body).toContain("остановлена");
  db.prepare("UPDATE tasks SET agent_state='in_progress' WHERE id='kinds-reason'").run();
});

it("без события и комментария причина берётся из итога шага и обрезается по слову", async () => {
  const long =
    "Правка готова к слиянию и конфликта файлов нет, но довезти её до main из сессии роли нечем: у tfrole закрыт refs/heads/main, нет ssh-ключей к github и origin, нет шины systemctl. ".repeat(3);
  db.prepare(
    "INSERT INTO tasks(id,title,status,creator_id,agent_state) VALUES ('kinds-reason-step','Автослияние стоит: конфликт дольше 72 ч','active','u1','blocked')",
  ).run();
  db.prepare(
    "INSERT INTO subtasks(id,task_id,title,done,position,agent_state,block_type,result) VALUES ('kinds-reason-step-s1','kinds-reason-step','Правка из ветки','0','1','blocked','needs_input',?)",
  ).run(long.trim());
  // Заблокированный шаг приходит отдельной строкой (step:), карточка — своей
  // (blocked:); проверяется именно карточка.
  const ticket = ((await read()).tickets as any[]).find((t) => t.id === "blocked:kinds-reason-step");
  expect(ticket).toBeTruthy();
  expect(ticket.title).not.toBe("Автослияние стоит: конфликт дольше 72 ч");
  expect(ticket.title).toContain("Правка готова к слиянию");
  expect(ticket.body).toContain("довезти её до main");
  expect(ticket.body).toContain("…");
  // 300 символов причины + пометка «что случилось» и служебный хвост.
  expect(ticket.body.length).toBeLessThanOrEqual(360);
  expect(ticket.body).toContain("остановлена");
  db.prepare("UPDATE tasks SET agent_state='in_progress' WHERE id='kinds-reason-step'").run();
});
