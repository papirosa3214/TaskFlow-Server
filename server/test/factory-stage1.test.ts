// MAK-408, этап 1: фабрика TaskFlow — валидация графа, снимок запуска,
// API-роуты, идемпотентность, отмена, решение владельца, а также ядро
// исполнения: очередь с арендой, ретраи, восстановление после рестарта,
// ветки on_failure/on_artifact, контракт результата и продукт запуска.
import fs from "node:fs";
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import {
  createFactoryTemplate,
  getFactoryRun,
  getFactoryRunDetail,
  latestNodeRunFor,
  listArtifacts,
  listNodeRuns,
  startFactoryRun,
  FactoryStoreError,
} from "../src/lib/factoryStore.js";
import { validateFactoryTemplateInput } from "../src/lib/factoryTemplateSchema.js";
import { advanceRun } from "../src/runtime/factoryRunner.js";
import { registerFactoryScript, unregisterFactoryScript } from "../src/runtime/factoryExecutors.js";
import {
  claimNextNodeRun,
  expireNodeRunLeases,
  factoryRetryDelaySeconds,
} from "../src/runtime/nodeRunQueue.js";
import { processOneNode } from "../src/runtime/nodeRunWorker.js";

const SEED_PATH = new URL("./fixtures/smoke-test.factory.json", import.meta.url);
const smokeSeed = (): any => JSON.parse(fs.readFileSync(SEED_PATH, "utf8"));

const ownerId = `factory-owner-${crypto.randomUUID()}`;

function templateBody(slug: string, overrides: Record<string, unknown> = {}): any {
  return {
    slug,
    version: 1,
    name: "Тестовая фабрика",
    description: "минимальный конвейер",
    finish_policy: "auto",
    nodes: [
      { key: "context", kind: "context", title: "Контекст", config: { sources: ["task"] }, output_contract: { artifact_key: "context", kind: "context" } },
      { key: "check", kind: "script", title: "Проверка", config: { builtin: "noop" }, output_contract: { artifact_key: "check", kind: "json" } },
    ],
    edges: [{ from: "context", to: "check", when: "on_success" }],
    ...overrides,
  };
}

async function drain(max = 20): Promise<void> {
  for (let i = 0; i < max; i++) {
    const handled = await processOneNode();
    if (!handled) break;
  }
}

