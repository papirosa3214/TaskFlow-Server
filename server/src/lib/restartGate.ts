/**
 * Можно ли перезапускать сервер прямо сейчас.
 *
 * Владелец 15.11.2026: «если идёт роль, чисто физически не было возможности
 * рестартануть сервер». Источник правды о занятости один — сторож выкладки
 * `scripts/deploy-when-idle.py --busy`: он же решает, можно ли выкладывать
 * коммит, и он же видит живые ходы роли в чате (`chat_live_drafts`) и шаги
 * карточек со свежим пульсом. Здесь только решение по этим числам, чтобы
 * `POST /api/owner/restart-server` не перезапускал сервер посреди хода.
 */
export interface BusyCounts {
  attempts?: number;
  jobs?: number;
  queue?: number;
  chat_turns?: number;
  steps?: number;
}

export type RestartVerdict =
  | { ok: true }
  | { ok: false; reason: string; counts: Record<string, number> };

const LABELS: Record<string, string> = {
  chat_turns: "идущий ход роли в чате",
  steps: "шаг карточки в работе",
  attempts: "запуск роли",
  jobs: "ожидающий запуск роли",
  queue: "недоставленное сообщение чата",
};

export function restartRefusal(busy: BusyCounts): RestartVerdict {
  const counts = Object.fromEntries(
    Object.entries(busy).filter(([, value]) => typeof value === "number" && value > 0),
  ) as Record<string, number>;
  if (Object.keys(counts).length === 0) return { ok: true };
  const parts = Object.entries(counts).map(
    ([key, value]) => `${LABELS[key] ?? key}: ${value}`,
  );
  return {
    ok: false,
    reason: `перезапуск отменён — роли работают (${parts.join(", ")})`,
    counts,
  };
}
