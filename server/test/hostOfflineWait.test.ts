// Машина проекта офлайн — задача ждёт в очереди, а не падает (20.11.2026).
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { hostOfflineWait } from "../src/runtime/roleHost.js";

describe("Ожидание офлайн-машины проекта", () => {
  const owner = "ow-" + Date.now(), pid = "p-" + Date.now(), local = "pl-" + Date.now();
  beforeAll(async () => {
    await buildApp();
    db.prepare("INSERT INTO users(id,name,email,password_hash,role) VALUES(?,?,?,?,?)").run(owner, "o", owner + "@t", "x", "owner");
    db.prepare("INSERT OR IGNORE INTO machines (id,name,token_hash,token_prefix,allowed_roots,created_at) VALUES ('mac-w','mac-w','h-w','tfh_t','[]',datetime('now'))").run();
    db.prepare("INSERT OR IGNORE INTO machines (id,name,token_hash,token_prefix,allowed_roots,created_at,revoked_at) VALUES ('mac-rev','mac-rev','h-r','tfh_t','[]',datetime('now'),datetime('now'))").run();
    db.prepare("INSERT INTO projects(id,name,owner_id,machine_id,root_path) VALUES(?,?,?,?,?)").run(pid, "ios", owner, "mac-w", "/Users/x/ios");
    db.prepare("INSERT INTO projects(id,name,owner_id,machine_id,root_path) VALUES(?,?,?,?,?)").run(local, "srv", owner, "server-110", "/home/taskflow/Projects/x");
    for (const [t, p] of [["tw-1", pid], ["tw-2", local]]) db.prepare("INSERT INTO tasks(id,title,creator_id,project_id) VALUES(?,?,?,?)").run(t, t, owner, p);
  });
  it("проект на офлайн-маке — причина ожидания", () => {
    expect(hostOfflineWait("tw-1", "builder")).toMatch(/mac-w.*офлайн/);
  });
  it("проект на .110 — ждать нечего", () => {
    expect(hostOfflineWait("tw-2", "builder")).toBeNull();
  });
  it("отозванная машина — не ожидание, а ошибка настройки", () => {
    db.prepare("UPDATE projects SET machine_id='mac-rev' WHERE id=?").run(pid);
    expect(hostOfflineWait("tw-1", "builder")).toBeNull();
  });
});
