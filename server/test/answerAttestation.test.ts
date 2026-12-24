import { describe, expect, it } from "vitest";
import { attestAnswer, collectAnswerFacts, findAnswerReferences, lookupAnswerReferences } from "../src/runtime/answerAttestation.js";

describe("collectAnswerFacts", () => {
  it("раскладывает шаги по видам и достаёт пути", () => {
    const facts = collectAnswerFacts({
      steps: [
        { tool: "read", args: JSON.stringify({ path: "/work/src/a.ts" }) },
        { tool: "write", args: { path: "/work/out/report.md" } },
        { tool: "bash", args: { command: "npm test" } },
        { tool: "taskflow_weather", args: { city: "Москва" } },
      ],
    });

    expect(facts.receipts.read.map((item) => item.paths)).toEqual([["/work/src/a.ts"]]);
    expect(facts.receipts.write.map((item) => item.paths)).toEqual([["/work/out/report.md"]]);
    expect(facts.receipts.bash[0]).toMatchObject({ tool: "bash", command: "npm test" });
    expect(facts.receipts.other.map((item) => item.tool)).toEqual(["taskflow_weather"]);
    expect(facts.filesRead).toEqual(["/work/src/a.ts"]);
  });

  it("читает пакетное чтение paths[] и не повторяет пути", () => {
    const facts = collectAnswerFacts({
      steps: [{ tool: "read", args: { paths: ["a.ts", "b.ts", "a.ts"] } }],
    });

    expect(facts.receipts.read[0].paths).toEqual(["a.ts", "b.ts"]);
    expect(facts.filesRead).toEqual(["a.ts", "b.ts"]);
  });

  it("не считает папку поиска прочитанным файлом", () => {
    const facts = collectAnswerFacts({
      steps: [{ tool: "grep", args: { pattern: "createTask", path: "src/routes" } }],
    });

    expect(facts.receipts.read[0].paths).toEqual(["src/routes"]);
    expect(facts.filesRead).toEqual([]);
  });

  it("достаёт id заметок и задач из аргументов и ответа", () => {
    const facts = collectAnswerFacts({
      steps: [
        {
          tool: "taskflow_doc_write",
          args: { id: "note-1", markdown: "# Итог" },
          output: { content: [{ type: "text", text: JSON.stringify({ data: { id: "note-1" } }) }] },
        },
        { tool: "taskflow_create_task", args: { title: "Новая" }, output: JSON.stringify({ id: "task-9" }) },
        { tool: "taskflow_comment", args: { task_id: "task-2", text: "готово" } },
      ],
    });

    expect(facts.notes).toEqual(["note-1"]);
    expect(facts.tasks).toEqual(["task-9", "task-2"]);
    expect(facts.artifacts.updated).toEqual(["note-1"]);
    expect(facts.artifacts.created).toEqual([]);
  });

  it("новая заметка считается созданным артефактом", () => {
    const facts = collectAnswerFacts({
      steps: [{ tool: "taskflow_doc_write", args: { markdown: "текст" }, output: { id: "note-2" } }],
    });

    expect(facts.artifacts.created).toEqual(["note-2"]);
    expect(facts.artifacts.updated).toEqual([]);
  });

  it("разбирает журнал операций", () => {
    const facts = collectAnswerFacts({
      operations: [
        'read {"path":"src/a.ts"}',
        'taskflow_create_task {"task_id":"t-1"} → задача создана',
      ],
    });

    expect(facts.receipts.read[0].paths).toEqual(["src/a.ts"]);
    expect(facts.tasks).toEqual(["t-1"]);
  });

  it("склеивает квитанцию оболочки с шагом по команде и сохраняет факты квитанции", () => {
    const facts = collectAnswerFacts({
      steps: [{ tool: "bash", args: { command: "npm test" } }],
      toolReceipts: [{ tool: "bash", command: "npm test", exitCode: 1, changedFiles: 2 }],
    });

    expect(facts.receipts.bash).toHaveLength(1);
    expect(facts.receipts.bash[0]).toMatchObject({ command: "npm test", exitCode: 1, changedFiles: 2 });
  });

  it("принимает явные ссылки на артефакты, заметки и задачи", () => {
    const facts = collectAnswerFacts({
      artifacts: [{ id: "a-1", action: "updated" }, { id: "a-2" }],
      notes: ["n-1", { id: "n-2" }],
      tasks: [{ id: "t-1" }],
    });

    expect(facts.artifacts.updated).toEqual(["a-1"]);
    expect(facts.artifacts.created).toEqual(["a-2"]);
    expect(facts.notes).toEqual(["n-1", "n-2"]);
    expect(facts.tasks).toEqual(["t-1"]);
  });

  it("держит предел путей", () => {
    const facts = collectAnswerFacts({
      steps: [{ tool: "read", args: { paths: Array.from({ length: 100 }, (_, index) => `f${index}.ts`) } }],
    });

    expect(facts.receipts.read[0].paths).toHaveLength(40);
    expect(facts.filesRead).toHaveLength(40);
  });

  it("не падает на испорченном входе", () => {
    const circular: Record<string, unknown> = {};
    circular.path = circular;

    expect(() => collectAnswerFacts({})).not.toThrow();
    const facts = collectAnswerFacts({
      steps: [
        null as never,
        { tool: "" },
        { tool: "read", args: "{битый json", output: { content: [{ type: "text", text: "{битый" }] } },
        { tool: "read", args: circular },
      ],
      toolReceipts: [null as never, { tool: "bash", command: "x", exitCode: 0 }],
      operations: ["", "   ", "??"],
      notes: [null as never, { id: "" }],
    });

    expect(facts.receipts.bash[0]).toMatchObject({ tool: "bash", command: "x", exitCode: 0 });
    expect(facts.notes).toEqual([]);
    expect(facts.filesRead).toEqual([]);
  });
});

