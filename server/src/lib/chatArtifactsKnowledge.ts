// Артефакты чата в базу знаний (владелец 28.11.2026: «там есть же папка в базе
// знаний, артефакты чата… почему мы тогда ничего не складируем?»).
//
// HTML-артефакты из ответа роли и схемы archify раньше жили только строкой в
// сообщении или файлом на диске: найти их смысловым поиском было нельзя, а в
// ленте чата они теряются. Здесь они становятся документами набора «Артефакты
// чата» — в приложении их видно в своём разделе, а поиск по базе их находит.
//
// Сбой склада не должен ломать ход роли: вызывающая сторона запускает это
// фоном, ошибку пишет в журнал. Имя документа детерминированное, поэтому
// повторный разбор того же ответа заменяет копию, а не плодит дубли.
import fs from "node:fs";
import crypto from "node:crypto";
import db from "../db.js";
import {
  knowledgeDocuments,
  removeKnowledgeDocuments,
  storeKnowledgeDocument,
} from "./agentMemoryKnowledge.js";
import { listSections } from "./knowledgeRegistry.js";
import { chatBlocks } from "./chatBlocks.js";

/** Раздел-полка артефактов в базе знаний TaskFlow. */
export const ARTIFACTS_SECTION_TITLE = "Артефакты чата";

/** Включённый набор раздела «Артефакты чата»; пустая строка — складывать некуда. */
export function artifactsDatasetId(): string {
  const section = listSections().find((s) => s.title === ARTIFACTS_SECTION_TITLE);
  if (!section) return "";
  const row = db
    .prepare(
      "SELECT dataset_id FROM knowledge_datasets WHERE enabled = 1 AND section_id = ? ORDER BY dataset_id LIMIT 1",
    )
    .get(section.id) as { dataset_id: string } | undefined;
  return row?.dataset_id ?? "";
}

/** Заголовок из `<title>` артефакта; пусто — вызывающий даст имя по умолчанию. */
export function htmlArtifactTitle(html: string): string {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html ?? "");
  return match ? match[1].replace(/\s+/g, " ").trim().slice(0, 120) : "";
}

export type SavedChatArtifact = { name: string; title: string; document_id: string };

function artifactName(scope: string, index: number, kind: string): string {
  const safe = String(scope).replace(/[^\w.-]+/g, "").slice(0, 64) || "chat";
  return `chat-artifact-${safe}-${kind}-${index}.html`;
}

/** Заменить прежнюю копию тем же именем и залить заново — иначе поиск двоит. */
async function replaceDocument(dataset: string, name: string, text: string): Promise<string | null> {
  const existing = knowledgeDocuments(dataset, 1, 1000, name).docs as Array<{ id: string }>;
  if (existing.length) await removeKnowledgeDocuments(dataset, existing.map((d) => d.id));
  const saved = await storeKnowledgeDocument(dataset, name, Buffer.from(text, "utf8"));
  return saved.id ?? null;
}

/**
 * Сохранить HTML-артефакты ответа роли. `scope` — id сообщения: по нему имя
 * документа остаётся тем же при повторной обработке.
 */
export async function archiveChatArtifacts(params: {
  text: string;
  scope: string;
  dataset?: string;
}): Promise<SavedChatArtifact[]> {
  const dataset = params.dataset ?? artifactsDatasetId();
  if (!dataset) return [];
  const saved: SavedChatArtifact[] = [];
  let index = 0;
  for (const block of chatBlocks(String(params.text ?? ""))) {
    if (block.type !== "html") continue;
    const i = index++;
    const html = String(block.html ?? "");
    if (!html.trim()) continue;
    const title = htmlArtifactTitle(html) || `HTML-артефакт ${i + 1}`;
    const name = artifactName(params.scope, i, "html");
    const document_id = await replaceDocument(dataset, name, html);
    if (document_id) saved.push({ name, title, document_id });
  }
  return saved;
}

/** Сохранить готовую схему archify (HTML-файл) в набор артефактов. */
export async function archiveDiagramFile(params: {
  file: string;
  scope?: string;
  dataset?: string;
}): Promise<SavedChatArtifact | null> {
  const dataset = params.dataset ?? artifactsDatasetId();
  if (!dataset) return null;
  const text = fs.readFileSync(params.file, "utf8");
  if (!text.trim()) return null;
  const title = htmlArtifactTitle(text) || `Схема ${crypto.createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
  const name = artifactName(params.scope ?? params.file, 0, "diagram");
  const document_id = await replaceDocument(dataset, name, text);
  return document_id ? { name, title, document_id } : null;
}
