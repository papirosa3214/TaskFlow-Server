import { afterAll, beforeAll, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import {join} from "node:path";
import db from "../src/db.js";
import {installContextHygiene} from "../src/runtime/contextHygiene.js";
import {buildApp} from "../src/index.js";
import {readRoleFilePrompt,requireRoleFilePrompt} from "../src/runtime/roleFilePrompt.js";

let app:Awaited<ReturnType<typeof buildApp>>;
let root:string;
const files=["ROLE.md","AGENTS.md","SYSTEM.md"];
beforeAll(async()=>{
  root=fs.mkdtempSync(join(os.tmpdir(),"tf-file-editor-"));
  vi.stubEnv("TASKFLOW_ROLES_DIR",root);
  for(const key of ["builder","researcher","hermes"]){
    fs.mkdirSync(join(root,key));
    for(const name of files) fs.writeFileSync(join(root,key,name),`${key}/${name}\n`);
  }
  app=await buildApp();
  db.prepare("INSERT OR IGNORE INTO users (id,name,email,password_hash,role) VALUES ('role-file-viewer','Viewer','role-file@test.invalid','no','viewer')").run();
});
afterAll(async()=>{await app?.close(); if(root)fs.rmSync(root,{recursive:true,force:true});vi.unstubAllEnvs();});
const url=(name:string,role="builder")=>`/api/roles/${role}/instruction-files/${name}`;
const headers=(id="u1")=>({authorization:"Bearer "+app.jwt.sign({id})});

it("reads exactly three named files and refuses anonymous, viewer, native and alternate paths",async()=>{
  for(const name of files){
    const res=await app.inject({url:url(name),headers:headers()});
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.json()).toMatchObject({name,text:`builder/${name}\n`,revision:expect.stringMatching(/^[a-f0-9]{64}$/)});
  }
  expect((await app.inject({url:url("SYSTEM.md")})).statusCode).toBe(401);
  expect((await app.inject({url:url("SYSTEM.md"),headers:headers("role-file-viewer")})).statusCode).toBe(403);
  expect((await app.inject({url:url("SYSTEM.md","hermes"),headers:headers()})).statusCode).toBe(404);
  expect((await app.inject({url:url("SOUL.md"),headers:headers()})).statusCode).toBe(404);
  expect((await app.inject({url:url("%2E%2E%2FAGENTS.md"),headers:headers()})).statusCode).toBe(404);
});
it("saves the exact bytes for each file; next request includes only those rules and rejects stale edits",async()=>{
  for(const name of files){
    const res=await app.inject({url:url(name),headers:headers()});
    const {revision}=res.json();
    const text=`\nНовые ${name} {{literal}}\n\n`;
    const saved=await app.inject({method:"PUT",url:url(name),headers:headers(),payload:{text,revision}});
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({name,text});
    expect(fs.readFileSync(join(root,"builder",name),"utf8")).toBe(text);
    expect(fs.readFileSync(join(root,"researcher",name),"utf8")).toBe(`researcher/${name}\n`);
    expect((await app.inject({method:"PUT",url:url(name),headers:headers(),payload:{text:"stale",revision}})).statusCode).toBe(409);
  }
  const input=[{role:"system",content:"OLD_EXTRA"},{role:"user",content:"question"}];
  const session={agent:{transformContext:undefined as undefined|((messages:any[])=>Promise<any[]>)}};
  installContextHygiene(session,{roleFiles:{prompt:requireRoleFilePrompt("builder"),turnData:()=>"data"}});
  const wire=await session.agent.transformContext!(input);
  const sys=wire.filter(m=>m.role==="system");
  expect(sys).toHaveLength(1);
  expect(Object.values(sys[0].sections)).toEqual(["SYSTEM.md","ROLE.md","AGENTS.md"].map(f=>fs.readFileSync(join(root,"builder",f),"utf8")));
  expect(JSON.stringify(wire)).not.toContain("OLD_EXTRA");
  expect(wire.filter(m=>m.role==="user").map(m=>m.content)).toEqual(["data","question"]);
});
it("does not follow a symlink outside of the role or serve an old editable layer",async()=>{
  const file=join(root,"researcher","SYSTEM.md");
  fs.unlinkSync(file);fs.symlinkSync(join(root,"builder","SYSTEM.md"),file);
  expect((await app.inject({url:url("SYSTEM.md","researcher"),headers:headers()})).statusCode).toBe(409);
  const old=await app.inject({method:"PATCH",url:"/api/runtime/context/builder/rules",headers:headers(),payload:{text:"old",if_match:0}});
  expect(old.statusCode).toBe(410);
});

it("a new role opens with the three files and no DB prompt; missing files fail closed",async()=>{
  const role="files_only_role";
  const created=await app.inject({method:"POST",url:"/api/roles",headers:headers(),payload:{key:role,title:"Роль для теста",summary:"Данные роли",prompt:"Правило владельца"}});
  expect(created.statusCode).toBe(201);
  expect(readRoleFilePrompt(role)?.sections.agents_file).toContain("Правило владельца");
  expect(db.prepare("SELECT prompt FROM roles WHERE key=?").get(role)).toEqual({prompt:null});
  const query=await app.inject({url:url("ROLE.md",role),headers:headers()});
  expect(query.json().text).toContain("Данные роли");
  fs.unlinkSync(join(root,role,"ROLE.md"));
  expect(()=>requireRoleFilePrompt(role)).toThrow("Общий шаблон не используется");
});
