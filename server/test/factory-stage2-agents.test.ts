// MAK-409, этап 2: skill/worker исполнители фабрики (Pi lane) без ролей и
// планов — конверт, инструкция навыка, allowlist инструментов, коррекция
// ответа в той же сессии, контракт результата.
import fs from "node:fs";
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const mock = vi.hoisted(() => ({
  sessions: [] as any[],
  prompts: [] as string[],
  aborted: [] as string[],
  reply: null as null | ((prompt: string, index: number) => string),
  nextIndex: 0,
}));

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
          prompt: async (text: string) => {
            mock.prompts.push(text);
            const index = mock.nextIndex++;
            const reply = mock.reply ? mock.reply(text, index) : "{}";
            state.messages.push({ role: "assistant", content: [{ type: "text", text: reply }] });
          },
          abort: () => {
            mock.aborted.push(String(options.cwd));
          },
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
const { registerFactoryExecutor, resolveFactoryNodeExecutor, unregisterFactoryExecutor } = await import(
  "../src/runtime/factoryExecutors.js"
);
const { processOneNode } = await import("../src/runtime/nodeRunWorker.js");
const { getFactoryRun, listArtifacts, latestNodeRunFor } = await import("../src/lib/factoryStore.js");

const ownerId = `stage2-owner-${crypto.randomUUID()}`;

function validResult(artifactKey: string, kind = "json"): string {
  return JSON.stringify({
    status: "succeeded",
    summary: "шаг выполнен",
    artifacts: [{ key: artifactKey, kind, payload: { ok: true }, summary: "готово" }],
    output: { ok: true },
  });
}

