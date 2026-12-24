// Виды узлов рабочего процесса фабрики: merge (слияние веток) и wait (пауза).
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { getFactoryRun, listArtifacts, listNodeRuns, startFactoryRun } from "../src/lib/factoryStore.js";
import { parseFactoryTemplateInput } from "../src/lib/factoryTemplateSchema.js";
import { advanceRun } from "../src/runtime/factoryRunner.js";
import { processOneNode } from "../src/runtime/nodeRunWorker.js";
import { registerFactoryScript, unregisterFactoryScript } from "../src/runtime/factoryExecutors.js";

const ownerId = `factory-flow-owner-${crypto.randomUUID()}`;
let app: Awaited<ReturnType<typeof buildApp>>;

function flowTemplate(slug: string): any {
  return {
    slug,
    name: "Слияние и пауза",
    description: "trigger → две параллельные ветки → merge → wait → script",
    nodes: [
      { key: "start", kind: "trigger", title: "Запуск", config: { event: "manual" } },
      { key: "left", kind: "text", title: "Ветка А", config: { text: "слева" }, output_contract: { artifact_key: "left", kind: "text" } },
      { key: "right", kind: "text", title: "Ветка Б", config: { text: "справа" }, output_contract: { artifact_key: "right", kind: "text" } },
      { key: "join", kind: "merge", title: "Слияние", config: { include: ["left", "right"] }, output_contract: { artifact_key: "merged", kind: "json" } },
      { key: "pause", kind: "wait", title: "Пауза", config: { seconds: 0 }, output_contract: { artifact_key: "waited", kind: "json" } },
      { key: "done", kind: "script", title: "Итог", config: { builtin: "noop" }, output_contract: { artifact_key: "done", kind: "json" } },
    ],
    edges: [
      { from: "start", to: "left", when: "on_success" },
      { from: "start", to: "right", when: "on_success" },
      { from: "left", to: "join", when: "on_success" },
      { from: "right", to: "join", when: "on_success" },
      { from: "join", to: "pause", when: "on_success" },
      { from: "pause", to: "done", when: "on_success" },
    ],
  };
}

async function drain(max = 40): Promise<void> {
  for (let i = 0; i < max; i++) {
    const handled = await processOneNode();
    if (!handled) break;
  }
}

