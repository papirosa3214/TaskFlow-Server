import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const START = "<!-- taskflow-memory:start -->";
const END = "<!-- taskflow-memory:end -->";

export interface MemoryFileRecordInput {
  id: string;
  scope: "team" | "role" | "project";
  roleKey: string | null;
  projectId: string | null;
  kind: string;
  title: string | null;
  text: string;
  pinned: boolean;
}

export interface MemoryFileRecord extends MemoryFileRecordInput {
  fileRoleKey: string | null;
  section: string;
}

function rolesRoot(): string {
  return path.resolve(process.env.TASKFLOW_ROLES_DIR || path.join(os.homedir(), "taskflow", "roles"));
}

/** Личный MARKDOWN-файл роли. */
export function roleMemoryFile(roleKey: string | null): string | null {
  if (!roleKey || !/^[a-z][a-z0-9_-]{1,31}$/.test(roleKey)) return null;
  return path.join(rolesRoot(), roleKey, "MEMORY.md");
}

function teamMemoryFile(): string {
  return path.join(rolesRoot(), "MEMORY.md");
}

function memoryFiles(roleKey: string | null): string[] {
  return [...new Set([teamMemoryFile(), roleMemoryFile(roleKey)].filter((file): file is string => Boolean(file)))];
}

function targetFile(input: MemoryFileRecordInput): string | null {
  return input.scope === "role" ? roleMemoryFile(input.roleKey) : teamMemoryFile();
}

function slug(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "team";
}

function sectionFor(input: Pick<MemoryFileRecordInput, "scope" | "roleKey" | "projectId">): string {
  if (input.scope === "role" && input.roleKey) return `role:${slug(input.roleKey)}`;
  if (input.scope === "project" && input.projectId) return `project:${slug(input.projectId)}`;
  return "team";
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function renderRecord(input: MemoryFileRecordInput): string {
  const scope = input.scope === "role" ? `роль ${input.roleKey ?? "?"}` : input.scope === "project" ? `проект ${input.projectId ?? "?"}` : "команда";
  const title = escapeCell(input.title || input.text.replace(/\s+/g, " ").trim().slice(0, 80));
  const body = input.text.replace(/\r\n/g, "\n").trim().replace(/^### /gm, "#### ");
  return [
    `### ${title}`,
    `- id: ${input.id}`,
    `- область: ${scope}`,
    `- вид: ${input.kind}${input.pinned ? ", закреплено" : ""}`,
    "",
    body,
  ].join("\n");
}

/** Служебные метаданные нужны только при переписывании блока. */
function recordMetadata(block: string): Pick<MemoryFileRecordInput, "id" | "scope" | "roleKey" | "projectId" | "kind" | "pinned"> | null {
  const id = /^- id: (.+)$/m.exec(block)?.[1]?.trim();
  const scopeLine = /^- область: (.+)$/m.exec(block)?.[1]?.trim();
  const kindLine = /^- вид: (.+)$/m.exec(block)?.[1]?.trim();
  if (!id || !scopeLine || !kindLine) return null;
  return {
    id,
    scope: scopeLine.startsWith("роль ") ? "role" : scopeLine.startsWith("проект ") ? "project" : "team",
    roleKey: scopeLine.startsWith("роль ") ? scopeLine.slice("роль ".length).trim() : null,
    projectId: scopeLine.startsWith("проект ") ? scopeLine.slice("проект ".length).trim() : null,
    kind: kindLine.replace(/,\s*закреплено$/, "").trim(),
    pinned: kindLine.includes("закреплено"),
  };
}

function parseRecord(fileRoleKey: string | null, section: string, block: string): MemoryFileRecord | null {
  const metadata = recordMetadata(block);
  if (!metadata) return null;
  const text = block.replace(/^### .*\r?\n/m, "")
    .replace(/^- (?:id|область|вид): .*\r?\n?/gm, "")
    .replace(/^#### /gm, "### ")
    .trim();
  return {
    ...metadata,
    fileRoleKey,
    section,
    title: /^### (.+)$/m.exec(block)?.[1]?.trim() || null,
    text,
  };
}

function sections(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const pattern = /<!-- taskflow-memory:section ([^\s]+) -->\r?\n([\s\S]*?)\r?\n<!-- \/taskflow-memory:section -->/g;
  for (const match of text.matchAll(pattern)) out.set(match[1], match[2]);
  return out;
}

function readFileText(file: string): string {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}

function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, text, { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch { /* уже переименован или не создан */ }
  }
}

/** Синхронизировать запись; ручной текст вне служебных маркеров сохраняется. */
export function syncMemoryFile(input: MemoryFileRecordInput & { deleted?: boolean }): void {
  const file = targetFile(input);
  if (!file) return;
  const fileRoleKey = input.scope === "role" ? input.roleKey : null;
  const section = sectionFor(input);
  const current = readFileText(file);
  const managedAt = current.indexOf(START);
  const managedEnd = current.lastIndexOf(END);
  const header = managedAt >= 0 ? current.slice(0, managedAt).trimEnd() : current.trimEnd() || "# Память TaskFlow\n\nЛокальная память.";
  const footer = managedEnd >= managedAt && managedEnd >= 0 ? current.slice(managedEnd + END.length).trimEnd() : "";
  const map = sections(managedAt >= 0 && managedEnd >= managedAt ? current.slice(managedAt, managedEnd + END.length) : "");
  const records = (map.get(section) ?? "")
    .split(/\n(?=### )/)
    .map((block) => parseRecord(fileRoleKey, section, block))
    .filter((record): record is MemoryFileRecord => Boolean(record))
    .filter((record) => record.id !== input.id);
  if (!input.deleted) records.push({ ...input, fileRoleKey, section });
  if (records.length) map.set(section, records.map(({ fileRoleKey: _fileRoleKey, section: _section, ...record }) => renderRecord(record)).join("\n\n"));
  else map.delete(section);
  const managed = [...map].map(([key, value]) => `<!-- taskflow-memory:section ${key} -->\n${value}\n<!-- /taskflow-memory:section -->`).join("\n\n");
  const parts = [header, START];
  if (managed) parts.push(managed);
  parts.push(END);
  if (footer) parts.push(footer);
  writeFile(file, `${parts.join("\n\n")}\n`);
}

/** Записи общего файла и личного файла роли. */
export function memoryFileRecords(roleKey: string | null): MemoryFileRecord[] {
  return memoryFiles(roleKey).flatMap((file) => {
    const fileRoleKey = file === roleMemoryFile(roleKey) ? roleKey : null;
    return [...sections(readFileText(file))].flatMap(([section, body]) => body
      .split(/\n(?=### )/)
      .map((block) => parseRecord(fileRoleKey, section, block))
      .filter((record): record is MemoryFileRecord => Boolean(record)));
  });
}

function visibleRecord(record: MemoryFileRecord, roleKey: string | null, projectId: string | null): boolean {
  return record.scope === "team" || (record.scope === "role" && record.roleKey === roleKey) || (record.scope === "project" && record.projectId === projectId);
}

/** Зеркало канонических SQLite-записей; ручной header сюда не входит. */
export function memoryFileText(roleKey: string | null, projectId: string | null = null): string {
  return memoryFileRecords(roleKey)
    .filter((record) => visibleRecord(record, roleKey, projectId))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned))
    .map((record) => `${record.title ? `## ${record.title}\n` : ""}${record.text}`)
    .join("\n\n")
    .trim();
}
