// Блоки рабочего процесса фабрики: trigger, text, attachment, condition и
// worker с навыком/ТЗ. Проверяем валидацию графа и исполнение ветвления.
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import {
  getFactoryRun,
  listArtifacts,
  listNodeRuns,
  startFactoryRun,
} from "../src/lib/factoryStore.js";
import { parseFactoryTemplateInput, validateFactoryTemplateInput } from "../src/lib/factoryTemplateSchema.js";
import { advanceRun } from "../src/runtime/factoryRunner.js";
import { processOneNode } from "../src/runtime/nodeRunWorker.js";

const ownerId = `factory-blocks-owner-${crypto.randomUUID()}`;
let app: Awaited<ReturnType<typeof buildApp>>;

function blocksTemplate(slug: string): any {
  return {
    slug,
    name: "Блоки рабочего процесса",
    description: "trigger → text → attachment → condition → ветки",
    nodes: [
      { key: "start", kind: "trigger", title: "Запуск", config: { event: "manual" } },
      { key: "brief", kind: "text", title: "Текст задания", config: { text: "Задача: {{input.title}}" }, output_contract: { artifact_key: "brief", kind: "text" } },
      { key: "files", kind: "attachment", title: "Вложения", config: { include_task_attachments: true }, output_contract: { artifact_key: "attachments", kind: "file" } },
      { key: "branch", kind: "condition", title: "Условие", config: { source: "input", path: "use_yes", op: "equals", expected: true, true_key: "yes", false_key: "no" } },
      { key: "yes", kind: "script", title: "Да", config: { builtin: "noop" }, output_contract: { artifact_key: "yes_done", kind: "json" } },
      { key: "no", kind: "script", title: "Нет", config: { builtin: "noop" }, output_contract: { artifact_key: "no_done", kind: "json" } },
    ],
    edges: [
      { from: "start", to: "brief", when: "on_success" },
      { from: "brief", to: "files", when: "on_success" },
      { from: "files", to: "branch", when: "on_success" },
      { from: "branch", to: "yes", when: "on_artifact", artifact_key: "yes" },
      { from: "branch", to: "no", when: "on_artifact", artifact_key: "no" },
    ],
  };
}

async function drain(max = 30): Promise<void> {
  for (let i = 0; i < max; i++) {
    const handled = await processOneNode();
    if (!handled) break;
  }
}

describe("блоки рабочего процесса фабрики", () => {
  beforeAll(async () => {
    app = await buildApp();
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, type) VALUES (?, 'Blocks Owner', ?, '!', 'owner', 'human')`,
    ).run(ownerId, `${ownerId}@test`);
  });

  afterAll(async () => {
    db.prepare(
      "DELETE FROM task_events WHERE actor_id = ? OR task_id IN (SELECT task_id FROM factory_runs WHERE created_by = ?)",
    ).run(ownerId, ownerId);
    db.prepare("DELETE FROM factory_runs WHERE created_by = ?").run(ownerId);
    db.prepare("DELETE FROM factory_templates WHERE created_by = ?").run(ownerId);
    db.prepare("DELETE FROM tasks WHERE creator_id = ?").run(ownerId);
    db.prepare("DELETE FROM users WHERE id = ?").run(ownerId);
    await app.close();
  });

  it("валидация принимает новые виды и поля worker, ловит триггер не-корнем", () => {
    const body = blocksTemplate("blocks-validation");
    expect(validateFactoryTemplateInput(body)).toEqual({ ok: true });
    const parsed = parseFactoryTemplateInput({
      ...body,
      nodes: [
        ...body.nodes,
        {
          key: "worker",
          kind: "worker",
          title: "Воркер",
          config: { skill_id: "task-execute", prompt: "Сделай по ТЗ", mcp_tools: ["taskflow_task_get"] },
        },
      ],
    });
    expect(parsed.nodes.map((n) => n.kind)).toContain("worker");
    const badTrigger = {
      ...body,
      edges: [...body.edges, { from: "yes", to: "start", when: "on_success" }],
    };
    const result = validateFactoryTemplateInput(badTrigger);
    expect(result.ok).toBe(false);
    expect((result as any).errors.join(" ")).toMatch(/триггер должен быть входным узлом/);
    const badOp = validateFactoryTemplateInput({
      ...body,
      nodes: body.nodes.map((n: any) => (n.key === "branch" ? { ...n, config: { ...n.config, op: "unknown" } } : n)),
    });
    expect(badOp.ok).toBe(false);
    expect((badOp as any).errors.join(" ")).toMatch(/op:/);
  });

  it("граф исполняет триггер, текст, вложения и выбирает ветку условия", async () => {
    const slug = `blocks-e2e-${crypto.randomUUID().slice(0, 8)}`;
    const template = parseFactoryTemplateInput(blocksTemplate(slug));
    db.prepare(
      `INSERT INTO factory_templates (id, slug, version, name, description, status, nodes_json, edges_json, input_schema_json, output_schema_json, finish_policy, created_by)
       VALUES (?, ?, 1, ?, ?, 'published', ?, ?, '{}', '{}', 'auto', ?)`,
    ).run(
      crypto.randomUUID(),
      template.slug,
      template.name,
      template.description,
      JSON.stringify(template.nodes),
      JSON.stringify(template.edges),
      ownerId,
    );
    const started = startFactoryRun({
      slug,
      input: { title: "Проверка", use_yes: true },
      taskId: null,
      createdBy: ownerId,
    });
    const yesRunId = started.run.id;
    advanceRun(yesRunId);
    await drain();
    const yesRun = getFactoryRun(yesRunId)!;
    expect(yesRun.status).toBe("succeeded");
    const yesArtifacts = listArtifacts(yesRunId);
    const brief = yesArtifacts.find((a) => a.artifact_key === "brief");
    expect(brief?.kind).toBe("text");
    expect((brief?.payload as any).text).toBe("Задача: Проверка");
    expect(yesArtifacts.some((a) => a.artifact_key === "attachments")).toBe(true);
    expect(yesArtifacts.some((a) => a.artifact_key === "yes_done")).toBe(true);
    expect(yesArtifacts.some((a) => a.artifact_key === "no_done")).toBe(false);
    const runs = listNodeRuns(yesRunId);
    expect(runs.find((r) => r.node_key === "no")?.status).toBe("skipped");

    const second = startFactoryRun({
      slug,
      input: { title: "Другая", use_yes: false },
      taskId: null,
      createdBy: ownerId,
    });
    advanceRun(second.run.id);
    await drain();
    const noArtifacts = listArtifacts(second.run.id);
    expect(noArtifacts.some((a) => a.artifact_key === "no_done")).toBe(true);
    expect(noArtifacts.some((a) => a.artifact_key === "yes_done")).toBe(false);
  });
});
