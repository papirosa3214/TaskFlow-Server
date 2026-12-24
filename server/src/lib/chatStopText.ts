/**
 * Текст ответа роли, ход которой остановил владелец (20.11.2026).
 * Написанное остаётся как есть, без приписки с разметкой: прежнее «_Остановлено._»
 * рисовалось сырым текстом с подчёркиваниями. Факт остановки несут
 * stop_reason/partial, клиент показывает «Ответ прерван, сохранён частично».
 * Пустой ответ — словом.
 */
export function cancelledReplyText(partial: string): string {
  return partial.trim() ? partial : "Остановлено.";
}

/**
 * Текст ответа роли, ход которой прервался ошибкой (21.11.2026).
 * Раньше наработанное заключение выбрасывалось целиком и владелец видел
 * только строку причины (ответ 8d42c242: 8,5k символов шагов, 111 символов
 * текста). Теперь причина дописывается под заключением, а не вместо него.
 */
export function failedReplyText(partial: string, failureText: string): string {
  const conclusion = partial.trim();
  const reason = failureText.trim();
  if (!conclusion) return reason;
  if (!reason) return conclusion;
  return `${conclusion}\n\n${reason}`;
}
