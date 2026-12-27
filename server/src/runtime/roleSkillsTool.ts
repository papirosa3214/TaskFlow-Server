// Инструмент «навыки по запросу» (решение владельца 19.11.2026): список навыков
// в системном промпте чата заменён инструментом. Без аргументов — каталог по
// категориям (владелец 29.11.2026): у роли десятки навыков, и роль должна
// видеть, какие группы ей сейчас не нужны, а не вскрывать их наугад.
// С `category` — только эта группа; с `name` — путь и полный текст навыка.
// Работу по навыку по-прежнему оформляет taskflow_use_skill; здесь только чтение.
import { Type } from "typebox";
import type { Context, Tool } from "./universalTaskflow.js";
import { russianTitle } from "../lib/skillCatalog.js";
import { oneLineDescription } from "../lib/skillIndexHint.js";
import { SKILL_CATEGORIES, groupSkillsByCategory, skillCategory } from "../lib/skillCategories.js";
import { lastMessageText, logSkillUsage } from "../lib/skillTriggers.js";

export const TASKFLOW_SKILLS_OPERATION = "taskflow_skills";
/** Потолок тела навыка в отдаче (ревью 19.11.2026): навык — инструкция, а не
 *  библиотека; полный файл роль читает по указанному пути. */
export const SKILL_BODY_LIMIT = 20_000;
/** Сколько именованных навыков роль может открыть/применить за один ход. */
export const SKILL_NAMED_READS_PER_TURN = 2;
/** Сколько раз за ход можно запросить каталог навыков. */
export const SKILL_CATALOG_LOOKUPS_PER_TURN = 1;

export type SkillCallBudget = { named: number; lists: number; maxNamed?: number; maxLists?: number };

export function createSkillCallBudget(): SkillCallBudget {
  return { named: 0, lists: 0, maxNamed: SKILL_NAMED_READS_PER_TURN, maxLists: SKILL_CATALOG_LOOKUPS_PER_TURN };
}

export function claimSkillNamedRead(budget: SkillCallBudget | undefined): void {
  if (!budget) return;
  const max = budget.maxNamed ?? SKILL_NAMED_READS_PER_TURN;
  if (budget.named >= max)
    throw new Error(`За ход уже открыто навыков: ${budget.named} из ${max}. Хватит — действуй по уже прочитанному; другие навыки будут доступны в следующем ходу.`);
  budget.named += 1;
}

export function createTaskflowSkillsTool(context: Context, seen?: Set<string>, budget?: SkillCallBudget, preloaded?: ReadonlySet<string>): Tool {
  return {
    name: TASKFLOW_SKILLS_OPERATION,
    description: "Навыки этой роли. Без аргументов — каталог по категориям: у каждой группы «когда открывать» и список имён с описанием до 120 символов. С category — только эта группа. С именем — где лежит навык и его полный текст (SKILL.md). Применить навык к работе — taskflow_use_skill.",
    parameters: Type.Object({
      name: Type.Optional(Type.String({ minLength: 1, description: "Имя навыка из каталога" })),
      category: Type.Optional(Type.String({ minLength: 1, description: "Категория: " + SKILL_CATEGORIES.map((item) => item.id).join(" | ") })),
    }),
    async execute(_id, input: any) {
      const name = typeof input?.name === "string" ? input.name.trim() : "";
      if(name && preloaded?.has(name)) return {content:[{type:"text",text:"Навык "+name+" уже подключён сервером к текущему ходу. Выполни его методику без повторного чтения."}]};
      const { listRoleSkills } = await import("./instructionResources.js");
      const skills = await listRoleSkills(context.role);
      const categoryInput = typeof input?.category === "string" ? input.category.trim() : "";
      if (!name) {
        if (budget) {
          const max = budget.maxLists ?? SKILL_CATALOG_LOOKUPS_PER_TURN;
          if (budget.lists >= max)
            throw new Error("Каталог навыков уже запрашивался в этом ходу. Не вызывай его снова — работай с тем, что уже прочитано, или действуй без навыка.");
          budget.lists += 1;
        }
        const wanted = categoryInput ? skillCategory(categoryInput) : null;
        const groups = groupSkillsByCategory(skills, (skill) => skill.category ?? "other")
          .filter((group) => (wanted ? group.id === wanted.id : true));
        if (wanted && groups.length === 0) {
          return {
            content: [{ type: "text", text: JSON.stringify({
              role: context.role,
              category: wanted.id,
              skills: [],
              next: "В этой категории у роли нет навыков. Не выдумывай навык: работай без него или спроси владельца.",
            }) }],
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify({
            role: context.role,
            total: skills.length,
            categories: groups.map((group) => ({
              category: group.id,
              title: group.title,
              when: group.when,
              skills: group.skills.map((skill) => ({ name: skill.name, description: oneLineDescription(skill.description) })),
            })),
            next: wanted
              ? "Выбери один подходящий навык из этой группы и прочитай его; если подходящего нет — работай без навыка."
              : "Выбери один подходящий навык из каталога и прочитай его; если подходящего нет — работай без навыка и не открывай другие категории.",
          }) }],
        };
      }
      const skill = skills.find((item) => item.name === name);
      if (!skill) throw new Error("Навык не установлен у этой роли: " + name);
      const readKey = JSON.stringify(["skills", name, categoryInput]);
      if (seen?.has(readKey)) throw new Error("Навык «" + name + "» уже прочитан в этом ходу; повторный вызов с теми же аргументами запрещён.");
      claimSkillNamedRead(budget);
      seen?.add(readKey);
      // Журнал вызовов навыков (владелец 21.11.2026): чтение SKILL.md пишет
      // запись в skill_usage_log и пополняет слова-триггеры навыка темами
      // текста хода; отбор к следующему ходу включает навык по совпадению тем.
      logSkillUsage(context.role, name, lastMessageText(context.chatId, context.messageId), { chatId: context.chatId ?? null, taskId: context.taskId ?? null, subtaskId: context.subtaskId ?? null });
      const instructions = skill.content.length > SKILL_BODY_LIMIT
        ? skill.content.slice(0, SKILL_BODY_LIMIT) + "\n\nобрезано, полный файл: " + skill.filePath
        : skill.content;
      return {
        content: [{ type: "text", text: JSON.stringify({
          skill: {
            name: skill.name,
            title: russianTitle(skill.content, skill.name),
            category: skill.category ?? "other",
            file: skill.filePath,
            base_dir: skill.baseDir,
          },
          instructions,
          next: "Выполни сценарий навыка для текущей работы. Не читай другие навыки в этом ходу без новой причины.",
        }) }],
      };
    },
  };
}
