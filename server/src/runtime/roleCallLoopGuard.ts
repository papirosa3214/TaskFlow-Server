// Подсказка сторожу хода: карточка и чат считают вызовы одним и тем же
// бюджетом (runtime/turnBudget.ts, настройка chat_work_max_tool_calls).
// Владелец 08.12.2026: «у нас всё, что настроено для чата, распространяется
// на карточку? нет — приходится настраивать дважды». Поэтому здесь нет
// собственных порогов: потолок берётся из общего бюджета хода.
//
// Это только текст подсказки и оценка состава хода. Саму остановку делает
// errorLoopStop.blockRoleRun.
import { turnBudgetLimit } from "./turnBudget.js";

/** Потолок вызовов шага — тот же, что у хода чата в режиме «Работа»
 *  (chat_work_max_tool_calls). Одно число на оба канала. */
export function cardCallLimit(): number {
  try {
    return turnBudgetLimit("work") ?? 20;
  } catch {
    return 20;
  }
}

/** Доля бюджета, на которой роль получает совет «дай вывод или спроси». */
export const LOOP_SOFT_RATIO = 0.7;
/** Доля «разведочных» вызовов, при которой подсказка звучит как «топчешься». */
export const LOOP_RESEARCH_RATIO = 0.85;

const RESEARCH_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "bash",
  "taskflow_tools",
  "taskflow_recall",
  "taskflow_kb_search",
  "taskflow_doc_read",
  "taskflow_docs",
  "taskflow_skills",
  "taskflow_use_skill",
  "taskflow_skill",
  "taskflow_rules",
  "taskflow_task",
  "taskflow_my_tasks",
  "taskflow_project_tasks",
  "taskflow_status",
  "taskflow_sessions",
]);

export type CallLoopStats = {
  /** Сколько всего вызовов за окно. */
  calls: number;
  /** Сколько из них «разведочные» (чтение, поиск, просмотр каталога). */
  research: number;
  /** Сколько настоящих отказов. */
  errors: number;
  /** Потолок вызовов хода из общей настройки. */
  limit: number;
};

export type CallLoopVerdict =
  | { level: "ok" }
  | { level: "soft"; text: string }
  | { level: "hard"; reason: string };

/** Когда пора дать подсказку: 70% бюджета. */
export function loopSoftAt(limit: number): number {
  return Math.max(1, Math.floor(limit * LOOP_SOFT_RATIO));
}

export function judgeCallLoop(stats: CallLoopStats): CallLoopVerdict {
  const { calls, research } = stats;
  const softAt = loopSoftAt(stats.limit);
  if (calls < softAt) return { level: "ok" };
  const researchRatio = calls > 0 ? research / calls : 0;
  const left = Math.max(0, stats.limit - calls);

  // Потолок достигнут — останавливаемся, как в чате: последний вызов ещё
  // проходит, следующий уже нет.
  if (calls > stats.limit) {
    return {
      level: "hard",
      reason:
        `исчерпан общий лимит ${stats.limit} вызовов на шаг ` +
        `(${Math.round(researchRatio * 100)}% из них — разведка без записи)`,
    };
  }

  if (researchRatio >= LOOP_RESEARCH_RATIO) {
    return {
      level: "soft",
      text:
        `${calls} из ${stats.limit} вызовов, ${Math.round(researchRatio * 100)}% — разведка без единой записи, ` +
        `осталось ${left}. Сформулируй вывод из уже прочитанного и переходи к делу. ` +
        "Если нужного в системе нет — задай один точный вопрос владельцу и остановись.",
    };
  }
  return {
    level: "soft",
    text:
      `${calls} из ${stats.limit} вызовов, осталось ${left}. ` +
      "Дай промежуточный вывод и закончи шаг; продолжение — следующей правкой.",
  };
}

/** Счётчик хода: подсказка один раз, затем проверка на каждом вызове у
 *  потолка — чтобы остановка не проскочила из-за редкой проверки. */
export class RoleCallLoopGuard {
  private calls = 0;
  private softFired = false;
  private stopped = false;

  /** Учесть вызов; вернуть true, если пора проверить журнал. */
  noteCall(limit: number): boolean {
    this.calls += 1;
    if (this.stopped) return false;
    if (!this.softFired) return this.calls >= loopSoftAt(limit);
    // После подсказки — проверяем каждые 5 вызовов: лимит рядом, а журнал
    // читать на каждом вызове дорого.
    return this.calls % 5 === 0;
  }

  get totalCalls(): number {
    return this.calls;
  }

  markSoft(): void {
    this.softFired = true;
  }

  get softDone(): boolean {
    return this.softFired;
  }

  markStopped(): void {
    this.stopped = true;
  }

  get isStopped(): boolean {
    return this.stopped;
  }
}

/** Относятся ли вызовы этого инструмента к разведке. */
export function isResearchTool(tool: string): boolean {
  return RESEARCH_TOOLS.has(tool);
}
