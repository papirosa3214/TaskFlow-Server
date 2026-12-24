import { afterEach, beforeEach, beforeAll, expect, it, vi } from "vitest";
import { remember, recall, listMemories, updateMemory } from "../src/lib/memory.js";
import db, {migrate} from "../src/db.js";
import {buildApp} from "../src/index.js";
import {runMigrations} from "../src/migrations.js";
beforeAll(()=>{migrate();runMigrations();});
import { mnemoRemember, mnemoRecall } from "../src/lib/mnemosyneClient.js";
import { ragflow, listDatasets, uploadDocument, listDocuments, documentText, retrieval, deleteDocuments } from "../src/lib/ragflowClient.js";
let calls: Array<{url:string; body:any}>;
let n = 0;
beforeEach(() => {
  process.env.AGENTMEMORY_SECRET = "test-agentmemory-secret";
  process.env.AGENTMEMORY_API = "http://127.0.0.1:3111";
  calls = []; n = 0;
  db.exec("DELETE FROM memory_mnemo_ids; DELETE FROM memories;");
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='agentmemory_memory_links'").get()) db.exec("DELETE FROM agentmemory_memory_links");
  vi.stubGlobal("fetch", vi.fn(async (url, init:any = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({url:String(url), body});
    expect(init.headers.Authorization).toBe("Bearer test-agentmemory-secret");
    if (String(url).endsWith("/remember")) return Response.json({success:true,memory:{id:`mem-${++n}`,content:body.content,project:body.project}});
    if (String(url).endsWith("/search")) return Response.json({results:[
      {score:0.9,observation:{id:"mem-1",narrative:"Артефакт тест",timestamp:1}},
      {score:1,observation:{id:"foreign-id",narrative:"Чужие данные",timestamp:1}}
    ]});
    if (String(url).endsWith("/forget")) return Response.json({deleted:1});
    throw new Error(`Unexpected HTTP ${url}`);
  }));
});
afterEach(() => vi.unstubAllGlobals());
it("writes role memory through AgentMemory with a TaskFlow bank namespace", async () => {
  const result = await mnemoRemember({content:"Предпочтение владельца",bank:"role-secretary",source:"preference"});
  expect(result.id ?? result.memory_id).toBe("mem-1");
  expect(calls[0].url).toBe("http://127.0.0.1:3111/agentmemory/remember");
  expect(calls[0].body.project).toBe("taskflow:memory:role-secretary");
});
it("recalls only the requested bank, with full memory results", async () => {
  await mnemoRecall("владелец",5,"role-secretary");
  expect(calls[0].body).toMatchObject({project:"taskflow:memory:role-secretary",targetLayer:"memory",format:"full"});
});
it("creates a fresh dataset, indexes an artifact, searches only mapped records and deletes it", async () => {
  const created = await ragflow("/api/v1/datasets",{method:"POST",body:JSON.stringify({name:"Рецепты"})});
  const id = created.data.id;
  expect(id).toMatch(/^am-/);
  expect((await listDatasets()).some(d=>d.id===id)).toBe(true);
  const uploaded = await uploadDocument(id,"рецепт.md",Buffer.from("Артефакт тест"),"text/markdown");
  expect(uploaded.id).toBeTruthy();
  expect((await listDocuments(id)).total).toBe(1);
  expect(await documentText(id,uploaded.id!)).toBe("Артефакт тест");
  const found = await retrieval({question:"артефакт",dataset_ids:[id],page_size:5});
  expect(found.chunks).toHaveLength(1);
  expect(found.chunks[0].document_id).toBe(uploaded.id);
  expect(calls.find(c=>c.url.endsWith("/search"))?.body.project).toBe(`taskflow:knowledge:${id}`);
  await deleteDocuments(id,[uploaded.id!]);
  expect((await listDocuments(id)).total).toBe(0);
  expect(calls.some(c=>c.url.endsWith("/forget") && c.body.memoryId==="mem-1")).toBe(true);
});
it("rejects unknown old dataset IDs without contacting a removed backend", async () => {
  await expect(uploadDocument("old-ragflow-id","x.md",Buffer.from("text"))).rejects.toThrow();
  expect(calls).toHaveLength(0);
});

