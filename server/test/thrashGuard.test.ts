import { describe, expect, it } from "vitest";
import { ThrashGuard, isFullTestRun, isOneByOneRead, isResearchTool, isSingleBashStep, stepDigest } from "../src/runtime/thrashGuard.js";

// Владелец 23.10.2026: роль, которая повторяет один и тот же вызов или крутит
// только чтения без единого изменения, должна получить указание в свой же ход.

const read = (tool: string, args: unknown = {}) => ({ tool, args, argsDigest: stepDigest(args) });

describe("сторож топтания", () => {
  it("третий одинаковый вызов даёт указание, первые два — нет", () => {
    const guard = new ThrashGuard();
    expect(guard.observe(read("mcp_files_read", { path: "Foo.swift" }))).toBeNull();
    expect(guard.observe(read("mcp_files_read", { path: "Foo.swift" }))).toBeNull();
    const nudge = guard.observe(read("mcp_files_read", { path: "Foo.swift" }));
    expect(nudge).toContain("Повтор 3 раз");
    expect(guard.firedCount).toBe(1);
  });

  it("разные аргументы того же инструмента — не повтор", () => {
    const guard = new ThrashGuard();
    for (let i = 0; i < 5; i += 1) {
      expect(guard.observe(read("taskflow_host_bash", { command: `sed -n '${i},${i + 10}p' File.swift; grep -n x Other${i}.swift` }))).toBeNull();
    }
    expect(guard.firedCount).toBe(0);
  });

  it("серия только чтений без изменений даёт указание, изменение сбрасывает серию", () => {
    const guard = new ThrashGuard({ readStreakLimit: 4 });
    expect(guard.observe(read("read", { path: "a" }))).toBeNull();
    expect(guard.observe(read("grep", { q: "b" }))).toBeNull();
    expect(guard.observe(read("ls", { p: "." }))).toBeNull();
    const nudge = guard.observe(read("find", { n: "c" }));
    expect(nudge).toContain("Разведка → скрипт!");

    const guard2 = new ThrashGuard({ readStreakLimit: 4 });
    guard2.observe(read("read", { path: "a" }));
    guard2.observe(read("read", { path: "b" }));
    guard2.observe(read("edit", { path: "Sources/A.swift" }));
    guard2.observe(read("read", { path: "c" }));
    guard2.observe(read("read", { path: "d" }));
    expect(guard2.firedCount).toBe(0);
  });

  it("после срабатывания сторож молчит несколько шагов", () => {
    const guard = new ThrashGuard();
    for (let i = 0; i < 3; i += 1) guard.observe(read("ls", { p: "/" }));
    expect(guard.firedCount).toBe(1);
    for (let i = 0; i < 3; i += 1) {
      expect(guard.observe(read("ls", { p: "/" }))).toBeNull();
    }
  });

  it("шесть разных чтений подряд дают указание, запись сбрасывает серию", () => {
    const guard = new ThrashGuard();
    for (let i = 1; i < 6; i += 1) {
      expect(guard.observe(read("read", { path: `file-${i}.txt` }))).toBeNull();
    }
    const nudge = guard.observe(read("read", { path: "file-6.txt" }));
    expect(nudge).toContain("Разведка → скрипт!");

    const reset = new ThrashGuard();
    for (let i = 1; i < 6; i += 1) reset.observe(read("read", { path: `file-${i}.txt` }));
    reset.observe(read("edit", { path: "Sources/A.swift" }));
    expect(reset.observe(read("read", { path: "file-12.txt" }))).toBeNull();
    expect(reset.firedCount).toBe(0);
  });

  it("чтение и запись различаются по имени инструмента", () => {
    expect(isResearchTool("taskflow_host_read")).toBe(true);
    expect(isResearchTool("taskflow_host_ls")).toBe(true);
    expect(isResearchTool("taskflow_host_bash")).toBe(false);
    expect(isResearchTool("edit")).toBe(false);
    expect(isResearchTool("write")).toBe(false);
  });

  it("безопасные shell-чтения распознаются, неизвестные команды и побочные эффекты — нет", () => {
    for (const command of [
      "rg -n ThrashGuard src",
      "sed -n '1,20p' File.swift",
      "head -20 File.swift | tail -5",
      "git status && git diff --stat",
      "find Sources -name '*.swift'",
      "cd server && pwd && ls",
    ]) {
      expect(isResearchTool("bash", { command }), command).toBe(true);
      expect(isResearchTool("taskflow_host_bash", { command }), command).toBe(true);
    }
    for (const command of [
      "touch done.txt",
      "sed -i 's/a/b/' File.swift",
      "grep Foo File > out.txt",
      "cat $(pwd)/File",
      "bash script.sh",
      "echo Foo; write File",
      "sort -o out.txt File",
      "git checkout main",
    ]) {
      expect(isResearchTool("bash", { command }), command).toBe(false);
    }
    expect(isResearchTool("bash", { action: "status", job_id: "job-1" })).toBe(true);
    expect(isResearchTool("bash", { action: "stop", job_id: "job-1" })).toBe(false);
    expect(isResearchTool("bash")).toBe(false);
  });
});

