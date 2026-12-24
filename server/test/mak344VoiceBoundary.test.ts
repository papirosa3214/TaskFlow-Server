import { expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readRoleFilePrompt } from "../src/runtime/roleFilePrompt.js";
import { projectPiGoalPreamble } from "../src/runtime/chatGoals.js";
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
    expect(projectPiGoalPreamble(after.sections.preamble,false)).toBe(before.sections.preamble);
    const projected=projectPiGoalPreamble(after.sections.preamble,true);
    expect(projected.split("## Активная цель")).toHaveLength(2);
    expect(projected).not.toContain("voice-only");
  }finally{vi.unstubAllEnvs();rmSync(d,{recursive:true,force:true});}
});
