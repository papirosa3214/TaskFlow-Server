// Песочница скриптов фабрики (этап 2): QuickJS в worker_threads.
//
// Проверяем главное: шаги идут по порядку и результат шага переживает границу
// песочницы, бесконечный цикл останавливается дедлайном, лимит памяти
// срабатывает, а process/require/fetch/Date в песочнице не определены.
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import {
  createFactoryTemplate,
  getFactoryRun,
  latestArtifact,
  latestNodeRunFor,
  publishFactoryTemplate,
  startFactoryRun,
} from "../src/lib/factoryStore.js";
import { listScriptSteps } from "../src/lib/factoryScriptStore.js";
import type { FactoryScriptExecutor, FactoryScriptOutcome } from "../src/lib/factoryScriptTypes.js";
import { runFactoryScript } from "../src/runtime/factoryScriptEngine.js";
import { isFactoryScriptEngineNode, scriptEngineNodeExecutor } from "../src/runtime/factoryScriptNode.js";
import type { FactoryNodeEnvelope } from "../src/lib/factoryTypes.js";
import { createScriptSandboxDriver } from "../src/runtime/scriptSandbox.js";

const ownerId = `script-sandbox-owner-${crypto.randomUUID()}`;
let app: Awaited<ReturnType<typeof buildApp>>;

function makeScriptRun(label: string): { runId: string; nodeRunId: string; args: Record<string, unknown> } {
  const template = createFactoryTemplate(
    {
      slug: `script-sandbox-${label}-${crypto.randomUUID().slice(0, 8)}`,
      version: 1,
      name: `Песочница ${label}`,
      kind: "script",
      script: { language: "js", source: "return 1;", timeout_sec: 60 },
      input_schema: { type: "object", properties: { goal: { type: "string" } } },
    },
    ownerId,
  );
  publishFactoryTemplate(template.slug, template.version);
  const started = startFactoryRun({ slug: template.slug, input: { goal: "тест" }, createdBy: ownerId });
  const nodeRun = latestNodeRunFor(started.run.id, "script")!;
  return { runId: started.run.id, nodeRunId: nodeRun.id, args: nodeRun.input };
}

const echoExecutor: FactoryScriptExecutor = {
  run(context) {
    return { step_id: context.step_id, kind: context.kind, input: context.input };
  },
};

async function runSandbox(
  source: string,
  options: { timeoutMs?: number; memoryMb?: number; executor?: FactoryScriptExecutor } = {},
): Promise<{ outcome: FactoryScriptOutcome; runId: string }> {
  const { runId, nodeRunId, args } = makeScriptRun("case");
  const outcome = await runFactoryScript({
    runId,
    nodeRunId,
    workerId: `sandbox-test-${crypto.randomUUID().slice(0, 8)}`,
    args,
    driver: createScriptSandboxDriver({ source, ...options }),
    executor: options.executor ?? echoExecutor,
    limits: { maxSteps: 50 },
  });
  return { outcome, runId };
}

