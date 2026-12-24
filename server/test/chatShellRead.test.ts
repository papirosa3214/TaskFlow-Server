import {afterEach,expect,it,vi} from "vitest";
import {mkdtempSync,mkdirSync,rmSync,symlinkSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {ChatWorkCycle} from "../src/runtime/chatWorkCycle.js";
import {legacyShellReads, routeChatShellReads} from "../src/runtime/chatShellRead.js";

const created:string[]=[];
afterEach(()=>{for(const root of created.splice(0))rmSync(root,{recursive:true,force:true});});

function repo(){
  const root=mkdtempSync(join(tmpdir(),"shell-read-"));created.push(root);
  const projects=join(root,"projects"), cwd=join(projects,"example");
  mkdirSync(cwd,{recursive:true});writeFileSync(join(cwd,"STATUS.md"),"a\nb\nc\n");
  writeFileSync(join(cwd,"source.py"),"def find(): pass\n");
  return {root,projects,cwd,home:root};
}

it("translates the safe compound form with a read and bounded search, preserving line ranges",()=>{
  const scope=repo();
  const cmd=`cd "${scope.cwd}" && sed -n 2,3p STATUS.md; echo ===; grep -n "find\\|missing" source.py | head -20`;
  expect(legacyShellReads(cmd,scope)).toEqual([
    {name:"read",args:{path:join(scope.cwd,"STATUS.md"),offset:2,limit:2}},
    {name:"grep",args:{path:join(scope.cwd,"source.py"),pattern:"find|missing",limit:20}},
  ]);
});

it("rejects all steps if any shell, network, or sensitive-file construct is present",()=>{
  const scope=repo();
  const outside=join(scope.root,"outside.md");writeFileSync(outside,"secret");
  symlinkSync(outside,join(scope.cwd,"link.md"));
  writeFileSync(join(scope.cwd,".env"),"fake");
  for(const cmd of [
    "cat STATUS.md; touch f", "cat STATUS.md > f","cat $(pwd)/STATUS.md","cat STATUS.md 2>/dev/null",
    "cat STATUS.md | wc -l","cat .env","cat link.md","cat ../outside.md","sed -ni 1,2p STATUS.md",
    "grep -R word .", "grep -n word source.py | head -250", "cat STATUS.md; curl https://example.test",
    "echo fake; cat STATUS.md", "head -3 /dev/null", "cd ../../ && cat outside.md",
  ])expect(legacyShellReads(cmd,scope),cmd).toBeNull();
});

it("run through the work cycle as actual reads; shell label cannot become proof",async()=>{
  const scope=repo();
  const state={item:"a",revision:1,waiting:false,blocked:false};
  const guard=new ChatWorkCycle(()=>state);
  const raw=vi.fn(async()=>({content:[{type:"text",text:"raw output"}]}));
  const read=vi.fn(async()=>({content:[{type:"text",text:"real source"}]}));
  const tools=routeChatShellReads([
    {name:"bash",description:"",parameters:{},execute:raw},
    {name:"read",description:"",parameters:{},execute:read},
  ].map(t=>guard.wrap(t)),scope);
  const bash=tools.find(t=>t.name==="bash")!;
  const finish=()=>guard.run("taskflow_work_item_submit",{item_id:"a",verification:"проверено"},async()=>"ok");
  await expect(bash.execute("1",{command:"head -n 2 STATUS.md"})).resolves.toMatchObject({content:[{text:"real source"}]});
  expect(read).toHaveBeenCalledOnce();
  expect(raw).not.toHaveBeenCalled();
  await expect(finish()).resolves.toBe("ok");
  await bash.execute("2",{command:"echo fake",intent:"прочитал исходник"});
  expect(raw).toHaveBeenCalledOnce();
  await expect(finish()).rejects.toThrow("не распознал команду Bash");
});

it("does not translate a mixed batch into trusted reads and preserves the executor policy",async()=>{
  const scope=repo();
  const guard=new ChatWorkCycle(()=>({item:"",revision:0,waiting:false,blocked:false}));
  const raw=vi.fn(async()=>{throw new Error("executor policy denied");});
  const read=vi.fn(async()=>({content:[]}));
  const [bash]=routeChatShellReads([
    {name:"bash",description:"",parameters:{},execute:raw},
    {name:"read",description:"",parameters:{},execute:read},
  ].map(t=>guard.wrap(t)),scope);
  await expect(bash.execute("1",{command:"sed -n 1,3p STATUS.md; curl https://example.test"})).rejects.toThrow("executor policy denied");
  expect(raw).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
});

it("explicitly named project is in scope only when there is no narrower workspace",()=>{
  const scope=repo(), other=join(scope.projects,"another");
  mkdirSync(other);writeFileSync(join(other,"STATUS.md"),"another");
  const cmd=`cd "${other}" && cat STATUS.md`;
  expect(legacyShellReads(cmd,scope)?.[0].args.path).toBe(join(other,"STATUS.md"));
  expect(legacyShellReads(cmd,{...scope,projects:undefined})).toBeNull();
});

it("accepts the screenshot shape through the same Bash tool before the plan",async()=>{
  const scope=repo(), roleSkills=join(scope.root,"roles","current","skills");
  const directory=join(roleSkills,"telegram-access");
  mkdirSync(directory,{recursive:true});
  writeFileSync(join(directory,"SKILL.md"),"fixture proof\n");
  writeFileSync(join(roleSkills,".env"),"hidden");
  mkdirSync(join(roleSkills,"credentials"));
  symlinkSync(directory,join(roleSkills,"symlinked"));
  const prefix="~/roles/current/skills";
  const command="ls "+prefix+"/ | head -50; echo ---; sed -n 1,80p "+prefix+"/telegram-access/SKILL.md 2>/dev/null";
  const guard=new ChatWorkCycle(()=>({item:"",revision:0,waiting:false,blocked:false}));
  const shell=vi.fn(async()=>({content:[]}));
  const read=vi.fn(async()=>({content:[{type:"text",text:"fixture proof"}]}));
  const [bash]=routeChatShellReads([
    {name:"bash",description:"",parameters:{},execute:shell},
    {name:"read",description:"",parameters:{},execute:read},
  ].map(t=>guard.wrap(t)),{...scope,roleSkills});
  await expect(bash.execute("id",{command})).resolves.toMatchObject({
    content:[{text:"telegram-access"},{text:"fixture proof"}],
  });
  expect(read).toHaveBeenCalledOnce();
  expect(shell).not.toHaveBeenCalled();
  for(const cmd of [
    command.replace("2>/dev/null",">/dev/null"),
    command.replace("2>/dev/null","2>/dev/null 2>other"),
    command+"; touch f",
    command.replace("telegram-access/SKILL.md","telegram-access/settings.md"),
    command.replaceAll("roles/current","roles/other"),
    "ls -la "+prefix+"/ | head -50",
  ])expect(legacyShellReads(cmd,{...scope,roleSkills}),cmd).toBeNull();
});
