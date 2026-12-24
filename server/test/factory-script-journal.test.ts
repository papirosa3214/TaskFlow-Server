// Движок скриптов фабрики, этап 1: вид шаблона script и append-only журнал
// шагов. Проверяем флаг, снимок запуска и идемпотентность журнала по
// (run_id, step_id): повторная вставка не переписывает вход и хеш, успешный
// output неизменяем, протухшая аренда шага перехватывается.
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import {
  createFactoryTemplate,
  getFactoryRun,
  getFactoryRunDetail,
  latestNodeRunFor,
  publishFactoryTemplate,
  startFactoryRun,
} from "../src/lib/factoryStore.js";
import {
  claimScriptStep,
  completeScriptStep,
  getScriptStep,
  insertScriptStep,
  listScriptSteps,
  releaseScriptStep,
} from "../src/lib/factoryScriptStore.js";
import { scriptInputHash } from "../src/runtime/factoryScriptEngine.js";
import { validateFactoryTemplateInput } from "../src/lib/factoryTemplateSchema.js";

const ownerId = `script-journal-owner-${crypto.randomUUID()}`;
let app: Awaited<ReturnType<typeof buildApp>>;

function scriptTemplate(label: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    slug: `script-journal-${label}-${crypto.randomUUID().slice(0, 8)}`,
    version: 1,
    name: `Скрипт ${label}`,
    kind: "script",
    script: { language: "js", source: "return { ok: true };", timeout_sec: 60, memory_mb: 32 },
    finish_policy: "auto",
    input_schema: { type: "object", properties: { goal: { type: "string" } } },
    ...extra,
  };
}

function makeScriptRun(label: string): { runId: string; nodeRunId: string } {
  const template = createFactoryTemplate(scriptTemplate(label), ownerId);
  publishFactoryTemplate(template.slug, template.version);
  const started = startFactoryRun({ slug: template.slug, input: { goal: "тест" }, createdBy: ownerId });
  const nodeRun = latestNodeRunFor(started.run.id, "script");
  expect(nodeRun).toBeTruthy();
  return { runId: started.run.id, nodeRunId: nodeRun!.id };
}

