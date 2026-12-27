import fs from "node:fs";
import os from "node:os";
import {join} from "node:path";
import {afterEach,expect,it,vi} from "vitest";
import {loadResearchSkill,shouldLoadResearchSkill} from "../src/runtime/researchSkillHook.js";
import {applyRoleFilePrompt} from "../src/runtime/roleFilePrompt.js";
import {createTaskflowSkillsTool} from "../src/runtime/roleSkillsTool.js";
import {createRoleSkillUseTool} from "../src/runtime/roleSkillUse.js";

let root:string|undefined;
afterEach(()=>{if(root)fs.rmSync(root,{recursive:true,force:true});vi.unstubAllEnvs();});
const base={role:"researcher",mode:"work",request:""};
it("activates explicit research but not a chat about research itself",()=>{
 for(const request of ["тебе необходимо провести исследование как используют открытый код","Проведи глубокое исследование","исследуй рынок","Исследую лидеров российского рынка банковских услуг для бизнеса и перспективы на 2027 год, с акцентом на кредиты, гарантии и факторинг.\nЛидеры\nСопоставлю банки по корпоративному кредитованию, работе с МСП, гарантиям и факторингу.\nПрогноз\nПроверю прогнозы ЦБ, банков и рейтинговых агентств, отделю факты от сценариев на 2027 год.","сравни источники","Проверь доказательства","Conduct deep research on a project"]){
  expect(shouldLoadResearchSkill({...base,request}),request).toBe(true);
 }
 for(const request of ["привет","спасибо","что такое исследование?","как провести исследование?","Расскажи о своих инструментах","У тебя есть навык исследования?","продолжай"]){
  expect(shouldLoadResearchSkill({...base,request}),request).toBe(false);
 }
 expect(shouldLoadResearchSkill({...base,mode:"deep_research",request:"NAS"})).toBe(true);
 expect(shouldLoadResearchSkill({...base,mode:"plan",request:"Проведи исследование"})).toBe(false);
 expect(shouldLoadResearchSkill({...base,role:"builder",request:"Проведи исследование"})).toBe(false);
 expect(shouldLoadResearchSkill({...base,compactOnly:true,request:"Проведи исследование"})).toBe(false);
 expect(shouldLoadResearchSkill({...base,previousResearch:true,request:"продолжай"})).toBe(true);
 expect(shouldLoadResearchSkill({...base,previousResearch:true,request:"спасибо"})).toBe(false);
});
it("reads only the canonical local skill and inserts it once into the current wire, not prior history",()=>{
 root=fs.mkdtempSync(join(os.tmpdir(),"tf-research-skill-"));
 vi.stubEnv("TASKFLOW_ROLES_DIR",root);
 const dir=join(root,"researcher","skills","deep-research");fs.mkdirSync(dir,{recursive:true});
 fs.writeFileSync(join(dir,"SKILL.md"),"---\nname: deep-research\ndescription: test\n---\n# CANONICAL_RESEARCH_METHOD");
 expect(loadResearchSkill({...base,request:"спасибо"})).toBeNull();
 const skill=loadResearchSkill({...base,request:"Проведи исследование"})!;
 expect(skill.name).toBe("deep-research");
 const prompt={sections:{preamble:skill.instruction,role_file:"identity",agents_file:"common"},text:skill.instruction};
 const wire=applyRoleFilePrompt([{role:"system",content:"OLD_RESEARCH_METHOD"},{role:"user",content:"question"}],prompt,"turn");
 expect(JSON.stringify(wire).match(/CANONICAL_RESEARCH_METHOD/g)).toHaveLength(1);
 expect(JSON.stringify(wire)).not.toContain("OLD_RESEARCH_METHOD");
 fs.unlinkSync(join(dir,"SKILL.md"));
 expect(loadResearchSkill({...base,request:"Проведи исследование"})).toBeNull();
});
it("preloaded skill cannot be opened a second time via either tool",async()=>{
 const context={role:"researcher"} as any;
 const loaded=new Set(["deep-research"]);
 const read=createTaskflowSkillsTool(context,undefined,undefined,loaded);
 const use=createRoleSkillUseTool(context,undefined,undefined,loaded);
 expect(JSON.stringify(await read.execute("id",{name:"deep-research"}))).toContain("уже подключён");
 expect(JSON.stringify(await use.execute("id",{name:"deep-research",task:"research"}))).toContain("уже подключён");
});

