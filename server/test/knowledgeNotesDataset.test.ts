import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import db, {migrate} from "../src/db.js";
import {runMigrations} from "../src/migrations.js";
import {createKnowledgeDataset, knowledgeDatasets, knowledgeDocuments, storeKnowledgeDocument} from "../src/lib/agentMemoryKnowledge.js";
import {noteDocument, rememberUploaded, reindexNote, runKnowledgeSync} from "../src/lib/knowledgeSync.js";
import {pushNoteToKnowledge} from "../src/routes/knowledge.js";
let artifacts: string, n=0;
const note=(id:string)=>db.prepare("INSERT INTO user_notes(id,title,content) VALUES (?,?,?)").run(id,id,JSON.stringify({type:"doc",content:[{type:"paragraph",content:[{type:"text",text:id}]}]}));
beforeAll(()=>{migrate();runMigrations();knowledgeDatasets();});
beforeEach(()=>{
  process.env.AGENTMEMORY_SECRET="notes-dataset-test";
  db.exec("DELETE FROM agentmemory_kb_documents; DELETE FROM agentmemory_kb_datasets; DELETE FROM user_notes;");
  fs.rmSync(path.join(process.env.TASKFLOW_KB_SYNC_DIR!,"state.json"),{force:true});
  vi.stubGlobal("fetch",vi.fn(async(url)=>{
    if(String(url).endsWith("/remember"))return Response.json({success:true,memory:{id:`notes-mem-${++n}`}});
    if(String(url).endsWith("/forget"))return Response.json({deleted:1});
    throw new Error("Unexpected request");
  }));
  artifacts=createKnowledgeDataset("Артефакты чата").id;
});
afterEach(()=>vi.unstubAllGlobals());
it("reading an unindexed note does not create a dataset or point to chat artifacts",()=>{
  note("new");
  expect(noteDocument("new")?.dataset).toBe("");
  expect(knowledgeDatasets()).toHaveLength(1);
});
it("new notes use their own dataset; regular sync leaves old documents and IDs in place",async()=>{
  note("old");note("new");
  const old=noteDocument("old")!;
  old.dataset=artifacts;
  const original=await storeKnowledgeDocument(artifacts,old.name,Buffer.from(old.text));
  rememberUploaded(old);
  const added=await reindexNote("new");
  const notes=knowledgeDatasets().find(d=>d.name==="Заметки Дневника");
  expect(notes?.id).toBeTruthy();expect(added.dataset).toBe(notes?.id);
  expect(added.dataset).not.toBe(artifacts);
  expect(noteDocument("old")?.dataset).toBe(artifacts);
  const sync=await runKnowledgeSync();
  expect(sync).toMatchObject({uploaded:0,deleted:0});
  expect(knowledgeDocuments(artifacts).docs.map(d=>d.id)).toEqual([original.id]);
  expect(knowledgeDocuments(notes!.id).docs.map(d=>d.id)).toEqual([added.document_id]);
});
it("manual note export uses the same dedicated dataset",async()=>{
  note("manual");
  const exported=await pushNoteToKnowledge("manual");
  expect(exported.dataset).toBe(knowledgeDatasets().find(d=>d.name==="Заметки Дневника")?.id);
  expect(exported.dataset).not.toBe(artifacts);
});

it("repairs a recorded note with no dataset mark only on the sync write path",async()=>{
  note("legacy");
  fs.mkdirSync(process.env.TASKFLOW_KB_SYNC_DIR!,{recursive:true});
  fs.writeFileSync(path.join(process.env.TASKFLOW_KB_SYNC_DIR!,"state.json"),JSON.stringify({"taskflow-legacy.md":"hash-without-dataset"}));
  expect(noteDocument("legacy")?.dataset).toBe("");
  expect((await runKnowledgeSync()).uploaded).toBe(1);
  const notes=knowledgeDatasets().find(d=>d.name==="Заметки Дневника");
  expect(knowledgeDocuments(notes!.id).docs).toHaveLength(1);
  expect(knowledgeDocuments(artifacts).docs).toHaveLength(0);
});
it("manual export initializes the dedicated notes dataset even with no existing dataset",async()=>{
  db.prepare("DELETE FROM agentmemory_kb_datasets").run();note("first");
  const sent=await pushNoteToKnowledge("first");
  expect(knowledgeDatasets()).toHaveLength(1);
  expect(sent.dataset).toBe(knowledgeDatasets()[0].id);
  expect(knowledgeDatasets()[0].name).toBe("Заметки Дневника");
});
