import { afterAll, beforeAll, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { createFactoryTemplate, publishFactoryTemplate, startFactoryRun, cancelFactoryRun, listNodeRuns } from "../src/lib/factoryStore.js";
import { processOneNode } from "../src/runtime/nodeRunWorker.js";
import { registerFactoryScript, unregisterFactoryScript } from "../src/runtime/factoryExecutors.js";

const owner = "standalone-factory-owner";
const slug = "standalone-test-graph";
const endpoint = `/api/factories/${slug}/standalone-runs`;
let app: FastifyInstance;
let token: string;
let migratedRunId: string;
let migratedAttemptId: string;
const auth = () => ({ authorization: `Bearer ${token}` });
const post = (url: string, payload: object = {}) => app.inject({ method: "POST", url, headers: auth(), payload });
const get = (url: string) => app.inject({ method: "GET", url, headers: auth() });
const tasks = () => (db.prepare("SELECT count(*) AS n FROM tasks").get() as { n: number }).n;
beforeAll(async () => {
  migrate();
  runMigrations({ through: "285_task_expected_result" });
  db.prepare("INSERT INTO users (id,name,email,password_hash,role,type) VALUES(?, 'Owner', 'standalone-owner@test','!', 'owner','human')").run(owner);
  createFactoryTemplate({
    slug, version: 1, name: "Отдельный граф",
    nodes: [
      { key: "trigger", kind: "trigger", title: "Триггер", config: {} },
      { key: "text", kind: "text", title: "Результат", config: { text: "Проверка" } },
    ],
    edges: [{ from: "trigger", to: "text", when: "on_success" }],
  }, owner);
  publishFactoryTemplate(slug, 1);
  // Historical fixture is created before retiring the legacy path; current runtime stays retired.
  const previousLegacy = process.env.TASKFLOW_LEGACY_TASKS_ENABLED;
  process.env.TASKFLOW_LEGACY_TASKS_ENABLED = "1";
  const old = (() => {
    try { return startFactoryRun({ slug, createdBy: owner }).run; }
    finally {
      if (previousLegacy === undefined) delete process.env.TASKFLOW_LEGACY_TASKS_ENABLED;
      else process.env.TASKFLOW_LEGACY_TASKS_ENABLED = previousLegacy;
    }
  })();
  cancelFactoryRun(old.id, owner);
  migratedRunId = old.id;
  migratedAttemptId = listNodeRuns(old.id)[0].id;
  db.prepare("INSERT INTO factory_artifacts(id,run_id,node_run_id,node_key,artifact_key,kind) VALUES('fa_old',?,?,'trigger','old','json')").run(migratedRunId, migratedAttemptId);
  db.prepare("INSERT INTO factory_questions(id,run_id,task_id,node_run_id,node_key,question,status) VALUES('fq_old',?,?,?,'trigger','old question','cancelled')").run(migratedRunId, old.task_id, migratedAttemptId);
  app = await buildApp();
  token = app.jwt.sign({ id: owner });
});
afterAll(async () => { await app?.close(); });

it("переносит существующий запуск с карточкой, попыткой, вопросом и артефактом без потерь", async () => {
  const detail = (await get(`/api/factory-runs/${migratedRunId}`)).json();
  expect(typeof detail.run.task_id).toBe("string");
  expect(detail.run.status).toBe("cancelled");
  expect(detail.node_runs[0].id).toBe(migratedAttemptId);
  expect(detail.artifacts[0].id).toBe("fa_old");
  const question = db.prepare("SELECT run_id, node_run_id, task_id FROM factory_questions WHERE id='fq_old'").get();
  expect(question).toEqual({ run_id: migratedRunId, node_run_id: migratedAttemptId, task_id: detail.run.task_id });
  expect(db.pragma("foreign_key_check")).toEqual([]);
});

it("выполняет, читает журнал и не создаёт ни одной задачи", async () => {
  const count = tasks();
  const response = await post(endpoint, { version: 1, input: { note: "Вход графа" } });
  expect(response.statusCode).toBe(202);
  const started = response.json();
  expect(started.task_id).toBeNull();
  const same = await post(endpoint, { version: 1 });
  expect(same.statusCode).toBe(200);
  expect(same.json().run_id).toBe(started.run_id);
  expect(await processOneNode({ kinds: ["trigger", "text"] })).toBe(true);
  expect(await processOneNode({ kinds: ["trigger", "text"] })).toBe(true);
  const detail = (await get(`/api/factory-runs/${started.run_id}`)).json();
  expect(detail.run.status).toBe("succeeded");
  expect(detail.run.task_id).toBeNull();
  const attempts = db.prepare("SELECT task_id FROM factory_node_runs WHERE run_id=?").all(started.run_id);
  expect(attempts).toEqual([{ task_id: null }, { task_id: null }]);
  const events = (await get(`/api/factory-runs/${started.run_id}/events`)).json().events;
  expect(events.map((e: { kind: string }) => e.kind)).toContain("factory.run.succeeded");
  expect(events.every((e: { task_id: string | null }) => e.task_id === null)).toBe(true);
  expect((await get(`/api/factory-runs/${started.run_id}/events?since=${events.at(-1).cursor}`)).json().events).toEqual([]);
  expect(tasks()).toBe(count);
});

it("останавливает очередь, не пишет поздние артефакты выполнявшегося узла и не создаёт задачу", async () => {
  const stopSlug = "standalone-stop-sandbox";
  createFactoryTemplate({ slug: stopSlug, name: "Стоп", nodes: [{ key: "hold", kind: "script", title: "Ожидание", config: { builtin: "standalone-test-hold" } }], edges: [] }, owner);
  publishFactoryTemplate(stopSlug, 1);
  const count = tasks();
  const started = (await post(`/api/factories/${stopSlug}/standalone-runs`)).json();
  let signalEntered!: () => void;
  let signalResume!: () => void;
  const entered = new Promise<void>(resolve => signalEntered = resolve);
  const resume = new Promise<void>(resolve => signalResume = resolve);
  registerFactoryScript("standalone-test-hold", async () => {
    signalEntered();
    await resume;
    return { status: "succeeded", summary: "late", artifacts: [{ key: "late", kind: "json", payload: { late: true } }] };
  });
  const worker = processOneNode({ kinds: ["script"] });
  try {
    await entered;
    const stop = await post(`/api/factory-runs/${started.run_id}/cancel`);
    expect(stop.statusCode).toBe(200);
    expect(stop.json().status).toBe("cancelled");
  } finally {
    signalResume();
    await worker;
    unregisterFactoryScript("standalone-test-hold");
  }
  const detail = (await get(`/api/factory-runs/${started.run_id}`)).json();
  expect(detail.run.status).toBe("cancelled");
  expect(detail.artifacts).toEqual([]);
  expect(tasks()).toBe(count);
});

it("не включает старые запуски с карточками в новый список и не принимает task_id", async () => {
  const count = tasks();
  const rejected = await post(endpoint, { task_id: "not-an-item" });
  expect(rejected.statusCode).toBe(400);
  const legacy = await post(`/api/factories/${slug}/runs`, {});
  expect(legacy.statusCode).toBe(410);
  expect(tasks()).toBe(count);
  const mine = (await get(endpoint)).json().runs;
  expect(mine.every((run: { task_id: string | null }) => run.task_id === null)).toBe(true);
  expect(mine.map((run: { id: string }) => run.id)).not.toContain(migratedRunId);
});
