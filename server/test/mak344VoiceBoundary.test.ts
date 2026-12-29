import { expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readRoleFilePrompt, requireRoleFilePrompt } from "../src/runtime/roleFilePrompt.js";

it("preserves both existing voice suffixes while projecting goal context for Pi", () => {
  const d=mkdtempSync(join(tmpdir(),"tf-goal-voice-"));
  vi.stubEnv("TASKFLOW_ROLES_DIR",d);
  try{
    const role=join(d,"secretary");mkdirSync(role);
    writeFileSync(join(role,"ROLE.md"),"R");
    writeFileSync(join(role,"AGENTS.md"),"A");
    const voice="\n\n<!-- taskflow:voice-only -->\nМост\n<!-- taskflow:voice-worker -->\nВоркер\n<!-- /taskflow:voice-only -->\n";
    const baseline="Система\n";
    const goal=[
      "## Активная цель",
      "Эти правила применяются только при наличии инструмента taskflow_goal_report.",

      "Сначала сверяй ожидаемый результат, границы и способ проверки с целью владельца. Если новые сведения создают существенную неоднозначность, спроси через taskflow_ask_user_question и жди ответа; не подменяй цель и не начинай зависящую от ответа работу.",
      "Когда цель понятна, составь или актуализируй чек-лист через taskflow_work_plan и работай без отдельного подтверждения чек-листа. Разрешения на отдельные действия остаются обязательными. Перед концом хода сообщи taskflow_goal_report.",
      "В режиме цели не повторяй уже выполненные действия. План не заменяет проверку результата.",
      "Продолжай активную цель с текущего пункта. Если есть итог, приложи результат проверки.",
    ].join("\n");
    writeFileSync(join(role,"SYSTEM.md"),baseline+voice);
    const before=readRoleFilePrompt("secretary")!;
    writeFileSync(join(role,"SYSTEM.md"),baseline+"\n\n<!-- taskflow:goal-only -->\n"+goal+"\n<!-- /taskflow:goal-only -->"+voice);
    const after=readRoleFilePrompt("secretary")!;
    expect(after.voiceOnly).toBe(before.voiceOnly);
    expect(after.voiceWorkerSuffix).toBe(before.voiceWorkerSuffix);
    expect(after.sections.preamble).toBe(before.sections.preamble);
    expect(after.text).toBe(before.text);
    expect(requireRoleFilePrompt("secretary",true).sections.preamble).toContain(goal);
    const projected=requireRoleFilePrompt("secretary",true).sections.preamble;
    expect(projected.split("## Активная цель")).toHaveLength(2);
    expect(projected).not.toContain("voice-only");
  }finally{vi.unstubAllEnvs();rmSync(d,{recursive:true,force:true});}
});

it("projects owner-edited goal rules only when goal mode is explicitly selected", () => {
  const d=mkdtempSync(join(tmpdir(),"tf-goal-owner-"));
  vi.stubEnv("TASKFLOW_ROLES_DIR",d);
  try{
    const role=join(d,"architect");mkdirSync(role);
    writeFileSync(join(role,"ROLE.md"),"R");
    writeFileSync(join(role,"AGENTS.md"),"A");
    const file=join(role,"SYSTEM.md"), base="Система\r\n", custom="Мои правила цели.";
    writeFileSync(file,base+"\r\n\r\n<!-- taskflow:goal-only -->\r\n"+custom+"\r\n<!-- /taskflow:goal-only -->");
    expect(readRoleFilePrompt("architect").sections.preamble).toBe(base);
    expect(requireRoleFilePrompt("architect",true).sections.preamble).toBe(base+"\r\n\r\n"+custom);
    expect(requireRoleFilePrompt("architect",true).goalOnly).toBe(custom);
    writeFileSync(file,base+"\n\n<!-- taskflow:goal-only -->\nНекорректная секция");
    expect(()=>readRoleFilePrompt("architect")).toThrow(/секци/);
    writeFileSync(file,base+"\n\n<!-- taskflow:goal-only -->\n\n<!-- /taskflow:goal-only -->");
    expect(()=>readRoleFilePrompt("architect")).toThrow(/секци/);
  }finally{vi.unstubAllEnvs();rmSync(d,{recursive:true,force:true});}
});

it("shares one goal-only section through root AGENTS.md, including newly opened roles",()=>{
  const d=mkdtempSync(join(tmpdir(),"tf-goal-shared-"));
  vi.stubEnv("TASKFLOW_ROLES_DIR",d);
  try{
    const goal="Правило цели, заданное один раз.";
    writeFileSync(join(d,"AGENTS.md"),"Общие правила\n\n<!-- taskflow:goal-only -->\n"+goal+"\n<!-- /taskflow:goal-only -->");
    for(const k of ["secretary","architect"]){
      const r=join(d,k);mkdirSync(r);
      writeFileSync(join(r,"SYSTEM.md"),"Система "+k);
      writeFileSync(join(r,"ROLE.md"),"Роль "+k);
      expect(readRoleFilePrompt(k).sections.agents_file).toBe("Общие правила");
      expect(readRoleFilePrompt(k).text).not.toContain(goal);
      expect(requireRoleFilePrompt(k,true).sections.agents_file).toBe("Общие правила\n\n"+goal);
      expect(requireRoleFilePrompt(k,true).goalOnly).toBe(goal);
    }
    writeFileSync(join(d,"architect","SYSTEM.md"),"Система\n\n<!-- taskflow:goal-only -->\nДублирование\n<!-- /taskflow:goal-only -->");
    expect(()=>readRoleFilePrompt("architect")).toThrow(/только в одном файле/);
  }finally{vi.unstubAllEnvs();rmSync(d,{recursive:true,force:true});}
});

it("goal mode does not require customizable goal instructions in the shared files",()=>{
  const d=mkdtempSync(join(tmpdir(),"tf-goal-no-fallback-"));
  vi.stubEnv("TASKFLOW_ROLES_DIR",d);
  try{
    const role=join(d,"architect");mkdirSync(role);
    writeFileSync(join(role,"SYSTEM.md"),"Система");
    writeFileSync(join(role,"ROLE.md"),"Роль");
    writeFileSync(join(d,"AGENTS.md"),"Общие правила");
    expect(requireRoleFilePrompt("architect").text).toBe("Система\n\nРоль\n\nОбщие правила");
    expect(requireRoleFilePrompt("architect",true).text).toBe(requireRoleFilePrompt("architect").text);
  }finally{vi.unstubAllEnvs();rmSync(d,{recursive:true,force:true});}
});
