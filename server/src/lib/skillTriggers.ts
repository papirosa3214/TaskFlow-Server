// Слова-триггеры навыков (владелец 21.11.2026): журнал вызовов taskflow_skills
// наполняет skill_triggers темами текста, при котором навык читали; отбор
// навыков к ходу детерминированно добавляет навык, чьи триггеры совпали с
// темами работы (прямое сопоставление, тот же stem-алгоритм, что у тем памяти).
// Семантика (эмбеддинги BGE) и JEV остаются как были: триггеры только
// гарантируют включение и ничего не убирают.
import { randomUUID } from "node:crypto";
import db from "../db.js";
import { queryTopics, topicsOf } from "./memoryTopics.js";

/** Сколько тем-триггеров держим на один навык (частотный верх). */
const TRIGGERS_PER_SKILL = 48;

/** Числовая настройка хода из окружения: целое в разумных границах. */
function numEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(Math.max(Math.trunc(raw), min), max);
}

/**
 * Сколько навыков максимум называет триггерный уровень (владелец 07.12.2026:
 * порог подъёма настраиваемый). TF_SKILL_LIMIT, по умолчанию 4.
 */
export const TRIGGER_SKILL_LIMIT = 4;
export function triggerSkillLimit(): number {
  return numEnv("TF_SKILL_LIMIT", TRIGGER_SKILL_LIMIT, 0, 12);
}

/**
 * Порог: сколько слов описания должно совпасть, чтобы навык поднялся без
 * прямого синонима. TF_SKILL_DESC_MIN_HITS, по умолчанию 2 (прежнее поведение).
 * TF_SKILL_DESC_MIN_HITS=1 — поднимать по одному совпадению (шире),
 * 3 и выше — строже.
 */
export function skillDescMinHits(): number {
  return numEnv("TF_SKILL_DESC_MIN_HITS", 2, 1, 10);
}

/** Текст сообщения хода: точное сообщение, иначе последнее в чате. */
export function lastMessageText(chatId?: string | null, messageId?: string | null): string {
  try {
    if (messageId) {
      const row = db.prepare("SELECT text FROM chat_messages WHERE id = ?").get(messageId) as { text?: string | null } | undefined;
      if (row?.text) return row.text;
    }
    if (chatId) {
      const row = db.prepare("SELECT text FROM chat_messages WHERE chat_id = ? ORDER BY sequence DESC LIMIT 1").get(chatId) as { text?: string | null } | undefined;
      return row?.text ?? "";
    }
  } catch { /* нет доступа к журналу чата — триггеры просто не пополнятся */ }
  return "";
}

/**
 * Пополнение журнала триггеров (владелец 04.12.2026: «пусть журнал со временем
 * пополняется сам»). Вес отличает силу сигнала:
 *   чтение навыка  — 3: роль действительно им пользовалась;
 *   автоподъём     — 1: навык лишь предложен ходом, и если его не читают,
 *                    он не закрепится и шум со временем вымоется частотным верхом.
 */
export function learnSkillTriggers(roleKey: string, skillName: string, text: string, weight = 1): void {
  try {
    const up = db.prepare(
      "INSERT INTO skill_triggers (role_key, skill_name, topic, hits, last_used_at) VALUES (?,?,?,?,datetime('now')) " +
      "ON CONFLICT(role_key, skill_name, topic) DO UPDATE SET hits = hits + ?, last_used_at = datetime('now')");
    for (const topic of topicsOf(String(text ?? ""), TRIGGERS_PER_SKILL)) {
      if (SKILL_STOP.has(topic)) continue;
      up.run(roleKey, skillName, topic, weight, weight);
    }
    db.prepare(
      "DELETE FROM skill_triggers WHERE role_key = ? AND skill_name = ? AND topic NOT IN " +
      "(SELECT topic FROM skill_triggers WHERE role_key = ? AND skill_name = ? ORDER BY hits DESC, last_used_at DESC LIMIT ?)")
      .run(roleKey, skillName, roleKey, skillName, TRIGGERS_PER_SKILL);
  } catch { /* журнал не должен ломать ход */ }
}

