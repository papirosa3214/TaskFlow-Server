/**
 * Признак служебного хвоста (владелец 16.11.2026, переделан 29.11.2026).
 *
 * Ответ роли помечается `service_turn`, если после её же ответа владельцу роль
 * написала ещё одну реплику — по служебной подсказке сторожа, а не по вопросу
 * человека. Только такой ответ клиент рисует служебной строкой.
 *
 * Раньше метка ставилась на любую подсказку: флаг жил до ближайшего вызова
 * инструмента, поэтому им помечался и обычный ответ на вопрос владельца —
 * подсказка о ритме приходила уже после работы (ложная метка 29.11.2026).
 */
const REPLY_TOOLS = /thread_send$/;

export class ServiceTurnTracker {
  /** Роль уже ответила владельцу в этом ходе. */
  private answered = false;
  /** Последняя подсказка пришла после ответа владельцу. */
  private tail = false;

  /** Учесть вызов инструмента: ответ в чат включает «хвост», работа — гасит. */
  observe(tool: string, operation?: string | null): void {
    const name = String(operation || tool || "").toLowerCase();
    if (REPLY_TOOLS.test(name)) {
      this.answered = true;
      this.tail = false;
      return;
    }
    this.tail = false;
  }

  /** Пришла служебная подсказка: хвост — только если ответ владельцу уже был. */
  nudge(): void {
    this.tail = this.answered;
  }

  /** Метка для chat_messages.service_turn. */
  get serviceTurn(): boolean {
    return this.tail;
  }
}
