import { essencePromptBlock } from "../chat-core/context/essence.js";
import { getSetting } from "../lib/serverSettings.js";
import { recentEssence } from "./essenceJournal.js";

/** Один и тот же блок для реального промпта и панели владельца. */
export function chatEssenceContext(chatId: string, role: string): string {
  let entries = 6, maxChars = 2_500;
  try {
    const n = getSetting("essence_prompt_entries");
    const chars = getSetting("essence_prompt_max_chars");
    if (typeof n === "number") entries = n;
    if (typeof chars === "number") maxChars = chars;
  } catch { /* сохранены прежние значения по умолчанию */ }
  return essencePromptBlock(recentEssence(chatId, role, entries), { maxChars });
}
