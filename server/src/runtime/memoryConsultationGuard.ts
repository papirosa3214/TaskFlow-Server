/** One private reminder per role run; an attempted lookup is enough, even if its provider fails. */

const BATCH_TOOL = "taskflow_batch";
/** Операции, которые считаются обращением к памяти/базе знаний. */
const LOOKUP_ACTIONS = new Set(["recall", "kb_search"]);

export const MEMORY_CONSULTATION_TEXT =
  "За первые 10 вызовов инструментов ты ещё не обращался к памяти или базе знаний. " +
  "Перед следующим рабочим действием поищи похожий случай по смыслу задачи: taskflow_recall (память) " +
  "или taskflow_kb_search (база знаний) — годится и вызов внутри taskflow_batch. " +
  "Учти найденное в работе. Если поиск недоступен, продолжай с доступными данными и укажи ограничение в итоге. " +
  "Это внутреннее напоминание: не пересказывай его владельцу и не повторяй статус ради самого статуса.";

/** Имя операции в виде «taskflow_<короткое имя>»: живой рантайм отдаёт
 *  группы taskflow_chats/taskflow_step, старое имя taskflow + args.action. */
function operationName(name: string, action: unknown): string | null {
  if (typeof action !== "string" || !action) return null;
  const short = action.toLowerCase().replace(/^(?:taskflow_)+/, "");
  return short ? `taskflow_${short}` : null;
}

/** Есть ли среди ops батча обращение к памяти/базе знаний.
 *  Батч приходит одним инструментом, поэтому по имени его не отличить —
 *  смотрим args.ops[].action. */
function batchLookup(args: unknown): boolean {
  const payload = args && typeof args === "object" ? args as Record<string, unknown> : {};
  const ops = Array.isArray(payload.ops) ? payload.ops : [];
  for (const op of ops) {
    const item = op && typeof op === "object" ? op as Record<string, unknown> : {};
    const short = String(item.action ?? "").toLowerCase().replace(/^(?:taskflow_)+/, "");
    if (LOOKUP_ACTIONS.has(short)) return true;
  }
  return false;
}

export class MemoryConsultationGuard {
  private actions = 0;
  private consulted = false;
  private reminded = false;

  observe(tool: string, args: unknown): string | null {
    if (this.reminded || this.consulted) return null;
    const payload = args && typeof args === "object" ? args as Record<string, unknown> : {};
    const name = String(tool ?? "").toLowerCase().replace(/^(?:taskflow_)+/, "taskflow_");
    if (name === BATCH_TOOL) {
      if (batchLookup(args)) {
        this.consulted = true;
        return null;
      }
    } else {
      const operation = name === "taskflow" && payload.action === "invoke"
        ? String(payload.operation ?? "") : name;
      if (operation === "taskflow_recall" || operation === "taskflow_kb_search") {
        this.consulted = true;
        return null;
      }
    }
    if (++this.actions < 10) return null;
    this.reminded = true;
    return MEMORY_CONSULTATION_TEXT;
  }
}

/** The ordinary work chat keeps the audit event, not a second instruction. */
export function memoryReminderForChat(reminder: string | null, scope: {
  workMode: string;
  executionMode: "chat" | "card";
  activeGoal: boolean;
  compactOnly: boolean;
}): string | null {
  if (scope.workMode === "work" && scope.executionMode === "chat" &&
      !scope.activeGoal && !scope.compactOnly) return null;
  return reminder;
}