/** Фиксирует чтение навыка ролью и подмешивает темы текста в его триггеры. */
export function logSkillUsage(roleKey: string, skillName: string, text: string, ids: { chatId?: string | null; taskId?: string | null; subtaskId?: string | null } = {}): void {
  try {
    // origin='read' — навык открыт ролью. Автоматически поднятые навыки пишутся
    // в журнал шага (resource_usage.skills_loaded), а не сюда (05.12.2026).
    db.prepare("INSERT INTO skill_usage_log (id, role_key, skill_name, chat_id, task_id, subtask_id, origin) VALUES (?,?,?,?,?,?,?)")
      .run(randomUUID(), roleKey, skillName, ids.chatId ?? null, ids.taskId ?? null, ids.subtaskId ?? null, "read");
    // Чтение — сильный сигнал: навык реально пригодился этой работе.
    learnSkillTriggers(roleKey, skillName, text, 3);
    // Частотный верх: режем хвост за пределом, чтобы навык не тащил мусор.
    db.prepare(
      "DELETE FROM skill_triggers WHERE role_key = ? AND skill_name = ? AND topic NOT IN " +
      "(SELECT topic FROM skill_triggers WHERE role_key = ? AND skill_name = ? ORDER BY hits DESC, last_used_at DESC LIMIT ?)")
      .run(roleKey, skillName, roleKey, skillName, TRIGGERS_PER_SKILL);
  } catch { /* журнал не должен ломать чтение навыка */ }
}

/** Триггерные навыки к тексту хода: темы текста → совпавшие навыки роли. */
export function triggerSkillNames(roleKey: string, text: string): string[] {
  try {
    const words = queryTopics(String(text ?? ""));
    if (!words.length) return [];
    const rows = db.prepare(
      `SELECT skill_name, SUM(hits) AS score FROM skill_triggers WHERE role_key = ? AND topic IN (${words.map(() => "?").join(",")}) ` +
      "GROUP BY skill_name ORDER BY score DESC, MAX(last_used_at) DESC LIMIT ?"
    ).all(roleKey, ...words, triggerSkillLimit()) as Array<{ skill_name: string }>;
    return rows.map((row) => row.skill_name);
  } catch { return []; }
}

/**
 * Навыки по описанию хода (владелец 04.12.2026: «чтобы навыки сами приходили
 * в контекст»). Журнал триггеров работает от прошлых чтений, а пока навык ни
 * разу не читали, у него триггеров нет — потому и не поднимался.
 *
 * Здесь слова хода сверяются с описанием самих навыков: «падает, ошибка,
 * тест» → systematic-debugging, «фича, новый, сделать» → brainstorming,
 * «скрипт, вызовы» → script-instead-of-hands. Прямое сопоставление тем, без
 * модели, без эмбеддингов и без отказов. Ничего не убирает: результат
 * добавляется к кандидатам хода, как и журнальные триггеры.
 */
export function skillsByDescription(
  roleKey: string,
  text: string,
  skills: Array<{ name: string; description?: string | null }>,
): string[] {
  const words = new Set(queryTopics(String(text ?? "")));
  if (!words.size) return [];
  return rankSkills(skills, words);
}

/** Слова, которые есть в описании любого навыка и ничего не значат. */
// Значения — как их даёт stem (topicsOf): «применять» → «приме», «работа» → «работ».
const SKILL_STOP = new Set([
  "приме", "примен", "работ",
  "задач", "задач", "случа", "когд", "тольк", "такж", "нужен",
  "нужна", "нужно", "этого", "этом", "этот", "если", "чтобы", "будет", "может",
]);

/**
 * Синонимы к навыкам (владелец 04.12.2026: «напиши по десять синонимов»).
 * Описание навыка даёт тему, синонимы закрывают разные слова владельца об
 * одном и том же: «падает», «сломалось», «не работает» — одна отладка.
 * Правило: одно совпадение из синонимов поднимает навык, в описании — два.
 */
