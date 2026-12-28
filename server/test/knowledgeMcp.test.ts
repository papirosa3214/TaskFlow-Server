import {afterEach,beforeAll,expect,it,vi} from "vitest";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
const connect=vi.hoisted(()=>vi.fn());
vi.mock("../src/runtime/mcpAdapter.js",async orig=>({...await orig<typeof import("../src/runtime/mcpAdapter.js")>(),connectHttpMcpTools:connect}));
import {connectKnowledge,knowledgeRoleAllowed} from "../src/runtime/knowledgeMcp.js";
import {chatMcpOnDemand} from "../src/runtime/chatMcpOnDemand.js";
import {isReadToolName} from "../src/runtime/chatWorkMode.js";
import {isOnDemandOperation} from "../src/runtime/roleToolCatalog.js";
import {migrate} from "../src/db.js";
import {runMigrations} from "../src/migrations.js";
beforeAll(()=>{migrate();runMigrations();});
afterEach(()=>{vi.unstubAllEnvs();connect.mockReset();});
it("owner Assistant only, exact four tools and existing loopback credential",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"knowledge-mcp-test-"));
 try{
  const file=path.join(folder,"token");
  await writeFile(file,"a".repeat(64),{mode:0o600});vi.stubEnv("NOTEBOOK_MCP_OWNER_TOKEN_FILE",file);
  expect(knowledgeRoleAllowed("secretary")).toBe(true);
  expect((await connectKnowledge("researcher")).tools).toEqual([]);
  expect(connect).not.toHaveBeenCalled();
  const names=["knowledge_search","knowledge_notes_search","knowledge_read","knowledge_research"];
  connect.mockResolvedValue({tools:names.map(name=>({name})),close:vi.fn(async()=>{})});
  expect((await connectKnowledge("secretary")).tools.map(t=>t.name)).toEqual(names);
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({url:"http://127.0.0.1:8086/mcp",token:"a".repeat(64),toolPrefix:""}));
  const close=vi.fn(async()=>{});
  connect.mockResolvedValue({tools:[{name:"notebook_list"}],close});
  await expect(connectKnowledge("secretary")).rejects.toThrow("четырёх инструментов");
  expect(close).toHaveBeenCalled();
 }finally{await rm(folder,{recursive:true,force:true});}
});
it("existing integration catalog lists knowledge without dialing it and only read tools are allowed in plan",async()=>{
 const run=chatMcpOnDemand({role:"secretary",mode:"work",chatId:"fixture",restricted:false},{authorize:()=>true},);
 try{
  const list=await run.tools[0].execute("list",{});
  expect(list.content[0].text).toContain('"id":"knowledge"');
  expect(connect).not.toHaveBeenCalled();
  expect(isOnDemandOperation("knowledge_research")).toBe(true);
  expect(isReadToolName("knowledge_search")).toBe(true);
  expect(isReadToolName("knowledge_read")).toBe(true);
  expect(isReadToolName("knowledge_notes_search")).toBe(true);
  expect(isOnDemandOperation("knowledge_notes_search")).toBe(true);
  expect(isReadToolName("knowledge_research")).toBe(false);
 }finally{await run.close();}
});
