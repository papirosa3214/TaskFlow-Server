// Граница нового дерева (владелец 01.12.2026): проверка самих правил.
//
// Тест поднимает временное дерево `src/chat-core/` и гоняет настоящий CLI
// скрипта. Так проверяется то, что реально запрещает работу, а не копия
// логики в тесте: если правило исчезнет из скрипта, тест покраснеет.

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(__dirname, "..", "scripts", "audit", "boundary.mjs");
const roots: string[] = [];

/** Временный корень сервера с заданными файлами внутри `src/chat-core/`. */
function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "boundary-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, "src", "chat-core", path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text, "utf8");
  }
  return root;
}

function run(root: string) {
  return spawnSync(process.execPath, [SCRIPT], {
    env: { ...process.env, TASKFLOW_BOUNDARY_SERVER: root },
    encoding: "utf8",
    timeout: 30_000,
  });
}

/** Чистый модуль логики и тест рядом — эталон, от которого идут отклонения. */
const clean = {
  "logic/pure.ts": "export function twice(n: number): number {\n  return n * 2;\n}\n",
  "logic/pure.test.ts":
    'import { expect, it } from "vitest";\nimport { twice } from "./pure.js";\nit("x", () => expect(twice(2)).toBe(4));\n',
};

afterEach(() => {
  while (roots.length) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

describe("граница chat-core", () => {
  it("пропускает чистый модуль с тестом рядом", () => {
    const result = run(fixture(clean));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("граница цела");
  });

  it("запрещает импорт наружу: именно это рвёт кольцо из 75 файлов", () => {
    const root = fixture({
      ...clean,
      "logic/leak.ts": 'import { db } from "../../runtime/chatQueue.js";\nexport const x = db;\n',
      "logic/leak.test.ts": "export {};\n",
    });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("импорт наружу");
  });

  it("запрещает часы и базу внутри логики", () => {
    const root = fixture({
      ...clean,
      "logic/clock.ts": "export const now = () => new Date();\n",
      "logic/clock.test.ts": "export {};\n",
    });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("прибито: new Date()");
  });

  it("требует тест рядом с модулем", () => {
    const root = fixture({ "logic/lonely.ts": "export const x = 1;\n" });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("нет теста рядом");
  });

  it("разрешает vitest в тесте рядом: иначе правило требовало бы тест и запрещало его", () => {
    const result = run(fixture(clean));
    expect(result.stderr).not.toContain("внешний пакет: vitest");
  });

  it("держит бюджет в 400 строк на файл", () => {
    const fat = "export const big = [\n" + Array.from({ length: 420 }, (_, i) => `  ${i},`).join("\n") + "\n];\n";
    const root = fixture({ "logic/big.ts": fat, "logic/big.test.ts": "export {};\n" });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("строк > 400");
  });
});
