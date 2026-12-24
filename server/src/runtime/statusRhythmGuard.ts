// Ритм статуса в чате (владелец 15.11.2026): роль уходит в длинный молчаливый
// ход — десятки шагов инструментов, а владелец видит только живую ленту шага и
// не понимает, где роль и на каком пункте чек-листа она находится.
// Владелец 28.11.2026: напоминание приходило слишком часто (каждае 8 шагов) —
// порог поднят до 24 шагов, пауза такая же.
// Владелец 29.11.2026: каждая подсказка поднимает отдельный прогон модели и
// стоит похода — порог 40 шагов и не больше двух подсказок за ход (406
// срабатываний за неделю на две роли).
//
// Текстовые правила ритма («ПРОМЕЖУТОЧНЫЕ ПОЯСНЕНИЯ») модель может
// проигнорировать. Здесь тот же приём, что у ThrashGuard: считаем шаги с
// последнего сообщения роли в чат и на N-м шаге отдаём указание прямо в текущий
// ход через session.steer(...). Кто и как отдаёт текст — в рантаймах
// (PiRuntimeAdapter и inProcessRun).

export type StatusRhythmGuardOptions = {
  /** Сколько инструментальных шагов без сообщения в чат терпим до указания. */
  stepsWithoutStatus?: number;
  /** Сколько шагов после срабатывания сторож молчит, чтобы не спамить. */
  cooldownSteps?: number;
  /** Больше этого числа подсказок за ход не выдаётся: каждая — отдельный прогон. */
  maxFires?: number;
  /** Гейт рантайма: выключен — указание не выдаётся (по умолчанию включён). */
  enabled?: boolean | (() => boolean);
};

const DEFAULTS: Required<Omit<StatusRhythmGuardOptions, "enabled">> = {
  stepsWithoutStatus: 40,
  cooldownSteps: 40,
  maxFires: 2,
};

/** Инструменты, которыми роль пишет в чат: после них ход уже виден владельцу. */
const STATUS_TOOLS = new Set([
  "taskflow_thread_send",
]);

const BATCH_TOOL = "taskflow_batch";

export const STATUS_RHYTHM_TEXT =
  "Владелец не видит твоего хода: несколько шагов инструментов подряд без единой фразы в чат. " +
  "Напиши в чат одну короткую фразу — где ты сейчас, что проверяешь и какой следующий шаг " +
  "(taskflow_thread_send(reply_to=…) к последнему сообщению этого чата). " +
  "Если наткнулся на развилку — задай вопрос с вариантами ответа, а не копай дальше молча. " +
  "Это внутреннее напоминание: не пересказывай его владельцу, просто напиши статус один раз.";

/** Имя операции по вызову «группа + action»: живой рантайм отдаёт группы
 *  taskflow_chats/taskflow_step/… и старое имя taskflow. */
function operationName(tool: string, action: unknown): string | null {
  if (typeof action !== "string" || !action) return null;
  const short = action.toLowerCase().replace(/^(?:taskflow_)+/, "");
  return `taskflow_${short}`;
}

/** Один вызов батча: {action, args} в поле ops. */
function batchStatusName(args: unknown): string | null {
  const payload = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const ops = Array.isArray(payload.ops) ? payload.ops : [];
  for (const op of ops) {
    const item = op && typeof op === "object" ? (op as Record<string, unknown>) : {};
    const name = operationName("taskflow", item.action);
    if (name && STATUS_TOOLS.has(name)) return name;
  }
  return null;
}

/** Каноническое имя операции в том же виде, что в STATUS_TOOLS.
 *  Живой рантайм передаёт вызов как tool="taskflow_chats" + args.action="thread_send",
 *  прежний шлюз — tool="taskflow" + args.action, батч — tool="taskflow_batch" + ops[]. */
export function statusToolName(tool: string, args?: unknown): string {
  // pi ставит перед MCP-инструментом имя сервера: живой вызов приходит как
  // taskflow_taskflow_thread_send (подтверждено логами сессий 2026-11-14),
  // а имя операции — taskflow_thread_send. Повторяющийся префикс сжимаем.
  const name = String(tool ?? "").toLowerCase().replace(/^(?:taskflow_)+/, "taskflow_");
  if (name === BATCH_TOOL) {
    return batchStatusName(args) ?? name;
  }
  if (STATUS_TOOLS.has(name)) return name;
  if (name === "taskflow" || name.startsWith("taskflow_")) {
    const payload = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
    const fromAction = operationName(name, payload.action);
    if (fromAction) return fromAction;
  }
  return name;
}

export class StatusRhythmGuard {
  private readonly options: Required<Omit<StatusRhythmGuardOptions, "enabled">>;
  private readonly enabled: () => boolean;
  private steps = 0;
  private cooldown = 0;
  private fired = 0;

  constructor(options: StatusRhythmGuardOptions = {}) {
    this.options = { ...DEFAULTS, ...options };
    const flag = options.enabled;
    this.enabled = typeof flag === "function" ? flag : () => flag !== false;
  }

  /** Сколько раз сторож уже срабатывал в этом ходе. */
  get firedCount(): number {
    return this.fired;
  }

  /** Сколько шагов накопилось с последнего сообщения роли в чат. */
  get stepsSinceStatus(): number {
    return this.steps;
  }

  /**
   * Учесть шаг инструмента. Возвращает текст указания для роли или null.
   */
  observe(tool: string, args?: unknown): string | null {
    if (!this.enabled()) return null;
    const name = statusToolName(tool, args);
    if (STATUS_TOOLS.has(name)) {
      this.steps = 0;
      this.cooldown = 0;
      return null;
    }
    if (this.fired >= this.options.maxFires) return null;
    if (this.cooldown > 0) {
      this.cooldown -= 1;
      return null;
    }
    this.steps += 1;
    if (this.steps < this.options.stepsWithoutStatus) return null;
    this.steps = 0;
    this.cooldown = this.options.cooldownSteps;
    this.fired += 1;
    return STATUS_RHYTHM_TEXT;
  }
}
