export const ROLE_REPORT_SECTIONS = ["Результат", "Что сделано", "Проверки", "Ограничения", "Материалы"];
export function validateRoleReport(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("report_markdown обязателен: читаемый отчёт о результате этапа. Передай его в том же вызове — Markdown с разделами " + ROLE_REPORT_SECTIONS.map(s => "## " + s).join(", ") + "; каждый раздел не пустой.");
  const markdown = value.trim();
  if (markdown.length > 64000) throw new Error("report_markdown: максимум 64000 символов.");
  const prose = markdown.replace(/^[ \t]*(\x60{3,}|~{3,})[\s\S]*?^[ \t]*\1[ \t]*$/gm, "");
  const headings = [...prose.matchAll(/^##[ \t]+(.+?)[ \t]*#*[ \t]*$/gm)];
  // Все проблемы сразу: по одному разделу за попытку роль тратила четыре хода.
  const missing: string[] = [];
  const empty: string[] = [];
  for (const section of ROLE_REPORT_SECTIONS) {
    const heading = headings.find(h => h[1].trim() === section);
    if (!heading) { missing.push(section); continue; }
    const next = headings.find(h => h.index! > heading.index!);
    const content = prose.slice(heading.index! + heading[0].length, next?.index ?? prose.length).trim();
    if (!content || !/[\p{L}\p{N}]/u.test(content)) empty.push(section);
  }
  if (missing.length || empty.length) {
    const parts: string[] = [];
    if (missing.length) parts.push("нет разделов: " + missing.map(s => "«" + s + "»").join(", "));
    if (empty.length) parts.push("пустые разделы: " + empty.map(s => "«" + s + "»").join(", "));
    throw new Error("report_markdown: " + parts.join("; ") + ". Нужны все пять: " + ROLE_REPORT_SECTIONS.map(s => "## " + s).join(", ") + " — каждый с содержательным текстом. Передай отчёт целиком одним вызовом.");
  }
  return markdown;
}
