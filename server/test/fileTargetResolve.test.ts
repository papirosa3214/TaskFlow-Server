// Файл по пути из ответа роли: резолв по известным корням и чтение (владелец 01.12.2026).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { knownRoots, relativeInside, resolveFileTarget } from "../src/lib/fileTargetResolve.js";

describe("Файл по пути из ответа роли", () => {
  let app: FastifyInstance; let auth: { authorization: string }; let pid: string; let dir: string; let outside: string;
  beforeAll(async () => {
    app = await buildApp(); await app.ready();
    const reg = await app.inject({ method: "POST", url: "/api/auth/register", payload: { name: "В", email: "fresolve@example.com", password: "password123" } });
    auth = { authorization: `Bearer ${reg.json().token}` };
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresolve-")); fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(dir, "bin.dat"), Buffer.from([1, 0, 2]));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "foutside-"));
    fs.writeFileSync(path.join(outside, "secret.txt"), "чужое");
    pid = (await app.inject({ method: "POST", url: "/api/projects", headers: auth, payload: { name: "fr" } })).json().id;
    db.prepare("UPDATE projects SET machine_id='server-110', root_path=? WHERE id=?").run(dir, pid);
  });
  afterAll(async () => {
    fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true });
    await app.close();
  });
  const get = (u: string) => app.inject({ method: "GET", url: u, headers: auth });

  it("относительный путь проекта резолвится в пару проект+путь", () => {
    expect(relativeInside(dir, `${dir}/src/a.ts`)).toBe("src/a.ts");
    expect(relativeInside(dir, outside)).toBeNull();
    const r = resolveFileTarget(`${dir}/src/a.ts`, knownRoots([{ id: pid, root_path: dir }]));
    expect(r).toMatchObject({ kind: "project", projectId: pid, relative: "src/a.ts" });
  });

  it("абсолютный путь внутри проекта — маршрут проекта", async () => {
    const r = await get(`/api/files/resolve?path=${encodeURIComponent(`${dir}/src/a.ts:12`)}`);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ kind: "project", project_id: pid, path: "src/a.ts", name: "a.ts" });
  });

  it("чтение проекта идёт маршрутом проекта, /api/files/text отказывает", async () => {
    expect((await get(`/api/projects/${pid}/file?path=src/a.ts`)).json()).toMatchObject({ text: "export const a = 1;\n" });
    expect((await get(`/api/files/text?path=${encodeURIComponent("src/a.ts")}`)).json().error).toContain("маршрутом проекта");
  });

  it("файл вне известных папок не разрешается", async () => {
    const r = await get(`/api/files/resolve?path=${encodeURIComponent(`${outside}/secret.txt`)}`);
    expect(r.statusCode).toBe(404);
    expect((await get(`/api/files/text?path=${encodeURIComponent(`${outside}/secret.txt`)}`)).statusCode).toBe(404);
  });

  it("выход за корень через .. отказывается", async () => {
    expect((await get(`/api/files/resolve?path=${encodeURIComponent("../secret.txt")}`)).statusCode).toBe(404);
  });
});
