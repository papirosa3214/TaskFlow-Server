// Движок скриптов фабрики, этап 1: проигрывание журнала. Скрипт всегда
// запускается с начала, но завершённые шаги берутся из журнала и исполнитель
// для них не вызывается. Проверяем: resume после ask, resume после «падения»
// посреди шага, защиту от недетерминизма, wait без повторного ожидания и
// стабильные ключи parallel/pipeline.
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import {
  createFactoryTemplate,
  latestNodeRunFor,
  publishFactoryTemplate,
  startFactoryRun,
} from "../src/lib/factoryStore.js";
import { resolveScriptAskStep } from "../src/lib/factoryScriptStore.js";
import type { FactoryScriptExecutor, FactoryScriptDriver } from "../src/lib/factoryScriptTypes.js";
import {
  runFactoryScript,
  scriptInputHash,
  scriptStepKey,
} from "../src/runtime/factoryScriptEngine.js";

const ownerId = `script-replay-owner-${crypto.randomUUID()}`;
let app: Awaited<ReturnType<typeof buildApp>>;

function makeScriptRun(label: string): { runId: string; nodeRunId: string; args: Record<string, unknown> } {
  const template = createFactoryTemplate(
    {
      slug: `script-replay-${label}-${crypto.randomUUID().slice(0, 8)}`,
      version: 1,
      name: `Скрипт ${label}`,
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

function fakeExecutor(
  log: string[],
  options: { crashOn?: string; askQuestionId?: string } = {},
): FactoryScriptExecutor {
  return {
    run(context) {
      log.push(context.step_id);
      if (options.crashOn === context.step_id) {
        options.crashOn = undefined;
        throw new Error("процесс умер посреди шага");
      }
      if (context.kind === "ask") {
        return { question_id: options.askQuestionId ?? `q-${context.step_id}` };
      }
      return { step: context.step_id, input: context.input };
    },
  };
}

/** Эмуляция падения процесса: шаг остался running с протухшей арендой. */
function markCrashed(runId: string, stepIds: string[]): void {
  const update = db.prepare(
    `UPDATE factory_script_steps
        SET status = 'running', error = NULL, lease_owner = 'dead-worker',
            lease_expires_at = datetime('now','-1 minute'), finished_at = NULL
      WHERE run_id = ? AND step_id = ?`,
  );
  for (const stepId of stepIds) update.run(runId, stepId);
}

describe("движок скриптов: resume и проигрывание", () => {
  const priorFlag = process.env.FACTORY_SCRIPT_ENGINE;

  beforeAll(async () => {
    app = await buildApp();
    process.env.FACTORY_SCRIPT_ENGINE = "on";
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, type) VALUES (?, 'Replay Owner', ?, '!', 'owner', 'human')`,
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

  it("ключи и хеши детерминированы: суффиксы повторов и порядок ключей", () => {
    expect(scriptStepKey(3, "agent", "review")).toBe("3:agent:review");
    expect(scriptStepKey(3, "agent", "review", 2)).toBe("3:agent:review#2");
    expect(scriptInputHash({ a: 1, b: { c: 2, d: 3 } })).toBe(scriptInputHash({ b: { d: 3, c: 2 }, a: 1 }));
    expect(scriptInputHash({ a: undefined, b: 1 })).toBe(scriptInputHash({ b: 1 }));
  });

  it("после ask завершённые шаги не исполняются повторно", async () => {
    const { runId, nodeRunId, args } = makeScriptRun("ask");
    const log: string[] = [];
    const driver: FactoryScriptDriver = async ({ api }) => {
      const a = await api.agent("первый", { key: "a" });
      const answer = await api.ask("Продолжать?", ["Да", "Нет"]);
      const b = await api.agent("второй", { key: "b" });
      return { a, answer, b };
    };

    const first = await runFactoryScript({ runId, nodeRunId, workerId: "w1", args, driver, executor: fakeExecutor(log) });
    expect(first.status).toBe("suspended");
    if (first.status === "suspended") expect(first.reason).toBe("ask");
    expect(log).toEqual(["1:agent:a", "2:ask"]);

    expect(resolveScriptAskStep({ runId, stepId: "2:ask", answer: "Да" })?.status).toBe("succeeded");

    const second = await runFactoryScript({ runId, nodeRunId, workerId: "w2", args, driver, executor: fakeExecutor(log) });
    expect(second.status).toBe("completed");
    expect(log).toEqual(["1:agent:a", "2:ask", "3:agent:b"]);
    if (second.status === "completed") {
      expect((second.result as any).answer).toBe("Да");
      expect((second.result as any).a.step).toBe("1:agent:a");
    }
  });

  it("упавший посреди шага прогон возобновляется без повторного исполнения готовых шагов", async () => {
    const { runId, nodeRunId, args } = makeScriptRun("crash");
    const log: string[] = [];
    const driver: FactoryScriptDriver = async ({ api }) => {
      const out: unknown[] = [];
      for (const key of ["a", "b", "c", "d"]) out.push(await api.agent(key, { key }));
      return out;
    };

    const first = await runFactoryScript({
      runId,
      nodeRunId,
      workerId: "w1",
      args,
      driver,
      executor: fakeExecutor(log, { crashOn: "3:agent:c" }),
    });
    expect(first.status).toBe("failed");
    expect(log).toEqual(["1:agent:a", "2:agent:b", "3:agent:c"]);

    markCrashed(runId, ["3:agent:c"]);
    const second = await runFactoryScript({ runId, nodeRunId, workerId: "w2", args, driver, executor: fakeExecutor(log) });
    expect(second.status).toBe("completed");
    expect(log.filter((id) => id === "1:agent:a")).toHaveLength(1);
    expect(log.filter((id) => id === "2:agent:b")).toHaveLength(1);
    // Шаг, на котором «упали», повторяется: для агентов семантика at-least-once.
    expect(log.filter((id) => id === "3:agent:c")).toHaveLength(2);
    expect(log.filter((id) => id === "4:agent:d")).toHaveLength(1);
  });

  it("изменённый вход при том же ключе шага роняет сегмент", async () => {
    const { runId, nodeRunId, args } = makeScriptRun("determinism");
    const log: string[] = [];
    const first = await runFactoryScript({
      runId,
      nodeRunId,
      workerId: "w1",
      args,
      driver: ({ api }) => api.agent("A", { key: "x" }),
      executor: fakeExecutor(log),
    });
    expect(first.status).toBe("completed");

    const second = await runFactoryScript({
      runId,
      nodeRunId,
      workerId: "w2",
      args,
      driver: ({ api }) => api.agent("B", { key: "x" }),
      executor: fakeExecutor(log),
    });
    expect(second.status).toBe("failed");
    if (second.status === "failed") expect(second.error).toMatch(/недетерминированный скрипт/);
  });

  it("wait не ждёт заново при проигрывании", async () => {
    const { runId, nodeRunId, args } = makeScriptRun("wait");
    const log: string[] = [];
    let now = Date.parse("2026-12-20T10:00:00Z");
    const driver: FactoryScriptDriver = async ({ api }) => {
      await api.wait(60);
      return "ok";
    };

    const first = await runFactoryScript({ runId, nodeRunId, workerId: "w1", args, driver, executor: fakeExecutor(log), now: () => now });
    expect(first.status).toBe("suspended");
    if (first.status === "suspended") {
      expect(first.reason).toBe("wait");
      expect(first.retryAfterMs).toBe(60_000);
    }

    now += 61_000;
    const second = await runFactoryScript({ runId, nodeRunId, workerId: "w2", args, driver, executor: fakeExecutor(log), now: () => now });
    expect(second.status).toBe("completed");

    const third = await runFactoryScript({ runId, nodeRunId, workerId: "w3", args, driver, executor: fakeExecutor(log), now: () => now });
    expect(third.status).toBe("completed");
    expect(log).toEqual([]);
  });

  it("parallel и pipeline проигрывают уже завершённых детей", async () => {
    const { runId, nodeRunId, args } = makeScriptRun("parallel");
    const log: string[] = [];
    const driver: FactoryScriptDriver = async ({ api }) => {
      const par = await api.parallel([() => api.agent("p0"), () => api.agent("p1")]);
      const pipe = await api.pipeline(["x", "y"], (item) => api.agent(`item ${item}`));
      return { par, pipe };
    };

    const first = await runFactoryScript({
      runId,
      nodeRunId,
      workerId: "w1",
      args,
      driver,
      executor: fakeExecutor(log, { crashOn: "1:parallel:p1:1:agent" }),
    });
    expect(first.status).toBe("failed");

    markCrashed(runId, ["1:parallel", "1:parallel:p1", "1:parallel:p1:1:agent"]);
    const second = await runFactoryScript({ runId, nodeRunId, workerId: "w2", args, driver, executor: fakeExecutor(log) });
    expect(second.status).toBe("completed");
    expect(log.filter((id) => id === "1:parallel:p0:1:agent")).toHaveLength(1);
    expect(log.filter((id) => id === "1:parallel:p1:1:agent")).toHaveLength(2);
    expect(log.filter((id) => id === "2:pipeline:i0:1:agent")).toHaveLength(1);
    expect(log.filter((id) => id === "2:pipeline:i1:1:agent")).toHaveLength(1);
  });
});
