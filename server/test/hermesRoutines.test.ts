// Рутины Гермеса: чтение его журнала рутин и история прогонов.
//
// Живого Гермеса тесты не трогают: HERMES_HOME — временный каталог,
// HERMES_BIN — подставной скрипт, который просто записывает свои аргументы.
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
  HERMES_ROUTINE_ACTIONS,
  hermesCronRule,
  hermesEditArgs,
  hermesIntervalMinutes,
  hermesOccurrences,
  listHermesRuns,
  parseHermesRoutinePatch,
  readHermesJob,
  presentHermesRoutine,
  readHermesJobs,
  runHermesRoutineAction,
  runHermesRoutineEdit,
} from "../src/routes/hermesRoutines.js";

let home = "";

function writeJobs(jobs: unknown[]) {
  fs.mkdirSync(path.join(home, "cron"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "cron", "jobs.json"),
    JSON.stringify({ jobs, updated_at: "2026-12-08T00:00:00Z" }),
  );
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-home-"));
  process.env.HERMES_HOME = home;
});

afterEach(() => {
  delete process.env.HERMES_HOME;
  delete process.env.HERMES_BIN;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("readHermesJobs", () => {
  it("без файла рутин отвечает available:false, а не падает", () => {
    expect(readHermesJobs()).toEqual({ available: false, routines: [] });
  });

  it("отдаёт рутины в готовом для клиента виде", () => {
    writeJobs([
      {
        id: "bc4acca7bc30",
        name: "Chief of Staff: Morning brief",
        schedule: "0 8 * * 1-5",
        schedule_display: "0 8 * * 1-5",
        timezone: "Europe/Moscow",
        enabled: false,
        state: "paused",
        paused_at: "2026-12-08T10:00:00+03:00",
        paused_reason: "владелец остановил",
        next_run_at: "2026-12-02T08:00:00+03:00",
        deliver: "local",
        repeat: "∞",
      },
      { id: "63e09bed2ab5", name: "Дайджест", schedule: "0 9 * * 1", state: "scheduled", enabled: true },
    ]);

    const { available, routines } = readHermesJobs();
    expect(available).toBe(true);
    expect(routines).toHaveLength(2);
    expect(routines[0]).toMatchObject({
      id: "bc4acca7bc30",
      name: "Chief of Staff: Morning brief",
      paused: true,
      paused_reason: "владелец остановил",
      next_run_at: "2026-12-02T08:00:00+03:00",
      deliver: "local",
    });
    expect(routines[1]).toMatchObject({ id: "63e09bed2ab5", paused: false, enabled: true });
  });

  it("пропускает записи без идентификатора", () => {
    writeJobs([{ name: "без id" }, { id: "abcdef123456", name: "нормальная" }]);
    expect(readHermesJobs().routines.map((routine) => routine.id)).toEqual(["abcdef123456"]);
  });
});

describe("presentHermesRoutine", () => {
  it("считает рутину на паузе по state, paused_at и enabled", () => {
    expect(presentHermesRoutine({ id: "a1b2c3d4e5f6", state: "paused" }).paused).toBe(true);
    expect(presentHermesRoutine({ id: "a1b2c3d4e5f6", paused_at: "2026-12-08T00:00:00Z" }).paused).toBe(true);
    expect(presentHermesRoutine({ id: "a1b2c3d4e5f6", enabled: false }).paused).toBe(true);
    expect(presentHermesRoutine({ id: "a1b2c3d4e5f6", enabled: true, state: "scheduled" }).paused).toBe(false);
  });

  it("не выдумывает поля: отсутствующие строки становятся null", () => {
    const routine = presentHermesRoutine({ id: "a1b2c3d4e5f6" });
    expect(routine.timezone).toBeNull();
    expect(routine.last_error).toBeNull();
    expect(routine.name).toBe("");
  });
});

describe("listHermesRuns", () => {
  it("без журнала прогонов отдаёт пустую историю", () => {
    expect(listHermesRuns("bc4acca7bc30", 50)).toEqual([]);
  });

  it("читает durable-журнал: свежие прогоны первыми", () => {
    const file = path.join(home, "cron", "executions.db");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file);
    db.exec(`CREATE TABLE executions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT, source TEXT, status TEXT,
      claimed_at TEXT, started_at TEXT, finished_at TEXT, error TEXT, scheduled_instant TEXT)`);
    const insert = db.prepare(
      "INSERT INTO executions (job_id, source, status, claimed_at, finished_at, error, scheduled_instant) VALUES (?,?,?,?,?,?,?)",
    );
    insert.run("bc4acca7bc30", "cron", "failed", "2026-12-08T05:00:00Z", "2026-12-08T05:01:00Z", "таймаут", "2026-12-08T05:00:00Z");
    insert.run("bc4acca7bc30", "manual", "completed", "2026-12-08T06:00:00Z", "2026-12-08T06:02:00Z", null, null);
    insert.run("other-job-1", "cron", "completed", null, null, null, null);
    db.close();

    const runs = listHermesRuns("bc4acca7bc30", 50);
    expect(runs.map((run) => run.status)).toEqual(["completed", "failed"]);
    expect(runs.every((run) => typeof run.id === "string" && run.id.length > 0)).toBe(true);
    expect(runs[1]).toMatchObject({ source: "cron", error: "таймаут" });
  });
});

describe("runHermesRoutineAction", () => {
  it("зовёт CLI Гермеса с действием и идентификатором", async () => {
    const log = path.join(home, "calls.log");
    const stub = path.join(home, "hermes-stub.sh");
    fs.writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\n`, { mode: 0o755 });
    process.env.HERMES_BIN = stub;

    await runHermesRoutineAction("bc4acca7bc30", "pause");
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["cron", "pause", "bc4acca7bc30"]);

    await runHermesRoutineAction("bc4acca7bc30", "run");
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["cron", "run", "bc4acca7bc30"]);
  });

  it("разрешены только пауза, возобновление и запуск", () => {
    expect([...HERMES_ROUTINE_ACTIONS]).toEqual(["pause", "resume", "run"]);
  });
});

describe("parseHermesRoutinePatch", () => {
  it("оставляет только известные поля и обрезает пробелы", () => {
    const parsed = parseHermesRoutinePatch({ name: "  Бриф  ", schedule: "0 8 * * 1-5" });
    expect(parsed).toEqual({ patch: { name: "Бриф", schedule: "0 8 * * 1-5" } });
  });

  it("отказывает неизвестному полю, пустым строкам и не строке", () => {
    expect(parseHermesRoutinePatch({ model: "x" })).toMatchObject({ error: expect.stringContaining("model") });
    expect(parseHermesRoutinePatch({ name: "   " })).toMatchObject({ error: expect.stringContaining("пустым") });
    expect(parseHermesRoutinePatch({ name: 42 })).toMatchObject({ error: expect.stringContaining("строкой") });
    expect(parseHermesRoutinePatch({ prompt: "x".repeat(20_001) })).toMatchObject({
      error: expect.stringContaining("длиннее"),
    });
  });

  it("пустой объект даёт пустую правку — маршрут ответит «нечего менять»", () => {
    expect(parseHermesRoutinePatch({})).toEqual({ patch: {} });
  });
});

describe("hermesEditArgs", () => {
  it("собирает аргументы CLI по полям правки", () => {
    expect(hermesEditArgs("bc4acca7bc30", { name: "Бриф", schedule: "0 8 * * *" })).toEqual([
      "cron",
      "edit",
      "bc4acca7bc30",
      "--name",
      "Бриф",
      "--schedule",
      "0 8 * * *",
    ]);
    expect(hermesEditArgs("bc4acca7bc30", { prompt: "Новый текст", timezone: "Europe/Moscow" })).toEqual([
      "cron",
      "edit",
      "bc4acca7bc30",
      "--prompt",
      "Новый текст",
      "--timezone",
      "Europe/Moscow",
    ]);
  });

  it("правка через CLI доходит до бинарника", async () => {
    const log = path.join(home, "edit.log");
    const stub = path.join(home, "hermes-stub.sh");
    fs.writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\n`, { mode: 0o755 });
    process.env.HERMES_BIN = stub;

    await runHermesRoutineEdit("bc4acca7bc30", { schedule: "every 2h" });
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual([
      "cron",
      "edit",
      "bc4acca7bc30",
      "--schedule",
      "every 2h",
    ]);
  });
});

