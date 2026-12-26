import {describe,expect,it,vi} from "vitest";
import {mkdtemp,mkdir,readFile,writeFile,rm,realpath,chmod,lstat,symlink,link} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {ScopedGitStage,eligibleScopeWorkspace,selectedScopeRevision} from "../src/runtime/scopedGitStage.js";
import {createScopeProposal,scopeQuestion,approveScope,ScopeVerifier,type ApprovedScope} from "../src/runtime/changeScopePolicy.js";

describe("пять штатных Pi-инструментов в изолированной Git-копии",()=>{
 it.skipIf(process.platform!=="linux")("read-only до согласия; Bash и edit после; фактический diff проверен до применения",async()=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),"tf-scoped-real-")));
  const repo=join(dir,"repo"),work=join(dir,"work"),outside=join(dir,"outside");
  await mkdir(repo);await writeFile(outside,"outside-secret");
  const git=(cwd:string,...args:string[])=>execFileSync("/usr/bin/git",["-c","core.hooksPath=/dev/null",...args],{cwd,encoding:"utf8"}).trim();
  git(repo,"init","-q","-b","main");
  await writeFile(join(repo,"a.ts"),"one\nold\nthree\n");
  await writeFile(join(repo,"b.ts"),"unrelated\n");
  await writeFile(join(repo,"asset.bin"),Buffer.from([0,1,2,255]));
  git(repo,"add",".");git(repo,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");
  git(repo,"worktree","add","-b","roles/scope-fixture",work);
  await writeFile(join(work,"b.ts"),"unrelated local edit\n");
  const ctx={chatId:"chat",roleId:"u-secretary",requestId:"req",machineId:"server-110",root:work,baseRevision:git(repo,"rev-parse","HEAD")};
  let grant:ApprovedScope|undefined;
  const stage=await ScopedGitStage.prepare(ctx,()=>{if(!grant)throw Error("Владелец ещё не согласовал пакет.");return grant;});
  try{
   const tools=stage.tools();expect(tools.map(t=>t.name).sort()).toEqual(["bash","edit","grep","read","write"]);
   const call=(name:string,args:any)=>tools.find(t=>t.name===name)!.execute("fixture",args);
   const text=(r:any)=>r.content.map((c:any)=>c.text).join("\n");
   expect(text(await call("read",{path:"a.ts"}))).toContain("old");
   expect(text(await call("grep",{pattern:"old",path:"/workspace"}))).toContain("a.ts:2:");
   expect(text(await call("bash",{command:"cat a.ts"}))).toContain("old");
   await expect(call("write",{path:"a.ts",content:"changed"})).rejects.toThrow();
   // SDK may resolve a tool error instead of throwing for a nonzero shell exit.
   await call("bash",{command:"printf wrong > a.ts"}).catch(()=>{});
   await call("bash",{command:"cat "+JSON.stringify(outside)}).then(r=>expect(text(r)).not.toContain("outside-secret")).catch(()=>{});
   expect(await readFile(join(stage.cwd,"a.ts"),"utf8")).toContain("old");
   const p=createScopeProposal(ctx,"Изменить строку",[{path:"a.ts",type:"modify",ranges:[{start:2,end:2}]}],stage.baseline,false,1000);
   grant=approveScope(p,"q",{id:"q",chat_id:ctx.chatId,role_id:ctx.roleId,status:"answered",payload_json:JSON.stringify(scopeQuestion(p)),answer_json:JSON.stringify({answers:[{questionIndex:0,selected:["Разрешить пакет"]}]}),answered_at:"1970-01-01 00:00:02"},2000);
   await call("edit",{path:"a.ts",edits:[{oldText:"old",newText:"new"}]});
   await call("bash",{command:"printf 'unapproved\\n' > b.ts"});
   const verifier=new ScopeVerifier(vi.fn());
   expect((await stage.apply(verifier,"")).allowed).toBe(false);
   expect(await readFile(join(work,"a.ts"),"utf8")).toContain("old");
   expect(await readFile(join(work,"b.ts"),"utf8")).toContain("unrelated");
   await call("write",{path:"b.ts",content:"unrelated local edit\n"});
   const allowed=await stage.apply(verifier,"");
   expect(allowed.allowed).toBe(true);
   expect(await readFile(join(work,"a.ts"),"utf8")).toBe("one\nnew\nthree\n");
   expect(await readFile(join(repo,"a.ts"),"utf8")).toBe("one\nold\nthree\n");
   expect(await readFile(join(work,"b.ts"),"utf8")).toBe("unrelated local edit\n");
   expect(await readFile(outside,"utf8")).toBe("outside-secret");
  }finally{await stage.dispose();await rm(dir,{recursive:true,force:true});}
 },30000);
});

