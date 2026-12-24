// Просмотр файлов проекта: корень — projects.root_path, выход наружу запрещён (20.11.2026).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { safeRelative } from "../src/routes/projectFiles.js";

describe("Файлы проекта (просмотр)", () => {
  let app: FastifyInstance; let auth: { authorization: string }; let pid: string; let dir: string;
  beforeAll(async () => {
    app = await buildApp(); await app.ready();
    const reg = await app.inject({ method: "POST", url: "/api/auth/register", payload: { name: "В", email: "pfiles@example.com", password: "password123" } });
    auth = { authorization: `Bearer ${reg.json().token}` };
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfiles-")); fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "a.txt"), "привет"); fs.writeFileSync(path.join(dir, "sub", "b.md"), "# b");
    fs.writeFileSync(path.join(dir, "bin.dat"), Buffer.from([1, 0, 2]));
    fs.symlinkSync("/etc/hosts", path.join(dir, "evil"));
    pid = (await app.inject({ method: "POST", url: "/api/projects", headers: auth, payload: { name: "pf" } })).json().id;
    db.prepare("UPDATE projects SET machine_id='server-110', root_path=? WHERE id=?").run(dir, pid);
  });
  afterAll(async () => { fs.rmSync(dir, { recursive: true, force: true }); await app.close(); });
  const get = (u: string) => app.inject({ method: "GET", url: u, headers: auth });

  it("safeRelative режет выход наружу", () => {
    expect(safeRelative("../x")).toBeNull(); expect(safeRelative("/etc")).toBeNull(); expect(safeRelative("a/../../x")).toBeNull();
    expect(safeRelative("")).toBe(""); expect(safeRelative("a/b/")).toBe("a/b");
  });
  it("список корня: папки первыми", async () => {
    const r = await get(`/api/projects/${pid}/files`);
    expect(r.statusCode).toBe(200);
    const names = r.json().entries.map((e: any) => e.name);
    expect(names[0]).toBe("sub"); expect(names).toContain("a.txt");
  });
  it("вложенная папка и файл", async () => {
    expect((await get(`/api/projects/${pid}/files?path=sub`)).json().entries[0].path).toBe("sub/b.md");
    expect((await get(`/api/projects/${pid}/file?path=a.txt`)).json()).toMatchObject({ text: "привет", binary: false });
    expect((await get(`/api/projects/${pid}/file?path=bin.dat`)).json()).toMatchObject({ binary: true, text: null });
  });
  it("выход за корень и симлинк наружу — отказ", async () => {
    expect((await get(`/api/projects/${pid}/files?path=..`)).statusCode).toBe(400);
    expect((await get(`/api/projects/${pid}/file?path=../x`)).statusCode).toBe(400);
    expect((await get(`/api/projects/${pid}/file?path=evil`)).statusCode).toBe(400);
  });
  it("проект без папки — 409", async () => {
    const p2 = (await app.inject({ method: "POST", url: "/api/projects", headers: auth, payload: { name: "nofolder" } })).json().id;
    expect((await get(`/api/projects/${p2}/files`)).statusCode).toBe(409);
  });
});