describe("readHermesJob", () => {
  it("отдаёт рутину с промптом по идентификатору", () => {
    writeJobs([{ id: "bc4acca7bc30", name: "Бриф", prompt: "Собери бриф" }]);
    expect(readHermesJob("bc4acca7bc30")).toMatchObject({ name: "Бриф", prompt: "Собери бриф" });
  });

  it("неизвестный идентификатор и отсутствие файла дают null", () => {
    writeJobs([{ id: "bc4acca7bc30" }]);
    expect(readHermesJob("000000000000")).toBeNull();
  });
});

function routine(overrides: Record<string, unknown> = {}) {
  return presentHermesRoutine({
    id: "bc4acca7bc30",
    name: "Утренний бриф",
    schedule: "0 9 * * *",
    schedule_display: "0 9 * * *",
    timezone: "Europe/Moscow",
    enabled: true,
    state: "scheduled",
    ...overrides,
  });
}

describe("hermesIntervalMinutes", () => {
  it("понимает интервал в минутах, часах и днях", () => {
    expect(hermesIntervalMinutes("15m")).toBe(15);
    expect(hermesIntervalMinutes("every 2h")).toBe(120);
    expect(hermesIntervalMinutes("1d")).toBe(1440);
  });

  it("не выдумывает интервал из cron и мусора", () => {
    expect(hermesIntervalMinutes("0 8 * * 1-5")).toBeNull();
    expect(hermesIntervalMinutes("всякое")).toBeNull();
  });
});

