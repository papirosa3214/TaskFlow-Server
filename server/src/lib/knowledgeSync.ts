import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import db from "../db.js";
import { agentMemorySecret } from "./agentMemoryClient.js";
import { defaultKnowledgeDataset, knowledgeRequest, knowledgeDatasets, notesKnowledgeDataset, ensureNotesKnowledgeDataset } from "./agentMemoryKnowledge.js";
import { tiptapToMarkdown } from "./tiptapToMarkdown.js";

export const KB_ALGO = "content-v1";
const PREFIX = "taskflow-";
const UPLOAD_BATCH = 10;
const PARSE_BATCH = 20;
/** Суточный прогон — не раньше этого часа по местному времени. */
const DAILY_AT = { hour: 6, minute: 20 };

const ragflowToken = agentMemorySecret;
export const defaultDataset = defaultKnowledgeDataset;
export const ragflow = knowledgeRequest;

// ── Хэш смысла (порт ~/kb/kb_content_hash.py, ALGO content-v1) ──────────

const BOOKKEEPING_KEYS = new Set([
  "created", "created_at", "updated", "updated_at", "modified", "modified_at",
  "synced", "synced_at", "last_synced", "indexed", "indexed_at",
  "id", "uuid", "hash", "checksum", "mtime", "revision", "version",
  "verified", "verified_at", "checked", "checked_at",
]);

function splitFrontmatter(text: string): [string[], string] {
  if (!text.startsWith("---")) return [[], text];
  const lines = text.split("\n");
  if (lines[0].trim() !== "---") return [[], text];
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "---" || t === "...") return [lines.slice(1, i), lines.slice(i + 1).join("\n")];
  }
  return [[], text];
}