const SKILL_SYNONYMS: Record<string, string[]> = {
  "systematic-debugging": ["падает", "баг", "ошибка", "сломалось", "не работает", "глючит", "сбой", "крашится", "исключение", "дефект", "воспроизвести", "криво", "ничего не работает", "долбоеб", "тупой"],
  "brainstorming": ["фича", "функционал", "новая возможность", "придумать", "идея", "замысел", "как лучше", "спроектировать", "концепция", "варианты"],
  "writing-plans": ["план", "расписать", "пошагово", "этапы", "спецификация", "порядок работ", "разбить на шаги", "чек-лист"],
  "executing-plans": ["выполняй план", "по плану", "исполняй", "продолжай план", "действуй по этапам"],
  "test-driven-development": ["тесты", "покрытие", "tdd", "красный тест", "юнит", "проверка кода", "спецификация поведения"],
  "verification-before-completion": ["готово", "сделано", "проверь результат", "убедись", "приёмка", "доказательство", "прогон"],
  "requesting-code-review": ["ревью", "проверь код", "замечания", "критик", "код-ревью", "сверка с требованиями"],
  "receiving-code-review": ["замечания ревью", "поправь по замечаниям", "доработка по проверке"],
  "simplify-code": ["упростить", "почистить код", "рефактор", "убрать лишнее", "читаемость", "дублирование"],
  "codebase-inspection": ["незнакомый код", "обзор репозитория", "размер проекта", "структура проекта", "карта кода", "с чего начать"],
  "agent-chat-turn-forensics": ["почему так долго", "почему дорого", "много вызовов", "разбери ход", "задержка", "тормозит", "походов", "расход токенов", "лог вызовов"],
  "script-instead-of-hands": ["скрипт", "скрипты", "одиночные вызовы", "команды по одной", "автоматизируй", "делай скриптом", "упаковать", "баш-команды"],
  "using-git-worktrees": ["ветка", "worktree", "изоляция", "грязное дерево", "рабочая копия"],
  "finishing-a-development-branch": ["слить", "мердж", "merge", "завершить ветку", "влить в main"],
  "repo-delivery": ["закоммить", "коммит", "запуш", "push", "выложи", "публикация", "remote"],
  "deploy-and-survive-restart": ["перезапусти", "перезапуск", "рестарт", "пересобери", "сборка", "deploy", "выкладка"],
  "install-on-iphone": ["телефон", "iphone", "айфон", "установи на телефон", "поставь на телефон", "подпись", "симулятор"],
  "native-ios-client": ["ios", "swift", "swiftui", "xcode", "нативный клиент"],
  "grounded-citations": ["источник", "ссылка", "откуда данные", "цитата", "проверяемо", "докажи", "подтверди"],
  "chat-report-format": ["отчёт", "итог", "подытожь", "сводка", "резюме работы", "что сделано"],
  "ask-owner": ["спроси", "уточни", "вопрос владельцу", "развилка", "как правильно"],
  "tool-call-hygiene": ["инструмент отказал", "sdk отклонил", "вызов не прошёл", "ошибка вызова"],
  "writing-skills": ["написать навык", "переписать навык", "skill.md", "описание навыка"],
  "skill-creator": ["создать навык", "новый навык", "навык с нуля", "evals"],
  "dispatching-parallel-agents": ["параллельно", "одновременно", "независимые задачи", "в несколько потоков"],
  "subagent-driven-development": ["вызванная роль", "отдай роли", "делегируй"],
  "mac-host-bridge": ["мост", "хост", "unauthorized", "машина офлайн", "ssh mac"],
};

const synonymCache = new Map<string, string[]>();
export function synonymTopics(skillName: string): string[] {
  const cached = synonymCache.get(skillName);
  if (cached) return cached;
  const words = new Set<string>();
  for (const phrase of SKILL_SYNONYMS[skillName] ?? []) for (const topic of topicsOf(phrase, 12)) if (!SKILL_STOP.has(topic)) words.add(topic);
  const list = [...words];
  synonymCache.set(skillName, list);
  return list;
}

/** Оценка навыка: синоним весит 2, совпадение описания — 1. */
export function skillScore(skillName: string, description: string | null | undefined, words: Set<string>): number {
  let hits = 0;
  for (const topic of topicsOf(String(description ?? ""), 40)) {
    if (SKILL_STOP.has(topic)) continue;
    if (words.has(topic)) hits += 1;
  }
  let direct = 0;
  for (const topic of synonymTopics(skillName)) if (words.has(topic)) direct += 1;
  if (direct >= 1) return hits + direct * 2;
  return hits >= skillDescMinHits() ? hits : 0;
}

/** Навыки, отсортированные по силе совпадения со словами хода. */
export function rankSkills(
  skills: Array<{ name: string; description?: string | null }>,
  words: Set<string>,
): string[] {
  return skills
    .map((skill) => ({ name: skill.name, score: skillScore(skill.name, skill.description, words) }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, triggerSkillLimit())
    .map((s) => s.name);
}
