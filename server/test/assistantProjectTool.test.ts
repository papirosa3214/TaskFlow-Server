import { expect, it, vi } from "vitest";
import { roleHomeInstruction } from "../src/runtime/roleHome.js";
import { requestText } from "../src/runtime/requestTexts.js";
import { assistantProjectTool } from "../src/runtime/assistantProjectTool.js";

it("runs only fixed GitHub operations on the selected project",async()=>{
 const git=vi.fn(async()=> "https://github.com/example-org/example-web.git");
 const tool=assistantProjectTool({cwd:"/projects/Web",chatId:"owner"},git,async()=>{});
 await tool.execute("a",{action:"git_remote",repository:"example-org/example-web"});
 expect(git).toHaveBeenLastCalledWith(["remote","set-url","origin","https://github.com/example-org/example-web.git"],undefined);
 await tool.execute("b",{action:"git_fetch"});
 expect(git).toHaveBeenLastCalledWith(["fetch","--no-tags","origin","refs/heads/main:refs/remotes/origin/main"],undefined);
 await expect(tool.execute("x",{action:"git_remote",repository:"file:///etc"})).rejects.toThrow();
 await expect(tool.execute("x",{action:"bash",command:"pwd"})).rejects.toThrow();
});

it("checks for a clean tree and fast-forward before switching main",async()=>{
 const git=vi.fn().mockResolvedValueOnce("").mockResolvedValueOnce("commit").mockResolvedValueOnce("commit")
  .mockRejectedValueOnce(Error("diverged"));
 const tool=assistantProjectTool({cwd:"/projects/Web",chatId:"owner"},git,async()=>{});
 await expect(tool.execute("a",{action:"git_switch_main"})).rejects.toThrow();
 expect(git.mock.calls.map(([args])=>args[0])).not.toContain("switch");
});

it("коммитит только перечисленные файлы и не даёт коммитить в ветке карточки",async()=>{
 const git=vi.fn(async(args:string[])=>args[0]==="rev-parse" ? "fix/feature" : "commit abc1234");
 const tool=assistantProjectTool({cwd:"/projects/Web",chatId:"owner"},git,async()=>{});
 await tool.execute("a",{action:"git_commit",message:"  Правка  ",files:["server/a.ts","docs/b.md"]});
 expect(git.mock.calls.map(([args])=>args)).toEqual([
  ["rev-parse","--abbrev-ref","HEAD"],
  ["check-ref-format","--branch","fix/feature"],
  ["add","-A","--","server/a.ts","docs/b.md"],
  ["commit","-m","Правка","--","server/a.ts","docs/b.md"],
 ]);
 git.mockClear();
 for (const bad of [{message:"",files:["a.ts"]},{message:"x",files:[]},{message:"x",files:["../etc/passwd"]},
  {message:"x",files:["/etc/passwd"]},{message:"x",files:["."]},{message:"x",files:["a/*.ts"]}])
  await expect(tool.execute("x",bad as any)).rejects.toThrow();
 expect(git).not.toHaveBeenCalled();
 const branch=assistantProjectTool({cwd:"/projects/Web",chatId:"owner",branch:"roles/MAK-1"},git,async()=>{});
 await expect(branch.execute("x",{action:"git_commit",message:"x",files:["a.ts"]})).rejects.toThrow("обычная копия");
});

it("публикует только текущую рабочую ветку в GitHub, main и detached HEAD отклоняет",async()=>{
 const gitFor=(branch:string,origin="https://github.com/example-org/example-server.git")=>vi.fn(async(args:string[])=>{
  if(args[0]==="remote") return origin;
  if(args[0]==="rev-parse") return branch;
  return "";
 });
 const make=(git:ReturnType<typeof gitFor>)=>assistantProjectTool({cwd:"/projects/Web",chatId:"owner"},git,async()=>{});
 const git=gitFor("fix/feature");
 const res=await make(git).execute("a",{action:"git_push"});
 expect(git).toHaveBeenLastCalledWith(["push","origin","HEAD:refs/heads/fix/feature"],undefined);
 expect(JSON.parse(res.content[0].text).result).toContain("Pull Request");
 for(const branch of ["main","master","HEAD","-danger"]){
  const blocked=gitFor(branch);
  await expect(make(blocked).execute("x",{action:"git_push"})).rejects.toThrow("рабочую ветку");
  expect(blocked.mock.calls.map(([args])=>args[0])).not.toContain("push");
 }
 const foreign=gitFor("fix/feature","https://git.example.com/a/b.git");
 await expect(make(foreign).execute("x",{action:"git_push"})).rejects.toThrow("github.com");
 const blocked=gitFor("main");
 await expect(make(blocked).execute("x",{action:"git_commit",message:"x",files:["a.ts"]})).rejects.toThrow("рабочую ветку");
 expect(blocked.mock.calls.map(([args])=>args[0])).not.toContain("add");
});

