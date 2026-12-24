// Проект = реальная папка на машине (20.11.2026): machine_id и root_path обязательны при создании,
// путь репозитория для хоста читается из projects, а не из task-context-hosts.json.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { hostRepoPath, projectHostRepo } from "../src/runtime/roleWorkspace.js";
import { LOCAL_MACHINE_ID } from "../src/host/machines.js";

describe("Проект привязан к папке машины", () => {
  let app: FastifyInstance;
  let auth: { authorization: string };
  const MAC = "m-mac-test";

  beforeAll(async () => {
    process.env.TASKFLOW_REQUIRE_PROJECT_FOLDER = "1";
    app = await buildApp();
    await app.ready();
    const reg = await app.inject({ method: "POST", url: "/api/auth/register", payload: { name: "Владелец", email: "pf-owner@example.com", password: "password123" } });
    auth = { authorization: `Bearer ${reg.json().token}` };
    db.prepare("INSERT INTO machines (id,name,platform,token_hash,token_prefix,allowed_roots,created_at,online) VALUES (?,?,?,?,?,?,datetime('now'),0)")
      .run(MAC, "mac-test", "darwin", "hash-" + MAC, "tfh_test", JSON.stringify(["/Users/taskflow/Projects"]));
  });
  afterAll(async () => { delete process.env.TASKFLOW_REQUIRE_PROJECT_FOLDER; await app.close(); });

  const create = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/projects", headers: auth, payload });

  it("без machine_id и root_path — 400", async () => {
    expect((await create({ name: "Без папки" })).statusCode).toBe(400);
    expect((await create({ name: "Без пути", machine_id: MAC })).statusCode).toBe(400);
  });
  it("папка вне разрешённых корней машины — 400, неизвестная машина — 400", async () => {
    expect((await create({ name: "x", machine_id: MAC, root_path: "/etc" })).statusCode).toBe(400);
    expect((await create({ name: "x", machine_id: "нет", root_path: "/Users/taskflow/Projects/a" })).statusCode).toBe(400);
  });
  it("корректный проект создаётся, путь для хоста читается из projects", async () => {
    const r = await create({ name: "TaskFlowNativeBuild", machine_id: MAC, root_path: "/Users/taskflow/Projects/TaskFlowNativeBuild/" });
    expect(r.statusCode).toBe(200);
    const id = r.json().id as string;
    const row = db.prepare("SELECT machine_id, root_path FROM projects WHERE id=?").get(id) as any;
    expect(row).toEqual({ machine_id: MAC, root_path: "/Users/taskflow/Projects/TaskFlowNativeBuild" });
    db.prepare("INSERT INTO tasks (id,title,project_id,creator_id) VALUES ('t-pf','т',?,(SELECT id FROM users LIMIT 1))").run(id);
    expect(hostRepoPath("t-pf", MAC, false)).toBe("/Users/taskflow/Projects/TaskFlowNativeBuild");
    expect(projectHostRepo("t-pf")).toEqual({ machineId: MAC, repo: "/Users/taskflow/Projects/TaskFlowNativeBuild" });
  });
  it("проект на .110 (server-110) идёт локальным путём: хост-пути нет", async () => {
    const m = db.prepare("SELECT id FROM machines WHERE id=?").get(LOCAL_MACHINE_ID);
    expect(m).toBeTruthy();
    const r = await create({ name: "New-Todoist-t", machine_id: LOCAL_MACHINE_ID, root_path: "/home/taskflow/Projects/New-Todoist-t" });
    expect(r.statusCode).toBe(200);
    db.prepare("INSERT INTO tasks (id,title,project_id,creator_id) VALUES ('t-pf2','т',?,(SELECT id FROM users LIMIT 1))").run(r.json().id);
    expect(projectHostRepo("t-pf2")).toBeNull();
    expect(hostRepoPath("t-pf2", LOCAL_MACHINE_ID, false)).toBeNull();
  });
});
