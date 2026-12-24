// Загрузчик версионированных пакетов навыков фабрики (этап 2).
// Пакет — JSON-файл `server/src/factories/skills/<id>.v<version>.json`:
// инструкция, инструменты (preset или список), контракт результата,
// workspace/model policy, лимиты. Ничего из ролей и библиотеки навыков роли
// сюда не подмешивается: фабричный навык самодостаточен.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface FactorySkillPackage {
  id: string;
  version: number;
  title: string;
  description: string;
  instructions: string;
  tools?: string[];
  tool_preset?: string;
  output_contract?: Record<string, unknown>;
  workspace_policy?: string;
  model_policy?: Record<string, unknown>;
  lane?: string;
  max_turns?: number;
  timeout_sec?: number;
}

const SKILL_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function factorySkillsDir(): string {
  return process.env.TASKFLOW_FACTORY_SKILLS_DIR || path.resolve(process.cwd(), "src", "factories", "skills");
}

/** Каталог библиотеки навыков: все навыки харнессов, разложенные по разделам. */
export function skillsLibraryDir(): string {
  return process.env.TASKFLOW_SKILLS_LIBRARY_DIR || path.join(os.homedir(), "Проекты", "Библиотека навыков");
}

export interface FactorySkillInfo {
  id: string;
  title: string;
  category: string;
  description: string;
  description_ru?: string;
  version: number;
}

function readSkillFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!pair) continue;
    let value = pair[2].trim();
    if (value.length >= 2 && ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    meta[pair[1]] = value;
  }
  return { meta, body: text.slice(match[0].length) };
}

function readRussianDescriptions(root: string): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(root, "descriptions.ru.json"), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value !== "string") continue;
      result[key] = value;
      result[librarySkillId(key)] = value;
    }
    return result;
  } catch {
    return {};
  }
}

/** Папки библиотеки бывают с пробелами и тире: id приводится к виду skill_id. */
function librarySkillId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
    .replace(/-$/, "");
  return slug || "skill";
}

/** Все навыки библиотеки с устойчивыми id: одинаковый порядок у списка и загрузчика. */
function scanLibraryEntries(): Array<{ id: string; category: string; file: string }> {
  const root = skillsLibraryDir();
  let categories: string[];
  try {
    categories = fs.readdirSync(root).sort((a, b) => a.localeCompare(b, "ru"));
  } catch {
    return [];
  }
  const entries: Array<{ id: string; category: string; file: string }> = [];
  const used = new Set<string>();
  for (const category of categories) {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(root, category)).sort((a, b) => a.localeCompare(b));
    } catch {
      continue;
    }
    for (const name of names) {
      const file = path.join(root, category, name, "SKILL.md");
      if (!fs.existsSync(file)) continue;
      let id = librarySkillId(name);
      if (used.has(id)) id = `${id.slice(0, 48)}--${librarySkillId(category)}`.slice(0, 64).replace(/-$/, "");
      let suffix = 2;
      while (used.has(id)) id = `${id.slice(0, 60)}-${suffix++}`;
      used.add(id);
      entries.push({ id, category, file });
    }
  }
  return entries;
}

function librarySkillFile(skillId: string): string | null {
  return scanLibraryEntries().find((entry) => entry.id === skillId)?.file ?? null;
}

/** Навык из библиотеки как фабричный пакет: инструкции из SKILL.md, без пакета JSON. */
export function loadLibrarySkill(skillId: string): { skill: FactorySkillPackage } | { skill: null; reason: string } {
  if (!SKILL_ID.test(skillId)) return { skill: null, reason: `недопустимый skill_id: ${skillId}` };
  const file = librarySkillFile(skillId);
  if (!file) return { skill: null, reason: `навык ${skillId} не найден ни в фабрике, ни в библиотеке` };
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return { skill: null, reason: `навык ${skillId} библиотеки не читается: ${String(error)}` };
  }
  const { meta, body } = readSkillFrontmatter(text);
  const instructions = body.trim();
  if (!instructions) return { skill: null, reason: `в навыке ${skillId} библиотеки нет инструкций` };
  return {
    skill: {
      id: skillId,
      version: 1,
      title: meta.name || skillId,
      description: meta.description || "",
      instructions,
    },
  };
}