describe("hermesCronRule", () => {
  it("разбирает ежедневный и будний cron", () => {
    expect(hermesCronRule("0 9 * * *")).toEqual({ minute: 0, hours: [9], weekdays: null });
    expect(hermesCronRule("30 8 * * 1-5")).toEqual({ minute: 30, hours: [8], weekdays: [1, 2, 3, 4, 5] });
  });

  it("не берётся за то, что не поддерживает", () => {
    expect(hermesCronRule("0 9 1 * *")).toBeNull();
    expect(hermesCronRule("*/15 * * * *")).toBeNull();
    expect(hermesCronRule("0 9 * *")).toBeNull();
  });
});

describe("hermesOccurrences", () => {
  const from = new Date("2026-12-14T00:00:00Z"); // понедельник
  const until = new Date("2026-12-17T00:00:00Z");

  it("ежедневная рутина даёт по вхождению на день в зоне рутины", () => {
    const list = hermesOccurrences(from, until, [routine()]);
    expect(list.map((item) => item.run_at)).toEqual([
      "2026-12-14T06:00:00.000Z",
      "2026-12-15T06:00:00.000Z",
      "2026-12-16T06:00:00.000Z",
    ]);
    expect(list[0]).toMatchObject({
      schedule_id: "hermes:bc4acca7bc30",
      title: "Утренний бриф",
      status: "scheduled",
      task_id: null,
    });
  });

  it("будни пропускают субботу и воскресенье", () => {
    const week = hermesOccurrences(new Date("2026-12-18T00:00:00Z"), new Date("2026-12-22T00:00:00Z"), [
      routine({ schedule: "0 9 * * 1-5", schedule_display: "0 9 * * 1-5" }),
    ]);
    expect(week.map((item) => item.run_at)).toEqual([
      "2026-12-18T06:00:00.000Z",
      "2026-12-21T06:00:00.000Z",
    ]);
  });

  it("рутина на паузе в календарь не попадает", () => {
    expect(hermesOccurrences(from, until, [routine({ paused_at: "2026-12-01T00:00:00Z" })])).toEqual([]);
  });

  it("интервал шагает от ближайшего запуска", () => {
    const list = hermesOccurrences(from, until, [
      routine({
        schedule: "every 6h",
        schedule_display: "every 6h",
        next_run_at: "2026-12-14T03:00:00Z",
      }),
    ]);
    expect(list.map((item) => item.run_at)).toEqual([
      "2026-12-14T03:00:00.000Z",
      "2026-12-14T09:00:00.000Z",
      "2026-12-14T15:00:00.000Z",
      "2026-12-14T21:00:00.000Z",
      "2026-12-15T03:00:00.000Z",
      "2026-12-15T09:00:00.000Z",
      "2026-12-15T15:00:00.000Z",
      "2026-12-15T21:00:00.000Z",
      "2026-12-16T03:00:00.000Z",
      "2026-12-16T09:00:00.000Z",
      "2026-12-16T15:00:00.000Z",
      "2026-12-16T21:00:00.000Z",
    ]);
  });
});

describe("readHermesJobs: что сейчас выполняется", () => {
  it("помечает рутину, у которой прогон в статусе running", () => {
    writeJobs([{ id: "bc4acca7bc30", name: "Бриф", enabled: true, state: "scheduled" }]);
    const file = path.join(home, "cron", "executions.db");
    const db = new Database(file);
    db.exec(`CREATE TABLE executions (id TEXT PRIMARY KEY, job_id TEXT, source TEXT, status TEXT,
      claimed_at TEXT, started_at TEXT, finished_at TEXT, error TEXT, scheduled_instant TEXT)`);
    db.prepare("INSERT INTO executions (id, job_id, status) VALUES (?,?,?)").run("run-1", "bc4acca7bc30", "running");
    db.close();

    expect(readHermesJobs().routines[0].running).toBe(true);
  });

  it("завершённый прогон рутину работающей не делает", () => {
    writeJobs([{ id: "bc4acca7bc30", enabled: true, state: "scheduled" }]);
    const file = path.join(home, "cron", "executions.db");
    const db = new Database(file);
    db.exec(`CREATE TABLE executions (id TEXT PRIMARY KEY, job_id TEXT, source TEXT, status TEXT,
      claimed_at TEXT, started_at TEXT, finished_at TEXT, error TEXT, scheduled_instant TEXT)`);
    db.prepare("INSERT INTO executions (id, job_id, status) VALUES (?,?,?)").run("run-2", "bc4acca7bc30", "completed");
    db.close();

    expect(readHermesJobs().routines[0].running).toBe(false);
  });
});