describe("песочница скриптов: QuickJS в worker_threads", () => {
  const priorFlag = process.env.FACTORY_SCRIPT_ENGINE;

  beforeAll(async () => {
    app = await buildApp();
    process.env.FACTORY_SCRIPT_ENGINE = "on";
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, type) VALUES (?, 'Sandbox Owner', ?, '!', 'owner', 'human')`,
    ).run(ownerId, `${ownerId}@test`);
  });

  afterAll(async () => {
    if (priorFlag === undefined) delete process.env.FACTORY_SCRIPT_ENGINE;
    else process.env.FACTORY_SCRIPT_ENGINE = priorFlag;
    db.prepare(
      "DELETE FROM task_events WHERE task_id IN (SELECT task_id FROM factory_runs WHERE created_by = ?)",
    ).run(ownerId);
    db.prepare("DELETE FROM factory_runs WHERE created_by = ?").run(ownerId);
    db.prepare("DELETE FROM factory_templates WHERE created_by = ?").run(ownerId);
    db.prepare("DELETE FROM tasks WHERE creator_id = ?").run(ownerId);
    db.prepare("DELETE FROM users WHERE id = ?").run(ownerId);
    await app.close();
  });

  it("исполняет шаги по порядку и возвращает результат шага из песочницы", async () => {
    const { outcome, runId } = await runSandbox(
      `phase("сбор");
       const first = await agent("первый", { key: "a" });
       const second = await agent("второй", { key: "b" });
       return { first, second };`,
    );
    expect(outcome.status, JSON.stringify(outcome)).toBe("completed");
    if (outcome.status !== "completed") return;
    const result = outcome.result as { first: { input: { prompt: string } }; second: { input: { prompt: string } } };
    expect(result.first.input.prompt).toBe("первый");
    expect(result.second.input.prompt).toBe("второй");
    const steps = listScriptSteps(runId);
    expect(steps.map((step) => step.kind)).toEqual(["phase", "agent", "agent"]);
    expect(steps.map((step) => step.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
  });

  it("останавливает бесконечный цикл по таймауту", async () => {
    const started = Date.now();
    const { outcome } = await runSandbox("while (true) {}", { timeoutMs: 500 });
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") expect(outcome.error).toMatch(/таймаут/i);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("соблюдает лимит памяти", async () => {
    const { outcome } = await runSandbox(
      `const chunks = [];
       for (;;) chunks.push(new Array(1 << 20).fill(1));`,
      { memoryMb: 8, timeoutMs: 20_000 },
    );
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") expect(outcome.error).toMatch(/out of memory|памят/i);
  });

  it("исполняет script-v2 узел через движок при включённом флаге", async () => {
    const template = createFactoryTemplate(
      {
        slug: `script-node-${crypto.randomUUID().slice(0, 8)}`,
        version: 1,
        name: "Узел script-v2",
        kind: "script",
        script: {
          language: "js",
          source: `phase("старт");
                   artifact("result", "json", { ok: true }, "Итог");
                   return { ok: true };`,
          timeout_sec: 30,
          memory_mb: 32,
        },
        input_schema: { type: "object", properties: { goal: { type: "string" } } },
      },
      ownerId,
    );
    publishFactoryTemplate(template.slug, template.version);
    const started = startFactoryRun({ slug: template.slug, input: { goal: "узел" }, createdBy: ownerId });
    const run = getFactoryRun(started.run.id)!;
    const nodeRun = latestNodeRunFor(started.run.id, "script")!;
    const config = {
      engine: "script-v2",
      script: { language: "js", source: `phase("старт"); artifact("result", "json", { ok: true }, "Итог"); return { ok: true };`, timeout_sec: 30, memory_mb: 32 },
    };
    expect(isFactoryScriptEngineNode(config)).toBe(true);
    const envelope: FactoryNodeEnvelope = {
      run_id: run.id,
      task_id: run.task_id,
      node_key: "script",
      node_run_id: nodeRun.id,
      attempt: 1,
      kind: "script",
      config,
      output_contract: {},
      input: nodeRun.input,
      context: { artifact_id: null, text: "", refs: [] },
      tools: [],
      workspace: { kind: "run", path: "" },
      budget: { timeout_sec: 30, max_turns: 4 },
      model_policy: {},
    };
    const result = await scriptEngineNodeExecutor(envelope);
    expect(result.status).toBe("succeeded");
    expect(latestArtifact(run.id, "result")).not.toBeNull();
    expect(listScriptSteps(run.id).map((step) => step.kind)).toEqual(["phase", "artifact"]);
  });

  it("узел script-v2 включается по slug-списку только для разрешённого шаблона", () => {
    const priorSlugs = process.env.FACTORY_SCRIPT_ENGINE_SLUGS;
    process.env.FACTORY_SCRIPT_ENGINE = "on";
    process.env.FACTORY_SCRIPT_ENGINE_SLUGS = "release_triage";
    try {
      const config = { engine: "script-v2" };
      expect(isFactoryScriptEngineNode(config, "release_triage")).toBe(true);
      expect(isFactoryScriptEngineNode(config, "other_template")).toBe(false);
      expect(isFactoryScriptEngineNode(config)).toBe(false);
    } finally {
      if (priorSlugs === undefined) delete process.env.FACTORY_SCRIPT_ENGINE_SLUGS;
      else process.env.FACTORY_SCRIPT_ENGINE_SLUGS = priorSlugs;
    }
  });

  it("не отдаёт скрипту process, require, fetch и Date", async () => {
    const { outcome } = await runSandbox(
      `return {
         process: typeof process,
         require: typeof require,
         fetch: typeof fetch,
         date: typeof Date,
         random: (() => { try { Math.random(); return "ok"; } catch (error) { return String(error.message); } })(),
       };`,
    );
    expect(outcome.status).toBe("completed");
    if (outcome.status !== "completed") return;
    expect(outcome.result).toMatchObject({
      process: "undefined",
      require: "undefined",
      fetch: "undefined",
      date: "undefined",
    });
    expect((outcome.result as { random: string }).random).toMatch(/Math.random/);
  });
});
