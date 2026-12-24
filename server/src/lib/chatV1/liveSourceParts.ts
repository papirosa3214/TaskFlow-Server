// Живые текстовые части ответа: сырой source, разрезанный по offset шагов.
//
// Одна обязанность: разрезать накопленный live-источник по границам, которые
// поставила первая встреча нового toolID. Offset'ы живут в live source и
// сюда не подставляют last-turn finalText — иначе короткий итог режет
// подтверждённый pre-step.

/** Сырой live-источник, разрезанный по зафиксированным границам шага. */
export function liveSourceParts(source: string, cuts: readonly number[]): string[] {
  if (typeof source !== "string") throw new TypeError("source: must be a string");
  if (cuts.length === 0) return [source];
  const parts: string[] = [];
  let start = 0;
  for (const cut of cuts) {
    const end = Math.min(Math.max(cut, start), source.length);
    parts.push(source.slice(start, end));
    start = end;
  }
  parts.push(source.slice(start));
  return parts;
}
