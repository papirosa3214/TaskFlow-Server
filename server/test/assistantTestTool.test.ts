import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { assistantTestFilesTool } from "../src/runtime/assistantTestTool.js";

const dirs: string[] = [];

async function makeProject(script: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tf-testfiles-"));
  dirs.push(dir);
  const binDir = path.join(dir, "node_modules", ".bin");
  await mkdir(binDir, { recursive: true });
  const bin = path.join(binDir, "vitest");
  await writeFile(bin, script, "utf8");
  await chmod(bin, 0o755);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it("запускает явные тестовые файлы и возвращает сводку и log_id", async () => {
  const project = await makeProject(`#!/usr/bin/env node
const args = process.argv.slice(2);
console.log("ARGS:" + JSON.stringify(args));
console.log("Test Files  1 passed (1)");
console.log("Tests  2 passed | 1 skipped (3)");
process.exit(0);
`);
  const tool = assistantTestFilesTool();
  const res = await tool.execute("t1", {
    project_path: project,
    files: ["server/test/chatWorkCycle.test.ts"],
    max_workers: 2,
    timeout_seconds: 30,
  });
  const body = JSON.parse(res.content[0].text);
  expect(body.exit_code).toBe(0);
  expect(body.passed).toBe(2);
  expect(body.failed).toBeNull();
  expect(body.skipped).toBe(1);
  expect(body.timed_out).toBe(false);
  expect(body.log_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(body.log_path).toContain(body.log_id);
  expect(body.short_output).toContain("ARGS:");
  expect(body.short_output).toContain("chatWorkCycle.test.ts");
  expect(body.command).toContain("run");
  expect(body.command).toContain("--maxWorkers=2");
});

it("возвращает failed/exit_code при падении тестов", async () => {
  const project = await makeProject(`#!/usr/bin/env node
console.log("Tests  1 failed | 1 passed (2)");
process.exit(1);
`);
  const tool = assistantTestFilesTool();
  const body = JSON.parse((await tool.execute("t2", {
    project_path: project,
    files: ["server/test/a.test.ts"],
  })).content[0].text);
  expect(body.exit_code).toBe(1);
  expect(body.passed).toBe(1);
  expect(body.failed).toBe(1);
});

it("отклоняет небезопасные аргументы", async () => {
  const project = await makeProject(`#!/usr/bin/env node\nprocess.exit(0);\n`);
  const tool = assistantTestFilesTool();
  await expect(tool.execute("x", { project_path: project, files: ["../x.test.ts"] })).rejects.toThrow();
  await expect(tool.execute("x", { project_path: project, files: ["/abs/test.ts"] })).rejects.toThrow();
  await expect(tool.execute("x", { project_path: project, files: ["a.ts;rm -rf /"] })).rejects.toThrow();
  await expect(tool.execute("x", { project_path: "relative/path", files: ["a.test.ts"] })).rejects.toThrow("абсолютным");
  await expect(tool.execute("x", { project_path: project, files: [] })).rejects.toThrow();
  await expect(tool.execute("x", { project_path: project, files: ["a.test.ts"], max_workers: 5 })).rejects.toThrow();
  await expect(tool.execute("x", { project_path: project, files: ["a.test.ts"], timeout_seconds: 0 })).rejects.toThrow();
});

it("ошибка если vitest не найден", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tf-testfiles-empty-"));
  dirs.push(dir);
  const tool = assistantTestFilesTool();
  await expect(tool.execute("x", { project_path: dir, files: ["a.test.ts"] })).rejects.toThrow("не найден vitest");
});