describe("findAnswerReferences", () => {
  it("достаёт ссылки note:// и task:// без повторов", () => {
    expect(findAnswerReferences("Итог: note://n-1, ещё note://n-1 и task://t-1.")).toEqual({
      notes: ["n-1"],
      tasks: ["t-1"],
    });
  });

  it("не считает ссылкой пустую схему", () => {
    expect(findAnswerReferences("note:// task:/// и просто текст")).toEqual({ notes: [], tasks: [] });
  });
});

describe("attestAnswer", () => {
  const facts = (input: Parameters<typeof collectAnswerFacts>[0] = {}) => collectAnswerFacts(input);

  // ── правило 1: ссылки на заметки и задачи ──────────────────────────────
  it("пропускает ссылки на существующие заметки и задачи", () => {
    const findings = attestAnswer(facts(), "Итог: note://n-1 и task://t-1", {
      notes: new Set(["n-1"]),
      tasks: ["t-1"],
    });

    expect(findings).toEqual([]);
  });

  it("ловит ссылку на несуществующую заметку", () => {
    const findings = attestAnswer(facts(), "Смотри note://n-9", { notes: ["n-1"] });

    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("note-reference");
    expect(findings[0].reason).toContain("note://n-9");
    expect(findings[0].reason).toContain("не найдена");
  });

  it("ловит ссылку на несуществующую задачу", () => {
    const findings = attestAnswer(facts(), "Задача task://t-9", { tasks: new Set(["t-1"]) });

    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("task-reference");
    expect(findings[0].reason).toContain("task://t-9");
  });

  it("не проверяет вид ссылок, которого нет в наборе из базы", () => {
    expect(attestAnswer(facts(), "note://n-1 и task://t-1")).toEqual([]);
  });

  it("не повторяет находку по одной и той же ссылке", () => {
    const findings = attestAnswer(facts(), "note://n-1, и ещё раз note://n-1", { notes: [] });

    expect(findings).toHaveLength(1);
  });

  // ── правило 2: заявленная правка без записи ────────────────────────────
  it("ловит заявленную правку без записи файла", () => {
    const findings = attestAnswer(facts({ steps: [{ tool: "read", args: { path: "a.ts" } }] }), "Исправил ошибку в парсере.");

    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("edit-claim");
    expect(findings[0].reason).toContain("ни один файл не записан");
  });

  it("не ловит правку, когда файл записан", () => {
    const written = facts({ steps: [{ tool: "edit", args: { path: "a.ts" } }] });

    expect(attestAnswer(written, "Поправил парсер.")).toEqual([]);
  });

  it("не ловит правку, когда создан артефакт", () => {
    const created = facts({ artifacts: [{ id: "doc-1" }] });

    expect(attestAnswer(created, "Изменил документ.")).toEqual([]);
  });

  it("обновлённый артефакт не считается созданным", () => {
    const updated = facts({ artifacts: [{ id: "doc-1", action: "updated" }] });

    expect(attestAnswer(updated, "Изменил документ.")[0]?.rule).toBe("edit-claim");
  });

  it("не ловит отрицание и сослагательное наклонение", () => {
    expect(attestAnswer(facts(), "Ничего не исправил, только прочитал.")).toEqual([]);
    expect(attestAnswer(facts(), "Я не изменил ни строчки.")).toEqual([]);
    expect(attestAnswer(facts(), "Я бы исправил это иначе.")).toEqual([]);
    expect(attestAnswer(facts(), "Если бы поправил, сказал бы.")).toEqual([]);
  });

  // ── правило 3: файл назван источником, но не читался ──────────────────
  it("ловит цитирование файла, который не читали", () => {
    const read = facts({ steps: [{ tool: "read", args: { path: "server/src/a.ts" } }] });

    const findings = attestAnswer(read, "Причина в server/src/b.ts:42.");

    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("read-source");
    expect(findings[0].reason).toContain("server/src/b.ts");
  });

  it("считает файл прочитанным, если квитанция длиннее ссылки", () => {
    const read = facts({ steps: [{ tool: "read", args: { path: "/home/max/repo/server/src/a.ts" } }] });

    expect(attestAnswer(read, "В `server/src/a.ts:42` видно причину.")).toEqual([]);
  });

  it("не считает файлом URL или note://", () => {
    expect(attestAnswer(facts(), "Открыл https://example.com/a.ts и note://n-1")).toEqual([]);
  });

  // ── устойчивость ──────────────────────────────────────────────────────
  it("не падает на мусоре", () => {
    expect(() => attestAnswer(facts(), "")).not.toThrow();
    expect(() => attestAnswer(facts(), "```")).not.toThrow();
    expect(attestAnswer(facts(), "note:// note:/// task://")).toEqual([]);
  });
});

describe("lookupAnswerReferences", () => {
  it("делает по одному запросу на вид ссылок", () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const database = {
      prepare(sql: string) {
        return {
          all(...params: unknown[]) {
            queries.push({ sql, params });
            if (sql.includes("user_notes")) return [{ id: "n-1" }, { id: "n-2" }];
            return [{ id: "t-1" }];
          },
        };
      },
    };

    const known = lookupAnswerReferences(database, "note://n-1 note://n-2 task://t-1");

    expect(queries).toHaveLength(2);
    expect(queries[0].sql).toContain("user_notes");
    expect(queries[0].params).toEqual(["n-1", "n-2"]);
    expect(queries[1].sql).toContain("tasks");
    expect(queries[1].params).toEqual(["t-1"]);
    expect([...(known.notes ?? [])]).toEqual(["n-1", "n-2"]);
    expect([...(known.tasks ?? [])]).toEqual(["t-1"]);
  });

  it("не ходит в базу без ссылок", () => {
    const calls: string[] = [];
    const database = {
      prepare(sql: string) {
        calls.push(sql);
        return { all: () => [] };
      },
    };

    lookupAnswerReferences(database, "Просто ответ без ссылок.");

    expect(calls).toEqual([]);
  });
});
