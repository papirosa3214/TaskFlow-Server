import {mkdtempSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync,mkdirSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createCodingTools,createReadOnlyTools} from "@earendil-works/pi-coding-agent";
import {describe,it,expect} from "vitest";
import {attachSourceRefs,localSourceTools,readSourcePath,resolveSourceRef} from "../src/runtime/sourceFileRefs.js";
import {chatBulkTools} from "../src/runtime/chatBulkTools.js";

const content=(result:any)=>result.content.map((block:any)=>block.text).join("\n");
const fileId=(output:string)=>output.match(/file_[a-f0-9]{12}/)?.[0];
describe("Source file references",()=>{
 it("finds once, reads live content by ID or known path, batches slices and rejects stale scopes",async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"source-ref-")));
  const trees=()=>[...new Map([...createCodingTools(root),...createReadOnlyTools(root)].map(t=>[t.name,t])).values()];
  try{
   mkdirSync(join(root,"Sources"));
   const file=join(root,"Sources","TaskCardContent.swift");
   writeFileSync(file,"first\nold match line\nextra\nlast match line\n");
   const tools=chatBulkTools("secretary",localSourceTools(trees(),{scope:"same chat",cwd:root}));
   const grep=tools.find(t=>t.name==="grep")!;
   const read=tools.find(t=>t.name==="read")!;
   const batch=tools.find(t=>t.name==="read_many")!;
   const first=await grep.execute("s1",{path:"Sources",pattern:"match",literal:true,context:1});
   const id=fileId(content(first));
   expect(id).toBeTruthy();
   expect(content(first)).toContain(id+" Sources/TaskCardContent.swift: 2,4");
   expect(fileId(content(await grep.execute("s2",{path:"Sources/TaskCardContent.swift",pattern:"match",literal:true})))).toBe(id);
   expect(content(await read.execute("r1",{file_id:id}))).toContain("first\nold match line\nextra\nlast match line");
   writeFileSync(file,"first\nnew live line\nextra\nlast match line\n");
   expect(content(await read.execute("r2",{file_id:id,offset:2,limit:1}))).toContain("new live line");
   const slices=content(await batch.execute("b1",{files:[{file_id:id,offset:2,limit:1},{file_id:id,offset:4,limit:1}]}));
   expect(slices).toContain("new live line");
   expect(slices).toContain("last match line");
   expect(slices).not.toContain("extra");
   expect(content(await read.execute("r3",{path:"Sources/TaskCardContent.swift",offset:3,limit:1}))).toContain("extra");
   await expect(read.execute("r4",{file_id:id,path:"other"})).rejects.toThrow("либо file_id, либо path");
   const other=localSourceTools(trees(),{scope:"another chat",cwd:root}).find(t=>t.name==="read")!;
   await expect(other.execute("r5",{file_id:id})).rejects.toThrow("ID файла недоступен");
   renameSync(file,join(root,"moved.swift"));
   symlinkSync(join(root,"moved.swift"),file);
   await expect(read.execute("r6",{file_id:id})).rejects.toThrow("больше не доступен");
  } finally {rmSync(root,{recursive:true,force:true});}
 });
 it("resolves the server code search's absolute matches without confusing them with the chat cwd",async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"source-ref-code-")));
  const cwd=join(root,"chat"), codeRoot=join(root,"server");
  mkdirSync(cwd); mkdirSync(codeRoot); mkdirSync(join(codeRoot,"src"));
  const file=join(codeRoot,"src","index.ts");
  writeFileSync(file,"top\nneedle\n");
  try{
   const codeSearch={name:"taskflow_code_search",description:"",parameters:{},
    execute:async()=>({content:[{type:"text",text:file+":2: needle"}]})};
   const tools=localSourceTools([...createReadOnlyTools(cwd),codeSearch],{scope:"same chat",cwd,codeRoot});
   const search=await tools.find(t=>t.name===codeSearch.name)!.execute("c1",{});
   const id=fileId(content(search));
   expect(id).toBeTruthy();
   expect(content(search)).toContain(id+" src/index.ts: 2");
   expect(content(await tools.find(t=>t.name==="read")!.execute("c2",{file_id:id,offset:2,limit:1}))).toContain("needle");
   const other=localSourceTools(createReadOnlyTools(cwd),{scope:"same chat",cwd}).find(t=>t.name==="read")!;
   await expect(other.execute("c3",{file_id:id})).rejects.toThrow("ID файла недоступен");
  }finally{rmSync(root,{recursive:true,force:true});}
 });
 it("does not mint refs outside the worktree or for hidden/secret paths",()=>{
  const src={scope:"test",root:"/work"};
  const text=content(attachSourceRefs({content:[{type:"text",text:
   "../other.swift:1: x\n/elsewhere/out.swift:2: x\n.env:3: x\ncredentials.json:4: x\nApp/File.swift:5: x"}]},src,"/work"));
  const ids=text.match(/file_[a-f0-9]{12}/g);
  expect(ids).toHaveLength(1);
  const ref=resolveSourceRef("test",{file_id:ids![0]})!;
  expect(ref.file).toBe("/work/App/File.swift");
  expect(()=>readSourcePath(ref,"/work-other")).toThrow("больше не доступен");
  expect(()=>resolveSourceRef("other",{file_id:ids![0]})).toThrow("ID файла недоступен");
 });
});
