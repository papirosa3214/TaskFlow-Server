import { Type } from "typebox";
import type { Context, Tool } from "./universalTaskflow.js";
import { russianTitle } from "../lib/skillCatalog.js";
import { claimSkillNamedRead, type SkillCallBudget } from "./roleSkillsTool.js";

/** Explicit skill invocation, rather than discovery or an ordinary file read. */
export function createRoleSkillUseTool(context: Context, seen?: Set<string>, budget?: SkillCallBudget, preloaded?: ReadonlySet<string>): Tool {
  return {
    name: "taskflow_use_skill",
    description: "Применить навык к текущей работе. Когда выбираешь навык, вызови эту операцию с его именем и конкретной задачей, затем выполни возвращённый сценарий. Простая доступность навыка и чтение SKILL.md не считаются его применением. Не вызывай для просмотра списка или ради счётчика.",
    parameters: Type.Object({
      name: Type.String({ minLength: 1, description: "Точное имя установленного навыка" }),
      task: Type.String({ minLength: 1, description: "К какой конкретной части текущей работы применяешь навык" }),
    }),
    async execute(_id, input) {
      if(preloaded?.has(String(input.name).trim())) return {content:[{type:"text",text:"Навык "+input.name+" уже подключён сервером к текущему ходу; применяй его без повторного вызова."}]};
      const { listRoleSkills } = await import("./instructionResources.js");
      const skill = (await listRoleSkills(context.role)).find(item => item.name === input.name.trim());
      if (!skill) throw new Error("Навык не установлен у этой роли: " + input.name);
      const application = String(input.task).trim();
      if (!application) throw new Error("Укажи конкретную работу для навыка");
      const useKey = JSON.stringify(["use", skill.name, application]);
      if (seen?.has(useKey)) throw new Error("Навык «" + skill.name + "» уже применён в этом ходу с теми же аргументами; повторный вызов запрещён.");
      claimSkillNamedRead(budget);
      seen?.add(useKey);
      const title = russianTitle(skill.content, skill.name);
      return {
        content: [{ type: "text", text: JSON.stringify({
          skill: { name: skill.name, title }, task: application,
          instructions: skill.content, base_dir: skill.baseDir,
          next: "Выполни сценарий навыка для указанной задачи; результат включи в текущий ответ. Не открывай другие навыки в этом ходу без новой причины.",
        }) }],
      };
    },
  };
}