it("uses AgentMemory for role memory even with the obsolete file-backend setting and hides old local entries", async () => {
  process.env.TASKFLOW_MEMORY_BACKEND="file";
  db.prepare("INSERT INTO memories(id,scope,kind,text,source_kind) VALUES ('old-local','team','fact','Старый факт','owner')").run();
  expect(listMemories({}).some(m=>m.id==="old-local")).toBe(false);
  const saved=await remember({scope:"team",kind:"fact",text:"Артефакт тест"},{id:"u1",kind:"owner"});
  expect(calls.some(c=>c.url.endsWith("/remember"))).toBe(true);
  const items=await recall({roleKey:null,query:"Артефакт",limit:5});
  expect(items.some(m=>m.id===saved.memory.id)).toBe(true);
  expect(items.some(m=>m.id==="old-local")).toBe(false);
  delete process.env.TASKFLOW_MEMORY_BACKEND;
});

it("serves native dataset/section/upload contracts and enforces role search grants", async () => {
  const app=await buildApp();
  try {
    const headers={authorization:`Bearer ${app.jwt.sign({id:"u1"})}`};
    expect((await app.inject({method:"GET",url:"/api/knowledge/datasets"})).statusCode).toBe(401);
    const made=await app.inject({method:"POST",url:"/api/knowledge/datasets",headers,payload:{name:"API набор"}});
    expect(made.statusCode).toBe(200);
    const id=made.json().id;
    const listed=await app.inject({method:"GET",url:"/api/knowledge/datasets",headers});
    expect(listed.json().datasets.some((d:any)=>d.id===id)).toBe(true);
    const section=await app.inject({method:"POST",url:"/api/knowledge/sections",headers,payload:{title:"Папка"}});
    expect(section.statusCode).toBe(200);
    const assigned=await app.inject({method:"PATCH",url:`/api/knowledge/datasets/${id}`,headers,payload:{section_id:section.json().id}});
    expect(assigned.statusCode).toBe(200);
    const uploaded=await app.inject({method:"POST",url:`/api/knowledge/datasets/${id}/documents?name=artifact.md`,headers:{...headers,"content-type":"text/markdown"},payload:"Артефакт тест"});
    expect(uploaded.statusCode).toBe(200);
    const documents=await app.inject({method:"GET",url:`/api/knowledge/datasets/${id}/documents`,headers});
    expect(documents.json().documents).toHaveLength(1);
    expect(documents.json().documents[0].run).toBe("DONE");
    const {searchDatasetIds,setDatasetRoles}=await import("../src/lib/knowledgeRegistry.js");
    expect(searchDatasetIds({type:"ai",role:"user",role_key:"builder"},[id]).ids).toEqual([]);
    setDatasetRoles(id,["builder"]);
    expect(searchDatasetIds({type:"ai",role:"user",role_key:"builder"},[id]).ids).toEqual([id]);
  } finally { await app.close(); }
});

it("does not reactivate old Mnemosyne-linked pinned memory", () => {
  db.exec("INSERT INTO memories(id,scope,kind,text,source_kind,pinned) VALUES ('linked-old','team','fact','Старый факт','owner',1)");
  db.exec("INSERT INTO memory_mnemo_ids(memory_id,bank,mnemo_id) VALUES ('linked-old','tf-team','old-mnemo-id')");
  expect(listMemories({}).some(m=>m.id==="linked-old")).toBe(false);
});
it("keeps the previous memory text and visibility when AgentMemory rejects an update", async () => {
  const saved=await remember({scope:"team",text:"Исходный факт"},{id:"u1",kind:"owner"});
  vi.stubGlobal("fetch",vi.fn(async()=>new Response("unavailable",{status:503})));
  await expect(updateMemory(saved.memory.id,{text:"Не сохранённая правка"},{id:"u1",kind:"owner"})).rejects.toThrow();
  expect(listMemories({}).find(m=>m.id===saved.memory.id)?.text).toBe("Исходный факт");
});

it("searches selected documents before limiting results from neighboring documents", async () => {
  const created=await ragflow("/api/v1/datasets",{method:"POST",body:JSON.stringify({name:"Выбранный документ"})});
  const dataset=created.data.id;
  await uploadDocument(dataset,"neighbor.md",Buffer.from("Соседний документ"));
  const selected=await uploadDocument(dataset,"selected.md",Buffer.from("Нужный документ"));
  vi.stubGlobal("fetch",vi.fn(async(_url,init:any)=>{
    const body=JSON.parse(init.body);
    const id=body.agentId===`taskflow:knowledge:${selected.id}:0` ? "mem-2" : "mem-1";
    return Response.json({results:[{score:0.9,observation:{id,narrative:"текст"}}]});
  }));
  const result=await retrieval({question:"документ",dataset_ids:[dataset],document_ids:[selected.id],page_size:1});
  expect(result.chunks).toHaveLength(1);
  expect(result.chunks[0].document_id).toBe(selected.id);
});
