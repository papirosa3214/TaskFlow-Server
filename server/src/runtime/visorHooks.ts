import type { Requirement } from "../lib/visorReview.js";
import type { VisorDecision } from "./visorStore.js";

export interface VisorHook {
  observe: (event: unknown) => void;
  finish: () => void;
  stop: () => void;
}

const idle: VisorHook = {
  observe: () => {},
  finish: () => {},
  stop: () => {},
};

/** Наблюдение в TaskFlow отключено владельцем 28.11.2026.
 *  Сохраняем интерфейс хука и обработку прежних вопросов без новых проверок. */
export function startVisorHook(_input: {
  runId: string;
  chatId: string;
  roleId: string;
  taskId?: string | null;
  subtaskId?: string | null;
  prompt?: string;
  requirements?: Requirement[];
  mode?: "chat" | "task";
}): VisorHook {
  return idle;
}

/** Решение владельца по штатной карточке вопроса Visor. */
export function visorDecisionFromSelected(selected: string[]): VisorDecision | null {
  if (selected.some((label) => /останов|разобр|stop/i.test(label))) return "stop";
  if (selected.some((label) => /пропуст|skip/i.test(label))) return "skip";
  return null;
}