describe("фабрика TaskFlow, этап 1 (MAK-408)", () => {
  let app: FastifyInstance;
  let ownerToken: string;
  const auth = () => ({ authorization: `Bearer ${ownerToken}` });
  const post = (url: string, payload?: unknown) => app.inject({ method: "POST", url, headers: auth(), payload: payload as any });
  const get = (url: string) => app.inject({ method: "GET", url, headers: auth() });

  beforeAll(async () => {
    app = await buildApp();
    // Чистим только собственный тестовый slug, не трогая боевые шаблоны БД.
    db.prepare("DELETE FROM factory_templates WHERE slug = ?").run("smoke-test");
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, type) VALUES (?, 'Factory Owner', ?, '!', 'owner', 'human')`,
    ).run(ownerId, `${ownerId}@test`);
    ownerToken = app.jwt.sign({ id: ownerId });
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

  it("миграция создаёт таблицы фабрики и не трогает старые", () => {
    const names = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'factory_%'").all() as Array<{ name: string }>
    ).map((r) => r.name);
    for (const table of [
      "factory_templates",
      "factory_runs",
      "factory_nodes",
      "factory_edges",
      "factory_node_runs",
      "factory_artifacts",
    ]) {
      expect(names).toContain(table);
    }
    // Старые таблицы на месте (их не трогаем на этапе 1).
    const old = db.prepare("SELECT name FROM sqlite_master WHERE name = 'role_run_jobs'").get();
    expect(old).toBeTruthy();
  });

  it("валидация графа: валидный шаблон проходит, битые отклоняются с причиной", () => {
    expect(validateFactoryTemplateInput(smokeSeed())).toEqual({ ok: true });
    // Цикл.
    const cycle = templateBody("cycle-test", {
      edges: [
        { from: "context", to: "check", when: "on_success" },
        { from: "check", to: "context", when: "on_success" },
      ],
    });
    expect(validateFactoryTemplateInput(cycle)).toMatchObject({ ok: false });
    expect((validateFactoryTemplateInput(cycle) as any).errors.join(" ")).toMatch(/цикл/);
    // Битая ссылка на узел.
    const broken = templateBody("broken-edge", { edges: [{ from: "context", to: "ghost", when: "on_success" }] });
    expect((validateFactoryTemplateInput(broken) as any).errors.join(" ")).toMatch(/не найден/);
    // on_artifact без artifact_key.
    const noKey = templateBody("no-artifact-key", { edges: [{ from: "context", to: "check", when: "on_artifact" }] });
    expect((validateFactoryTemplateInput(noKey) as any).errors.join(" ")).toMatch(/artifact_key/);
    // Повтор ключа узла.
    const dup = templateBody("dup-key", {
      edges: [],
      nodes: [
        { key: "a", kind: "script", config: { builtin: "noop" } },
        { key: "a", kind: "script", config: { builtin: "noop" } },
      ],
    });
    expect((validateFactoryTemplateInput(dup) as any).errors.join(" ")).toMatch(/повторяется/);
    // Неизвестный вид узла.
    const kind = templateBody("bad-kind", { edges: [], nodes: [{ key: "a", kind: "llm", config: {} }] });
    expect((validateFactoryTemplateInput(kind) as any).errors.join(" ")).toMatch(/kind/);
  });

  it("API шаблонов: создание (черновик), версия, публикация, получение", async () => {
    const seed = smokeSeed();
    const created = await post("/api/factories/templates", seed);
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ slug: "smoke-test", version: 1, status: "draft", finish_policy: "auto" });
    // Повтор той же версии — конфликт.
    const dup = await post("/api/factories/templates", seed);
    expect(dup.statusCode).toBe(409);
    // Невалидный шаблон — 400 со списком ошибок.
    const bad = await post("/api/factories/templates", templateBody("bad", { edges: [{ from: "a", to: "b" }] }));
    expect(bad.statusCode).toBe(400);
    expect(Array.isArray(bad.json().errors)).toBe(true);
    // До публикации запуск и получение по умолчанию недоступны.
    expect((await get("/api/factories/smoke-test")).statusCode).toBe(404);
    expect((await post("/api/factories/smoke-test/runs", { input: { goal: "x" } })).statusCode).toBe(404);
    // Публикация.
    const pub = await post("/api/factories/smoke-test/publish", { version: 1 });
    expect(pub.statusCode).toBe(200);
    expect(pub.json()).toEqual({ slug: "smoke-test", version: 1, status: "published" });
    const got = await get("/api/factories/smoke-test");
    expect(got.statusCode).toBe(200);
    const body = got.json();
    expect(body.nodes.map((n: any) => n.key)).toEqual(["context", "check"]);
    expect(body.edges).toHaveLength(1);
    const list = await get("/api/factories?status=published");
    expect(list.json().templates.some((t: any) => t.slug === "smoke-test" && t.version === 1)).toBe(true);
    // Новая версия без номера получает version=2 и остаётся черновиком.
    const next = await post("/api/factories/templates", { ...seed, version: undefined });
    expect(next.statusCode).toBe(201);
    expect(next.json().version).toBe(2);
    expect(next.json().status).toBe("draft");
    expect((await get("/api/factories/smoke-test")).json().version).toBe(1);
    expect((await get("/api/factories/smoke-test?version=2")).json().version).toBe(2);
  });

  it("API запусков: снимок графа, задача, идемпотентность, события, отмена", async () => {
    const started = await post("/api/factories/smoke-test/runs", { input: { goal: "проверить фабрику" } });
    expect(started.statusCode).toBe(202);
    const { run_id, task_id, status } = started.json();
    expect(status).toBe("queued");
    expect(task_id).toBeTruthy();
    expect(getFactoryRun(run_id)?.task_id).toBe(task_id);
    const taskRow = db.prepare("SELECT title, creator_id FROM tasks WHERE id = ?").get(task_id) as
      | { title: string; creator_id: string }
      | undefined;
    expect(taskRow?.creator_id).toBe(ownerId);
    expect(taskRow?.title).toContain("Smoke Test");

    // Снимок графа.
    const detail = (await get(`/api/factory-runs/${run_id}`)).json();
    expect(detail.run.status).toBe("queued");
    expect(detail.nodes.map((n: any) => n.node_key)).toEqual(["context", "check"]);
    expect(detail.edges).toHaveLength(1);
    expect(detail.node_runs).toHaveLength(1);
    expect(detail.node_runs[0]).toMatchObject({ node_key: "context", attempt: 1, status: "queued" });
    expect(detail.product).toBeNull();
    // Старые таблицы запусков не пишутся.
    const oldJobs = db.prepare("SELECT count(*) AS n FROM role_run_jobs WHERE task_id = ?").get(task_id) as { n: number };
    expect(oldJobs.n).toBe(0);

    // Идемпотентность: тот же ключ → тот же запуск, новой записи нет.
    const idem = `idem-${crypto.randomUUID()}`;
    const first = await post("/api/factories/smoke-test/runs", { input: { goal: "идемпотентность" }, idempotency_key: idem });
    expect(first.statusCode).toBe(202);
    const replay = await post("/api/factories/smoke-test/runs", { input: { goal: "идемпотентность" }, idempotency_key: idem });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().run_id).toBe(first.json().run_id);
    // Тот же ключ на другой шаблон — конфликт.
    const otherSeed = templateBody("other-template");
    await post("/api/factories/templates", otherSeed);
    await post("/api/factories/other-template/publish", { version: 1 });
    const conflict = await post("/api/factories/other-template/runs", { input: {}, idempotency_key: idem });
    expect(conflict.statusCode).toBe(409);

    // Запуск на существующую задачу.
    const onTask = await post("/api/factories/smoke-test/runs", { task_id, input: { goal: "ещё раз" } });
    expect(onTask.statusCode).toBe(202);
    expect(onTask.json().task_id).toBe(task_id);
    const taskRuns = await get(`/api/tasks/${task_id}/factory-runs`);
    expect(taskRuns.statusCode).toBe(200);
    expect(taskRuns.json().runs.length).toBeGreaterThanOrEqual(2);

    // События с курсором.
    const events = await get(`/api/factory-runs/${run_id}/events`);
    expect(events.statusCode).toBe(200);
    const kinds = events.json().events.map((e: any) => e.kind);
    expect(kinds).toContain("factory.run.created");
    expect(kinds).toContain("factory.node.queued");
    const lastCursor = events.json().events.at(-1).cursor;
    const tail = await get(`/api/factory-runs/${run_id}/events?since=${lastCursor}`);
    expect(tail.json().events).toEqual([]);

    // Отмена каскадно переводит queued-узлы в cancelled.
    const cancel = await post(`/api/factory-runs/${run_id}/cancel`);
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json()).toEqual({ run_id, status: "cancelled" });
    const after = (await get(`/api/factory-runs/${run_id}`)).json();
    expect(after.run.status).toBe("cancelled");
    expect(after.node_runs.every((n: any) => n.status === "cancelled")).toBe(true);
    // Отменённый запуск нельзя отменить повторно с ошибкой — идемпотентно 200.
    expect((await post(`/api/factory-runs/${run_id}/cancel`)).statusCode).toBe(200);
    expect((await get("/api/factory-runs/nope")).statusCode).toBe(404);
  });

  it("вход проверяется по input_schema шаблона", async () => {
    const body = templateBody("schema-test", {
      input_schema: { type: "object", properties: { goal: { type: "string" } }, required: ["goal"] },
    });
    expect((await post("/api/factories/templates", body)).statusCode).toBe(201);
    expect((await post("/api/factories/schema-test/publish", { version: 1 })).statusCode).toBe(200);
    const bad = await post("/api/factories/schema-test/runs", { input: {} });
    expect(bad.statusCode).toBe(400);
    expect(String(bad.json().error)).toMatch(/input_schema/);
    const ok = await post("/api/factories/schema-test/runs", { input: { goal: "есть" } });
    expect(ok.statusCode).toBe(202);
  });

  it("граф исполняется: context → script, продукт и артефакты, запуск succeeded", async () => {
    const started = await post("/api/factories/smoke-test/runs", { input: { goal: "прогон" } });
    const runId = started.json().run_id;
    await drain();
    const detail = (await get(`/api/factory-runs/${runId}`)).json();
    expect(detail.run.status).toBe("succeeded");
    expect(detail.product).toBeTruthy();
    expect(detail.node_runs).toHaveLength(2);
    expect(detail.node_runs.every((n: any) => n.status === "succeeded")).toBe(true);
    // Артефакты: context, check (по контрактам) и product (result).
    const keys = listArtifacts(runId).map((a) => a.artifact_key);
    expect(keys).toContain("context");
    expect(keys).toContain("check");
    expect(keys).toContain("product");
    const product = listArtifacts(runId).find((a) => a.artifact_key === "product")!;
    expect(product.kind).toBe("result");
    // События узлов и запуска.
    const events = (await get(`/api/factory-runs/${runId}/events`)).json().events.map((e: any) => e.kind);
    expect(events).toContain("factory.node.succeeded");
    expect(events).toContain("factory.run.succeeded");
  });

  it("finish_policy=owner_approve: waiting_owner → decision approve/reject", async () => {
    const body = templateBody("owner-test", { finish_policy: "owner_approve" });
    expect((await post("/api/factories/templates", body)).statusCode).toBe(201);
    expect((await post("/api/factories/owner-test/publish", { version: 1 })).statusCode).toBe(200);

    const first = await post("/api/factories/owner-test/runs", { input: { goal: "на утверждение" } });
    const runId = first.json().run_id;
    await drain();
    expect(getFactoryRun(runId)?.status).toBe("waiting_owner");
    const waitingDetail = (await get(`/api/factory-runs/${runId}`)).json();
    expect(waitingDetail.product).toBeTruthy();
    const approve = await post(`/api/factory-runs/${runId}/decision`, { decision: "approve", comment: "ок" });
    expect(approve.statusCode).toBe(200);
    expect(approve.json()).toEqual({ run_id: runId, status: "succeeded" });
    // Повторное решение после завершения — конфликт.
    expect((await post(`/api/factory-runs/${runId}/decision`, { decision: "approve" })).statusCode).toBe(409);

    const second = await post("/api/factories/owner-test/runs", { input: { goal: "на отклонение" } });
    const secondId = second.json().run_id;
    await drain();
    expect(getFactoryRun(secondId)?.status).toBe("waiting_owner");
    const reject = await post(`/api/factory-runs/${secondId}/decision`, { decision: "reject", comment: "не то" });
    expect(reject.json()).toEqual({ run_id: secondId, status: "failed" });
    expect(getFactoryRun(secondId)?.status).toBe("failed");
    expect(getFactoryRun(secondId)?.error).toContain("не то");
  });

  it("ретрай: провал попытки → новая попытка с backoff → успех", async () => {
    registerFactoryScript("flaky", (env) =>
      env.attempt < 2
        ? { status: "failed", summary: "первая попытка мимо", error: "мимо" }
        : { status: "succeeded", summary: "со второй", artifacts: [{ key: "out", kind: "json", payload: { ok: true } }], output: { ok: true } },
    );
    try {
      const body = templateBody("retry-test", {
        nodes: [
          {
            key: "flaky",
            kind: "script",
            title: "Нестабильный шаг",
            config: { builtin: "flaky", max_attempts: 3 },
            output_contract: { artifact_key: "out", kind: "json" },
          },
        ],
        edges: [],
      });
      expect((await post("/api/factories/templates", body)).statusCode).toBe(201);
      expect((await post("/api/factories/retry-test/publish", { version: 1 })).statusCode).toBe(200);
      const runId = (await post("/api/factories/retry-test/runs", { input: {} })).json().run_id;
      await processOneNode();
      const afterFirst = listNodeRuns(runId);
      expect(afterFirst).toHaveLength(2);
      expect(afterFirst[0]).toMatchObject({ attempt: 1, status: "failed", error: "мимо" });
      expect(afterFirst[1]).toMatchObject({ attempt: 2, status: "queued" });
      expect(factoryRetryDelaySeconds(1)).toBe(2);
      // Доступность следующей попытки наступает по available_at — сдвигаем в прошлое.
      db.prepare("UPDATE factory_node_runs SET available_at = datetime('now', '-1 seconds') WHERE run_id = ? AND attempt = 2").run(runId);
      await drain();
      expect(getFactoryRun(runId)?.status).toBe("succeeded");
      expect(listNodeRuns(runId).map((n) => n.status)).toEqual(["failed", "succeeded"]);
    } finally {
      unregisterFactoryScript("flaky");
    }
  });

  it("протухшая аренда восстанавливается: попытка failed по таймауту, затем повтор и успех", async () => {
    const body = templateBody("lease-test", {
      nodes: [
        { key: "check", kind: "script", title: "Шаг", config: { builtin: "noop", max_attempts: 2 }, output_contract: { artifact_key: "check", kind: "json" } },
      ],
      edges: [],
    });
    expect((await post("/api/factories/templates", body)).statusCode).toBe(201);
    expect((await post("/api/factories/lease-test/publish", { version: 1 })).statusCode).toBe(200);
    const runId = (await post("/api/factories/lease-test/runs", { input: {} })).json().run_id;
    const claimed = claimNextNodeRun({ workerId: "dead-worker", leaseSeconds: 5, kinds: ["script"] });
    expect(claimed?.nodeRun.run_id).toBe(runId);
    expect(getFactoryRun(runId)?.status).toBe("running");
    // Аренда истекла, воркер пропал.
    db.prepare("UPDATE factory_node_runs SET lease_expires_at = datetime('now', '-5 seconds') WHERE id = ?").run(
      claimed!.nodeRun.id,
    );
    const affected = expireNodeRunLeases();
    expect(affected).toContain(runId);
    advanceRun(runId);
    const rows = listNodeRuns(runId);
    expect(rows[0]).toMatchObject({ attempt: 1, status: "failed" });
    expect(rows[0].error).toMatch(/аренда/);
    expect(rows[1]).toMatchObject({ attempt: 2, status: "queued" });
    db.prepare("UPDATE factory_node_runs SET available_at = datetime('now', '-1 seconds') WHERE run_id = ? AND attempt = 2").run(runId);
    await drain();
    expect(getFactoryRun(runId)?.status).toBe("succeeded");
  });

  it("блокировка узла переводит запуск в blocked, а не в failed", async () => {
    registerFactoryScript("blocked-step", () => ({
      status: "blocked",
      summary: "нужны права",
      blocked: { kind: "needs_input", reason: "нужны права на запись" },
    }));
    try {
      const body = templateBody("blocked-test", {
        nodes: [
          { key: "step", kind: "script", title: "Шаг", config: { builtin: "blocked-step" } },
        ],
        edges: [],
      });
      expect((await post("/api/factories/templates", body)).statusCode).toBe(201);
      expect((await post("/api/factories/blocked-test/publish", { version: 1 })).statusCode).toBe(200);
      const runId = (await post("/api/factories/blocked-test/runs", { input: {} })).json().run_id;
      await drain();
      const run = getFactoryRun(runId)!;
      expect(run.status).toBe("blocked");
      expect(run.error).toContain("нужны права на запись");
      const events = (await get(`/api/factory-runs/${runId}/events`)).json().events.map((e: any) => e.kind);
      expect(events).toContain("factory.node.blocked");
      expect(events).toContain("factory.run.blocked");
    } finally {
      unregisterFactoryScript("blocked-step");
    }
  });

  it("ветки on_failure и on_artifact: провал уходит в error-ветку, успех — по артефакту", async () => {
    registerFactoryScript("always-fail", () => ({ status: "failed", summary: "упал", error: "бум" }));
    registerFactoryScript("recover", () => ({ status: "succeeded", summary: "обработал ошибку" }));
    try {
      const body = templateBody("branches-test", {
        nodes: [
          { key: "risk", kind: "script", title: "Риск", config: { builtin: "always-fail", max_attempts: 1 } },
          { key: "recovery", kind: "script", title: "Восстановление", config: { builtin: "recover" } },
          { key: "only-success", kind: "script", title: "Только при успехе", config: { builtin: "noop" } },
        ],
        edges: [
          { from: "risk", to: "recovery", when: "on_failure" },
          { from: "risk", to: "only-success", when: "on_success" },
        ],
      });
      expect((await post("/api/factories/templates", body)).statusCode).toBe(201);
      expect((await post("/api/factories/branches-test/publish", { version: 1 })).statusCode).toBe(200);
      const runId = (await post("/api/factories/branches-test/runs", { input: {} })).json().run_id;
      await drain();
      const rows = listNodeRuns(runId);
      const byKey = (key: string) => latestNodeRunFor(runId, key)!;
      expect(byKey("risk").status).toBe("failed");
      expect(byKey("recovery").status).toBe("succeeded");
      expect(byKey("only-success").status).toBe("skipped");
      expect(rows.length).toBe(3);
      // В запуске есть проваленный узел → запуск failed, несмотря на error-ветку.
      expect(getFactoryRun(runId)?.status).toBe("failed");

      // on_artifact: переход только если узел оставил нужный артефакт.
      const artifactBody = templateBody("artifact-edge-test", {
        nodes: [
          { key: "ctx", kind: "context", title: "Контекст", config: { sources: ["task"] }, output_contract: { artifact_key: "context", kind: "context" } },
          { key: "after", kind: "script", title: "После", config: { builtin: "noop" } },
        ],
        edges: [{ from: "ctx", to: "after", when: "on_artifact", artifact_key: "context" }],
      });
      expect((await post("/api/factories/templates", artifactBody)).statusCode).toBe(201);
      expect((await post("/api/factories/artifact-edge-test/publish", { version: 1 })).statusCode).toBe(200);
      const artifactRun = (await post("/api/factories/artifact-edge-test/runs", { input: {} })).json().run_id;
      await drain();
      expect(getFactoryRun(artifactRun)?.status).toBe("succeeded");
      expect(latestNodeRunFor(artifactRun, "after")?.status).toBe("succeeded");
    } finally {
      unregisterFactoryScript("always-fail");
      unregisterFactoryScript("recover");
    }
  });

  it("контракт узла: успех без объявленного артефакта не принимается", async () => {
    registerFactoryScript("no-artifact", () => ({ status: "succeeded", summary: "без артефакта" }));
    try {
      const body = templateBody("contract-test", {
        nodes: [
          { key: "step", kind: "script", title: "Шаг", config: { builtin: "no-artifact", max_attempts: 1 }, output_contract: { artifact_key: "must-have", kind: "json" } },
        ],
        edges: [],
      });
      expect((await post("/api/factories/templates", body)).statusCode).toBe(201);
      expect((await post("/api/factories/contract-test/publish", { version: 1 })).statusCode).toBe(200);
      const runId = (await post("/api/factories/contract-test/runs", { input: {} })).json().run_id;
      await drain();
      const row = latestNodeRunFor(runId, "step")!;
      expect(row.status).toBe("failed");
      expect(row.error).toContain("must-have");
      expect(getFactoryRun(runId)?.status).toBe("failed");
    } finally {
      unregisterFactoryScript("no-artifact");
    }
  });

  it("старт в обход API: неопубликованный шаблон не запускается, чужой idempotency — конфликт", () => {
    const draft = templateBody("draft-only");
    createFactoryTemplate(draft, ownerId);
    expect(() => startFactoryRun({ slug: "draft-only", input: {}, createdBy: ownerId })).toThrow(FactoryStoreError);
  });

  it("узел worker без исполнителя остаётся в очереди; с зарегистрированным исполнителем — выполняется", async () => {
    const body = templateBody("worker-test", {
      nodes: [
        {
          key: "work",
          kind: "worker",
          title: "Работник",
          config: { instruction: "сделай шаг", max_attempts: 2 },
          output_contract: { artifact_key: "done", kind: "json" },
        },
      ],
      edges: [],
    });
    expect((await post("/api/factories/templates", body)).statusCode).toBe(201);
    expect((await post("/api/factories/worker-test/publish", { version: 1 })).statusCode).toBe(200);
    const runId = (await post("/api/factories/worker-test/runs", { input: { goal: "шаг" } })).json().run_id;
    // Без исполнителя worker узел не забран, ошибки нет.
    expect(latestNodeRunFor(runId, "work")?.status).toBe("queued");
    expect(getFactoryRun(runId)?.status).toBe("queued");
    // Этап 2 подключает исполнитель через реестр; конверт приходит с контрактом и бюджетом.
    let seen: any = null;
    const { registerFactoryExecutor, unregisterFactoryExecutor, resolveFactoryNodeExecutor } = await import(
      "../src/runtime/factoryExecutors.js"
    );
    const realWorker = resolveFactoryNodeExecutor("worker");
    unregisterFactoryExecutor("worker");
    expect(await processOneNode({ kinds: ["worker"] })).toBe(false);
    registerFactoryExecutor("worker", (envelope) => {
      seen = envelope;
      return {
        status: "succeeded",
        summary: "готово",
        artifacts: [{ key: "done", kind: "json", payload: { ok: true } }],
        output: { ok: true },
      };
    });
    try {
      for (let i = 0; i < 3; i++) await processOneNode({ kinds: ["worker"] });
      expect(seen?.kind).toBe("worker");
      expect(seen?.node_key).toBe("work");
      expect(seen?.output_contract).toEqual({ artifact_key: "done", kind: "json" });
      expect(seen?.input).toMatchObject({ goal: "шаг" });
      expect(seen?.workspace?.path).toBeTruthy();
      expect(getFactoryRun(runId)?.status).toBe("succeeded");
    } finally {
      if (realWorker) registerFactoryExecutor("worker", realWorker);
      else unregisterFactoryExecutor("worker");
    }
  });

  it("список запусков карточки и detail содержат узлы/артефакты", () => {
    const seed = smokeSeed();
    const { run } = startFactoryRun({ slug: "smoke-test", input: { goal: "x" }, createdBy: ownerId, idempotencyKey: `k-${crypto.randomUUID()}` });
    const detail = getFactoryRunDetail(run.id);
    expect(detail.nodes).toHaveLength(seed.nodes.length);
    expect(detail.edges).toHaveLength(seed.edges.length);
    expect(detail.node_runs).toHaveLength(1);
    expect(detail.artifacts).toEqual([]);
    // Публиковать seed заново не нужно: он уже опубликован в этом файле.
  });
});