it.skipIf(process.platform!=="linux")("ordinary directory and selected nested Git folder support the same isolated five tools",async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),"tf-scope-folders-")));
 try{
  const plain=join(root,"plain"),repo=join(root,"repo"),nested=join(repo,"nested");
  await mkdir(plain);await mkdir(nested,{recursive:true});
  await writeFile(join(root,"outside"),"outside");
  await writeFile(join(plain,"a.txt"),"old\n");
  await chmod(join(plain,"a.txt"),0o600);
  await writeFile(join(nested,"a.txt"),"old\n");
  await writeFile(join(repo,"outside"),"outside");
  execFileSync("/usr/bin/git",["init","-q","-b","main"],{cwd:repo});
  execFileSync("/usr/bin/git",["add","."],{cwd:repo});
  execFileSync("/usr/bin/git",["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture"],{cwd:repo});
  await writeFile(join(nested,"untracked.txt"),"untracked");
  for(const folder of [plain,nested,repo]){
   expect(await eligibleScopeWorkspace(folder)).toBe(true);
   const name=folder===repo?"nested/a.txt":"a.txt";
   const ctx={chatId:"chat",roleId:"u-secretary",requestId:"req",machineId:"server-110",root:folder,baseRevision:await selectedScopeRevision(folder)};
   const stage=await ScopedGitStage.prepare(ctx,()=>{throw Error("No grant");},()=>false);
   try{
    const call=(name:string,args:any)=>stage.tools().find(t=>t.name===name)!.execute("fixture",args);
    expect((await call("read",{path:name})).content[0].text).toContain(folder===repo?"new":"old");
    await call("bash",{command:"printf 'new\\n' > "+name});
    expect(await readFile(join(folder,name),"utf8")).toContain(folder===repo?"new":"old");
    expect((await stage.apply(new ScopeVerifier(vi.fn()),"")).allowed).toBe(true);
    expect(await readFile(join(folder,name),"utf8")).toBe("new\n");
   }finally{await stage.dispose();}
  }
  expect(await readFile(join(repo,"outside"),"utf8")).toBe("outside");
  expect(await readFile(join(root,"outside"),"utf8")).toBe("outside");
  expect((await lstat(join(plain,"a.txt"))).mode&0o777).toBe(0o600);
  expect(execFileSync("/usr/bin/git",["diff","--cached","--name-only"],{cwd:repo,encoding:"utf8"})).toBe("");
 }finally{await rm(root,{recursive:true,force:true});}
},30000);

it.skipIf(process.platform!=="linux")("read limits selected lines before output; grep returns bounded matching context",async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),"tf-read-page-")));
 try{
  await writeFile(join(root,"large.txt"),Array.from({length:400},(_,i)=>"LINE-"+String(i+1).padStart(3,"0")+" match "+ "x".repeat(55)).join("\n"));
  const ctx={chatId:"chat",roleId:"u-secretary",requestId:"req",machineId:"server-110",root,baseRevision:await selectedScopeRevision(root)};
  const stage=await ScopedGitStage.prepare(ctx,()=>{throw Error("No grant");},()=>false);
  try{
   const tools=stage.tools();
   const call=(name:string,args:any)=>tools.find(t=>t.name===name)!.execute("fixture",args);
   const get=(r:any)=>r.content.map((c:any)=>c.text).join("\n");
   const page=get(await call("read",{path:"large.txt"}));
   expect(page).toContain("LINE-030");expect(page).not.toContain("LINE-031");expect(page).toContain("offset=31");
   const repeated=get(await call("read",{path:"/workspace/large.txt",offset:1,limit:30}));
   expect(repeated).toContain("Диапазон уже получен");expect(repeated).not.toContain("LINE-030");
   const covered=get(await call("read",{path:"large.txt",offset:5,limit:9}));
   expect(covered).toContain("Диапазон уже получен");expect(covered).not.toContain("LINE-005");
   const explicit=get(await call("read",{path:"large.txt",offset:31,limit:80}));
   expect(explicit).toContain("LINE-110");expect(explicit).not.toContain("LINE-111");
   const exact=get(await call("read",{path:"large.txt",offset:101,limit:12}));
   expect(exact).toContain("LINE-101");expect(exact).toContain("LINE-112");expect(exact).not.toContain("LINE-113");
   await expect(call("read",{path:"large.txt",limit:81})).rejects.toThrow("1–80");
   const grep=get(await call("grep",{pattern:"match",path:"large.txt"}));
   expect(grep).toContain("8 matches limit");expect(grep).not.toContain("LINE-020");
   await call("write",{path:"large.txt",content:"changed first line\n"});
   const changed=get(await call("read",{path:"large.txt"}));
   expect(changed).toContain("changed first line");
   expect(changed).not.toContain("Диапазон уже получен");

  }finally{await stage.dispose();}
 }finally{await rm(root,{recursive:true,force:true});}
},30000);