describe("движок скриптов: шаблон и журнал шагов", () => {
  const priorFlag = process.env.FACTORY_SCRIPT_ENGINE;
  const priorSlugs = process.env.FACTORY_SCRIPT_ENGINE_SLUGS;

  beforeAll(async () => {
    app = await buildApp();
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, type) VALUES (?, 'Script Owner', ?, '!', 'owner', 'human')`,
    ).run(ownerId, `${ownerId}@test`);
  });

  afterAll(async () => {
    process.env.FACTORY_SCRIPT_ENGINE = priorFlag;
    if (priorSlugs === undefined) delete process.env.FACTORY_SCRIPT_ENGINE_SLUGS;
    else process.env.FACTORY_SCRIPT_ENGINE_SLUGS = priorSlugs;
    db.prepare(
      "DELETE FROM task_events WHERE task_id IN (SELECT task_id FROM factory_runs WHERE created_by = ?)",
    ).run(ownerId);
    db.prepare("DELETE FROM factory_runs WHERE created_by = ?").run(ownerId);
    db.prepare("DELETE FROM factory_templates WHERE created_by = ?").run(ownerId);
    db.prepare("DELETE FROM tasks WHERE creator_id = ?").run(ownerId);
    db.prepare("DELETE FROM users WHERE id = ?").run(ownerId);
    await app.close();
  });

  it("kind=script принимается только с включённым флагом, DAG не меняется", () => {
    delete process.env.FACTORY_SCRIPT_ENGINE;
    const off = validateFactoryTemplateInput(scriptTemplate("off"));
    expect(off.ok).toBe(false);
    if (!off.ok) expect(off.errors.join("; ")).toMatch(/FACTORY_SCRIPT_ENGINE/);

    process.env.FACTORY_SCRIPT_ENGINE = "on";
    const on = validateFactoryTemplateInput({ ...scriptTemplate("on"), nodes: [] });
    expect(on).toEqual({ ok: true });

    const dag = validateFactoryTemplateInput({
      slug: `script-journal-dag-${crypto.randomUUID().slice(0, 8)}`,
      name: "Обычный DAG",
      nodes: [{ key: "a", kind: "script", title: "A", config: { builtin: "noop" } }],
      edges: [],
    });
    expect(dag).toEqual({ ok: true });

    const badNode = validateFactoryTemplateInput({
      ...scriptTemplate("bad-node"),
      nodes: [{ key: "start", kind: "trigger", title: "Старт" }],
    });
    expect(badNode.ok).toBe(false);
    if (!badNode.ok) expect(badNode.errors.join("; ")).toMatch(/узел должен быть вида/);

    process.env.FACTORY_SCRIPT_ENGINE_SLUGS = "some_other_slug";
    const scoped = validateFactoryTemplateInput(scriptTemplate("scoped"));
    expect(scoped.ok).toBe(false);
    delete process.env.FACTORY_SCRIPT_ENGINE_SLUGS;
  });

  it("запуск script-шаблона снимает один узел script-v2 и хеш исходника", () => {
    process.env.FACTORY_SCRIPT_ENGINE = "on";
    const { runId } = makeScriptRun("snapshot");
    const run = getFactoryRun(runId)!;
    expect(run.script_source_hash).toMatch(/^[0-9a-f]{64}$/);
    const detail = getFactoryRunDetail(runId);
    expect(detail.nodes).toHaveLength(1);
    expect(detail.nodes[0].kind).toBe("script");
    expect(detail.nodes[0].config.engine).toBe("script-v2");
    expect((detail.nodes[0].config.script as any).source).toBe("return { ok: true };");
    expect(detail.steps).toEqual([]);
  });

  it("журнал идемпотентен по (run_id, step_id), вход и успешный output неизменяемы", () => {
    process.env.FACTORY_SCRIPT_ENGINE = "on";
    const { runId, nodeRunId } = makeScriptRun("idempotent");
    const input = { prompt: "Проверь сборку", options: { model: "strong" } };
    const hash = scriptInputHash(input);

    const first = insertScriptStep({
      runId,
      nodeRunId,
      seq: 1,
      stepId: "1:agent:build",
      kind: "agent",
      input,
      inputHash: hash,
    });
    expect(first.inserted).toBe(true);

    // Повтор с другим входом не переписывает строку и её хеш.
    const second = insertScriptStep({
      runId,
      nodeRunId,
      seq: 1,
      stepId: "1:agent:build",
      kind: "agent",
      input: { prompt: "другой" },
      inputHash: scriptInputHash({ prompt: "другой" }),
    });
    expect(second.inserted).toBe(false);
    expect(second.step.id).toBe(first.step.id);
    expect(second.step.input_hash).toBe(hash);
    expect(second.step.input).toEqual(input);
    expect(listScriptSteps(runId)).toHaveLength(1);

    // Аренда: шаг захватывается один раз, результат пишется один раз.
    expect(claimScriptStep({ id: first.step.id, owner: "worker-1", leaseSeconds: 2 })).toBe(true);
    expect(claimScriptStep({ id: first.step.id, owner: "worker-2", leaseSeconds: 2 })).toBe(false);
    const done = completeScriptStep({ id: first.step.id, output: { ok: 1 } });
    expect(done?.status).toBe("succeeded");
    expect(completeScriptStep({ id: first.step.id, output: { ok: 2 } })).toBeNull();
    expect(getScriptStep(runId, "1:agent:build")?.output).toEqual({ ok: 1 });
  });

  it("протухшая аренда шага перехватывается новой попыткой", () => {
    process.env.FACTORY_SCRIPT_ENGINE = "on";
    const { runId } = makeScriptRun("lease");
    const hash = scriptInputHash({ name: "фаза" });
    const { step } = insertScriptStep({
      runId,
      seq: 1,
      stepId: "1:phase",
      kind: "phase",
      input: { name: "фаза" },
      inputHash: hash,
    });
    expect(claimScriptStep({ id: step.id, owner: "dead-worker", leaseSeconds: 2 })).toBe(true);
    db.prepare(
      "UPDATE factory_script_steps SET lease_expires_at = datetime('now','-1 minute') WHERE id = ?",
    ).run(step.id);
    expect(claimScriptStep({ id: step.id, owner: "live-worker", leaseSeconds: 30 })).toBe(true);
    const row = getScriptStep(runId, "1:phase")!;
    expect(row.lease_owner).toBe("live-worker");
    expect(row.attempt).toBe(2);
  });
  it("releaseScriptStep снимает аренду и шаг снова захватывается", () => {
    process.env.FACTORY_SCRIPT_ENGINE = "on";
    const { runId, nodeRunId } = makeScriptRun("release");
    const { step } = insertScriptStep({
      runId,
      nodeRunId,
      seq: 1,
      kind: "log",
      stepId: "s-release",
      input: { message: "x" },
      inputHash: scriptInputHash({ message: "x" }),
    });
    expect(claimScriptStep({ id: step.id, owner: "w1", leaseSeconds: 30 })).toBe(true);
    expect(releaseScriptStep({ id: step.id, owner: "w1" })).toBe(true);
    expect(claimScriptStep({ id: step.id, owner: "w2", leaseSeconds: 30 })).toBe(true);
  });
});
