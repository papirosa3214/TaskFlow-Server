import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const bank = vi.hoisted(() => ({
  writeRecord: vi.fn(async () => ({ bank: "test-team", ids: ["mnemo-1"] })),
  recallAcrossBanks: vi.fn(async () => [] as Array<{ id: string; bank: string; content: string; score: number }>),
  forgetIds: vi.fn(async () => 1),
  banksFor: vi.fn(() => ["test-team"]),
}));
vi.mock("../src/lib/memoryBanks.js", () => bank);
vi.mock("../src/lib/embeddingClient.js", () => ({ getEmbeddings: vi.fn(async () => null) }));
vi.mock("../src/lib/memorySkillsJev.js", () => ({
  filterMemoryByJev: vi.fn((_query: string, items: unknown[]) => items),
  reviewMemoryWriteByJev: vi.fn(async () => undefined),
  MemoryWriteRejected: class MemoryWriteRejected extends Error {},
}));

const originalBackend = process.env.TASKFLOW_MEMORY_BACKEND;
const originalRolesDir = process.env.TASKFLOW_ROLES_DIR;
let root = "";
let app: import("fastify").FastifyInstance;

const { buildApp } = await import("../src/index.js");
const { default: db } = await import("../src/db.js");
const { remember, recall, memoryBlock, updateMemory, deleteMemory } = await import("../src/lib/memory.js");
const { roleMemoryFile, memoryFileText, memoryFileRecords } = await import("../src/lib/memoryFile.js");
const author = { id: "u-secretary", kind: "role" } as const;
const owner = { id: "u1", kind: "owner" } as const;

beforeAll(async () => {
  app = await buildApp();
});

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "taskflow-memory-file-"));
  process.env.TASKFLOW_ROLES_DIR = root;
  process.env.TASKFLOW_MEMORY_BACKEND = "file";
  db.prepare("DELETE FROM memories").run();
  db.prepare("DELETE FROM memory_mnemo_ids").run();
  db.prepare("DELETE FROM memory_forget_queue").run();
  vi.clearAllMocks();
});

afterAll(async () => {
  await app.close();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  if (originalBackend === undefined) delete process.env.TASKFLOW_MEMORY_BACKEND;
  else process.env.TASKFLOW_MEMORY_BACKEND = originalBackend;
  if (originalRolesDir === undefined) delete process.env.TASKFLOW_ROLES_DIR;
  else process.env.TASKFLOW_ROLES_DIR = originalRolesDir;
});

function mirrorBlock(record: Record<string, unknown>): string {
  return [
    `### ${String(record.title ?? "Внешняя запись")}`,
    `- id: ${String(record.id)}`,
    `- область: ${record.scope === "role" ? `роль ${record.roleKey}` : record.scope === "project" ? `проект ${record.projectId}` : "команда"}`,
    `- вид: ${record.kind}${record.pinned ? ", закреплено" : ""}`,
    "",
    String(record.text),
  ].join("\n");
}