it("отдаёт реестр операций и выполняет операции через list и run", async () => {
 const system=vi.fn(async()=> "");
 const diagnostics=vi.fn(async()=>[{unit:"taskflow-server.service",state:"active",pid:123}]);
 const tool=assistantProjectTool({cwd:"/projects/Web",chatId:"registry-owner",branch:"roles/MAK-1"},undefined,async()=>{},
  {system:system as any,diagnostics:diagnostics as any});
 const list=JSON.parse((await tool.execute("list",{action:"list"})).content[0].text).result.operations as any[];
 const restart=list.find(operation=>operation.id==="restart");
 expect(restart.available).toBe(true);
 expect(restart.parameters).toEqual(expect.arrayContaining([expect.objectContaining({name:"unit",required:true})]));
 const commit=list.find(operation=>operation.id==="git_commit");
 expect(commit).toMatchObject({available:false});
 expect(commit.reason).toContain("обычная копия");
 const result=JSON.parse((await tool.execute("run",{action:"run",id:"restart",args:{unit:"taskflow-server.service"}})).content[0].text).result;
 expect(result).toEqual({unit:"taskflow-server.service",manager:"user",restart:"scheduled"});
 expect(system).toHaveBeenCalledWith(["--user","restart","--no-block","taskflow-server.service"],undefined);
 await expect(tool.execute("unknown",{action:"run",id:"nope"})).rejects.toThrow("Неизвестная операция");
 await expect(tool.execute("invalid",{action:"run",id:"restart",args:{unit:"ssh.service"}})).rejects.toThrow("не относится");
 await expect(tool.execute("bad-args",{action:"run",id:"restart",args:{}})).rejects.toThrow("Неверные аргументы операции");
});

it("перезапускает только сервис проекта и не ждёт завершения перезапуска", async () => {
 const system=vi.fn(async()=> "");
 const diagnostics=vi.fn(async()=>[{unit:"taskflow-server.service",state:"active",pid:123}]);
 const tool=assistantProjectTool({cwd:"/projects/Web",chatId:"owner"},undefined,async()=>{},
  {system:system as any,diagnostics:diagnostics as any});
 const res=await tool.execute("restart",{action:"restart",unit:"taskflow-server.service"});
 expect(system).toHaveBeenCalledWith(["--user","restart","--no-block","taskflow-server.service"],undefined);
 expect(JSON.parse(res.content[0].text).result).toEqual({unit:"taskflow-server.service",manager:"user",restart:"scheduled"});
 await expect(tool.execute("foreign",{action:"restart",unit:"ssh.service"})).rejects.toThrow("не относится");
 await expect(tool.execute("bad",{action:"restart",unit:"-bad.service"})).rejects.toThrow("Некорректное имя сервиса");
});

it("проверяет состояние своего стенда, не выдавая отсутствие запуска за ошибку", async () => {
 const tool=assistantProjectTool({cwd:"/projects/Web",chatId:"mak394-idle"},undefined,async()=>{});
 for(const action of ["status","check"]) {
  const result=await tool.execute("idle",{action});
  expect(JSON.parse(result.content[0].text)).toEqual({cwd:"/projects/Web",result:{state:"idle"}});
 }
 await expect(tool.execute("stop",{action:"stop"})).rejects.toThrow("В этом чате нет запуска.");
});

it.skipIf(process.platform!=="linux")("одним вызовом проверяет свой HTTP-предпросмотр и не показывает лог соседнего проекта",async()=>{
 const {mkdtemp, mkdir, writeFile, rm}=await import("node:fs/promises");
 const {tmpdir}=await import("node:os");
 const {join}=await import("node:path");
 const root=await mkdtemp(join(tmpdir(),"tf-mak394-"));
 const other=join(root,"other");
 await mkdir(other);
 await writeFile(join(root,"preview.mjs"),'import {createServer} from "node:http";\ncreateServer((req,res)=>{res.statusCode=204;res.end();}).listen(0,"127.0.0.1",()=>console.log("fixture-ready token=mak394-test-value"));');
 const id="mak394-check-fixture";
 const own=assistantProjectTool({cwd:root,chatId:id});
 const neighbor=assistantProjectTool({cwd:other,chatId:id});
 async function call(tool:any,args:any) {
   return JSON.parse((await tool.execute("fixture",args)).content[0].text).result;
 }
 try{
   expect(await call(own,{action:"run",recipe:"preview"})).toMatchObject({state:"running"});
   const check=await vi.waitFor(async()=>{
     const state=await call(own,{action:"check"});
     expect(state.local_http).toMatchObject({status:204,ok:true,path:"/"});
     return state;
   },{timeout:5000,interval:100});
   expect(check.log_tail).toContain("fixture-ready");
   expect(check.log_tail).not.toContain("mak394-test-value");
   expect(await call(neighbor,{action:"check"})).toEqual({state:"idle"});
 } finally {
   await call(own,{action:"stop"}).catch(()=>{});
   await vi.waitFor(async()=>{
     expect((await call(own,{action:"status"})).state).not.toMatch(/running|stopping/);
   },{timeout:3000,interval:50});
   await rm(root,{recursive:true,force:true});
 }
},10000);


it("рабочие инструкции не предлагают прямой push или выдуманный абсолютный путь Mac",()=>{
 for(const instruction of [roleHomeInstruction("builder"),requestText("tools:UNIVERSAL_INSTRUCTION")]){
  expect(instruction).toContain("Pull Request");
  expect(instruction.toLowerCase()).toContain("прямой push main запрещён");
  expect(instruction).not.toContain("/Users/taskflow/Projects/TaskFlowNativeBuild");
  expect(instruction).not.toContain("branch=main");
 }
});
