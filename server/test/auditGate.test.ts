// Гейт «мусор не растёт» (владелец 01.12.2026): проверка самого запрета.
//
// Проверяем контракт CLI, а не внутренности: гейт читает историю прибора по
// пути из TASKFLOW_GATE_ROOT, сравнивает с планкой и возвращает код 0/1.
// Так тест не зависит от формы файлов и остаётся честным: если гейт перестанет
// падать на выросшем числе, тест покраснеет.

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const GATE = resolve(__dirname, "..", "scripts", "audit", "gate.mjs");
const roots: string[] = [];

/** Временный корень с docs/audit-history.json и (необязательно) планкой. */
function fixture(history: unknown, baseline?: unknown): string {
  const root = mkdtempSync(join(tmpdir(), "audit-gate-"));
  roots.push(root);
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs", "audit-history.json"), JSON.stringify(history), "utf8");
  if (baseline !== undefined) {
    writeFileSync(join(root, "docs", "audit-baseline.json"), JSON.stringify(baseline), "utf8");
  }
  return root;
}

function runGate(root: string) {
  return spawnSync(process.execPath, [GATE], {
    env: { ...process.env, TASKFLOW_GATE_ROOT: root },
    encoding: "utf8",
    timeout: 30_000,
  });
}

afterEach(() => {
  while (roots.length) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

describe("гейт мусора", () => {
  it("падает, когда параллельных путей стало больше", () => {
    const root = fixture([
      { date: "2026-11-30", counts: { parallel: 80, dead_exports: 297 } },
      { date: "2026-12-01", counts: { parallel: 83, dead_exports: 297 } },
    ]);
    const result = runGate(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("параллельные пути");
    expect(result.stderr).toContain("80 → 83");
  });

  it("падает, когда мёртвых экспортов стало больше", () => {
    const root = fixture([
      { date: "2026-11-30", counts: { dead_exports: 297 } },
      { date: "2026-12-01", counts: { dead_exports: 301 } },
    ]);
    expect(runGate(root).status).toBe(1);
  });

  it("молчит, если мусора стало меньше: этот путь и есть цель", () => {
    const root = fixture([
      { date: "2026-11-30", counts: { dead_files: 23, dead_exports: 297 } },
      { date: "2026-12-01", counts: { dead_files: 14, dead_exports: 250 } },
    ]);
    const result = runGate(root);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("лучше");
  });

  it("явная планка сильнее истории: поднятая руками планка пропускает рост", () => {
    const root = fixture(
      [
        { date: "2026-11-30", counts: { parallel: 80 } },
        { date: "2026-12-01", counts: { parallel: 83 } },
      ],
      { counts: { parallel: 90 } },
    );
    expect(runGate(root).status).toBe(0);
  });

  it("пропускает прогон, если истории прибора ещё нет", () => {
    const root = mkdtempSync(join(tmpdir(), "audit-gate-empty-"));
    roots.push(root);
    const result = runGate(root);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("нечего сверять");
  });
});