/** Всё, что может загрузить фабрика: её JSON-пакеты и навыки библиотеки. */
export function listFactorySkills(): FactorySkillInfo[] {
  const result: FactorySkillInfo[] = [];
  const seen = new Set<string>();
  try {
    for (const name of fs.readdirSync(factorySkillsDir())) {
      const match = /^(.+)\.v(\d+)\.json$/.exec(name);
      if (!match) continue;
      const loaded = loadFactorySkill(match[1], Number(match[2]));
      if (!loaded.skill || seen.has(loaded.skill.id)) continue;
      seen.add(loaded.skill.id);
      result.push({
        id: loaded.skill.id,
        title: loaded.skill.title,
        category: "Фабрика",
        description: loaded.skill.description,
        version: loaded.skill.version,
      });
    }
  } catch {
    // Нет каталога пакетов — останется только библиотека.
  }
  const descriptions = readRussianDescriptions(skillsLibraryDir());
  for (const entry of scanLibraryEntries()) {
    if (seen.has(entry.id)) continue;
    let meta: Record<string, string> = {};
    try {
      meta = readSkillFrontmatter(fs.readFileSync(entry.file, "utf8")).meta;
    } catch {
      continue;
    }
    seen.add(entry.id);
    result.push({
      id: entry.id,
      title: meta.name || entry.id,
      category: entry.category,
      description: meta.description || "",
      ...(descriptions[entry.id] ? { description_ru: descriptions[entry.id] } : {}),
      version: 1,
    });
  }
  return result;
}

/** Загрузить пакет навыка; null — файла нет или он некорректен. */
export function loadFactorySkill(
  skillId: string,
  version: number,
): { skill: FactorySkillPackage } | { skill: null; reason: string } {
  if (!SKILL_ID.test(skillId)) return { skill: null, reason: `недопустимый skill_id: ${skillId}` };
  if (!Number.isInteger(version) || version < 1) {
    return { skill: null, reason: `недопустимая версия навыка: ${version}` };
  }
  const file = path.join(factorySkillsDir(), `${skillId}.v${version}.json`);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // Нет JSON-пакета фабрики: для v1 пробуем библиотеку навыков (SKILL.md).
    if (version === 1) return loadLibrarySkill(skillId);
    return { skill: null, reason: `пакет навыка ${skillId} v${version} не найден: ${file}` };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { skill: null, reason: `пакет навыка ${skillId} v${version} повреждён` };
  }
  const value = raw as Record<string, unknown>;
  const instructions = typeof value.instructions === "string" ? value.instructions.trim() : "";
  if (!instructions) return { skill: null, reason: `в навыке ${skillId} v${version} нет instructions` };
  const skill: FactorySkillPackage = {
    id: typeof value.id === "string" && value.id.trim() ? value.id.trim() : skillId,
    version: typeof value.version === "number" && Number.isInteger(value.version) ? value.version : version,
    title: typeof value.title === "string" ? value.title : skillId,
    description: typeof value.description === "string" ? value.description : "",
    instructions,
    ...(Array.isArray(value.tools) ? { tools: value.tools.filter((t): t is string => typeof t === "string") } : {}),
    ...(typeof value.tool_preset === "string" ? { tool_preset: value.tool_preset } : {}),
    ...(value.output_contract && typeof value.output_contract === "object" && !Array.isArray(value.output_contract)
      ? { output_contract: value.output_contract as Record<string, unknown> }
      : {}),
    ...(typeof value.workspace_policy === "string" ? { workspace_policy: value.workspace_policy } : {}),
    ...(value.model_policy && typeof value.model_policy === "object" && !Array.isArray(value.model_policy)
      ? { model_policy: value.model_policy as Record<string, unknown> }
      : {}),
    ...(typeof value.lane === "string" && value.lane.trim() ? { lane: value.lane.trim() } : {}),
    ...(typeof value.max_turns === "number" && Number.isFinite(value.max_turns) ? { max_turns: Math.floor(value.max_turns) } : {}),
    ...(typeof value.timeout_sec === "number" && Number.isFinite(value.timeout_sec) ? { timeout_sec: Math.floor(value.timeout_sec) } : {}),
  };
  return { skill };
}