function stripBookkeeping(lines: string[]): string[] {
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const stripped = line.replace(/^\s+/, "");
    const indented = line.length !== stripped.length;
    if (indented || !stripped) {
      if (!skipping) out.push(line);
      continue;
    }
    skipping = false;
    if (stripped.includes(":")) {
      const key = stripped.split(":", 1)[0].trim().replace(/^["']+|["']+$/g, "").toLowerCase();
      if (BOOKKEEPING_KEYS.has(key)) {
        skipping = true;
        continue;
      }
    }
    out.push(line);
  }
  return out;
}

/** sha1 значимого содержания: шапка без служебных ключей + тело. */
export function contentSha(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const [fm, body] = splitFrontmatter(normalized);
  const significant = stripBookkeeping(fm).join("\n").trim();
  const cleanBody = body.split("\n").map((l) => l.replace(/\s+$/, "")).join("\n").trim();
  const payload = significant ? `${significant}\n\n${cleanBody}` : cleanBody;
  return crypto.createHash("sha1").update(payload, "utf8").digest("hex");
}

// ── Документ из заметки ─────────────────────────────────────────────────

function yamlScalar(value: string | null | undefined): string {
  const s = (value ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"').split(/\s+/).filter(Boolean).join(" ");
  return `"${s}"`;
}

type NoteRow = {
  id: string; title: string | null; content: string; created_at: string; updated_at: string;
  folder_name: string | null; project_name: string | null; dataset_id: string | null;
};

const NOTE_SQL = `
  SELECT un.id, un.title, un.content, un.created_at, un.updated_at, jf.name AS folder_name,
         (SELECT p.name FROM projects p WHERE p.notes_folder_id = un.folder_id ORDER BY p.created_at LIMIT 1) AS project_name,
         (SELECT p.knowledge_dataset_id FROM projects p WHERE p.notes_folder_id = un.folder_id ORDER BY p.created_at LIMIT 1) AS dataset_id
    FROM user_notes un LEFT JOIN journal_folders jf ON jf.id = un.folder_id`;

export type KnowledgeDocument = { name: string; dataset: string; text: string };

/** Документ индекса из строки заметки; пустая заметка — null (индексу бесполезна). */
function documentOf(row: NoteRow): KnowledgeDocument | null {
  const body = tiptapToMarkdown(row.content).trim();
  if (!body) return null;
  const title = (row.title ?? "").trim() || "без названия";
  let text = [
    "---",
    "source: taskflow",
    `doc_id: ${yamlScalar(row.id)}`,
    `title: ${yamlScalar(title)}`,
    `project: ${yamlScalar(row.project_name || "(вне проекта)")}`,
    `folder: ${yamlScalar(row.folder_name || "(без папки)")}`,
    `created_at: ${yamlScalar(row.created_at)}`,
    `updated_at: ${yamlScalar(row.updated_at)}`,
    "---",
    "",
  ].join("\n");
  if (!body.startsWith("# ")) text += `# ${title}\n\n`;
  text += body + "\n";
  const name = `${PREFIX}${row.id}.md`;
  const datasets = knowledgeDatasets();
  const existing = db.prepare("SELECT dataset_id FROM agentmemory_kb_documents WHERE name=? ORDER BY created_at,id LIMIT 1").get(name) as {dataset_id:string}|undefined;
  const mark = loadState()[name];
  const previous = mark?.includes("@") ? mark.slice(mark.lastIndexOf("@")+1) : "";
  const preserved = existing?.dataset_id || previous;
  // Чтение ничего не создаёт. Существующие документы и прежнее состояние
  // сохраняют свой набор: суточный sync не переселяет старые заметки.
  const dataset = datasets.some(d=>d.id===row.dataset_id) ? row.dataset_id!
    : datasets.some(d=>d.id===preserved) ? preserved : notesKnowledgeDataset();
  return { name, dataset, text };
}

/** Отчёт сдачи работы — рассказ роли, не знание. В индекс базы он не входит. */
export function isDeliveryReport(noteId: string): boolean {
  return Boolean(
    db.prepare(
      "SELECT 1 AS ok FROM task_events WHERE kind = 'role_result_report' AND to_value = ? LIMIT 1",
    ).get(noteId),
  );
}

export function noteDocument(noteId: string): KnowledgeDocument | null {
  const row = db.prepare(`${NOTE_SQL} WHERE un.id = ?`).get(noteId) as NoteRow | undefined;
  if (!row) throw new Error("Заметка не найдена");
  if (isDeliveryReport(noteId)) return null;
  return documentOf(row);
}

function deliveryReportIds(): Set<string> {
  const rows = db.prepare(
    "SELECT DISTINCT to_value AS id FROM task_events WHERE kind = 'role_result_report' AND to_value IS NOT NULL",
  ).all() as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

function allDocuments(): Map<string, KnowledgeDocument> {
  const reports = deliveryReportIds();
  const out = new Map<string, KnowledgeDocument>();
  for (const row of db.prepare(NOTE_SQL).all() as NoteRow[]) {
    if (reports.has(row.id)) continue;
    const doc = documentOf(row);
    if (doc && loadState()[doc.name]) out.set(doc.name, doc);
  }
  return out;
}

// ── Состояние ────────────────────────────────────────────────────────────

function stateDir(): string {
  return process.env.TASKFLOW_KB_SYNC_DIR || path.join(os.homedir(), ".local", "state", "taskflow-agentmemory-sync");
}
const statePath = () => path.join(stateDir(), "state.json");
const heartbeatPath = () => path.join(stateDir(), "last-run.json");
type SyncState = Record<string, string>;

function loadState(): SyncState {
  for (const file of [statePath()]) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")) as SyncState;
    } catch {
      // нет файла — пробуем следующий
    }
  }
  return {};
}

function saveState(state: SyncState): void {
  fs.mkdirSync(stateDir(), { recursive: true });
  const tmp = statePath() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 0));
  fs.renameSync(tmp, statePath());
}

const markOf = (doc: KnowledgeDocument) => `${contentSha(doc.text)}@${doc.dataset}`;

/** Кнопка «В базу знаний» залила документ сама — синк не должен заливать его повторно. */
export function rememberUploaded(doc: KnowledgeDocument): void {
  const state = loadState();
  state[doc.name] = markOf(doc);
  state.__algo = KB_ALGO;
  saveState(state);
}

// ── AgentMemory ──────────────────────────────────────────────────────────────

async function existingDocs(dataset: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let page = 1; ; page++) {
    const d = await ragflow(`/api/v1/datasets/${dataset}/documents?page=${page}&page_size=200`);
    const docs = ((d?.data?.docs ?? []) as Array<{ id: string; name: string }>);
    for (const x of docs) if (x.name?.startsWith(PREFIX)) out.set(x.name, x.id);
    if (docs.length < 200) break;
  }
  return out;
}

export async function deleteDocs(dataset: string, ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 100) {
    await ragflow(`/api/v1/datasets/${dataset}/documents`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: ids.slice(i, i + 100) }),
    });
  }
}