it.skipIf(process.platform!=="linux")("ordinary documents need no grant, code staged by Bash cannot reach live folder without approval",async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),"tf-selective-")));
 try{
  const ctx={chatId:"chat",roleId:"u-secretary",requestId:"req",machineId:"server-110",root,baseRevision:await selectedScopeRevision(root)};
  const grant=()=>{throw Error("No grant");};
  const verifier=new ScopeVerifier(vi.fn());
  const stage=await ScopedGitStage.prepare(ctx,grant);
  try{
   const call=(name:string,args:any)=>stage.tools().find(t=>t.name===name)!.execute("fixture",args);
   await call("write",{path:"REPORT.md",content:"report\n"});
   await call("bash",{command:"printf notes > notes.txt"});
   expect((await stage.apply(verifier,"")).allowed).toBe(true);
   expect(await readFile(join(root,"REPORT.md"),"utf8")).toBe("report\n");
   expect(await readFile(join(root,"notes.txt"),"utf8")).toBe("notes");
  }finally{await stage.dispose();}
  const stage2=await ScopedGitStage.prepare(ctx,grant);
  try{
   const call=(name:string,args:any)=>stage2.tools().find(t=>t.name===name)!.execute("fixture",args);
   await expect(call("write",{path:"AGENTS.md",content:"new rules"})).rejects.toThrow();
   await call("bash",{command:"printf 'code' > server.ts"});
   expect((await stage2.apply(verifier,"")).allowed).toBe(false);
   await expect(readFile(join(root,"server.ts"),"utf8")).rejects.toThrow();
  }finally{await stage2.dispose();}
 }finally{await rm(root,{recursive:true,force:true});}
},30000);

