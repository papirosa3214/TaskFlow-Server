// Инженер .110 (владелец 14.10.2026): роль была заведена миграцией 144, поломки
// «Состояния системы» направлялись ей, а не роли, угаданной по тексту.
// Владелец 19.11.2026: «Состояние системы» в TaskFlow мониторит только
// работоспособность самого TaskFlow — инфраструктура .110 в него ничего не шлёт,
// роль Инженера .110 выключена, инфрапанель (mcp__infra__*) к ролям не подключается.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { allRoles } from "../src/roleRouting.js";

const here = path.dirname(fileURLToPath(import.meta.url));

describe("Роль «Инженер .110» выключена", () => {
  let app: FastifyInstance;
  beforeAll(async () => { app = await buildApp(); });
  afterAll(async () => { await app.close(); });

  it("учётка и описание роли остались, роль выключена рукой владельца", () => {
    const user = db.prepare("SELECT name, role_key, type FROM users WHERE id = 'role_infra_engineer'").get() as any;
    expect(user).toEqual({ name: "Инженер .110", role_key: "infra_engineer", type: "ai" });
    const row = db.prepare("SELECT enabled, disabled_source, prompt FROM roles WHERE key = 'infra_engineer'").get() as any;
    expect(row.enabled).toBe(0);
    // Не discovery: «Обновить» в разделе внешних агентов роль обратно не поднимет.
    expect(row.disabled_source).toBe("owner");
    // Текст роли не стираем — по нему видно, за что она отвечала.
    expect(row.prompt).toContain("Состояние системы");
  });

  it("инфрапанель к ролям не подключается", () => {
    const runtime = path.join(here, "..", "src", "runtime");
    expect(fs.existsSync(path.join(runtime, "infraPanelMcp.ts"))).toBe(false);
    const graft = fs.readFileSync(path.join(runtime, "graftMcp.ts"), "utf-8");
    expect(graft).not.toContain("connectInfraPanel");
    expect(graft).not.toContain("infra-panel");
    // Ни один инструмент ролей не приходит из инфрапанели.
    expect(allRoles().some((r) => r.key === "infra_engineer")).toBe(true);
  });
});
