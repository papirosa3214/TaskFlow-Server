// Навыки по требованию (решение владельца 19.11.2026): «как с инструментами —
// по запросу». В системный промпт больше не подкладывается список навыков
// (индекс Pi formatSkillsForPrompt на 40–50 навыках занимал до 6 600 символов
// каждого запроса), вместо него одна строка про инструмент taskflow_skills.
// Подобранные к ходу навыки называются одной строкой без описаний.

/** Строка в системном промпте чата вместо индекса навыков. Формулировка по
 *  правкам владельца 21.11.2026: не обязательный вызов на каждый ход, а
 *  «оцени работу — если навык нужен, тогда вызови»; иначе постоянный вызов
 *  равносилен списку навыков в каждом контексте. Каталог по категориям —
 *  владелец 29.11.2026: роль сразу видит, какие темы ей не нужны. */
export const CHAT_SKILLS_HINT = "Получив поручение, оцени, нужен ли для него навык. Если нужен — вызови taskflow_skills: без аргументов покажет каталог навыков по категориям, с именем навыка — его текст, с category — только эту группу. Чужие категории не вскрывай. На мелкие разговорные вопросы отвечай без навыков.";

/** Сколько имён из отбора к ходу называем строкой подсказки. */
export const SKILL_SUGGESTION_LIMIT = 6;

/** Предел описания навыка в списке, который отдаёт taskflow_skills. */
export const SKILL_LIST_DESCRIPTION_CHARS = 120;

/**
 * Уверенность отбора навыка к ходу (владелец 29.11.2026): показывается прямо
 * в строке подсказки, чтобы роль видела, где выбор точный, а где догадка.
 *
 * - `required` — навык задан этапом карточки: его читают всегда;
 * - `exact` — совпали слова-триггеры из журнала прошлых вызовов (детерминированно);
 * - `likely` — навык выбран по смыслу работы (эмбеддинги/JEV).
 */
export type SkillSuggestionConfidence = "required" | "exact" | "likely";

export type SkillSuggestion = { name: string; confidence: SkillSuggestionConfidence };

const CONFIDENCE_LABEL: Record<SkillSuggestionConfidence, string> = {
  required: "этап",
  exact: "совпало",
  likely: "по смыслу",
};

/** Строка-пометка уверенности; у «по смыслу» подписи нет — это обычный случай. */
export function confidenceLabel(confidence: SkillSuggestionConfidence): string | null {
  return confidence === "likely" ? null : CONFIDENCE_LABEL[confidence];
}

/** «Похоже, пригодятся: имя (совпало), имя.» — без описаний. */
export function skillSuggestionLine(suggestions: ReadonlyArray<string | SkillSuggestion>): string {
  const items = suggestions.slice(0, SKILL_SUGGESTION_LIMIT).map((item) => {
    if (typeof item === "string") return item;
    const label = confidenceLabel(item.confidence);
    return label ? `${item.name} (${label})` : item.name;
  });
  return "Похоже, пригодятся: " + items.join(", ") + ".";
}

/** Описание в одну строку и не длиннее предела списка. */
export function oneLineDescription(text: string, limit = SKILL_LIST_DESCRIPTION_CHARS): string {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > limit ? flat.slice(0, limit - 1).trimEnd() + "…" : flat;
}