it.skipIf(process.platform!=="linux")("managed chat files inside the roles Git repository are ordinary documents, not code",async()=>{
 const dir=await realpath(await mkdtemp(join(tmpdir(),"tf-role-files-")));
 const roles=join(dir,"roles"),root=join(roles,"secretary","workspace","threads","thread-chat","sessions","session","files");
 const git=(cwd:string,...args:string[])=>execFileSync("/usr/bin/git",["-c","core.hooksPath=/dev/null",...args],{cwd,encoding:"utf8"}).trim();
 const previous=process.env.TASKFLOW_ROLES_DIR;
 try{
  await mkdir(root,{recursive:true});
  git(roles,"init","-q","-b","main");
  await writeFile(join(roles,".gitignore"),"*/workspace/\n");
  await writeFile(join(roles,"README.md"),"role source\n");
  git(roles,"add",".gitignore","README.md");
  git(roles,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");
  process.env.TASKFLOW_ROLES_DIR=roles;
  await writeFile(join(root,"existing.md"),"ordinary note\n");
  const ctx={chatId:"chat",roleId:"u-secretary",requestId:"req",machineId:"server-110",root,baseRevision:await selectedScopeRevision(root)};
  expect(ctx.baseRevision).toMatch(/^directory:/);
  expect(await selectedScopeRevision(roles)).toBe(git(roles,"rev-parse","HEAD"));
  const stage=await ScopedGitStage.prepare(ctx,()=>{throw Error("No grant");});
  try{
   const call=(name:string,args:any)=>stage.tools().find(t=>t.name===name)!.execute("fixture",args);
   expect((await call("read",{path:"existing.md"})).content[0].text).toContain("ordinary note");
   await call("write",{path:"REPORT.md",content:"report\n"});
   await call("bash",{command:"printf 'shell note\\n' > shell.md"});
   await expect(call("write",{path:"code.ts",content:"export const a=1;"})).rejects.toThrow("No grant");
   expect((await stage.apply(new ScopeVerifier(vi.fn()),"")).allowed).toBe(true);
   expect(await readFile(join(root,"REPORT.md"),"utf8")).toBe("report\n");
   expect(await readFile(join(root,"shell.md"),"utf8")).toBe("shell note\n");
   expect(await readFile(join(roles,"README.md"),"utf8")).toBe("role source\n");
   expect(git(roles,"status","--porcelain")).toBe("");
  }finally{await stage.dispose();}
  // A real repository inside the same managed files folder is still code.
  git(root,"init","-q","-b","main");
  await writeFile(join(root,"source.ts"),"export const value=1;\n");
  git(root,"add","source.ts");
  git(root,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","nested code");
  expect(await selectedScopeRevision(root)).toBe(git(root,"rev-parse","HEAD"));
 }finally{
  if(previous===undefined)delete process.env.TASKFLOW_ROLES_DIR;else process.env.TASKFLOW_ROLES_DIR=previous;
  await rm(dir,{recursive:true,force:true});
 }
},30000);

it.skipIf(process.platform!=="linux")("read and grep explicit paths on the real host, while files in the chosen root stay staged",async()=>{
 const dir=await realpath(await mkdtemp(join(tmpdir(),"tf-real-read-")));
 const root=join(dir,"selected"),outside=join(dir,"other");
 try{
  await mkdir(root);await mkdir(outside);
  await writeFile(join(root,"note.txt"),"old match");
  await writeFile(join(outside,"role.md"),Array.from({length:110},(_,n)=>"ROW-"+String(n+1).padStart(3,"0")+" external-match").join("\n"));
  const ctx={chatId:"chat",roleId:"u-secretary",requestId:"req",machineId:"server-110",root,baseRevision:await selectedScopeRevision(root)};
  const stage=await ScopedGitStage.prepare(ctx,()=>{throw Error("No grant");},()=>false);
  try{
   const tools=stage.tools();
   const call=(name:string,args:any)=>tools.find(t=>t.name===name)!.execute("fixture",args);
   const get=(r:any)=>r.content.map((c:any)=>c.text).join("\n");
   expect(get(await call("read",{path:join(outside,"role.md")}))).toContain("ROW-030");
   const ranged=get(await call("read",{path:join(outside,"role.md"),offset:31,limit:80}));
   expect(ranged).toContain("ROW-110");expect(ranged).not.toContain("ROW-030");
   expect(get(await call("read",{path:join(outside,"role.md")}))).toContain("Диапазон уже получен");
   const matches=get(await call("grep",{pattern:"external-match",path:outside}));
   expect(matches).toContain("role.md:1:");
   expect(matches).toContain("8 matches limit");expect(matches).not.toContain("ROW-020");
   await call("write",{path:"note.txt",content:"new staged match"});
   expect(get(await call("read",{path:join(root,"note.txt")}))).toContain("new staged match");
   expect(get(await call("grep",{pattern:"new staged",path:root}))).toContain("note.txt:1:");
   await expect(call("write",{path:join(outside,"role.md"),content:"escape"})).rejects.toThrow();
   expect(await readFile(join(root,"note.txt"),"utf8")).toBe("old match");
   expect(await readFile(join(outside,"role.md"),"utf8")).toContain("ROW-110");
   expect(get(await call("read",{path:join(outside,"role.md")}))).toContain("ROW-030");
   // A real host script may have changed an external file since the first read.
   await writeFile(join(outside,"role.md"),"new real version");
   expect(get(await call("read",{path:join(outside,"role.md")}))).toContain("new real version");
  }finally{await stage.dispose();}
 }finally{await rm(dir,{recursive:true,force:true});}
},30000);

it.skipIf(process.platform!=="linux")("external native inspection excludes secrets and cannot follow links or scheme escapes",async()=>{
 const dir=await realpath(await mkdtemp(join(tmpdir(),"tf-real-read-guard-")));
 const root=join(dir,"selected"),outside=join(dir,"outside");
 try{
  await mkdir(root);await mkdir(outside);await mkdir(join(outside,".ssh"));
  await writeFile(join(root,"note.txt"),"legitimate finding");
  await writeFile(join(outside,"readme.md"),"legitimate finding");
  await writeFile(join(outside,".env"),"RAW_SECRET finding");
  await writeFile(join(outside,"auth.json"),"RAW_SECRET finding");
  await writeFile(join(outside,".ssh","private"),"RAW_SECRET finding");
  await symlink(join(outside,".env"),join(outside,"linked.txt"));
  await link(join(outside,"auth.json"),join(outside,"linked-hard.txt"));
  await symlink(join(outside,".ssh"),join(outside,"folder-link"));
  const ctx={chatId:"chat",roleId:"u-secretary",requestId:"req",machineId:"server-110",root,baseRevision:await selectedScopeRevision(root)};
  const stage=await ScopedGitStage.prepare(ctx,()=>{throw Error("No grant");});
  try{
   const tools=stage.tools();
   const call=(name:string,args:any)=>tools.find(t=>t.name===name)!.execute("fixture",args);
   const get=(r:any)=>r.content.map((c:any)=>c.text).join("\n");
   for(const path of [join(outside,".env"),join(outside,"linked.txt"),join(outside,"linked-hard.txt"),join(outside,"folder-link","private"),"/proc/self/environ","../outside/readme.md"]){
    await expect(call("read",{path})).rejects.toThrow();
    await expect(call("grep",{pattern:"finding",path})).rejects.toThrow();
   }
   const result=get(await call("grep",{pattern:"finding",path:outside,glob:"*",literal:true}));
   expect(result).toContain("legitimate finding");expect(result).not.toContain("RAW_SECRET");
   expect(result).not.toMatch(/\.env|auth\.json|linked|\.ssh/);
   await expect(call("write",{path:join(outside,"readme.md"),content:"escape"})).rejects.toThrow();
  }finally{await stage.dispose();}
 }finally{await rm(dir,{recursive:true,force:true});}
},30000);
