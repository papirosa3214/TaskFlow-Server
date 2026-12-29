import { readRoleFilePrompt } from "./roleFilePrompt.js";

export const ROLE_CONTEXT_SOURCES = {
  system: "~/taskflow/roles/<роль>/SYSTEM.md",
  skills: "~/taskflow/roles/<роль>/skills/*/SKILL.md (по запросу, вне текста инструкции)",
} as const;

export function roleContextText(role: string, _options: { withAgents?: boolean } = {}): string {
  return readRoleFilePrompt(role).text;
}

/** Прежнее имя: текст инструкции роли. */
export const roleInstructionText = roleContextText;
