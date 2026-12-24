/**
 * Чистое решение о доставке сообщения роли (владелец 01.12.2026).
 *
 * Перенос правила из `deliverTopicToWork` / `deliverChatToWork`. Здесь нет ни
 * базы, ни живых ходов, ни времени: только факты и таблица решений. Побочные
 * эффекты не выполняются — они перечисляются планом (`DeliveryEffect`), который
 * исполняет `applyDelivery`.
 *
 * Таблица (сверена со старым кодом построчно, до правки 01.12.2026):
 *   runs ≥ 2                              → busy, ничего
 *   runs = 0, тема, слот в старте есть     → busy + inbox (без coordination)
 *   runs = 0, тема, слота нет              → idle
 *   runs = 0, чат, слотов старта 0/1/2+    → idle / queued+inbox+coordination / busy
 *   runs = 1, сообщение уже в ходе         → queued, ничего
 *   runs = 1                              → working + retagQueue? + inbox? + ack + coordination + steer + log
 */

import type {
  DeliveryEffect,
  DeliveryFacts,
  DeliveryOutcome,
  DeliveryRunRef,
  DeliverySlotRef,
  DeliveryTrigger,
} from "../ports/delivery.js";

/** Насыщенный счётчик: `2` означает «два и больше», чтобы правило не считало длину. */
export function saturated(count: number): 0 | 1 | 2 {
  return count >= 2 ? 2 : count === 1 ? 1 : 0;
}

/** Факты для входа из темы: старт слота — проверка существования, слот — от резолвера темы. */
export function assembleTopicFacts(input: {
  runs: DeliveryRunRef[];
  alreadyInRun: boolean;
  starting: boolean;
  slot: DeliverySlotRef | null;
}): DeliveryFacts {
  return {
    runs: saturated(input.runs.length),
    run: input.runs[0] ?? null,
    alreadyInRun: input.alreadyInRun,
    startingSlots: input.starting ? 1 : 0,
    startingSlot: input.starting ? input.slot : null,
  };
}

/** Факты для входа из чата: число слотов старта приходит из запроса, как есть. */
export function assembleChatFacts(input: {
  runs: DeliveryRunRef[];
  alreadyInRun: boolean;
  starting: { count: 0 | 1 | 2; slot: DeliverySlotRef | null };
}): DeliveryFacts {
  return {
    runs: saturated(input.runs.length),
    run: input.runs[0] ?? null,
    alreadyInRun: input.alreadyInRun,
    startingSlots: input.starting.count,
    startingSlot: input.starting.count === 1 ? input.starting.slot : null,
  };
}

function outcome(decision: DeliveryOutcome["decision"], effects: DeliveryEffect[] = []): DeliveryOutcome {
  return { decision, effects };
}

export function decideDelivery(trigger: DeliveryTrigger, facts: DeliveryFacts): DeliveryOutcome {
  if (facts.runs >= 2) return outcome("busy");
  if (facts.runs === 0) return decideWhileFree(trigger, facts);
  return decideInRun(facts);
}

/** Роль не работает: либо сообщение ждёт старта слота, либо очередь решает маршрут. */
function decideWhileFree(trigger: DeliveryTrigger, facts: DeliveryFacts): DeliveryOutcome {
  if (facts.startingSlots === 0) return outcome("idle");

  if (trigger.entry === "topic") {
    // Старый код отвечал "busy" даже когда резолвер слота ничего не нашёл, и
    // клал в инбокс только при найденном слоте. Возврат совпадает дословно.
    return facts.startingSlot
      ? outcome("busy", [{ kind: "inbox", subtaskId: facts.startingSlot.subtaskId }])
      : outcome("busy");
  }

  if (facts.startingSlots === 1 && facts.startingSlot) {
    return outcome("queued", [
      { kind: "inbox", subtaskId: facts.startingSlot.subtaskId },
      { kind: "coordination", taskId: facts.startingSlot.taskId, subtaskId: facts.startingSlot.subtaskId },
    ]);
  }

  return outcome("busy");
}

/** Роль в ходе: подмешиваем сообщение, но только один раз на сообщение. */
function decideInRun(facts: DeliveryFacts): DeliveryOutcome {
  const run = facts.run;
  // Защита от неполного входа: в старом коде ветка недостижима, но правило
  // не должно бросать, если факты собраны с рассинхроном.
  if (!run) return outcome("idle");
  if (facts.alreadyInRun) return outcome("queued");

  const effects: DeliveryEffect[] = [];
  if (run.subtaskId) {
    effects.push(
      { kind: "retagQueue", subtaskId: run.subtaskId },
      { kind: "inbox", subtaskId: run.subtaskId }
    );
  }
  effects.push(
    { kind: "ack" },
    { kind: "coordination", taskId: run.taskId, subtaskId: run.subtaskId },
    { kind: "steer" },
    { kind: "log", taskId: run.taskId, runId: run.runId }
  );

  return { decision: "working", effects };
}
