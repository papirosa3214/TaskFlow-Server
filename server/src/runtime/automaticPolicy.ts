// Automatic как отдельная политика выбора ролей (спека v1.2 §8).
//
// До 30.11.2026 «авто» было размазано по маршруту: в личке вызывался
// pickRoleForChat, в общем треде — тоже, но по-другому, а в группе без @ не
// просыпался никто. Порядок правил нигде не был записан, и проверять его
// можно было только сквозным прогоном.
//
// Теперь порядок один и он здесь: явный адресат сильнее всего, потом отбор по
// смыслу (передаётся снаружи — политика не ходит в сеть сама), иначе никто.
// Политика ничего не пишет в базу: она отвечает на вопрос «кто отвечает»,
// а запуск остаётся за маршрутом.
export type AutomaticInput = {
  /** Текст сообщения, на которое отвечают. */
  messageText: string;
  /** Роли-участники треда. */
  candidates: string[];
  /** Явные @упоминания (уже разобранные маршрутом). */
  mentioned?: string[];
  /** Автор вопроса: отвечать самому себе незачем. */
  sender?: string | null;
  /** Сколько ролей допустимо поднять одной политикой (по умолчанию 2). */
  maxTargets?: number;
  /**
   * Отбор по смыслу. Возвращает роль или null. Ошибку наружу не бросает —
   * недоступные эмбеддинги означают «никто не определился», а не сбой хода.
   */
  pick?: (messageText: string, candidates: string[]) => Promise<string | null>;
};

export type AutomaticDecision = {
  /** Кто отвечает — в порядке запуска. */
  targets: string[];
  /** Каким правилом вышло: упоминание, смысл или ничего. */
  reason: "mention" | "semantic" | "none";
  /** Причина «никого», если targets пуст. */
  note?: string;
};

export const AUTOMATIC_MAX_TARGETS = 2;

/** Правила Automatic. Чистая функция: без базы, без сети (кроме inject pick). */
export async function decideAutomatic(input: AutomaticInput): Promise<AutomaticDecision> {
  const candidates = [...new Set(input.candidates.filter(Boolean))];
  const allowed = (role: string) => candidates.includes(role);
  const limit = Math.max(1, input.maxTargets ?? AUTOMATIC_MAX_TARGETS);
  const drop = (roles: string[]) => roles.filter(allowed).filter((role) => role !== input.sender).slice(0, limit);

  // 1. Явный адресат — сильнее любого inference. Указать @роль вне треда
  //    значит ошибиться адресом: молчим, а не отвечаем «ближайшей» ролью.
  const mentioned = (input.mentioned ?? []).filter(Boolean);
  if (mentioned.length) {
    const targets = drop(mentioned);
    return targets.length
      ? { targets, reason: "mention" }
      : { targets: [], reason: "mention", note: "адресат не участник треда — не отвечаем" };
  }

  // 2. Отбор по смыслу. Один участник — выбирать не из чего, спрашивать
  //    модель незачем (и дороже, чем ответить).
  if (!candidates.length) return { targets: [], reason: "none", note: "в треде нет ролей" };
  if (candidates.length === 1) {
    const only = drop(candidates);
    return only.length
      ? { targets: only, reason: "semantic" }
      : { targets: [], reason: "none", note: "единственная роль — сам автор" };
  }
  if (!input.messageText.trim()) return { targets: [], reason: "none", note: "пустой текст — выбирать не по чему" };
  if (!input.pick) return { targets: [], reason: "none", note: "отбор по смыслу недоступен" };

  let picked: string | null = null;
  try {
    picked = await input.pick(input.messageText, candidates);
  } catch {
    picked = null;
  }
  const targets = picked ? drop([picked]) : [];
  return targets.length
    ? { targets, reason: "semantic" }
    : { targets: [], reason: "none", note: "по смыслу не определилось — сообщение остаётся контекстом" };
}
