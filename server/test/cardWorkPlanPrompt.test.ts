import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import "../src/runtime/inProcessRun.js";
import { ensureRoleHome } from "../src/runtime/roleHome.js";

const capture = vi.hoisted(() => ({ mode: "", prompt: "", description: "", summaryPrompt: "", summaryAnswer: "" }));

vi.mock("@earendil-works/pi-coding-agent", async (orig) => ({
  ...(await orig<typeof import("@earendil-works/pi-coding-agent")>()),
  createAgentSession: async (options: any) => {
    const planTool = "taskflow_work_plan";
    const tools = new Map<string, any>(options.customTools.map((t: any) => [t.name, t]));
    const agent = { state: { tools: [] as any[] } };
    const state = { messages: [] as any[] };
    return { session: {
      agent,
      state,
      subscribe: () => () => {},
      abort: async () => {},
      dispose: () => {},
      setActiveToolsByName(names: string[]) {
        agent.state.tools = names.flatMap(name => {
          const tool = tools.get(name);
          if (!tool || name === planTool && capture.mode === "inactive") return [];
          if (name === planTool && capture.mode === "replaced") return [{...tool, description:"Alternate plan schema"}];
          return [tool];
        });
      },
      prompt: async (text: string) => {
        if (capture.prompt) {
          if (capture.mode === "summary") {
            capture.summaryPrompt = text;
            if (capture.summaryAnswer) state.messages.push({role:"assistant", content:[{type:"text",text:capture.summaryAnswer}]});
          }
          return;
        }
        capture.prompt = text;
        capture.description = agent.state.tools.find(t => t.name === planTool)?.description ?? "";
      },
    }};
  },
}));

vi.mock("../src/runtime/PiRuntimeAdapter.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runtime/PiRuntimeAdapter.js")>();
  return {
    ...actual,
    getModelRuntime: async () => ({ getModel: (_p: string, id: string) => ({ id, provider: "minimax" }) }),
  };
});

vi.mock("../src/lib/memorySkillsJev.js", async (orig) => ({
  ...(await orig<typeof import("../src/lib/memorySkillsJev.js")>()), selectSkillsByJev: async () => null,
}));
vi.mock("../src/runtime/graftMcp.js", async (orig) => ({
  ...(await orig<typeof import("../src/runtime/graftMcp.js")>()), connectRoleMcp: async () => ({tools:[],close:async()=>{}}),
}));
vi.mock("../src/runtime/composioRuntime.js", async (orig) => ({
  ...(await orig<typeof import("../src/runtime/composioRuntime.js")>()), connectRoleComposio: async () => ({tools:[],close:async()=>{}}),
}));


const { buildApp } = await import("../src/index.js");
const { default: db } = await import("../src/db.js");
const { seedRoleAccounts } = await import("./helpers/seedOwner.js");
const { taskflowTools, runRoleInProcess } = await import("../src/runtime/inProcessRun.js");
const { applyOverride, revision } = await import("../src/lib/roleContextResolver.js");
const { WORK_PLAN_INSTRUCTION } = await import("../src/lib/subtaskWorkPlan.js");

const role = "builder";
const key = "tool.runtime.taskflow_work_plan";
let app: Awaited<ReturnType<typeof buildApp>>;
let ownerId: string;

beforeAll(async () => {
  app = await buildApp();
  seedRoleAccounts(db);
  ownerId = (db.prepare("SELECT id FROM users WHERE role='owner' LIMIT 1").get() as {id:string}).id;
  fs.writeFileSync(path.join(ensureRoleHome(role).dir,"ROLE.md"), "Diagnostic role");
});

afterAll(async () => { await app?.close(); });

it.each(["default", "override", "inactive", "replaced"])("MAK-247: route plan instruction exactly once (%s)", async mode => {
  Object.assign(capture, {mode, prompt:"", description:""});
  const taskId = crypto.randomUUID(), subtaskId = crypto.randomUUID();
  db.prepare("INSERT INTO tasks (id,title,creator_id,status,assignee_id,dispatched_role,ready_for_pickup) VALUES (?, 'MAK-247 diagnostic card', ?, 'active', 'role_builder', 'builder', 1)").run(taskId,ownerId);
  db.prepare("INSERT INTO subtasks (id,task_id,title,position) VALUES (?, ?, 'Сделать', 1)").run(subtaskId,taskId);
  const marker = "MAK247_TEST_OWNER_OVERRIDE";
  if (mode === "override" || mode === "replaced") {
    taskflowTools(role,null,taskId,subtaskId);
    applyOverride({scope:"role",roleKey:role,layer:key,text:marker,action:"set",expectedVersion:revision("role",role,key),sourceKind:"file",sourceRef:"test",createdBy:ownerId});
  }
  try {
    const run = await runRoleInProcess({taskId,role,subtaskId,durableHandoff:true,cwd:ensureRoleHome(role).workspace});
    await run.completion;
    expect(capture.prompt).toContain("MAK-247 diagnostic card");
    const rule = mode === "override" || mode === "replaced" ? marker : WORK_PLAN_INSTRUCTION;
    if (mode === "default" || mode === "override") {
      expect(capture.description).toContain(rule);
      expect(capture.prompt).not.toContain(rule);
    } else {
      expect(capture.description).toBe(mode === "inactive" ? "" : "Alternate plan schema");
      expect(capture.prompt).toContain(rule);
    }
  } finally {
    db.prepare("DELETE FROM role_context_overrides WHERE scope='role' AND role_key=? AND layer=?").run(role,key);
    db.prepare("DELETE FROM role_context_overrides_history WHERE scope='role' AND role_key=? AND layer=?").run(role,key);
  }
});


it.each([true, false])("MAK-248: a stopped slot keeps its snapshot (model response=%s)", async withAnswer => {
  const marker = "Проверено целевым тестом";
  Object.assign(capture,{mode:"summary",prompt:"",description:"",summaryPrompt:"",
    summaryAnswer:withAnswer ? "Сделано: "+marker+"\nСледующий шаг: Проверить выкладку" : ""});
  const taskId=crypto.randomUUID(), subtaskId=crypto.randomUUID();
  db.prepare("INSERT INTO tasks (id,title,creator_id,status,assignee_id,dispatched_role,ready_for_pickup) VALUES (?, 'MAK-248 stopped card', ?, 'active', 'role_builder', 'builder', 1)").run(taskId,ownerId);
  db.prepare("INSERT INTO subtasks (id,task_id,title,position) VALUES (?, ?, 'Сделать', 1)").run(subtaskId,taskId);
  const { getSetting, setSetting } = await import("../src/lib/serverSettings.js");
  const original = getSetting("slot_stop_summary");
  setSetting("slot_stop_summary", true, ownerId);
  try {
    const run=await runRoleInProcess({taskId,role,subtaskId,durableHandoff:true,cwd:ensureRoleHome(role).workspace});
    await run.completion;
    expect(capture.summaryPrompt).toContain("без инструментов");
    expect(capture.summaryPrompt).not.toMatch(/максимум 8 строк|без рассуждений|напиши «Блок: нет»/);
    for(const field of ["Сделано","Осталось","Блок","Следующий шаг","Артефакты"])
      expect(capture.summaryPrompt).toContain(field+":");
    const rows=db.prepare("SELECT * FROM slot_work_snapshots WHERE subtask_id=?").all(subtaskId);
    expect(JSON.stringify(rows)).toContain(withAnswer ? marker : "ход остановлен без резюме роли");
  } finally {setSetting("slot_stop_summary", original, ownerId);}
});
