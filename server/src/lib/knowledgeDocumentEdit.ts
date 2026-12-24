import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import db from "../db.js";
import { knowledgeDoc } from "./agentMemoryKnowledge.js";
import { agentMemorySave, agentMemoryRequest } from "./agentMemoryClient.js";
import { docIdFromName, frontmatter } from "./ragflowClient.js";

export class KnowledgeEditError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}
type Document = NonNullable<ReturnType<typeof knowledgeDoc>> & { original: Buffer };
const TEXT_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".csv", ".json", ".yaml", ".yml", ".xml", ".html", ".htm", ".log", ".swift", ".ts", ".js", ".py"]);
const revisionOf = (doc: Document) => createHash("sha256").update(doc.original).digest("hex");
const headerOf = (text: string) => /^---\s*\n[\s\S]*?\n---\s*\n?/.exec(text)?.[0] ?? "";
function readDocument(dataset: string, id: string): Document {
  const doc = knowledgeDoc(dataset, id) as Document | undefined;
  if (!doc) throw new KnowledgeEditError(404, "Документ не найден");
  return doc;
}
function editable(doc: Document): boolean {
  if (!TEXT_EXTENSIONS.has(path.extname(doc.name).toLowerCase())) return false;
  const noteId = frontmatter(doc.content).doc_id || docIdFromName(doc.name);
  return !noteId || !db.prepare("SELECT 1 FROM user_notes WHERE id=?").get(noteId);
}
export function knowledgeEditInfo(dataset: string, id: string) {
  const doc = readDocument(dataset, id);
  if (!editable(doc)) return { editable: false };
  const text = doc.original.toString("utf8");
  return { editable: true, source_text: text.slice(headerOf(text).length), revision: revisionOf(doc) };
}

/** Новые фрагменты подтверждаются до замены БД; прежний оригинал не теряется при отказе. */
export async function replaceKnowledgeText(dataset: string, id: string, text: string, revision: string) {
  const doc = readDocument(dataset, id);
  if (!editable(doc)) throw new KnowledgeEditError(415, "Этот документ доступен только на чтение; заметку редактируйте в Дневнике");
  if (revision !== revisionOf(doc)) throw new KnowledgeEditError(409, "Документ уже изменён. Сохраните свой черновик и перечитайте документ");
  if (text.includes("\0") || Buffer.byteLength(text, "utf8") > 15 * 1024 * 1024)
    throw new KnowledgeEditError(400, "Ожидается текстовый документ до 15 МБ");
  const content = headerOf(doc.original.toString("utf8")) + text;
  const original = Buffer.from(content, "utf8");
  if (original.equals(doc.original)) return knowledgeEditInfo(dataset, id);
  const old = JSON.parse(doc.memories) as Array<{id:string;text:string}>;
  const oldIds = new Set(old.map(m => m.id));
  const memories: Array<{id:string;text:string;agentId:string}> = [];
  const editScope = `taskflow:knowledge:${id}:edit:${randomUUID()}`;
  const forget = async (ids: string[]) => {
    for (const memoryId of ids) await agentMemoryRequest("/forget", { memoryId }).catch(() => undefined);
  };
  try {
    for (let offset=0; offset<content.length; offset+=2800) {
      const chunk = content.slice(offset, offset+3000);
      const agentId = `${editScope}:${memories.length}`;
      const memoryId = await agentMemorySave(chunk, `taskflow:knowledge:${dataset}`, agentId);
      memories.push({id: memoryId, text: chunk, agentId});
    }
    const changed = db.prepare(`UPDATE agentmemory_kb_documents SET content=?, original=?, memories=?
      WHERE id=? AND dataset_id=? AND original=?`).run(content, original, JSON.stringify(memories), id, dataset, doc.original);
    if (changed.changes !== 1) throw new KnowledgeEditError(409, "Документ изменился во время сохранения. Ваш черновик не записан");
  } catch (error) {
    await forget(memories.filter(m => !oldIds.has(m.id)).map(m => m.id));
    throw error;
  }
  // Неудавшееся удаление старого фрагмента не отменяет подтверждённый новый оригинал:
  // поиск использует только memory_id из актуальной строки документа.
  const newIds = new Set(memories.map(m => m.id));
  await forget(old.filter(m => !newIds.has(m.id)).map(m => m.id));
  return knowledgeEditInfo(dataset, id);
}
