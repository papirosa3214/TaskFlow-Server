// MAK-409, этап 2: единая точка запуска startTaskFactory для старых входов —
// выбор шаблона, активный запуск, архивированная/завершённая карточка,
// отсутствие новых записей в плановых/ролевых таблицах.
import fs from "node:fs";
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { listFactoryRuns, cancelFactoryRun } from "../src/lib/factoryStore.js";
import { getActiveFactoryRun, startTaskFactory } from "../src/runtime/factoryEntry.js";

const ownerId = `stage2-entry-owner-${crypto.randomUUID()}`;

function templateFile(name: string): any {
  const url = new URL(`../src/factories/templates/${name}.factory.json`, import.meta.url);
  return JSON.parse(fs.readFileSync(url, "utf8"));
}

function makeTask(label: string, overrides: { status?: string; archived?: boolean; review?: number } = {}): string {
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO tasks (id, title, description, creator_id, status, archived_at, requires_reviewer_review)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    `Stage2 ${label}`,
    "тестовая карточка фабрики",
    ownerId,
    overrides.status ?? "active",
    overrides.archived ? "2026-12-16 00:00:00" : null,
    overrides.review ? 1 : 0,
  );
  return id;
}

describe("фабрика, этап 2: вход startTaskFactory", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, type) VALUES (?, 'Stage2 Entry', ?, '!', 'owner', 'human')`,
    ).run(ownerId, `${ownerId}@test`);
    // Встроенные шаблоны task-work/task-review/task-work-review удалены
    // коммитом d7c3fcb7 («убрать встроенные пресеты»), factorySeeds их больше
    // не публикует: проверяем, что они не вернулись.
    for (const sequence of ["task-work", "task-review", "task-work-review"]) {
      const row = db
        .prepare("SELECT status FROM factory_templates WHERE slug = ? AND version = 1")
        .get(sequence) as { status: string } | undefined;
      expect(row).toBeUndefined();
    }
  });

  afterAll(async () => {
    const taskRows = db.prepare("SELECT id FROM tasks WHERE creator_id = ?").all(ownerId) as Array<{ id: string }>;
    for (const row of taskRows) {
      db.prepare("DELETE FROM task_events WHERE task_id = ?").run(row.id);
      db.prepare("DELETE FROM factory_runs WHERE task_id = ?").run(row.id);
      db.prepare("DELETE FROM tasks WHERE id = ?").run(row.id);
    }
    db.prepare("DELETE FROM factory_templates WHERE created_by = ?").run(ownerId);
    db.prepare("DELETE FROM users WHERE id = ?").run(ownerId);
    await app.close();
  });

  it("manual-executor: создаёт run по явному шаблону delivery, пишет run_requested и не трогает старые таблицы", async () => {
    const taskId = makeTask("manual");
    const outcome = await startTaskFactory({
      taskId,
      entry: "manual-executor",
      actorId: ownerId,
      manualStart: true,
      template: "delivery",
      input: { hint: "из чата" },
    });
    expect(outcome).toMatchObject({ ok: true, reason: "started", taskId, template: "delivery" });
    const runId = (outcome as any).runId as string;
    const run = listFactoryRuns({ taskId })[0];
    expect(run.id).toBe(runId);
    expect(run.template_slug).toBe("delivery");
    expect(run.status).toBe("queued");
    expect(run.input).toMatchObject({ entry: "manual-executor", mode: "executor", manual_start: true, hint: "из чата" });
    expect(getActiveFactoryRun(taskId)?.id).toBe(runId);
    // Событие входа run_requested и фабричное событие создания.
    const events = db.prepare("SELECT kind, field, to_value FROM task_events WHERE task_id = ? ORDER BY rowid").all(taskId) as Array<{
      kind: string;
      field: string;
      to_value: string;
    }>;
    expect(events.some((e) => e.kind === "run_requested" && e.field === "factory" && e.to_value === "delivery")).toBe(true);
    expect(events.some((e) => e.kind === "factory.run.created")).toBe(true);
    // Старые таблицы: новых записей по карточке нет.
    expect((db.prepare("SELECT count(*) AS n FROM role_run_jobs WHERE task_id = ?").get(taskId) as { n: number }).n).toBe(0);
    const legacy = (db.prepare("SELECT count(*) AS n FROM task_collaboration_plans WHERE task_id = ?").get(taskId) as { n: number }).n;
    expect(legacy).toBe(0);
  });

  it("активный запуск блокирует повторный вход: reason=active, второго run нет", async () => {
    const taskId = makeTask("active");
    const first = await startTaskFactory({ taskId, entry: "manual-executor", actorId: ownerId, system: true, template: "delivery" });
    expect(first.ok).toBe(true);
    const firstRunId = (first as any).runId;
    for (const entry of ["manual-executor", "manual-reviewer"] as const) {
      const second = await startTaskFactory({ taskId, entry, actorId: ownerId });
      expect(second).toMatchObject({ ok: false, reason: "active", code: 409, runId: firstRunId });
    }
    expect(listFactoryRuns({ taskId })).toHaveLength(1);
  });

  it("после отмены активного запуска новый вход снова стартует; manual-reviewer идёт в task-review", async () => {
    const taskId = makeTask("after-cancel");
    const first = await startTaskFactory({ taskId, entry: "manual-executor", actorId: ownerId, manualStart: true, template: "delivery" });
    expect(first.ok).toBe(true);
    cancelFactoryRun((first as any).runId, ownerId);
    expect(getActiveFactoryRun(taskId)).toBeNull();
    const review = await startTaskFactory({ taskId, entry: "manual-reviewer", actorId: ownerId, manualStart: true, template: "audit" });
    expect(review).toMatchObject({ ok: true, template: "audit" });
    expect(listFactoryRuns({ taskId })).toHaveLength(2);
    const run = listFactoryRuns({ taskId })[0];
    expect(run.template_slug).toBe("audit");
    expect(run.input).toMatchObject({ entry: "manual-reviewer", mode: "reviewer" });
  });

  it("без шаблона вход отбивается; явный template стартует", async () => {
    const taskId = makeTask("review-required", { review: 1 });
    const outcome = await startTaskFactory({ taskId, entry: "manual-reviewer", actorId: ownerId, manualStart: true });
    expect(outcome).toMatchObject({ ok: false, reason: "failed", code: 400 });
    expect((outcome as any).error).toMatch(/шаблон не выбран/);
    const otherTask = makeTask("explicit-template", { review: 1 });
    const explicit = await startTaskFactory({
      taskId: otherTask,
      entry: "manual-executor",
      actorId: ownerId,
      template: "delivery",
    });
    expect(explicit).toMatchObject({ ok: true, template: "delivery" });
  });

  it("гейты карточки: нет задачи → failed 404; архив и не активна → skipped 409", async () => {
    const missing = await startTaskFactory({ taskId: "no-such-task", entry: "manual-executor", actorId: ownerId });
    expect(missing).toMatchObject({ ok: false, reason: "failed", code: 404 });

    const archived = makeTask("archived", { archived: true });
    expect(await startTaskFactory({ taskId: archived, entry: "manual-executor", actorId: ownerId })).toMatchObject({
      ok: false,
      reason: "skipped",
      code: 409,
    });

    const done = makeTask("done", { status: "completed" });
    expect(await startTaskFactory({ taskId: done, entry: "manual-executor", actorId: ownerId })).toMatchObject({
      ok: false,
      reason: "skipped",
      code: 409,
    });
    expect(listFactoryRuns({ taskId: archived })).toHaveLength(0);
    expect(listFactoryRuns({ taskId: done })).toHaveLength(0);
  });
});
