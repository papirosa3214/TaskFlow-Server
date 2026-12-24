// Владелец 19.11.2026: «Состояние системы» в TaskFlow мониторит только
// работоспособность самого TaskFlow. Инфраструктура .110 в него ничего не
// шлёт — заявки из inbox/<день>/_diagnostic/*.json больше не превращаются в
// карточки. Этот файл и есть RED→GREEN: на прежнем коде тикет создавал
// задачу и переименовывался, теперь не происходит ни того, ни другого.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import db from "../src/db.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-triage-off-"));
const previous = process.env.TASKFLOW_NOTIF_ROOT;
let startWatcher: typeof import("../src/lib/inboxTriageWatcher.js").startInboxTriageWatcher;
const day = path.join(root, "inbox", "2026-11-19");
const diag = path.join(day, "_diagnostic");
const ticket = path.join(diag, "120000-bge-gpu-watch.json");

beforeAll(async () => {
  process.env.TASKFLOW_NOTIF_ROOT = root;
  fs.mkdirSync(diag, { recursive: true });
  fs.writeFileSync(
    ticket,
    JSON.stringify({
      ts: "2026-11-19T12:00:00",
      source: "bge-gpu-watch",
      title: "Эмбеддер отвечает 502",
      triage_lines: ["эмбеддер: НЕ ОТВЕЧАЕТ"],
      full_text: "эмбеддер: НЕ ОТВЕЧАЕТ",
      status: "pending",
      dry_run: false,
    }),
    "utf-8",
  );
  fs.writeFileSync(path.join(day, "120000-bge-gpu-watch.md"), "# Эмбеддер\n", "utf-8");
  db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, created_at TEXT, task_intake_mode TEXT);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, description TEXT, priority INTEGER, creator_id TEXT, status TEXT, agent_state TEXT, parent_id TEXT, project_id TEXT, service_hidden INTEGER, incident_key TEXT, archived_at TEXT, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE notifications (id TEXT, user_id TEXT, type TEXT, task_id TEXT, text TEXT, actor_id TEXT, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE task_events (id TEXT, task_id TEXT, actor_id TEXT, kind TEXT, field TEXT, from_value TEXT, to_value TEXT, created_at TEXT DEFAULT (datetime('now')));`);
  startWatcher = (await import("../src/lib/inboxTriageWatcher.js")).startInboxTriageWatcher;
});

afterAll(() => {
  if (previous === undefined) delete process.env.TASKFLOW_NOTIF_ROOT;
  else process.env.TASKFLOW_NOTIF_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("разбор файловых заявок .110 выключен", () => {
  it("тикет в _diagnostic не создаёт задачу и остаётся на месте", async () => {
    const stop = startWatcher();
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 1500));
      expect(db.prepare("SELECT count(*) n FROM tasks").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT count(*) n FROM notifications").get()).toEqual({ n: 0 });
      expect(fs.existsSync(ticket)).toBe(true);
    } finally {
      stop();
    }
  });
});