function writeMirror(roleKey: string | null, records: Array<Record<string, unknown>>, manual = ""): string {
  const file = roleMemoryFile(roleKey) ?? path.join(root, "MEMORY.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${manual}<!-- taskflow-memory:start -->\n${records.map(mirrorBlock).join("\n\n")}\n<!-- taskflow-memory:end -->\n`);
  return file;
}

function projectScope(projectId: string): void {
  db.prepare("INSERT INTO projects (id, name) VALUES (?, ?)").run(projectId, `Проект ${projectId}`);
}

describe("MEMORY.md как штатная память TaskFlow", () => {
  it("запоминает без единого вызова Mnemosyne, находит и показывает в memoryBlock", async () => {
    const file = roleMemoryFile("secretary")!;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "# Память помощника\n\nРучной текст не теряем.\n");

    const saved = await remember({
      text: "Владелец предпочитает короткие ответы без служебных преамбул",
      title: "Стиль ответов",
      scope: "role",
      role_key: "secretary",
      kind: "preference",
    }, author, { skipWriteReview: true });

    expect(saved.updated).toBe(false);
    const markdown = fs.readFileSync(file, "utf8");
    expect(markdown).toContain("Ручной текст не теряем");
    expect(markdown).toContain("Стиль ответов");
    expect(markdown).toContain(saved.memory.id);
    expect(bank.banksFor).not.toHaveBeenCalled();
    expect(bank.writeRecord).not.toHaveBeenCalled();
    expect(bank.recallAcrossBanks).not.toHaveBeenCalled();
    expect(bank.forgetIds).not.toHaveBeenCalled();
    expect((await recall({ roleKey: "secretary", query: "короткие ответы преамбулы" })).some((item) => item.id === saved.memory.id)).toBe(true);
    expect(await memoryBlock({ roleKey: "secretary", query: "стиль ответов" })).toContain("Стиль ответов");
  });

  it("пишет MEMORY.md раньше Mnemosyne и только предупреждает при её отказе", async () => {
    process.env.TASKFLOW_MEMORY_BACKEND = "mnemosyne";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    bank.writeRecord.mockImplementationOnce(async () => {
      expect(fs.readFileSync(roleMemoryFile("secretary")!, "utf8")).toContain("Сначала зеркало");
      throw new Error("служба легла");
    });
    try {
      const saved = await remember({ text: "Сначала зеркало", scope: "role", role_key: "secretary", kind: "lesson" }, author);
      expect(saved.memory.text).toBe("Сначала зеркало");
      expect(bank.writeRecord).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("сохранено в MEMORY.md"));
    } finally {
      warn.mockRestore();
    }
  });

  it("обновляет и удаляет запись в файле без сетевых вызовов", async () => {
    const saved = await remember({ text: "Старый урок про проверку", title: "Проверка", scope: "role", role_key: "secretary", kind: "lesson" }, author);
    const file = roleMemoryFile("secretary")!;
    await updateMemory(saved.memory.id, { text: "Новый урок: сначала воспроизводим сбой" }, author);
    expect(fs.readFileSync(file, "utf8")).toContain("Новый урок");
    expect(fs.readFileSync(file, "utf8")).not.toContain("Старый урок");
    expect(bank.forgetIds).not.toHaveBeenCalled();
    deleteMemory(saved.memory.id, author);
    expect(fs.readFileSync(file, "utf8")).not.toContain("Новый урок");
    expect(bank.forgetIds).not.toHaveBeenCalled();
  });

  it("не отдаёт чужую роль и сохраняет общую память", async () => {
    await remember({ text: "Секретная память аналитика", scope: "role", role_key: "analyst", kind: "fact" }, author, { skipWriteReview: true });
    expect(await recall({ roleKey: "secretary", query: "секретная память" })).toEqual([]);
    await remember({ text: "Общее правило: перед деплоем сделать backup", scope: "team", kind: "fact" }, owner);
    expect(memoryFileText("secretary")).toContain("Общее правило");
    expect(memoryFileText("secretary")).not.toContain("Секретная память аналитика");
  });

  it("сообщает MemoryError и не создаёт SQLite/orphan при ошибке файла", async () => {
    fs.mkdirSync(path.join(root, "secretary", "MEMORY.md"), { recursive: true });
    await expect(remember({ text: "Не сохранится", scope: "role", role_key: "secretary", kind: "lesson" }, author))
      .rejects.toThrow(/^память TaskFlow недоступна: запись не сохранена/);
    expect((db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n).toBe(0);
    expect(memoryFileRecords("secretary")).toEqual([]);
    expect(bank.writeRecord).not.toHaveBeenCalled();
  });
});

