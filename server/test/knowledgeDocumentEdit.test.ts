import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { buildApp } from "../src/index.js";
import { createKnowledgeDataset, storeKnowledgeDocument, knowledgeDoc } from "../src/lib/agentMemoryKnowledge.js";
vi.mock("../src/lib/aiClient.js", async (original) => ({
  ...await original<any>(), callUnifiedAi: vi.fn(async () => "Ответ по источникам"),
}));
let app: Awaited<ReturnType<typeof buildApp>>;
let dataset: string, doc: string, n = 0;
let calls: Array<{url:string;body:any}> = [];
let rejectIndex = false;
const headers = () => ({ authorization: `Bearer ${app.jwt.sign({id:"u1"})}` });
const url = () => `/api/knowledge/documents/${doc}?dataset_id=${dataset}`;
const read = () => app.inject({method:"GET",url:url(),headers:headers()});
const patch = (text:string, revision:string) => app.inject({method:"PATCH",url:url(),headers:headers(),payload:{text,revision}});
beforeAll(async () => { migrate(); runMigrations(); app = await buildApp(); });
afterAll(async () => { await app.close(); });
beforeEach(async () => {
  process.env.AGENTMEMORY_SECRET = "knowledge-edit-test";
  calls=[]; rejectIndex=false;
  vi.stubGlobal("fetch",vi.fn(async (url, init:any={}) => {
    const body=JSON.parse(init.body ?? "null"); calls.push({url:String(url),body});
    if (String(url).endsWith("/remember")) {
      if(rejectIndex) return new Response("down",{status:503});
      return Response.json({success:true,memory:{id:`edit-mem-${++n}`}});
    }
    if (String(url).endsWith("/forget")) return Response.json({deleted:1});
    throw new Error("Unexpected HTTP: "+url);
  }));
  dataset=createKnowledgeDataset("edit-test-"+(++n)).id;
  doc=(await storeKnowledgeDocument(dataset,"recipe.md",Buffer.from("---\ntitle: Рецепт\n---\n# Старый текст\n"))).id;
  calls=[];
});
afterEach(()=>vi.unstubAllGlobals());
it("offers editable source and revision for text, preserving metadata",async()=>{
  const response=await read(); expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({editable:true,source_text:"# Старый текст\n"});
  expect(response.json().revision).toMatch(/^[a-f0-9]{64}$/);
});
it("updates the same document, original bytes and AgentMemory index",async()=>{
  const before=knowledgeDoc(dataset,doc)!;
  const revision=(await read()).json().revision ?? "baseline";
  const response=await patch("# Новый текст\n",revision);expect(response.statusCode).toBe(200);
  const after=knowledgeDoc(dataset,doc)!;
  expect(after.id).toBe(before.id);expect(after.name).toBe(before.name);
  expect(after.content).toBe("---\ntitle: Рецепт\n---\n# Новый текст\n");
  expect((after as any).original.toString("utf8")).toBe(after.content);
  expect(response.json().source_text).toBe("# Новый текст\n");
  expect(response.json().revision).not.toBe(revision);
  expect(calls.some(c=>c.url.endsWith("/remember") && c.body.content.includes("Новый текст"))).toBe(true);
  expect(calls.some(c=>c.url.endsWith("/forget") && c.body.memoryId===JSON.parse(before.memories)[0].id)).toBe(true);
});
it("rejects stale versions without replacing text or index",async()=>{
  const revision=(await read()).json().revision ?? "baseline";
  expect((await patch("Первая правка",revision)).statusCode).toBe(200);
  const after=knowledgeDoc(dataset,doc)!;calls=[];
  expect((await patch("Затёртая чужая правка",revision)).statusCode).toBe(409);
  expect(knowledgeDoc(dataset,doc)?.content).toBe(after.content);expect(calls).toEqual([]);
});
it("keeps previous bytes and index when AgentMemory fails",async()=>{
  const before=knowledgeDoc(dataset,doc)!;const revision=(await read()).json().revision ?? "baseline";
  rejectIndex=true;
  expect((await patch("Не сохранено",revision)).statusCode).toBe(502);
  const after=knowledgeDoc(dataset,doc)!;
  expect(after.content).toBe(before.content);expect(after.memories).toBe(before.memories);
  expect((after as any).original).toEqual((before as any).original);
  expect(calls.some(c=>c.url.endsWith("/forget"))).toBe(false);
});
it("leaves binary files read-only and refuses replacement",async()=>{
  db.prepare("UPDATE agentmemory_kb_documents SET name='contract.pdf' WHERE id=?").run(doc);
  const response=await read();expect(response.json().editable).toBe(false);
  expect((await patch("Нельзя подменить PDF текстом",response.json().revision ?? "baseline")).statusCode).toBe(415);
  expect(calls).toEqual([]);
});
it("requires authentication and owner edit permission",async()=>{
  expect((await app.inject({method:"PATCH",url:url(),payload:{text:"x",revision:"x"}})).statusCode).toBe(401);
  db.prepare("UPDATE users SET role='agent' WHERE id='u1'").run();
  try { expect((await patch("x","x")).statusCode).toBe(403); }
  finally { db.prepare("UPDATE users SET role='owner' WHERE id='u1'").run(); }
});