export async function uploadDocs(dataset: string, docs: KnowledgeDocument[]): Promise<string[]> {
  const form = new FormData();
  for (const doc of docs) form.append("file", new Blob([doc.text], { type: "text/markdown" }), doc.name);
  const uploaded = await ragflow(`/api/v1/datasets/${dataset}/documents`, { method: "POST", body: form });
  const ids = ((uploaded?.data ?? []) as Array<{ id: string }>).map((d) => d.id);
  for (let i = 0; i < ids.length; i += PARSE_BATCH) {
    await ragflow(`/api/v1/datasets/${dataset}/chunks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ document_ids: ids.slice(i, i + PARSE_BATCH) }),
    });
  }
  return ids;
}

/**
 * Перезалить ОДНУ заметку сейчас (09.11.2026, очередь индексации).
 *
 * Отличие от `pushNoteToKnowledge` (кнопка «В базу знаний»): здесь снимаются
 * копии и в прежнем датасете. Заметка переехала в другой проект — значит, у
 * неё другой датасет, и старая копия иначе осталась бы в чужом индексе
 * навсегда: суточный прогон убирает такое только по своему состоянию, а
 * состояние знает лишь один «текущий» датасет на имя.
 *
 * Пустая заметка — не сбой: индексировать нечего, копии убираем.
 */
export async function reindexNote(
  noteId: string,
): Promise<{ dataset: string; document_id: string | null; empty: boolean }> {
  const name = `${PREFIX}${noteId}.md`;
  const doc = noteDocument(noteId);
  if (doc && !doc.dataset) doc.dataset = ensureNotesKnowledgeDataset();
  const state = loadState();
  const previous = state[name];
  const previousDataset = previous?.includes("@") ? previous.slice(previous.lastIndexOf("@") + 1) : "";

  const datasets = new Set<string>();
  if (previousDataset) datasets.add(previousDataset);
  if (doc) datasets.add(doc.dataset);

  for (const dataset of datasets) {
    const listed = await ragflow(
      `/api/v1/datasets/${dataset}/documents?name=${encodeURIComponent(name)}&page=1&page_size=10`,
    );
    const old = ((listed?.data?.docs ?? []) as Array<{ id: string; name: string }>)
      .filter((d) => d.name === name)
      .map((d) => d.id);
    if (old.length) await deleteDocs(dataset, old);
  }

  if (!doc) {
    if (state[name]) {
      delete state[name];
      saveState(state);
    }
    return { dataset: "", document_id: null, empty: true };
  }

  const [documentId] = await uploadDocs(doc.dataset, [doc]);
  rememberUploaded(doc);
  return { dataset: doc.dataset, document_id: documentId ?? null, empty: false };
}

// ── Прогон ───────────────────────────────────────────────────────────────

export type SyncReport = { documents: number; uploaded: number; deleted: number };

/** Обновить только документы, уже явно отправленные в новый индекс. */
export async function runKnowledgeSync(opts: { full?: boolean } = {}): Promise<SyncReport> {
  if (!ragflowToken()) throw new Error("Настройте подключение AgentMemory");
  const desired = allDocuments();
  // Только путь записи восстанавливает недостающий набор для старой отметки без dataset.
  for (const doc of desired.values()) if (!doc.dataset) doc.dataset = ensureNotesKnowledgeDataset();
  const prev = loadState();
  const state: SyncState = opts.full ? {} : { ...prev };
  const cur = new Map([...desired].map(([name, doc]) => [name, markOf(doc)]));

  const datasets = new Set<string>([...desired.values()].map((d) => d.dataset));
  for (const value of Object.values(prev)) if (value.includes("@")) datasets.add(value.slice(value.lastIndexOf("@") + 1));
  const fallback = defaultDataset();
  if (fallback) datasets.add(fallback);
  const existing = new Map<string, Map<string, string>>();
  for (const ds of [...datasets].sort()) existing.set(ds, await existingDocs(ds));
  const owned = new Set(Object.keys(prev).filter((n) => n !== "__algo"));

  const plannedUpload: KnowledgeDocument[] = [];
  for (const name of [...desired.keys()].sort()) {
    const doc = desired.get(name)!;
    const already = existing.get(doc.dataset)?.has(name) ?? false;
    if (opts.full || !already || state[name] !== cur.get(name)) plannedUpload.push(doc);
  }
  const plannedDelete: Array<{ dataset: string; name: string; id: string }> = [];
  for (const [dataset, docs] of existing) {
    for (const [name, id] of docs) {
      if (!owned.has(name)) continue; // не наше — не трогаем
      const want = desired.get(name);
      if (!want || want.dataset !== dataset) plannedDelete.push({ dataset, name, id });
    }
  }

  let deleted = 0;
  for (const dataset of new Set(plannedDelete.map((d) => d.dataset))) {
    const ids = plannedDelete.filter((d) => d.dataset === dataset).map((d) => d.id);
    await deleteDocs(dataset, ids);
    deleted += ids.length;
  }
  for (const d of plannedDelete) if (!desired.has(d.name)) delete state[d.name];

  let uploaded = 0;
  for (const dataset of new Set(plannedUpload.map((d) => d.dataset))) {
    const items = plannedUpload.filter((d) => d.dataset === dataset);
    for (let i = 0; i < items.length; i += UPLOAD_BATCH) {
      const batch = items.slice(i, i + UPLOAD_BATCH);
      // Заново залитый документ заменяет прежнюю копию — иначе поиск двоит.
      const dup = batch.map((d) => existing.get(dataset)?.get(d.name)).filter((x): x is string => Boolean(x));
      if (dup.length) await deleteDocs(dataset, dup);
      uploaded += (await uploadDocs(dataset, batch)).length;
      for (const d of batch) state[d.name] = cur.get(d.name)!;
      state.__algo = KB_ALGO;
      saveState(state); // после каждого батча: обрыв не заставит лить всё заново
    }
  }
  state.__algo = KB_ALGO;
  saveState(state);
  return { documents: desired.size, uploaded, deleted };
}

// ── Раз в сутки + отметка живости + сигнал о сбое ───────────────────────

type Heartbeat = { at: string; at_epoch: number; ok: boolean; error?: string } & Partial<SyncReport>;

function readHeartbeat(): Heartbeat | null {
  try {
    return JSON.parse(fs.readFileSync(heartbeatPath(), "utf8")) as Heartbeat;
  } catch {
    return null;
  }
}

function writeHeartbeat(hb: Heartbeat): void {
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(heartbeatPath(), JSON.stringify(hb));
}

function localDay(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/** Пора ли суточный прогон: после 06:20 и сегодня ещё не было удачного. */
export function isSyncDue(now: Date, last: Heartbeat | null): boolean {
  const after = now.getHours() > DAILY_AT.hour || (now.getHours() === DAILY_AT.hour && now.getMinutes() >= DAILY_AT.minute);
  if (!after) return false;
  if (!last?.ok) return !last || now.getTime() - last.at_epoch >= 60 * 60 * 1000; // сбой — повтор через час
  return localDay(new Date(last.at_epoch)) !== localDay(now);
}

function notifyOwner(text: string): void {
  const owner = db.prepare("SELECT id FROM users WHERE role = 'owner' AND COALESCE(archived, 0) = 0 ORDER BY created_at LIMIT 1").get() as { id: string } | undefined;
  if (!owner) return;
  db.prepare("INSERT INTO notifications (id, user_id, type, task_id, text, actor_id) VALUES (?, ?, 'kb_sync', NULL, ?, NULL)")
    .run(crypto.randomUUID(), owner.id, text);
}

let running = false;

/** Один прогон с отметкой живости; о НОВОМ сбое — уведомление владельцу. */
export async function runKnowledgeSyncWithHeartbeat(): Promise<Heartbeat> {
  if (running) return readHeartbeat() ?? { at: new Date().toISOString(), at_epoch: Date.now(), ok: false, error: "уже идёт" };
  running = true;
  const previous = readHeartbeat();
  try {
    const report = await runKnowledgeSync();
    const hb: Heartbeat = { at: new Date().toISOString(), at_epoch: Date.now(), ok: true, ...report };
    writeHeartbeat(hb);
    return hb;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const hb: Heartbeat = { at: new Date().toISOString(), at_epoch: Date.now(), ok: false, error: message };
    writeHeartbeat(hb);
    if (previous?.ok !== false) {
      try {
        notifyOwner(`Выгрузка документации в базу знаний не удалась: ${message}`);
      } catch (err) {
        console.warn("[kb-sync] уведомление не записано:", err);
      }
    }
    return hb;
  } finally {
    running = false;
  }
}

// Владелец 28.11.2026: с чистого листа, без фоновой переиндексации старых заметок.
// Новые артефакты поступают через очередь событий заметок и явную кнопку.
export function startKnowledgeSyncSchedule(): () => void { return () => {}; }
