// taskflow_rules: правила ведения учёта задач, которые сервер публикует ролям
// (agent rules). Отдельного реестра правил больше нет (владелец 20.11.2026):
// как работать роль берёт из SYSTEM.md и AGENTS.md.
import { effectiveRules } from "../lib/roleContextResolver.js";

export const TASKFLOW_RULES_OPERATION = "taskflow_rules";

export function roleRulesQuery(role: string, _input: { topic?: unknown } | null | undefined): Record<string, unknown> {
  return { правила: effectiveRules(role) };
}
