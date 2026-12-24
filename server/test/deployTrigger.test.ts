import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noteMainPushed } from "../src/lib/deployTrigger.js";

// Метка для сторожа выкладки: событие вместо опроса (владелец 30.11.2026).
describe("метка «в main ушёл коммит»", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-trigger-"));
  const trigger = path.join(dir, "trigger");
  afterEach(() => { try { fs.rmSync(trigger, { force: true }); } catch { /* нет файла */ } });

  it("пуш в main из origin ставит метку", () => {
    process.env.TASKFLOW_DEPLOY_STATE = dir;
    noteMainPushed("main", "origin");
    expect(fs.existsSync(trigger)).toBe(true);
  });

  it("ветка роли и зеркало github метку не ставят", () => {
    process.env.TASKFLOW_DEPLOY_STATE = dir;
    noteMainPushed("roles/abc", "origin");
    noteMainPushed("main", "github");
    expect(fs.existsSync(trigger)).toBe(false);
  });

  it("без прав на каталог пуш не падает", () => {
    process.env.TASKFLOW_DEPLOY_STATE = "/proc/невозможно/записать";
    expect(() => noteMainPushed("main", "origin")).not.toThrow();
  });

  it("каталог создаётся сам", () => {
    const nested = path.join(dir, "a", "b");
    process.env.TASKFLOW_DEPLOY_STATE = nested;
    noteMainPushed("main", "origin");
    expect(fs.existsSync(path.join(nested, "trigger"))).toBe(true);
  });
});
