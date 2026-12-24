import {beforeEach,afterEach,describe,it,expect,vi} from "vitest";
import {promises as fs} from "node:fs";
import path from "node:path";
import os from "node:os";
import {remoteSkillResources} from "../src/runtime/remoteSkillResources.js";
import {listRoleSkills} from "../src/runtime/instructionResources.js";
vi.mock("../src/runtime/instructionResources.js",()=>({listRoleSkills:vi.fn()}));
describe("remote skill resources",()=>{
 let temp:string,root:string;
 beforeEach(async()=>{
  temp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"tf-remote-skills-")));
  root=path.join(temp,"skill");await fs.mkdir(root);
  await fs.writeFile(path.join(root,"SKILL.md"),"raw");
  await fs.writeFile(path.join(root,"guide.md"),"first\nsecond\nthird");
  await fs.writeFile(path.join(root,".env"),"synthetic");
  await fs.writeFile(path.join(temp,"other.md"),"outside");
  await fs.symlink(path.join(temp,"other.md"),path.join(root,"link.md"));
  vi.mocked(listRoleSkills).mockResolvedValue([{name:"demo",description:"fixture",category:"other",filePath:path.join(root,"SKILL.md"),baseDir:root,content:"effective instruction"}]);
 });
 afterEach(async()=>fs.rm(temp,{recursive:true,force:true}));
 it("serves effective instructions and bounded auxiliary reads, never files outside skill",async()=>{
  const tool=remoteSkillResources("secretary");
  const call=async(args:any)=>JSON.parse((await tool.execute("id",args)).content[0].text);
  expect((await call({name:"demo",action:"list"})).entries).toEqual(expect.arrayContaining([{path:"guide.md",kind:"file"}]));
  expect(JSON.stringify(await call({name:"demo",action:"list"}))).not.toContain("link.md");
  expect(JSON.stringify(await call({name:"demo",action:"list"}))).not.toContain(".env");
  expect((await call({name:"demo",action:"read"})).lines).toContain("effective instruction");
  expect((await call({name:"demo",action:"read",path:"guide.md",offset:2,limit:1})).lines).toBe("2: second");
  for(const name of ["../other.md","link.md",".env"])await expect(call({name:"demo",action:"read",path:name})).rejects.toThrow();
 });
});
