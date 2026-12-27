// Старые имена DTO сохранены для установленного приложения; backend — AgentMemory.
import { agentMemorySecret } from "./agentMemoryClient.js";
import { defaultKnowledgeDataset, knowledgeRequest, knowledgeDatasets, knowledgeDocuments, storeKnowledgeDocument, removeKnowledgeDocuments, knowledgeDoc, searchKnowledge } from "./agentMemoryKnowledge.js";
export const ragflowToken = agentMemorySecret;
export const ragflowDataset = defaultKnowledgeDataset;
export const isConfigured = () => Boolean(agentMemorySecret());
export const ragflow = knowledgeRequest;
/** Поля YAML-шапки, которую кладёт синк: проект, заголовок, doc_id заметки. */
export function frontmatter(text: string): Record<string, string> {
  const match = /^---\s*\n([\s\S]*?)\n---\s*(\n|$)/.exec(text || "");
  if (!match) return {};
  const out: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const kv = /^\s*([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    out[kv[1]] = kv[2].trim().replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"');
  }
  return out;
}

/** Имя документа в датасете — `taskflow-<note_id>.md` (см. PREFIX в синке). */
export function docIdFromName(name: string): string | null {
  const m = /^taskflow-(.+)\.md$/.exec(name || "");
  return m ? m[1] : null;
}

export interface RagflowDataset {
  id: string;
  name: string;
  document_count?: number;
  chunk_count?: number;
  update_date?: string;
  [key: string]: unknown;
}


export async function listDatasets():Promise<RagflowDataset[]> { return knowledgeDatasets(false); }
export async function listDocuments(dataset:string,page=1,pageSize=50) {return knowledgeDocuments(dataset,page,pageSize,undefined,false);}
export async function uploadDocument(dataset:string,name:string,bytes:Uint8Array,_contentType?:string) {return storeKnowledgeDocument(dataset,name,bytes);}
export const deleteDocuments = removeKnowledgeDocuments;
export async function parseDocuments(dataset:string,ids:string[]) {for(const id of ids) if(!knowledgeDoc(dataset,id)) throw new Error("Документ не найден");}
export interface DocumentStatus {id:string;name:string;run:string;progress:number;message:string;chunk_count:number;}
export async function documentStatus(dataset:string,id:string):Promise<DocumentStatus> {
 const doc=knowledgeDoc(dataset,id);if(!doc) throw new Error("Документ не найден");
 return {id,name:doc.name,run:"DONE",progress:1,message:"Индекс AgentMemory готов",chunk_count:JSON.parse(doc.memories).length};
}
export async function documentText(dataset:string,id:string):Promise<string|null> {return knowledgeDoc(dataset,id)?.content ?? null;}
export const documentChunksText = documentText;
export async function retrieval(body:Record<string,unknown>) {const data=await searchKnowledge(body); return {chunks:data.chunks,docAggs:data.doc_aggs};}
export function looksBinary(text: string): boolean {
  const head = text.slice(0, 2000);
  if (head.startsWith("%PDF") || head.startsWith("PK")) return true;
  if (head.includes("\u0000")) return true;
  return (head.match(/\uFFFD/g)?.length ?? 0) > 20;
}