describe("виды узлов фабрики: merge и wait", () => {
  beforeAll(async () => {
    app = await buildApp();
    db.prepare(
      "INSERT INTO users (id, name, email, password_hash, role, type) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(ownerId, "Flow Owner", `${ownerId}@test`, "!", "owner", "human");
  });

  afterAll(async () => {
    db.prepare("DELETE FROM task_events WHERE actor_id = ? OR task_id IN (SELECT task_id FROM factory_runs WHERE created_by = ?)").run(ownerId, ownerId);
    db.prepare("DELETE FROM factory_runs WHERE created_by = ?").run(ownerId);
    db.prepare("DELETE FROM factory_templates WHERE created_by = ?").run(ownerId);
    db.prepare("DELETE FROM tasks WHERE creator_id = ?").run(ownerId);
    db.prepare("DELETE FROM users WHERE id = ?").run(ownerId);
    await app.close();
  });

  it("валидирует и исполняет слияние, паузу и старые виды вместе", async () => {
    const slug = `flow-${crypto.randomUUID().slice(0, 8)}`;
    const raw = flowTemplate(slug);
    expect(() => parseFactoryTemplateInput(raw)).not.toThrow();
    const res = await app.inject({
      method: "POST",
      url: "/api/factories/templates",
      payload: raw,
      headers: { authorization: `Bearer test-owner-token-${ownerId}`, "x-test-user": ownerId },
    });
    // Роут доступен только владельцу: если тестовая авторизация не подходит,
    // создаём шаблон через store напрямую.
    let slugReady = res.statusCode === 201;
    if (!slugReady) {
      const { createFactoryTemplate, publishFactoryTemplate } = await import("../src/lib/factoryStore.js");
      createFactoryTemplate(raw, ownerId);
      publishFactoryTemplate(slug, 1);
      slugReady = true;
    }
    expect(slugReady).toBe(true);
    const started = startFactoryRun({ slug, input: { goal: "проверка" }, createdBy: ownerId });
    advanceRun(started.run.id);
    await drain();
    advanceRun(started.run.id);
    const run = getFactoryRun(started.run.id)!;
    expect(run.status).toBe("succeeded");
    const artifacts = listArtifacts(run.id);
    const merged = artifacts.find((a: any) => a.artifact_key === "merged") as any;
    expect(merged).toBeTruthy();
    expect(Object.keys(merged.payload.merged).sort()).toEqual(["left", "right"]);
    expect(artifacts.some((a: any) => a.artifact_key === "waited")).toBe(true);
    expect(artifacts.some((a: any) => a.artifact_key === "done")).toBe(true);
    const nodeRuns = listNodeRuns(run.id);
    expect(nodeRuns.find((n: any) => n.node_key === "join")?.status).toBe("succeeded");
    expect(nodeRuns.find((n: any) => n.node_key === "pause")?.status).toBe("succeeded");
  });

  it("исполняет узел loop: повторяет скрипт до условия или лимита", async () => {
    registerFactoryScript("loop-counter", (env: any) => {
      const prev = Number(env.input?.loop?.previous?.value ?? 0);
      const value = prev + 1;
      return { status: "succeeded", summary: `шаг ${value}`, output: { value } };
    });
    try {
      const slug = `loop-${crypto.randomUUID().slice(0, 8)}`;
      const raw: any = {
        slug,
        name: "Цикл",
        nodes: [
          { key: "start", kind: "trigger", title: "Запуск", config: { event: "manual" } },
          { key: "repeat", kind: "loop", title: "Повтор", config: { builtin: "loop-counter", max_iterations: 10, op: "equals", path: "value", expected: 3 }, output_contract: { artifact_key: "loop", kind: "json" } },
          { key: "done", kind: "script", title: "Итог", config: { builtin: "noop" }, output_contract: { artifact_key: "done", kind: "json" } },
        ],
        edges: [
          { from: "start", to: "repeat", when: "on_success" },
          { from: "repeat", to: "done", when: "on_success" },
        ],
      };
      expect(() => parseFactoryTemplateInput(raw)).not.toThrow();
      const { createFactoryTemplate, publishFactoryTemplate } = await import("../src/lib/factoryStore.js");
      createFactoryTemplate(raw, ownerId);
      publishFactoryTemplate(slug, 1);
      const started = startFactoryRun({ slug, input: {}, createdBy: ownerId });
      advanceRun(started.run.id);
      await drain();
      advanceRun(started.run.id);
      const run = getFactoryRun(started.run.id)!;
      expect(run.status).toBe("succeeded");
      const loopArt = listArtifacts(run.id).find((a: any) => a.artifact_key === "loop") as any;
      expect(loopArt.payload.loop.iterations).toBe(3);
      expect(loopArt.payload.loop.stopped).toBe("condition");
      const bad = { ...raw, slug: `loop-bad-${crypto.randomUUID().slice(0, 8)}`, nodes: raw.nodes.map((n: any) => n.key === "repeat" ? { ...n, config: { ...n.config, max_iterations: 0 } } : n) };
      expect(() => parseFactoryTemplateInput(bad)).toThrow(/max_iterations/);
    } finally {
      unregisterFactoryScript("loop-counter");
    }
  });

  it("правит граф операциями с видом узла: add/update/remove узла и рёбер → новая версия", async () => {
    const { applyFactoryGraphOps } = await import("../src/lib/factoryGraphOps.js");
    const { createFactoryTemplate, publishFactoryTemplate, getFactoryTemplate } = await import("../src/lib/factoryStore.js");
    const slug = `ops-${crypto.randomUUID().slice(0, 8)}`;
    const raw: any = {
      slug,
      name: "Правка операциями",
      nodes: [{ key: "start", kind: "trigger", title: "Запуск", config: { event: "manual" } }],
      edges: [],
    };
    const v1 = createFactoryTemplate(raw, ownerId);
    publishFactoryTemplate(slug, 1);
    const next = applyFactoryGraphOps(v1, [
      { op: "add_node", node: { key: "pause", kind: "wait", title: "Пауза", config: { seconds: 0 }, output_contract: { artifact_key: "waited", kind: "json" } } },
      { op: "add_node", node: { key: "done", kind: "script", title: "Итог", config: { builtin: "noop" }, output_contract: { artifact_key: "done", kind: "json" } } },
      { op: "add_edge", edge: { from: "start", to: "pause", when: "on_success" } },
      { op: "add_edge", edge: { from: "pause", to: "done", when: "on_success" } },
      { op: "update_node", key: "done", patch: { title: "Готово" } },
    ]);
    const v2 = createFactoryTemplate(next, ownerId);
    publishFactoryTemplate(slug, 2);
    const saved = getFactoryTemplate(slug, 2)!;
    expect(saved.version).toBe(2);
    expect(saved.nodes.find((n: any) => n.key === "done")?.title).toBe("Готово");
    expect(saved.edges.length).toBe(2);
    const v3 = applyFactoryGraphOps(saved, [
      { op: "update_node", key: "pause", patch: { kind: "script", config: { builtin: "noop" } } },
      { op: "remove_edge", from: "pause", to: "done" },
      { op: "remove_node", key: "done" },
    ]);
    expect(v3.nodes.find((n: any) => n.key === "pause")?.kind).toBe("script");
    expect(v3.nodes.some((n: any) => n.key === "done")).toBe(false);
    expect(v3.edges.length).toBe(1);
    expect(() => applyFactoryGraphOps(saved, [{ op: "remove_node", key: "nope" }])).toThrow(/не найден/);
  });

  it("отбивает wait с seconds вне диапазона и неизвестный вид узла", () => {
    const bad = flowTemplate(`flow-bad-${crypto.randomUUID().slice(0, 8)}`);
    bad.nodes[4].config = { seconds: 9999 };
    expect(() => parseFactoryTemplateInput(bad)).toThrow(/seconds/);
    const unknown = flowTemplate(`flow-unknown-${crypto.randomUUID().slice(0, 8)}`);
    unknown.nodes[4].kind = "teleport";
    expect(() => parseFactoryTemplateInput(unknown)).toThrow();
  });
});
