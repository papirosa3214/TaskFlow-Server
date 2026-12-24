import { openUIInstruction } from "../lib/openUI.js";
import fs from "node:fs";
import { roleHome } from "./roleHome.js";
import { readRoleFilePrompt } from "./roleFilePrompt.js";

export const ROLE_CONTEXT_SOURCES = {
  system: "~/taskflow/roles/<роль>/SYSTEM.md",
  skills: "~/taskflow/roles/<роль>/skills/*/SKILL.md (по запросу, вне текста инструкции)",
} as const;

/** Системная инструкция роли — только её SYSTEM.md, без общего канона и других файлов. */
export function roleSystemText(role: string): string {
  const file = roleHome(role).system;
  if (!fs.existsSync(file)) throw new Error("Нет SYSTEM.md у роли: " + file);
  return fs.readFileSync(file, "utf8").trim().replace("{{OPENUI_COMPONENTS}}", () => openUIInstruction());
}

export function roleContextText(role: string, _options: { withAgents?: boolean } = {}): string {
  return readRoleFilePrompt(role).text;
}

/** Прежнее имя: текст инструкции роли. */
export const roleInstructionText = roleContextText;
