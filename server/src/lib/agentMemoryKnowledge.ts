// Наборы/разделы — метаданные TaskFlow, смысловой индекс — AgentMemory.
// Отдельные таблицы исключают неявный импорт старых идентификаторов RAGFlow.
import db from "../db.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { agentMemorySave, agentMemorySearch, agentMemoryRequest } from "./agentMemoryClient.js";
const exec = promisify(execFile);
function init() {
  db.exec(`CREATE TABLE IF NOT EXISTS agentmemory_kb_datasets (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS agentmemory_kb_documents (
    id TEXT PRIMARY KEY, dataset_id TEXT NOT NULL REFERENCES agentmemory_kb_datasets(id),
    name TEXT NOT NULL, content TEXT NOT NULL, original BLOB NOT NULL,
    memories TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);`);
}
// Ранее сервер автоматически складывал HTML ответов и схемы в эту коллекцию.
// Подлинные заметки в ней сохраняем; автогенерацию исключаем из выдачи.
const LEGACY_ARTIFACT_DATASET = "Артефакты чата";
const ACTIVE_KNOWLEDGE_DOCUMENT = "NOT (d.name = 'Артефакты чата' AND x.name LIKE 'chat-artifact-%')";
// Indexed copies of live notes are not standalone user documents. Keep them
// for retrieval and synchronisation, but omit them from the document shelf.
const STANDALONE_DOCUMENT = "NOT EXISTS (SELECT 1 FROM user_notes n WHERE x.name = 'taskflow-'||n.id||'.md')";
type Doc = {id:string;dataset_id:string;name:string;content:string;memories:string;created_at:string};
export function knowledgeDatasets(includeNoteProjections = true): any[] {
  init();
  return db.prepare(`SELECT d.id,d.name,d.created_at AS update_date,
    (SELECT count(*) FROM agentmemory_kb_documents x WHERE x.dataset_id=d.id AND ${ACTIVE_KNOWLEDGE_DOCUMENT}${includeNoteProjections ? "" : " AND " + STANDALONE_DOCUMENT}) AS document_count
    FROM agentmemory_kb_datasets d ORDER BY d.created_at,d.id`).all();
}
export function defaultKnowledgeDataset(): string {
  init();
  // Не выбирать устаревшую полку артефактов и выключенные владельцем наборы.
  return (db.prepare(`SELECT d.id FROM agentmemory_kb_datasets d
    LEFT JOIN knowledge_datasets r ON r.dataset_id = d.id
    WHERE d.name <> ? AND COALESCE(r.enabled,1)=1
    ORDER BY d.created_at,d.id LIMIT 1`).get(LEGACY_ARTIFACT_DATASET) as {id:string}|undefined)?.id ?? "";
}
// Поручение владельца 01–02.12.2026: новые заметки Дневника не смешивать с артефактами чата.
export const NOTES_DATASET_NAME = "Заметки Дневника";
export const notesKnowledgeDataset = (): string => knowledgeDatasets().find(d=>d.name===NOTES_DATASET_NAME)?.id ?? "";
export const ensureNotesKnowledgeDataset = (): string => notesKnowledgeDataset() || createKnowledgeDataset(NOTES_DATASET_NAME).id;
function requireDataset(id:string) {
  init();
  if (!db.prepare("SELECT 1 FROM agentmemory_kb_datasets WHERE id=?").get(id)) throw new Error("Создайте или выберите набор AgentMemory в базе знаний");
}
export function createKnowledgeDataset(name:string) {
  init(); const title=name.trim();
  if (!title) throw new Error("Укажите название набора");
  const id="am-"+randomUUID();
  db.prepare("INSERT INTO agentmemory_kb_datasets(id,name) VALUES (?,?)").run(id,title);
  return {id,name:title};
}
export function knowledgeDocuments(dataset:string,page=1,pageSize=50,name?:string,includeNoteProjections=true) {
  requireDataset(dataset);
  const rows = db.prepare(`SELECT x.id,x.dataset_id,x.name,x.memories,x.created_at FROM agentmemory_kb_documents x JOIN agentmemory_kb_datasets d ON d.id=x.dataset_id WHERE x.dataset_id=? AND ${ACTIVE_KNOWLEDGE_DOCUMENT}${includeNoteProjections ? "" : " AND " + STANDALONE_DOCUMENT} ORDER BY x.created_at,x.id`).all(dataset) as Doc[];
  const matching=name ? rows.filter(d=>d.name===name) : rows;
  return {docs:matching.slice((page-1)*pageSize,page*pageSize).map(d=>({...d,run:"DONE",progress:1,chunk_count:JSON.parse(d.memories).length})),total:matching.length};
}
export function knowledgeDoc(dataset:string,id:string): Doc | undefined {
  requireDataset(dataset);
  return db.prepare("SELECT * FROM agentmemory_kb_documents WHERE dataset_id=? AND id=?").get(dataset,id) as Doc|undefined;
}
async function extract(name:string,bytes:Uint8Array):Promise<string> {
  const extension=path.extname(name).toLowerCase();
  if ([".pdf",".docx"].includes(extension)) {
    const directory=await mkdtemp(path.join(tmpdir(),"taskflow-kb-"));
    try {
      const file=path.join(directory,"document"+extension); await writeFile(file,bytes,{mode:0o600});
      if (extension===".pdf") return (await exec("pdftotext",["-enc","UTF-8",file,"-"],{timeout:30_000,maxBuffer:20*1024*1024})).stdout.trim();
      const xml=(await exec("unzip",["-p",file,"word/document.xml"],{timeout:30_000,maxBuffer:20*1024*1024})).stdout;
      return xml.replace(/<\/w:p>/g,"\n").replace(/<[^>]+>/g,"").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&amp;/g,"&").replace(/&quot;/g,'"').trim();
    } finally { await rm(directory,{recursive:true,force:true}); }
  }
  if (![".md",".markdown",".txt",".csv",".json",".yaml",".yml",".xml",".html",".htm",".log",".swift",".ts",".js",".py"].includes(extension)) throw new Error("Поддерживаются текстовые файлы, PDF с текстом и DOCX");
  const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
  if (text.includes("\0")) throw new Error("Двоичный файл нельзя индексировать как текст");
  return text;
}
export async function storeKnowledgeDocument(dataset:string,name:string,bytes:Uint8Array) {
  requireDataset(dataset);
  const text=await extract(name,bytes);
  if (!text.trim()) throw new Error("В документе нет текста для поиска");
  const id="amdoc-"+randomUUID();
  const memories:Array<{id:string;text:string}>=[];
  try {
    for (let offset=0; offset<text.length;offset+=2800) {
      const chunk=text.slice(offset,offset+3000);
      const memoryId=await agentMemorySave(chunk,`taskflow:knowledge:${dataset}`,`taskflow:knowledge:${id}:${memories.length}`);
      memories.push({id:memoryId,text:chunk});
    }
    db.prepare("INSERT INTO agentmemory_kb_documents(id,dataset_id,name,content,original,memories) VALUES (?,?,?,?,?,?)").run(id,dataset,name,text,Buffer.from(bytes),JSON.stringify(memories));
    return {id,name};
  } catch (error) {
    for (const memory of memories) await agentMemoryRequest("/forget",{memoryId:memory.id}).catch(()=>undefined);
    throw error;
  }
}
export async function removeKnowledgeDocuments(dataset:string,ids:string[]) {
  requireDataset(dataset);
  for (const id of ids) {
    const doc=knowledgeDoc(dataset,id);
    if (!doc) continue;
    for (const memory of JSON.parse(doc.memories)) await agentMemoryRequest("/forget",{memoryId:memory.id});
    db.prepare("DELETE FROM agentmemory_kb_documents WHERE id=? AND dataset_id=?").run(id,dataset);
  }
}
export async function searchKnowledge(body:Record<string,any>) {
  const datasets=[...new Set<string>(body.dataset_ids ?? [])];
  if (!datasets.length) throw new Error("Выберите набор для поиска");
  const chunks:any[]=[];
  for (const dataset of datasets) {
    requireDataset(dataset);
    const docs=db.prepare(`SELECT x.id,x.dataset_id,x.name,x.memories FROM agentmemory_kb_documents x JOIN agentmemory_kb_datasets d ON d.id=x.dataset_id WHERE x.dataset_id=? AND ${ACTIVE_KNOWLEDGE_DOCUMENT}`).all(dataset) as Doc[];
    const mapped=new Map<string,{doc:Doc;text:string}>();
    for (const doc of docs) for (const mem of JSON.parse(doc.memories)) mapped.set(mem.id,{doc,text:mem.text});
    if (!mapped.size) continue;
    const hits: Awaited<ReturnType<typeof agentMemorySearch>> = [];
    if (body.document_ids?.length) {
      // Ограничиваем область до поиска. Иначе соседи вытесняют выбранный документ.
      const scopes=docs.filter(d=>body.document_ids.includes(d.id)).flatMap(d=>JSON.parse(d.memories).map((m:{agentId?:string},i:number)=>m.agentId ?? `taskflow:knowledge:${d.id}:${i}`));
      for(let i=0;i<scopes.length;i+=4) {
        const groups=await Promise.all(scopes.slice(i,i+4).map((agentId:string)=>agentMemorySearch(`taskflow:knowledge:${dataset}`,String(body.question??""),1,agentId)));
        hits.push(...groups.flat());
      }
    } else {
      const requested=Math.min(100,Math.max(1,Number(body.page_size)||8));
      const archivedCount=(db.prepare(`SELECT count(*) AS n FROM agentmemory_kb_documents x
        JOIN agentmemory_kb_datasets d ON d.id=x.dataset_id WHERE x.dataset_id=? AND NOT (${ACTIVE_KNOWLEDGE_DOCUMENT})`).get(dataset) as {n:number}).n;
      // The old index remains untouched. Overfetch this single collection so
      // excluded transient artifacts are less likely to occupy the requested slots.
      hits.push(...await agentMemorySearch(`taskflow:knowledge:${dataset}`,String(body.question??""),Math.min(100,requested+archivedCount)));
    }
    for (const hit of hits) {
      const match=mapped.get(hit.id);
      if (!match || (body.document_ids?.length && !body.document_ids.includes(match.doc.id))) continue;
      chunks.push({id:hit.id,document_id:match.doc.id,dataset_id:dataset,document_keyword:match.doc.name,content:match.text,similarity:hit.score ?? 0});
    }
  }
  chunks.sort((a,b)=>b.similarity-a.similarity);
  return {chunks:chunks.slice(0,Math.min(30,Math.max(1,Number(body.page_size)||8))),doc_aggs:[]};
}
/** Совместимый внутренний контракт: ни одного сетевого обращения к RAGFlow. */
export async function knowledgeRequest(route:string,init?:RequestInit):Promise<any> {
  const url=new URL(route,"http://taskflow.invalid");
  const method=init?.method ?? "GET";
  if (url.pathname==="/api/v1/datasets") {
    if (method==="POST") return {code:0,data:createKnowledgeDataset(JSON.parse(String(init?.body)).name)};
    return {code:0,data:knowledgeDatasets()};
  }
  if (url.pathname==="/api/v1/retrieval") return {code:0,data:await searchKnowledge(JSON.parse(String(init?.body)))};
  const match=/^\/api\/v1\/datasets\/([^/]+)\/(documents|chunks)(?:\/(.*))?$/.exec(url.pathname);
  if (!match) throw new Error("Неизвестная операция базы знаний");
  const [,dataset,resource,suffix]=match;
  requireDataset(dataset);
  if (resource==="chunks" || suffix==="parse") return {code:0,data:[]};
  if (!suffix && method==="GET") return {code:0,data:knowledgeDocuments(dataset,Number(url.searchParams.get("page"))||1,Number(url.searchParams.get("page_size"))||50,url.searchParams.get("name")??undefined)};
  if (!suffix && method==="POST" && init?.body instanceof FormData) {
    const docs=[];
    for (const file of init.body.getAll("file")) {
      if (typeof file==="string") throw new Error("Ожидался файл");
      docs.push(await storeKnowledgeDocument(dataset,file.name,new Uint8Array(await file.arrayBuffer())));
    }
    return {code:0,data:docs};
  }
  if (!suffix && method==="DELETE") {await removeKnowledgeDocuments(dataset,JSON.parse(String(init?.body)).ids);return {code:0};}
  const doc=knowledgeDoc(dataset,suffix);
  if (!doc) throw new Error("Документ не найден");
  return {code:0,data:{...doc,run:"DONE",progress:1,chunk_count:JSON.parse(doc.memories).length}};
}
