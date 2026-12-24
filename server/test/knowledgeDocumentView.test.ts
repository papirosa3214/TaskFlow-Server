import { describe, expect, it } from "vitest";
import { applyDocumentView, isDefaultView, NO_PROJECT } from "../src/lib/knowledgeDocumentView.js";

const rows = [
  { name: "taskflow-1.md", title: "Яблоко", project: "A", size: 10, updated_at: "2026-11-01T10:00:00Z", indexed: true },
  { name: "taskflow-2.md", title: "арбуз", project: "B", size: 300, updated_at: "2026-11-03T10:00:00Z", indexed: false },
  { name: "taskflow-3.md", title: "", project: null, size: 20, updated_at: "2026-11-02T10:00:00Z", indexed: true },
];
describe("Вид списка документов", () => {
  it("по умолчанию — без изменений", () => { expect(isDefaultView({})).toBe(true); expect(isDefaultView({ sort: "title" })).toBe(false); });
  it("по заголовку без учёта регистра; пустой заголовок — по имени файла (кириллица раньше латиницы)", () => {
    expect(applyDocumentView(rows, { sort: "title" }).rows.map((r) => r.name)).toEqual(["taskflow-2.md", "taskflow-1.md", "taskflow-3.md"]);
    expect(applyDocumentView(rows, { sort: "title", order: "desc" }).rows[0].name).toBe("taskflow-3.md");
  });
  it("по обновлению: сначала новые; по размеру: сначала большие", () => {
    expect(applyDocumentView(rows, { sort: "updated" }).rows[0].name).toBe("taskflow-2.md");
    expect(applyDocumentView(rows, { sort: "size", order: "asc" }).rows[0].name).toBe("taskflow-1.md");
  });
  it("фильтры: проект, без проекта, статус, поиск", () => {
    expect(applyDocumentView(rows, { project: "A" }).rows).toHaveLength(1);
    expect(applyDocumentView(rows, { project: NO_PROJECT }).rows.map((r) => r.name)).toEqual(["taskflow-3.md"]);
    expect(applyDocumentView(rows, { status: "pending" }).rows.map((r) => r.name)).toEqual(["taskflow-2.md"]);
    expect(applyDocumentView(rows, { q: "ЯБЛ" }).rows).toHaveLength(1);
  });
  it("список проектов считается по всем строкам", () => {
    expect(applyDocumentView(rows, { project: "A" }).projects).toEqual([{ name: "A", count: 1 }, { name: "B", count: 1 }]);
  });
});