describe("чтение по одному месту за вызов", () => {
  const bash = (command: string) => read("bash", { command });

  it("одиночная читалка без склейки — это чтение по одному месту", () => {
    expect(isOneByOneRead("bash", { command: "sed -n 1,40p src/a.ts" })).toBe(true);
    expect(isOneByOneRead("bash", { command: `ssh mac "zsh -lc 'grep -rn x Sources'"` })).toBe(true);
    // Склейка и запись — уже не «по одному месту».
    expect(isOneByOneRead("bash", { command: "" })).toBe(false);
    expect(isOneByOneRead("bash", { command: "sed -n 1,20p a.ts; grep -n x b.ts" })).toBe(false);
    expect(isOneByOneRead("edit", { path: "a.ts" })).toBe(false);
  });

  it("первое же чтение по одному месту даёт подсказку собрать их в один вызов", () => {
    const guard = new ThrashGuard({ singleStepLimit: 99 });
    const nudge = guard.observe(bash("sed -n 1,40p src/a.ts"));
    expect(nudge).toContain("Один запуск вместо команды");
    expect(guard.firedCount).toBe(1);
  });

  it("склеенный вызов подсказку не даёт", () => {
    const guard = new ThrashGuard();
    expect(guard.observe(bash("sed -n 1,20p a.ts; grep -n x b.ts"))).toBeNull();
    expect(guard.firedCount).toBe(0);
  });
});

describe("одна команда в вызове", () => {
  const bash = (command: string) => read("bash", { command });

  it("склейка, heredoc и не-bash одиночным шагом не считаются", () => {
    expect(isSingleBashStep("bash", { command: "python3 patch.py" })).toBe(true);
    expect(isSingleBashStep("bash", { command: "git diff --stat" })).toBe(true);
    expect(isSingleBashStep("bash", { command: "npx vitest run a.test.ts; git status" })).toBe(false);
    expect(isSingleBashStep("bash", { command: "python3 - <<'PY'\nprint(1)\nPY" })).toBe(false);
    expect(isSingleBashStep("edit", { path: "a.ts" })).toBe(false);
  });

  it("первый же bash-вызов с одной командой даёт подсказку про скрипт", () => {
    const guard = new ThrashGuard({ oneByOneLimit: 99 });
    const nudge = guard.observe(bash("python3 patch1.py"));
    expect(nudge).toContain("Разведка → скрипт!");
    expect(guard.firedCount).toBe(1);
  });

  it("склеенный вызов и вызов не-bash подсказку не дают", () => {
    const guard = new ThrashGuard();
    expect(guard.observe(bash("grep -n x src/a.ts; grep -n y src/b.ts"))).toBeNull();
    expect(guard.observe(read("edit", { path: "src/a.ts" }))).toBeNull();
    expect(guard.firedCount).toBe(0);
  });
});

describe("полный прогон тестов", () => {
  const bash = (command: string) => read("bash", { command });

  it("npm test и vitest run без файлов — полный прогон", () => {
    expect(isFullTestRun("bash", { command: "npm test" })).toBe(true);
    expect(isFullTestRun("bash", { command: "cd server && npx vitest run" })).toBe(true);
    expect(isFullTestRun("bash", { command: "npx vitest run --reporter=dot" })).toBe(true);
    expect(isFullTestRun("bash", { command: "pnpm exec vitest run" })).toBe(true);
  });

  it("точечный прогон с файлами и «посмотреть список» полным не считаются", () => {
    expect(isFullTestRun("bash", { command: "npx vitest run test/thrashGuard.test.ts --maxWorkers=4" })).toBe(false);
    expect(isFullTestRun("bash", { command: "npm test -- test/chatRooms.test.ts" })).toBe(false);
    expect(isFullTestRun("bash", { command: "npx vitest run 'test/chat*.test.ts'" })).toBe(false);
    expect(isFullTestRun("bash", { command: "npx vitest list" })).toBe(false);
    expect(isFullTestRun("bash", { command: "rg vitest package.json" })).toBe(false);
  });

  it("сторож отдаёт подсказку сразу и не глушит точечный запуск", () => {
    const guard = new ThrashGuard({ oneByOneLimit: 99, singleStepLimit: 99, readStreakLimit: 99 });
    const nudge = guard.observe(bash("cd /home/taskflow/Projects/New-Todoist-live/server && npx vitest run"));
    expect(nudge).toContain("Полный прогон тестов запрещён");
    expect(guard.firedCount).toBe(1);

    const ok = new ThrashGuard({ oneByOneLimit: 99, singleStepLimit: 99, readStreakLimit: 99, cooldownSteps: 0 });
    expect(ok.observe(bash("npx vitest run test/thrashGuard.test.ts --maxWorkers=4; echo done"))).toBeNull();
    expect(ok.firedCount).toBe(0);
  });
});
