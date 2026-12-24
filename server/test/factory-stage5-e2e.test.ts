// MAK-412, этап 5: приёмочный e2e на тестовой БД — внешний клиент запускает
// шаблон context → script → skill → verify, получает продукт; в старых
// плановых/ролевых таблицах новых записей нет.
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const mock = vi.hoisted(() => ({ sessions: [] as any[] }));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<any>();
  class FakeResourceLoader {
    opts: any;
    constructor(opts: any) {
      this.opts = opts;
    }
    async reload() {}
    disposeResources() {}
  }
  return {
    ...actual,
    DefaultResourceLoader: FakeResourceLoader,
    SettingsManager: { inMemory: (value: any) => ({ value }) },
    SessionManager: { inMemory: () => ({ kind: "memory" }) },
    createAgentSession: async (options: any) => {
      mock.sessions.push(options);
      const state = { messages: [] as any[] };
      return {
        session: {
          state,
          subscribe: () => () => {},
          prompt: async () => {
            state.messages.push({
              role: "assistant",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    status: "succeeded",
                    summary: "работа выполнена",
                    artifacts: [{ key: "result", kind: "result", payload: { ok: true, source: "skill" }, summary: "итог" }],
                    output: { ok: true, source: "skill" },
                  }),
                },
              ],
            });
          },
          abort: () => {},
          dispose: () => {},
        },
      };
    },
  };
});

vi.mock("../src/runtime/PiRuntimeAdapter.js", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    getModelRuntime: async () => ({
      getModel: (provider: string, id: string) => ({ id, provider, reasoning: false }),
    }),
  };
});

const { buildApp } = await import("../src/index.js");
const { default: db } = await import("../src/db.js");
const { registerFactoryScript, unregisterFactoryScript } = await import("../src/runtime/factoryExecutors.js");
const { processOneNode } = await import("../src/runtime/nodeRunWorker.js");
const { getFactoryRun, listArtifacts, listNodeRuns } = await import("../src/lib/factoryStore.js");

const ownerId = `e2e-owner-${crypto.randomUUID()}`;
const SLUG = "e2e-context-script-skill-verify";

describe("этап 5: e2e фабрики context → script → skill → verify", () => {
  let app: FastifyInstance;
  let auth: { authorization: string };

  beforeAll(async () => {
    app = await buildApp();
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, type) VALUES (?, 'E2E Owner', ?, '!', 'owner', 'human')`,
    ).run(ownerId, `${ownerId}@test`);
    auth = { authorization: `Bearer ${app.jwt.sign({ id: ownerId })}` };
    registerFactoryScript("e2e-prepare", (env: any) => ({
      status: "succeeded",
      summary: "подготовка",
      artifacts: [{ key: "prepared", kind: "json", payload: { task: env.task_id }, summary: "готово" }],
      output: { prepared: true },
    }));
    registerFactoryScript("e2e-verify", (env: any) => {
      const result = env.input?.artifacts?.result;
      const ok = Boolean(result && result.ok === true);
      return ok
        ? {
            status: "succeeded",
            summary: "проверка пройдена",
            artifacts: [{ key: "verify", kind: "json", payload: { ok: true }, summary: "ok" }],
            output: { ok: true },
          }
        : { status: "failed", summary: "проверка не пройдена", error: "нет результата skill" };
    });
    const template = {
      slug: SLUG,
      version: 1,
      name: "E2E context → script → skill → verify",
      finish_policy: "auto",
      input_schema: { type: "object", properties: { goal: { type: "string" } }, required: ["goal"] },
      nodes: [
        { key: "context", kind: "context", title: "Контекст", config: { sources: ["task"], max_tokens: 3000 }, output_contract: { artifact_key: "context", kind: "context" } },
        { key: "prepare", kind: "script", title: "Подготовка", config: { builtin: "e2e-prepare" }, output_contract: { artifact_key: "prepared", kind: "json" } },
        { key: "work", kind: "skill", title: "Работа", config: { skill_id: "task-execute", version: 1, model_policy: { model: "mock/model" } }, output_contract: { artifact_key: "result", kind: "result" } },
        { key: "verify", kind: "script", title: "Проверка", config: { builtin: "e2e-verify" }, output_contract: { artifact_key: "verify", kind: "json" } },
      ],
      edges: [
        { from: "context", to: "prepare", when: "on_success" },
        { from: "prepare", to: "work", when: "on_success" },
        { from: "work", to: "verify", when: "on_success", input_map: { work_result: "result" } },
      ],
    };
    expect((await app.inject({ method: "POST", url: "/api/factories/templates", headers: auth, payload: template })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: `/api/factories/${SLUG}/publish`, headers: auth, payload: { version: 1 } })).statusCode).toBe(200);
  });

  afterAll(async () => {
    unregisterFactoryScript("e2e-prepare");
    unregisterFactoryScript("e2e-verify");
    const tasks = db.prepare("SELECT id FROM tasks WHERE creator_id = ?").all(ownerId) as Array<{ id: string }>;
    for (const { id } of tasks) {
      db.prepare("DELETE FROM task_events WHERE task_id = ?").run(id);
      db.prepare("DELETE FROM factory_runs WHERE task_id = ?").run(id);
      db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
    }
    db.prepare("DELETE FROM factory_templates WHERE created_by = ?").run(ownerId);
    db.prepare("DELETE FROM chat_questions WHERE id IN (SELECT id FROM factory_questions WHERE task_id IN (SELECT id FROM tasks WHERE creator_id = ?))").run(ownerId);
    db.prepare("DELETE FROM users WHERE id = ?").run(ownerId);
    await app.close();
  });

  it("внешний клиент запускает шаблон и получает продукт; старые таблицы пусты", async () => {
    const started = await app.inject({
      method: "POST",
      url: `/api/factories/${SLUG}/runs`,
      headers: auth,
      payload: { input: { goal: "прогнать конвейер" } },
    });
    expect(started.statusCode).toBe(202);
    const { run_id: runId, task_id: taskId } = started.json();
    expect(taskId).toBeTruthy();
    for (let i = 0; i < 10; i++) {
      const handled = await processOneNode();
      if (!handled) break;
    }
    const run = getFactoryRun(runId)!;
    expect(run.status).toBe("succeeded");
    expect((run.result as any)?.ok).toBe(true);
    const nodeRuns = listNodeRuns(runId);
    expect(nodeRuns.map((nr) => nr.node_key).sort()).toEqual(["context", "prepare", "verify", "work"]);
    expect(nodeRuns.every((nr) => nr.status === "succeeded")).toBe(true);
    const artifacts = listArtifacts(runId).map((a) => a.artifact_key);
    expect(artifacts).toEqual(expect.arrayContaining(["context", "prepared", "result", "verify", "product"]));
    // Продукт и detail через API.
    const detail = (await app.inject({ method: "GET", url: `/api/factory-runs/${runId}`, headers: auth })).json();
    expect(detail.run.status).toBe("succeeded");
    expect(detail.product?.ok).toBe(true);
    // Старые таблицы: ни одной записи по этому запуску/карточке.
    expect((db.prepare("SELECT count(*) n FROM role_run_jobs WHERE task_id = ?").get(taskId) as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT count(*) n FROM task_collaboration_plans WHERE task_id = ?").get(taskId) as { n: number }).n).toBe(0);
    // События запуска доступны клиенту.
    const events = (await app.inject({ method: "GET", url: `/api/factory-runs/${runId}/events`, headers: auth })).json().events.map((e: any) => e.kind);
    expect(events).toContain("factory.run.created");
    expect(events).toContain("factory.run.succeeded");
  });
});
