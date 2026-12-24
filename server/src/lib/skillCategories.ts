// Категории навыков (владелец 29.11.2026): у роли десятки навыков, и каталог
// без разбивки превращается в свалку — роль вскрывает исследовательский навык,
// когда нужен дизайн или документы. Категория живёт в шапке SKILL.md в
// `metadata.category` (валидатор навыков пропускает только name, description,
// license, allowed-tools, metadata, compatibility), а не отдельным полем:
// шапка остаётся совместимой с Pi и со сторонними навыками.
//
// Один источник правды для порядка групп — SKILL_CATEGORIES. Незнакомая или
// отсутствующая категория попадает в «Прочее», а не теряется.

import fs from "node:fs";

export type SkillCategoryId = "work" | "research" | "documents" | "design" | "quality" | "communication" | "infrastructure" | "knowledge" | "other";

export type SkillCategory = {
  id: SkillCategoryId;
  /** Заголовок группы для владельца. */
  title: string;
  /** Когда эту группу открывать и когда пропускать. */
  when: string;
};

/** Порядок групп в каталоге: сначала повседневные, «Прочее» последним. */
export const SKILL_CATEGORIES: readonly SkillCategory[] = [
  { id: "work", title: "Рабочий цикл", when: "Любая работа по поручению: чек-лист, этапы, сдача, коммит." },
  { id: "research", title: "Исследование и разбор", when: "Неизвестная причина, чужой код, поиск, диагностика. Не открывать, когда задача уже понятна и нужен документ или макет." },
  { id: "documents", title: "Документы и отчёты", when: "Отчёт, регламент, требования, инструкция, запись знания." },
  { id: "design", title: "Дизайн и интерфейс", when: "Макет, экран, UX-текст, визуальная проверка." },
  { id: "quality", title: "Проверка и тесты", when: "Тесты, ревью, приёмка, воспроизведение дефекта." },
  { id: "communication", title: "Общение и вопросы", when: "Вопрос владельцу, ответ коллеге, формат сообщения в чате." },
  { id: "infrastructure", title: "Инфраструктура и доступ", when: "Машина, SSH, Telegram, мост Mac, доставка в репозиторий." },
  { id: "knowledge", title: "Память и знания", when: "Память, банки, база знаний, поиск по прошлому опыту." },
  { id: "other", title: "Прочее", when: "Категория не указана в шапке навыка." },
];

const KNOWN = new Set<string>(SKILL_CATEGORIES.map((item) => item.id));

export function isSkillCategory(value: string): value is SkillCategoryId {
  return KNOWN.has(value);
}

/** Категория по id; неизвестное значение — «Прочее». */
export function skillCategory(id: string | null | undefined): SkillCategory {
  const found = SKILL_CATEGORIES.find((item) => item.id === id);
  return found ?? SKILL_CATEGORIES[SKILL_CATEGORIES.length - 1];
}

/**
 * Категория из шапки SKILL.md. Читается построчно, без YAML-парсера: шапку
 * пишут руки и валидатор, а лишняя зависимость в пути каждого хода не нужна.
 * Поддерживаются `metadata:` с вложенным `category:` и плоский `category:`
 * у чужих навыков.
 */
export function categoryFromFrontmatter(markdown: string): SkillCategoryId | null {
  const text = String(markdown ?? "");
  if (!text.startsWith("---")) return null;
  const end = text.indexOf("\n---", 3);
  if (end < 0) return null;
  const head = text.slice(3, end);
  const nested = /^\s+category:\s*["']?([a-z-]+)["']?\s*$/m.exec(head);
  const flat = /^category:\s*["']?([a-z-]+)["']?\s*$/m.exec(head);
  const raw = (nested?.[1] ?? flat?.[1] ?? "").trim();
  return isSkillCategory(raw) ? raw : null;
}

/** Категория навыка по пути к SKILL.md; файл читается один раз на каталог. */
export function categoryOfSkillFile(filePath: string | null | undefined): SkillCategoryId {
  if (!filePath) return "other";
  try {
    return categoryFromFrontmatter(fs.readFileSync(filePath, "utf8")) ?? "other";
  } catch {
    return "other";
  }
}

export type CategorizedSkill<T> = { id: SkillCategoryId; title: string; when: string; skills: T[] };

/**
 * Раскладка навыков по категориям в порядке SKILL_CATEGORIES. Пустые группы
 * не отдаются: каталог показывает только то, что реально установлено.
 */
export function groupSkillsByCategory<T extends { name: string; filePath?: string | null }>(
  skills: readonly T[],
  categoryOf: (skill: T) => string = (skill) => categoryOfSkillFile(skill.filePath),
): Array<CategorizedSkill<T>> {
  const buckets = new Map<SkillCategoryId, T[]>();
  for (const skill of skills) {
    const id = skillCategory(categoryOf(skill)).id;
    const bucket = buckets.get(id);
    if (bucket) bucket.push(skill);
    else buckets.set(id, [skill]);
  }
  return SKILL_CATEGORIES.filter((item) => buckets.has(item.id)).map((item) => ({
    id: item.id,
    title: item.title,
    when: item.when,
    skills: [...(buckets.get(item.id) ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
  }));
}