describe("фабрика, этап 2: Pi worker и skill исполнители", () => {
  let app: FastifyInstance;
  let ownerToken: string;
  const auth = () => ({ authorization: `Bearer ${ownerToken}` });
  const post = (url: string, payload?: unknown) =>
    app.inject({ method: "POST", url, headers: auth(), payload: payload as any });

  beforeAll(async () => {
    app = await buildApp();
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, type) VALUES (?, 'Stage2 Owner', ?, '!', 'owner', 'human')`,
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

  async function publish(body: any): Promise<void> {
    expect((await post("/api/factories/templates", body)).statusCode).toBe(201);
    expect((await post(`/api/factories/${body.slug}/publish`, { version: body.version ?? 1 })).statusCode).toBe(200);
  }

  function resetMock(): void {
    mock.sessions.length = 0;
    mock.prompts.length = 0;
    mock.aborted.length = 0;
    mock.reply = null;
    mock.nextIndex = 0;
  }

  it("worker-узел: узкий systemPrompt, allowlist инструментов, конверт и JSON-результат", async () => {
    resetMock();
    const template = {
      slug: "worker-pi-test",
      version: 1,
      name: "Worker Pi",
      nodes: [
        {
          key: "work",
          kind: "worker",
          title: "Шаг",
          config: {
            instruction: "Проверь файл и верни отчёт.",
            tools: ["read", "write", "taskflow_todo", "bash"],
            model_policy: { model: "mock/model-1" },
            max_turns: 4,
          },
          output_contract: { artifact_key: "done", kind: "json" },
        },
      ],
      edges: [],
    };
    await publish(template);
    mock.reply = () => validResult("done", "json");
    const runId = (await post("/api/factories/worker-pi-test/runs", { input: { goal: "шаг" } })).json().run_id;
    expect(await processOneNode({ kinds: ["worker"] })).toBe(true);
    expect(getFactoryRun(runId)?.status).toBe("succeeded");

    expect(mock.sessions).toHaveLength(1);
    const options = mock.sessions[0];
    // Только разрешённые фабричные инструменты; taskflow_* отфильтрован.
    expect(options.tools).toEqual(["read", "write", "bash"]);
    expect(options.cwd).toBeTruthy();
    const systemPrompt = options.resourceLoader.opts.systemPrompt as string;
    expect(systemPrompt).toContain("Проверь файл и верни отчёт.");
    expect(systemPrompt).toContain("безличный worker");
    expect(systemPrompt).toContain('обязательный артефакт: key="done"');
    expect(systemPrompt).not.toContain("AGENTS.md");
    const userPrompt = mock.prompts[0];
    expect(userPrompt).toContain("Конверт узла");
    expect(userPrompt).toContain("mock/model-1");
    // Результат и артефакт сохранены.
    expect(latestNodeRunFor(runId, "work")?.status).toBe("succeeded");
    expect(listArtifacts(runId).some((a) => a.artifact_key === "done")).toBe(true);
  });

  it("коррекция в ту же сессию: сначала не JSON, потом неполный артефакт, потом валидный результат", async () => {
    resetMock();
    const template = {
      slug: "worker-fix-test",
      version: 1,
      name: "Worker Fix",
      nodes: [
        {
          key: "work",
          kind: "worker",
          title: "Шаг",
          config: {
            instruction: "Сделай шаг.",
            tools: ["read"],
            model_policy: { model: "mock/model-1" },
            max_fix_rounds: 2,
          },
          output_contract: { artifact_key: "done", kind: "json" },
        },
      ],
      edges: [],
    };
    await publish(template);
    mock.reply = (_prompt: string, index: number) => {
      if (index === 0) return "не json, болтовня";
      if (index === 1) return JSON.stringify({ status: "succeeded", summary: "без артефакта" });
      return validResult("done", "json");
    };
    const runId = (await post("/api/factories/worker-fix-test/runs", { input: {} })).json().run_id;
    expect(await processOneNode({ kinds: ["worker"] })).toBe(true);
    expect(getFactoryRun(runId)?.status).toBe("succeeded");
    // Одна сессия, три промпта: первый конверт + две коррекции.
    expect(mock.sessions).toHaveLength(1);
    expect(mock.prompts).toHaveLength(3);
    expect(mock.prompts[1]).toMatch(/не прошёл проверку|JSON/i);
    expect(mock.prompts[2]).toContain("контракт");
  });

  it("коррекция исчерпана: узел failed с понятной причиной, запуск failed", async () => {
    resetMock();
    const template = {
      slug: "worker-fail-test",
      version: 1,
      name: "Worker Fail",
      nodes: [
        {
          key: "work",
          kind: "worker",
          title: "Шаг",
          config: {
            instruction: "Сделай шаг.",
            tools: ["read"],
            model_policy: { model: "mock/model-1" },
            max_attempts: 1,
            max_fix_rounds: 0,
          },
          output_contract: { artifact_key: "done", kind: "json" },
        },
      ],
      edges: [],
    };
    await publish(template);
    mock.reply = () => "вообще не JSON";
    const runId = (await post("/api/factories/worker-fail-test/runs", { input: {} })).json().run_id;
    expect(await processOneNode({ kinds: ["worker"] })).toBe(true);
    const row = latestNodeRunFor(runId, "work")!;
    expect(row.status).toBe("failed");
    expect(row.error).toMatch(/ответ не принят|не JSON/);
    expect(getFactoryRun(runId)?.status).toBe("failed");
  });

  it("skill-узел: загружает версионированный пакет task-execute v1 и его preset инструментов", async () => {
    resetMock();
    const template = {
      slug: "skill-pi-test",
      version: 1,
      name: "Skill Pi",
      nodes: [
        {
          key: "work",
          kind: "skill",
          title: "Работа",
          config: {
            skill_id: "task-execute",
            version: 1,
            model_policy: { model: "mock/model-1" },
          },
          output_contract: { artifact_key: "result", kind: "result" },
        },
      ],
      edges: [],
    };
    await publish(template);
    mock.reply = () => validResult("result", "result");
    const runId = (await post("/api/factories/skill-pi-test/runs", { input: { goal: "сделай" } })).json().run_id;
    expect(await processOneNode({ kinds: ["skill"] })).toBe(true);
    expect(getFactoryRun(runId)?.status).toBe("succeeded");
    expect(mock.sessions).toHaveLength(1);
    const options = mock.sessions[0];
    expect(options.tools).toEqual(["read", "grep", "find", "ls", "edit", "write", "bash"]);
    expect(String(options.resourceLoader.opts.systemPrompt)).toContain("Ты исполняешь карточку TaskFlow");
    expect(listArtifacts(runId).some((a) => a.artifact_key === "result" && a.kind === "result")).toBe(true);
  });

  it("skill-узел с неизвестным навыком падает до запуска модели", async () => {
    resetMock();
    const template = {
      slug: "skill-missing-test",
      version: 1,
      name: "Skill Missing",
      nodes: [
        {
          key: "work",
          kind: "skill",
          title: "Работа",
          config: { skill_id: "nope-skill", version: 1, model_policy: { model: "mock/model-1" }, max_attempts: 1 },
          output_contract: { artifact_key: "result", kind: "result" },
        },
      ],
      edges: [],
    };
    await publish(template);
    const runId = (await post("/api/factories/skill-missing-test/runs", { input: {} })).json().run_id;
    expect(await processOneNode({ kinds: ["skill"] })).toBe(true);
    expect(mock.sessions).toHaveLength(0);
    expect(latestNodeRunFor(runId, "work")?.status).toBe("failed");
    expect(latestNodeRunFor(runId, "work")?.error).toContain("nope-skill");
  });

  it("lane=acp без агента в реестре → blocked capability, Pi-сессия не поднимается", async () => {
    resetMock();
    const template = {
      slug: "worker-acp-missing",
      version: 1,
      name: "Worker ACP missing",
      nodes: [
        {
          key: "work",
          kind: "worker",
          title: "Шаг",
          config: {
            instruction: "Сделай шаг.",
            lane: "acp",
            acp_agent_id: "nope-acp-agent",
            model_policy: { model: "mock/model-1" },
          },
          output_contract: { artifact_key: "done", kind: "json" },
        },
      ],
      edges: [],
    };
    await publish(template);
    const runId = (await post("/api/factories/worker-acp-missing/runs", { input: {} })).json().run_id;
    expect(await processOneNode({ kinds: ["worker"] })).toBe(true);
    const row = latestNodeRunFor(runId, "work")!;
    expect(row.status).toBe("blocked");
    expect(row.error).toContain("не найден в реестре");
    expect(mock.sessions).toHaveLength(0);
    expect(getFactoryRun(runId)?.status).toBe("blocked");
  });

  it("workspace_policy=task_worktree даёт рабочую папку задачи (в тестах — TEST_PROJECT_DIR)", async () => {
    const { factoryNodeWorkspace } = await import("../src/runtime/nodeContext.js");
    const ws = factoryNodeWorkspace({ id: "fr_x", task_id: "t_x" }, "task_worktree");
    expect(ws).toEqual({ kind: "task_worktree", path: process.env.TASKFLOW_TEST_PROJECT_DIR });
    const scratch = factoryNodeWorkspace({ id: "fr_x", task_id: "t_x" }, "factory_run");
    expect(scratch.kind).toBe("factory_run");
  });

  it("реестр исполнителей: skill и worker зарегистрированы по умолчанию", () => {
    expect(resolveFactoryNodeExecutor("skill")).toBeTruthy();
    expect(resolveFactoryNodeExecutor("worker")).toBeTruthy();
    // Возвращаем исходные (мок-тесты идут следом за настоящим импортом).
    const real = resolveFactoryNodeExecutor("worker");
    expect(real).toBeTruthy();
    unregisterFactoryExecutor("worker");
    registerFactoryExecutor("worker", real!);
  });
});
