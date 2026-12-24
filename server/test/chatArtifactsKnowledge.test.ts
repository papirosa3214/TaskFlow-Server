// Артефакты чата в базу знаний (владелец 28.11.2026): HTML-артефакт и схема
// archify ложатся документом в набор раздела «Артефакты чата», а не пропадают.
// AgentMemory подменён заглушкой на fetch — сети нет.
import { afterEach, beforeEach, beforeAll, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chat-artifacts-"));
beforeAll(() => {
  process.env.AGENTMEMORY_SECRET = "test-agentmemory-secret";
});
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import {
  archiveChatArtifacts,
  archiveDiagramFile,
  artifactsDatasetId,
  htmlArtifactTitle,
} from "../src/lib/chatArtifactsKnowledge.js";
import { createKnowledgeDataset, knowledgeDatasets } from "../src/lib/agentMemoryKnowledge.js";
import { createSection, ensureDatasetRows, listSections, patchDataset } from "../src/lib/knowledgeRegistry.js";
import { ARTIFACTS_SECTION_TITLE } from "../src/lib/chatArtifactsKnowledge.js";

let calls: string[];
beforeEach(() => {
  migrate();
  runMigrations();
  knowledgeDatasets(); // таблицы наборов создаются лениво
  listSections();
  db.exec("DELETE FROM agentmemory_kb_documents; DELETE FROM agentmemory_kb_datasets; DELETE FROM knowledge_datasets; DELETE FROM knowledge_dataset_sections;");
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    calls.push(String(url));
    if (String(url).includes("/forget")) return Response.json({ success: true, deleted: 1 });
    return Response.json({ success: true, memory: { id: `mem-${calls.length}` } });
  }));
});
afterEach(() => vi.unstubAllGlobals());

function artifactsDataset(): string {
  const section = createSection(ARTIFACTS_SECTION_TITLE);
  const ds = createKnowledgeDataset("Артефакты чата");
  ensureDatasetRows([ds.id]);
  patchDataset(ds.id, { enabled: true, section_id: section.id });
  return ds.id;
}

it("без включённого набора складывать некуда: возвращается пусто", async () => {
  expect(artifactsDatasetId()).toBe("");
  const saved = await archiveChatArtifacts({ text: "```html\n<b>Привет</b>\n```", scope: "m1" });
  expect(saved).toEqual([]);
  expect(calls).toEqual([]);
});

it("HTML-артефакт ответа становится документом набора «Артефакты чата»", async () => {
  const dataset = artifactsDataset();
  expect(artifactsDatasetId()).toBe(dataset);
  const saved = await archiveChatArtifacts({
    text: "Смотри результат:\n```html\n<html><title>Отчёт по складу</title><body>ok</body></html>\n```\n",
    scope: "msg-1",
  });
  expect(saved).toHaveLength(1);
  expect(saved[0].title).toBe("Отчёт по складу");
  const stored = db.prepare("SELECT name, content, dataset_id FROM agentmemory_kb_documents WHERE dataset_id = ?").all(dataset) as Array<{ name: string; content: string; dataset_id: string }>;
  expect(stored).toHaveLength(1);
  expect(stored[0].content).toContain("Отчёт по складу");
});

it("повторная обработка того же ответа заменяет копию, а не двоит поиск", async () => {
  const dataset = artifactsDataset();
  const text = "```html\n<html><title>A</title><body>раз</body></html>\n```";
  await archiveChatArtifacts({ text, scope: "msg-1" });
  await archiveChatArtifacts({ text: text.replace("раз", "два"), scope: "msg-1" });
  const rows = db.prepare("SELECT content FROM agentmemory_kb_documents WHERE dataset_id = ?").all(dataset) as Array<{ content: string }>;
  expect(rows).toHaveLength(1);
  expect(rows[0].content).toContain("два");
});

it("схема archify сохраняется файлом в тот же набор", async () => {
  const dataset = artifactsDataset();
  const file = path.join(DIR, "diagram.html");
  fs.writeFileSync(file, "<html><title>Устройство склада</title><body>s</body></html>", "utf8");
  const saved = await archiveDiagramFile({ file, scope: "diagram-1" });
  expect(saved?.title).toBe("Устройство склада");
  const rows = db.prepare("SELECT dataset_id FROM agentmemory_kb_documents").all() as Array<{ dataset_id: string }>;
  expect(rows).toHaveLength(1);
  expect(rows[0].dataset_id).toBe(dataset);
});

it("заголовок берётся из <title>, без него остаётся пустым", () => {
  expect(htmlArtifactTitle("<html><title>Мой отчёт</title></html>")).toBe("Мой отчёт");
  expect(htmlArtifactTitle("<html><body>без заголовка</body></html>")).toBe("");
});