describe("MEMORY.md: канонические SQLite id и ACL", () => {
  it("смешанный detail сохраняет SQLite-id для локальной записи", async () => {
    const saved = await remember({ text: "Локальный урок про канонический индекс", scope: "role", role_key: "secretary", kind: "lesson" }, author);
    writeMirror("secretary", [{ id: crypto.randomUUID(), scope: "role", roleKey: "secretary", projectId: null, kind: "fact", title: "Внешняя", text: "Внешняя заметка", pinned: false }]);
    const detail = await recall({ roleKey: "secretary", query: "", mode: "detail", ids: [saved.memory.id, "file:missing"] });
    expect(detail.map((item) => item.id)).toEqual([saved.memory.id]);
    expect(detail[0].text).toContain("канонический индекс");
    expect(bank.recallAcrossBanks).not.toHaveBeenCalled();
  });

  it("detail не выдаёт orphan после удаления SQLite-записи", async () => {
    const saved = await remember({ text: "Удалённое тело", scope: "role", role_key: "secretary", kind: "lesson" }, author);
    writeMirror("secretary", [{ id: saved.memory.id, scope: "role", roleKey: "secretary", projectId: null, kind: "lesson", title: "Удалённое", text: "Удалённое тело", pinned: true }]);
    db.prepare("DELETE FROM memories WHERE id = ?").run(saved.memory.id);
    expect(await recall({ roleKey: "secretary", query: "", mode: "detail", ids: [saved.memory.id, `file:${saved.memory.id}`] })).toEqual([]);
  });

  it("index не отдаёт тела записей ролей и external markdown", async () => {
    const saved = await remember({ text: "Тело локального урока", title: "Локальный", scope: "role", role_key: "secretary", kind: "lesson" }, author);
    const result = await recall({ roleKey: "secretary", query: "локальный урок", mode: "index" });
    expect(result.find((item) => item.id === saved.memory.id)?.text).toBe("");
    writeMirror("secretary", [{ id: crypto.randomUUID(), scope: "role", roleKey: "secretary", projectId: null, kind: "fact", title: "External", text: "Тело external", pinned: false }]);
    expect(await recall({ roleKey: "secretary", query: "external", mode: "index" })).toEqual([]);
  });

  it("external orphan не обходит ACL после смены и удаления scope", async () => {
    projectScope("project-secret");
    const id = crypto.randomUUID();
    const record = { id, scope: "team", roleKey: null, projectId: null, kind: "fact", title: "Orphan", text: "Секретный orphan", pinned: false };
    const file = writeMirror("secretary", [record]);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("- вид: fact, закреплено", "- вид: fact"));
    expect(await recall({ roleKey: "secretary", query: "orphan" })).toEqual([]);
    db.prepare("INSERT INTO memories (id, scope, role_key, project_id, kind, title, text, source_kind) VALUES (?, 'role', 'analyst', NULL, 'fact', 'Orphan', 'Секретный orphan', 'role')").run(id);
    expect(await recall({ roleKey: "secretary", query: "orphan" })).toEqual([]);
    db.prepare("UPDATE memories SET scope = 'project', project_id = 'project-secret' WHERE id = ?").run(id);
    const afterScopeChange = await recall({ roleKey: "secretary", projectId: "project-secret", query: "orphan" });
    expect(afterScopeChange.map((item) => item.id)).toEqual([id]);
    expect(afterScopeChange[0].scope).toBe("project");
    expect(await recall({ roleKey: "secretary", query: "orphan" })).toEqual([]);
    db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    expect(await recall({ roleKey: "secretary", query: "orphan" })).toEqual([]);
  });

  it("пустой query не возвращает external pinned и ручной header не идёт в контекст", async () => {
    writeMirror("secretary", [{ id: crypto.randomUUID(), scope: "role", roleKey: "secretary", projectId: null, kind: "fact", title: "External", text: "Тело external", pinned: true }], "# Ручной секрет\n\n");
    expect(await recall({ roleKey: "secretary", query: "" })).toEqual([]);
    expect(memoryFileText("secretary")).toBe("");
    expect(await memoryBlock({ roleKey: "secretary", query: "" })).toBe("");
  });
});