it("rolls back newly indexed chunks on partial failure without deleting the old index",async()=>{
  const before=knowledgeDoc(dataset,doc)!;const revision=(await read()).json().revision;
  let remembered=0; const forgotten:string[]=[];
  vi.stubGlobal("fetch",vi.fn(async(url,init:any={})=>{
    const body=JSON.parse(init.body ?? "null");
    if(String(url).endsWith("/remember")) {
      if(++remembered===2) return new Response("down",{status:503});
      return Response.json({success:true,memory:{id:"partial-new"}});
    }
    if(String(url).endsWith("/forget")){forgotten.push(body.memoryId);return Response.json({deleted:1});}
    throw new Error("Unexpected request");
  }));
  expect((await patch("а".repeat(4000),revision)).statusCode).toBe(502);
  expect(knowledgeDoc(dataset,doc)?.memories).toBe(before.memories);
  expect((knowledgeDoc(dataset,doc) as any).original).toEqual((before as any).original);
  expect(forgotten).toEqual(["partial-new"]);
});
it("rejects a concurrent replacement during indexing instead of overwriting it",async()=>{
  const revision=(await read()).json().revision;const forgotten:string[]=[];
  vi.stubGlobal("fetch",vi.fn(async(url,init:any={})=>{
    const body=JSON.parse(init.body ?? "null");
    if(String(url).endsWith("/remember")) {
      db.prepare("UPDATE agentmemory_kb_documents SET original=?,content=? WHERE id=?").run(Buffer.from("Чужая версия"),"Чужая версия",doc);
      return Response.json({success:true,memory:{id:"concurrent-new"}});
    }
    if(String(url).endsWith("/forget")){forgotten.push(body.memoryId);return Response.json({deleted:1});}
    throw new Error("Unexpected request");
  }));
  expect((await patch("Моя версия",revision)).statusCode).toBe(409);
  expect(knowledgeDoc(dataset,doc)?.content).toBe("Чужая версия");
  expect(forgotten).toEqual(["concurrent-new"]);
});
it("does not write or reindex an unchanged document",async()=>{
  const state=(await read()).json();
  expect((await patch(state.source_text,state.revision)).statusCode).toBe(200);
  expect(calls).toEqual([]);
});

it("does not supersede the old search scope before all replacement chunks commit",async()=>{
  const before=knowledgeDoc(dataset,doc)!;const oldIds=new Set(JSON.parse(before.memories).map((m:any)=>m.id));
  const revision=(await read()).json().revision;let oldSearchable=true;let writes=0;
  vi.stubGlobal("fetch",vi.fn(async(url,init:any={})=>{
    const body=JSON.parse(init.body ?? "null");
    if(String(url).endsWith("/remember")) {
      if(++writes===2) return new Response("failed",{status:503});
      // Реальный remember supersedes похожий текст в том же project+agentId.
      if(body.agentId===`taskflow:knowledge:${doc}:0`) oldSearchable=false;
      return Response.json({success:true,memory:{id:"staged-id"}});
    }
    if(String(url).endsWith("/forget")) {
      if(oldIds.has(body.memoryId)) oldSearchable=false;
      return Response.json({deleted:1});
    }
    throw new Error("Unexpected request");
  }));
  expect((await patch("а".repeat(4000),revision)).statusCode).toBe(502);
  expect(oldSearchable).toBe(true);
  expect(knowledgeDoc(dataset,doc)?.memories).toBe(before.memories);
});
it("keeps archived search and ask sources openable by index and dataset",async()=>{
  db.prepare("UPDATE agentmemory_kb_documents SET name='taskflow-deleted-note.md' WHERE id=?").run(doc);
  const memory=JSON.parse(knowledgeDoc(dataset,doc)!.memories)[0];
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({results:[{score:0.9,observation:{id:memory.id,narrative:memory.text}}]})));
  expect((await app.inject({method:"GET",url:"/api/knowledge/datasets",headers:headers()})).statusCode).toBe(200);
  const search=await app.inject({method:"GET",url:`/api/knowledge/search?q=recipe&dataset_id=${dataset}`,headers:headers()});
  expect(search.statusCode).toBe(200);
  expect(search.json().results[0]).toMatchObject({doc_id:null,ragflow_id:doc,dataset_id:dataset});
  const ask=await app.inject({method:"POST",url:"/api/knowledge/ask",headers:headers(),payload:{question:"recipe",dataset_ids:[dataset]}});
  expect(ask.statusCode).toBe(200);
  expect(ask.json().chunks[0]).toMatchObject({doc_id:null,ragflow_id:doc,dataset_id:dataset});
});
it("uses saved version scopes for document-specific search after editing",async()=>{
  const revision=(await read()).json().revision;
  expect((await patch("Правка с новым scope",revision)).statusCode).toBe(200);
  const memory=JSON.parse(knowledgeDoc(dataset,doc)!.memories)[0];
  expect(memory.agentId).toBeTruthy();
  vi.stubGlobal("fetch",vi.fn(async(_url,init:any={})=>{
    const body=JSON.parse(init.body);expect(body.agentId).toBe(memory.agentId);
    return Response.json({results:[{score:1,observation:{id:memory.id,narrative:memory.text}}]});
  }));
  const {searchKnowledge}=await import("../src/lib/agentMemoryKnowledge.js");
  expect((await searchKnowledge({question:"Правка",dataset_ids:[dataset],document_ids:[doc]})).chunks).toHaveLength(1);
});
