// Push main с Mac из чата без карточки (владелец 20.11.2026).
import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const { hostsFile, calls } = vi.hoisted(() => ({
  hostsFile: `${process.env.TMPDIR ?? "/tmp"}/role-host-push-${process.pid}-${Date.now()}.json`,
  calls: [] as Array<{ op: string; args: any }>,
}));
vi.mock("../src/runtime/roleWorkspace.js", async (orig) => ({ ...(await orig<any>()), HOSTS_CONFIG: hostsFile }));
vi.mock("../src/host/machines.js", async (orig) => ({ ...(await orig<any>()), listMachines: () => [{ id: "mac-1", name: "macbook", revoked_at: null }] }));
vi.mock("../src/host/gateway.js", async (orig) => ({
  ...(await orig<any>()),
  isMachineOnline: () => true,
  resolveMachine: () => ({ id: "mac-1", name: "macbook", allowed_roots: ["/Users/taskflow/Projects"] }),
  runOperation: async (_m: string, op: string, args: any) => {
    calls.push({ op, args });
    return { ok: true, data: {} };
  },
}));

import db from "../src/db.js";
import { buildApp } from "../src/index.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";
import { createHostRoleTools } from "../src/runtime/hostRoleTools.js";

function bind(map: Record<string, string>) {
  db.prepare("INSERT OR IGNORE INTO machines (id,name,token_hash,token_prefix,allowed_roots,created_at) VALUES (?,?,?,?,?,datetime('now'))").run("mac-1", "mac-1", "h-mac-1", "tfh_t", "[]");
  db.prepare("UPDATE projects SET machine_id=NULL, root_path=NULL WHERE machine_id='mac-1'").run();
  for (const [id, root] of Object.entries(map)) db.prepare("UPDATE projects SET machine_id='mac-1', root_path=? WHERE id=?").run(root, id);
}

describe("taskflow_host_push: main без карточки", () => {
  const owner = `pm-owner-${Date.now()}`, ios = `pm-ios-${Date.now()}`, web = `pm-web-${Date.now()}`;
  const push = (role = "builder") => createHostRoleTools(role).find((t) => t.name === "taskflow_host_push")!;
  beforeAll(async () => {
    await buildApp(); seedRoleAccounts(db);
    db.prepare("INSERT INTO users(id,name,email,password_hash,role) VALUES(?,?,?,?,?)").run(owner, "owner", `${owner}@t`, "x", "owner");
    for (const id of [ios, web]) db.prepare("INSERT INTO projects(id,name,owner_id) VALUES(?,?,?)").run(id, id, owner);
  });
  afterAll(() => { db.prepare("DELETE FROM projects WHERE id IN (?,?)").run(ios, web); fs.rmSync(hostsFile, { force: true }); });

  it("один репозиторий на Mac: main уходит в origin без task_id", async () => {
    bind({ [ios]: "/Users/taskflow/Projects/repo" });
    calls.length = 0;
    const r: any = await (push() as any).execute("1", { branch: "main" });
    const op = calls.find((c) => c.op === "git_push")!;
    expect(op.args).toMatchObject({ repo: "/Users/taskflow/Projects/repo", branch: "main", remote: "origin" });
    expect(r.content[0].text).toContain("отправлено");
  });

  it("несколько репозиториев: без project_id отказ, с project_id — нужный", async () => {
    bind({ [ios]: "/Users/taskflow/Projects/ios", [web]: "/Users/taskflow/Projects/web" });
    await expect((push() as any).execute("1", { branch: "main" })).rejects.toThrow(/project_id/);
    calls.length = 0;
    await (push() as any).execute("2", { branch: "main", project_id: web });
    expect(calls.find((c) => c.op === "git_push")!.args.repo).toBe("/Users/taskflow/Projects/web");
  });

  it("без branch=main и без карточки — прежний отказ про task_id", async () => {
    await expect((push() as any).execute("1", {})).rejects.toThrow(/task_id/);
  });
});
