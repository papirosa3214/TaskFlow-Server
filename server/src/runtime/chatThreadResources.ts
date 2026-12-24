// Ресурсы треда для верхнего меню Chat V1 (Task 1 плана
// docs/superpowers/plans/2026-12-03-chatv1-composer-menu.md).
//
// Модуль намеренно без БД и без сети: сюда приходят уже собранные факты, а
// решение (пороги сжатия, безопасный путь, состав коллег) считается здесь и
// проверяется тестом. Так экран получает только подтверждённые данные, и
// «неизвестно» остаётся «неизвестно», а не превращается в 0 или 85 %.
import path from "node:path";
import { computeContextBudget } from "./contextBudget.js";

export type ThreadContextStatus = "measured" | "no_session" | "after_compaction" | "unavailable" | "unknown";

export type CompactionThresholds = {
  /** Выше этого порога уместна обычная компакция; `null` — порог не подтверждён. */
  highTokens: number | null;
  /** Цель после компакции; `null` — не подтверждена. */
  lowTokens: number | null;
  /** Безопасный входной бюджет: обязательное + история. */
  safeInputTokens: number | null;
  fits: boolean;
  /** `confirmed` — пороги посчитаны по реальным данным; `unknown` — данных нет. */
  status: "confirmed" | "unknown";
  reason?: string;
};

export type RoleCallRef = { chatID: string; title: string | null; kind: "branch" | "background" };
export type ColleagueRef = { roleID: string; title: string | null; direction: "incoming" | "outgoing"; count: number };
export type AttachmentRef = { id: string; name: string; mime: string | null; size: number | null };
export type ArtifactRef = { id: string; kind: string | null; title: string | null; path: string };

export type ThreadResources = {
  context: {
    status: ThreadContextStatus;
    tokens: number | null;
    contextWindow: number | null;
    measuredAt: string | null;
    compaction: CompactionThresholds;
  };
  subagents: RoleCallRef[];
  colleagues: ColleagueRef[];
  attachments: AttachmentRef[];
  artifacts: ArtifactRef[];
};

/**
 * Пороги сжатия по реальному окну модели. Обязательные слои (инструкции,
 * схемы, память) приходят измеренными; если окно или обязательное неизвестны —
 * пороги остаются `null`, а статус `unknown`. Никаких «примерно 85 %».
 */
export function compactionThresholds(input: {
  windowTokens: number | null;
  mandatoryTokens: number | null;
  highPct?: number;
  lowPct?: number;
}): CompactionThresholds {
  const windowTokens = input.windowTokens;
  const mandatoryTokens = input.mandatoryTokens;
  if (typeof windowTokens !== "number" || !Number.isFinite(windowTokens) || windowTokens <= 0 ||
      typeof mandatoryTokens !== "number" || !Number.isFinite(mandatoryTokens) || mandatoryTokens < 0) {
    return {
      highTokens: null,
      lowTokens: null,
      safeInputTokens: null,
      fits: false,
      status: "unknown",
      reason: "окно модели или обязательные слои не измерены",
    };
  }
  const budget = computeContextBudget({
    windowTokens,
    systemTokens: mandatoryTokens,
    toolsTokens: 0,
    ...(typeof input.highPct === "number" ? { highPct: input.highPct } : {}),
    ...(typeof input.lowPct === "number" ? { lowPct: input.lowPct } : {}),
  });
  return {
    highTokens: budget.highTokens,
    lowTokens: budget.lowTokens,
    safeInputTokens: budget.safeInputTokens,
    fits: budget.fits,
    status: "confirmed",
    ...(budget.reason ? { reason: budget.reason } : {}),
  };
}

/**
 * Путь внутри рабочей папки треда. Возвращает нормализованный относительный
 * путь или `null`, если запрос пытается выйти за границу (`..`, абсолютный
 * путь, NUL) либо папки нет.
 */
export function safeRelativePath(root: string | null, requested: string): string | null {
  if (!root) return null;
  if (!requested || requested.includes("\0")) return null;
  if (path.isAbsolute(requested)) return null;
  const normalized = path.normalize(requested).replace(/\\/g, "/");
  if (normalized === "." || normalized.startsWith("..")) return normalized === "." ? "" : null;
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, normalized);
  const relative = path.relative(resolvedRoot, resolved);
  if (relative === "") return "";
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join("/");
}

/** `role_hermes` / `u-hermes` / `hermes` — одна и та же роль. */
export function normalizeRole(role: string | null | undefined): string | null {
  if (!role) return null;
  const trimmed = role.trim();
  if (!trimmed) return null;
  return trimmed.replace(/^role_/, "").replace(/^u-/, "");
}

/** Коллеги — только фактические обращения из аудита, без участников чата. */
export function colleaguesFromCalls(
  calls: { role: string | null; direction: "incoming" | "outgoing" | null }[],
  selfRole: string | null,
): ColleagueRef[] {
  const map = new Map<string, ColleagueRef>();
  for (const call of calls) {
    const role = normalizeRole(call.role);
    if (!role || !call.direction) continue;
    if (selfRole && role === normalizeRole(selfRole)) continue;
    const key = `${role}:${call.direction}`;
    const current = map.get(key);
    if (current) current.count += 1;
    else map.set(key, { roleID: role, title: null, direction: call.direction, count: 1 });
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.roleID.localeCompare(b.roleID));
}
