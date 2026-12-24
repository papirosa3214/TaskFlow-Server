// Финализация живых частей: last-turn finalText заменяет только хвост.
//
// Одна обязанность: подтверждённые части до последнего шага оставить как
// есть, а последнюю assistant-часть заменить целиком на finalText. Резать
// finalText live-offset'ами нельзя.

/** Живые части с последней, заменённой текстом последнего assistant turn. */
export function finalizeLiveParts(liveParts: readonly string[], finalText: string): string[] {
  if (typeof finalText !== "string") throw new TypeError("finalText: must be a string");
  if (liveParts.length === 0) return [finalText];
  const earlier = liveParts.slice(0, -1);
  return [...earlier, withoutShownPrefix(earlier, finalText)];
}

/**
 * Итог, который провайдер отдал целиком (с текстом до шагов), не повторяет
 * уже показанные части: снимаются только они все подряд, иначе итог как есть.
 */
function withoutShownPrefix(earlier: readonly string[], finalText: string): string {
  let rest = finalText;
  let stripped = false;
  for (const part of earlier) {
    const shown = part.trim();
    if (!shown) continue;
    const tail = rest.trimStart();
    // Только целиком и по границе слова: «Ок» не срезает начало «Октябрь».
    if (!tail.startsWith(shown) || !/\s/.test(tail.charAt(shown.length))) return finalText;
    rest = tail.slice(shown.length);
    stripped = true;
  }
  return stripped ? rest.trimStart() : finalText;
}
