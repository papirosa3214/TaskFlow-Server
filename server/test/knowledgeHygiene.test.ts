import {afterEach,beforeAll,beforeEach,expect,it,vi} from "vitest";
import db,{migrate} from "../src/db.js";
import {runMigrations} from "../src/migrations.js";
import {createKnowledgeDataset,defaultKnowledgeDataset,knowledgeDatasets,knowledgeDoc,knowledgeDocuments,searchKnowledge} from "../src/lib/agentMemoryKnowledge.js";
import {ensureDatasetRows,patchDataset} from "../src/lib/knowledgeRegistry.js";
import {listDatasets,listDocuments} from "../src/lib/ragflowClient.js";

let old:string,docs:string;
beforeAll(()=>{migrate();runMigrations();knowledgeDatasets();});
beforeEach(()=>{
  db.exec("DELETE FROM agentmemory_kb_documents; DELETE FROM agentmemory_kb_datasets; DELETE FROM knowledge_datasets;");
  old=createKnowledgeDataset("Артефакты чата").id;
  docs=createKnowledgeDataset("Документы").id;
  const ins=db.prepare("INSERT INTO agentmemory_kb_documents(id,dataset_id,name,content,original,memories) VALUES (?,?,?,?,?,?)");
  for(const [id,dataset,name] of [["tmp",old,"chat-artifact-message-html-0.html"],["note",old,"taskflow-original-note.md"],["manual",docs,"article.html"]]){
    ins.run(id,dataset,name,"text",Buffer.from("text"),JSON.stringify([{id:"index-"+id,text:id}]));
  }
  process.env.AGENTMEMORY_SECRET="test-knowledge";
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({results:[{id:"index-tmp",score:0.99},{id:"index-note",score:0.8},{id:"index-manual",score:0.7}]})));
});
afterEach(()=>vi.unstubAllGlobals());

it("не показывает автоматически сохраненный HTML, сохраняет обычные документы и старые ссылки",()=>{
  expect(knowledgeDatasets().find(d=>d.id===old)?.document_count).toBe(1);
  expect(knowledgeDocuments(old).docs.map(d=>d.id)).toEqual(["note"]);
  expect(knowledgeDocuments(docs).docs.map(d=>d.id)).toEqual(["manual"]);
  expect(knowledgeDoc(old,"tmp")?.id).toBe("tmp");
});
it("не возвращает старый HTML в смысловом поиске даже с высоким score",async()=>{
  const results=await searchKnowledge({question:"test",dataset_ids:[old,docs]});
  expect(results.chunks.map(c=>c.document_id)).toEqual(["note","manual"]);
});
it("выбирает активный обычный набор вместо полки артефактов",()=>{
  expect(defaultKnowledgeDataset()).toBe(docs);
  ensureDatasetRows([docs]);patchDataset(docs,{enabled:false});
  expect(defaultKnowledgeDataset()).toBe("");
});

it("показывает оригинальную заметку только в заметках, индекс не превращается во второй документ",async()=>{
  db.prepare("INSERT INTO user_notes(id,title,content) VALUES ('original-note','Исследование','{}')").run();
  expect(knowledgeDocuments(old).docs.map(d=>d.id)).toEqual(["note"]);
  expect((await listDocuments(old)).docs).toEqual([]);
  expect((await listDatasets()).find(d=>d.id===old)?.document_count).toBe(0);
  expect((await listDocuments(docs)).docs.map(d=>d.id)).toEqual(["manual"]);
  expect((await searchKnowledge({question:"test",dataset_ids:[old]})).chunks.map(c=>c.document_id)).toEqual(["note"]);
  expect(knowledgeDoc(old,"note")?.id).toBe("note");
});