describe("MEMORY.md: дедупликация, порядок и стоимость поиска", () => {
  it("совмещает lexical и semantic hits без дублей и с pinned/owner first", async () => {
    const pin = await remember({ text: "Без запроса", title: "Закреплённое", scope: "role", role_key: "secretary", kind: "fact", pinned: true }, owner);
    const first = await remember({ text: "Проверка маршрута memory", title: "Проверка", scope: "role", role_key: "secretary", kind: "lesson" }, author);
    const second = await remember({ text: "Memory route независимый маршрут", title: "Маршрут", scope: "role", role_key: "secretary", kind: "fact" }, author);
    db.prepare("UPDATE memories SET embedding = ? WHERE id = ?").run(Buffer.from(new Float32Array([1, 0]).buffer), second.memory.id);
    bank.recallAcrossBanks.mockResolvedValueOnce([
      { id: "part-a", bank: "test-team", content: "Проверка memory", score: 0.9 },
      { id: "part-b", bank: "test-team", content: "Проверка memory", score: 0.8 },
    ]);
    db.prepare("INSERT INTO memory_mnemo_ids (memory_id, bank, mnemo_id) VALUES (?, 'test-team', 'part-a')").run(first.memory.id);
    db.prepare("INSERT INTO memory_mnemo_ids (memory_id, bank, mnemo_id) VALUES (?, 'test-team', 'part-b')").run(first.memory.id);
    process.env.TASKFLOW_MEMORY_BACKEND = "mnemosyne";
    const result = await recall({ roleKey: "secretary", query: "проверка memory", limit: 4 });
    expect(result.map((item) => item.id)).toEqual([pin.memory.id, first.memory.id, second.memory.id]);
    expect(new Set(result.map((item) => item.id)).size).toBe(result.length);
  });

  it("использует ограниченные FTS-кандидаты, а не полную таблицу memories", async () => {
    await remember({ text: "FTS кандидат memoryfile", scope: "role", role_key: "secretary", kind: "lesson" }, author);
    const prepare = vi.spyOn(db, "prepare");
    try {
      await recall({ roleKey: "secretary", query: "memoryfile", limit: 3 });
      const sql = prepare.mock.calls.map(([query]) => String(query)).join("\n");
      expect(sql).toContain("memories_fts");
      expect(sql).toContain("LIMIT");
      expect(sql).not.toMatch(/SELECT[\s\S]*FROM memories m[\s\S]*WHERE[^;]*m\.kind <> 'file'\s*$/m);
      expect(sql).not.toContain("SELECT id FROM memories");
    } finally {
      prepare.mockRestore();
    }
  });

  it("bumpUse и contextItems используют только реальные SQLite-id", async () => {
    const saved = await remember({ text: "Тело для журнала", scope: "role", role_key: "secretary", kind: "lesson" }, author);
    const externalId = crypto.randomUUID();
    bank.recallAcrossBanks.mockResolvedValueOnce([
      { id: "part-a", bank: "test-team", content: "журнал контекст", score: 0.9 },
    ]);
    db.prepare("INSERT INTO memory_mnemo_ids (memory_id, bank, mnemo_id) VALUES (?, 'test-team', 'part-a')").run(saved.memory.id);
    db.prepare("INSERT INTO memories (id, scope, role_key, kind, title, text, source_kind) VALUES (?, 'role', 'secretary', 'fact', 'Orphan', 'независимый', 'role')").run(externalId);
    process.env.TASKFLOW_MEMORY_BACKEND = "mnemosyne";
    const before = (db.prepare("SELECT use_count FROM memories WHERE id = ?").get(externalId) as { use_count: number }).use_count;
    const result = await recall({ roleKey: "secretary", query: "журнал контекст" });
    expect(result.some((item) => item.id === externalId || item.id === `file:${externalId}`)).toBe(false);
    expect((db.prepare("SELECT use_count FROM memories WHERE id = ?").get(externalId) as { use_count: number }).use_count).toBe(before);
    expect((db.prepare("SELECT use_count FROM memories WHERE id = ?").get(saved.memory.id) as { use_count: number }).use_count).toBe(1);
  });
});
