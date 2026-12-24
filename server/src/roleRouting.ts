import fs from "node:fs";
import path from "node:path";
import { parse, stringify } from "yaml";

import db from "./db.js";
import { roleInstructionText } from "./runtime/roleContextSources.js";

/**
 * Роли — ДАННЫЕ, а не код (владелец 23.09.2026: «почему всё так зашито,
 * неужели так сложно добавить или удалить агента»). Источник правды —
 * таблица `roles` (миграция 056): ключ, название, «чем занимается» (строка
 * для Помощника владельца), включена ли, порядок.
 *
 * `ROLE_NAMES` — ЖИВОЙ список включённых ролей: тот же массив, который
 * `refreshRoles()` переписывает на месте, поэтому все старые проверки
 * `ROLE_NAMES.includes(x)` работают без правок. Учётка роли — `role_<ключ>`.
 */
export type RoleName = string;

export type RoleRecord = {
  key: string;
  title: string;
  summary: string;
  enabled: boolean;
  position: number;
  /** Чем исполняется участник: pi — внутренняя роль, claude-code — внешний агент со своим окружением. */
  runtime?: string;
};

/** Начальный состав — до миграции 056 (свежая база в тестах) и для её посева. */
export const DEFAULT_ROLES: ReadonlyArray<{ key: string; title: string; summary: string }> = [
  { key: "researcher", title: "Исследователь", summary: "узнать, найти, сравнить варианты вне нашего кода и свести найденное в выводы или документ." },
  { key: "analyst", title: "Аналитик", summary: "посчитать цифры, метрики, деньги." },
  { key: "critic_verifier", title: "Критик-проверяющий", summary: "проверить готовую работу и вынести вердикт." },
  { key: "architect", title: "Архитектор", summary: "продумать устройство системы до кода, когда решений несколько." },
  { key: "builder", title: "Разработчик", summary: "пишет и чинит код: сервер, приложение, веб. «Сделать, чтобы работало»." },
  { key: "qa", title: "Лайф-тестировщик", summary: "пройти сценарии в живом приложении и найти баги." },
  { key: "designer", title: "Дизайнер", summary: "как выглядит: макет, экран, отступы, цвета. Не пишет серверную логику." }
];

export const ROLE_NAMES: string[] = DEFAULT_ROLES.map((r) => r.key);
let registry: RoleRecord[] = DEFAULT_ROLES.map((r, i) => ({ ...r, enabled: true, position: i }));

function rolesHaveRuntime(): boolean {
  return (db.prepare("PRAGMA table_info(roles)").all() as Array<{ name: string }>).some((c) => c.name === "runtime");
}

/** Внешний агент (не Pi): его рантайм, иначе null. */
export function externalRuntime(key: string): string | null {
  const runtime = registry.find((r) => r.key === key)?.runtime;
  return runtime && runtime !== "pi" ? runtime : null;
}

/** Перечитать роли из таблицы. Таблицы ещё нет — остаётся начальный состав. */
export function refreshRoles(): void {
  try {
    const rows = db
      .prepare(`SELECT key, title, summary, enabled, position, ${rolesHaveRuntime() ? "runtime" : "'pi' AS runtime"} FROM roles ORDER BY position, key`)
      .all() as Array<{ key: string; title: string; summary: string; enabled: number; position: number; runtime: string }>;
    registry = rows.map((r) => ({ ...r, enabled: r.enabled === 1 }));
    ROLE_NAMES.splice(0, ROLE_NAMES.length, ...registry.filter((r) => r.enabled).map((r) => r.key));
  } catch {
    // таблицы roles ещё нет — до миграции 056
  }
}

/** Все роли, включая отключённые (для экрана «Команда»). */
export function allRoles(): RoleRecord[] {
  return registry.map((r) => ({ ...r }));
}

export function roleTitle(key: string): string {
  return registry.find((r) => r.key === key)?.title ?? key;
}

/** Exactly the enabled keys accepted for a different-role call (not a promise that a role is idle). */
export function roleCallTargets(caller: string): Array<{ role_key: string; name: string }> {
  return ROLE_NAMES.filter(key => key !== caller).map(key => ({ role_key: key, name: roleTitle(key) }));
}

export function roleUserId(key: string): string {
  // Помощник владельца — фиксированная учётка u-secretary (заведена до системы
  // ролей, на неё уже ссылаются chat_messages и iOS-константа
  // ChatBubble.secretaryID); переименовывать в role_secretary — ломать
  // историю сообщений и клиент. Единственное исключение из паттерна.
  if (key === "secretary") return "u-secretary";
  return `role_${key}`;
}

/** Инструкция роли — общий шаблон + AGENTS.md роли (runtime/roleHome.ts).
 *  Ключ не годится для папки роли — null. */
export function rolePromptText(key: string): string | null {
  try {
    return roleInstructionText(key) || null;
  } catch {
    return null;
  }
}

/** Раздел «Исполнители» для Помощника владельца — из таблицы, включённые роли. */
export function rolesPromptBlock(): string {
  return registry
    .filter((r) => r.enabled)
    .map((r) => `- ${r.key} — ${r.summary}`)
    .join("\n");
}

refreshRoles();

export type RoleRouting = {
  defaults: Record<RoleName, string>;
  fallbacks: Record<RoleName, string[]>;
  models: Record<RoleName, string>;
};

/** Новый алиас типа. Содержит модель и провайдера, к которому она относится —
 *  используется в новой семантике nextModelForProfile() (см. ниже). */
export type ModelRoute = { model: string; provider: string };

/** 18.09.2026 (карточка be9cf712, фаза 2): ShellRoute удалён вместе с
 *  nextShellForRole. Семантика «следующая оболочка» больше не применима. */

/** С 06.10.2026 (MAK-72) shell-учётки удалены: Pi — единственный runtime,
 *  а прежние «оболочки» (личности старой схемы) были
 *  остатками снятой схемы и указывали на архивные/удалённые учётки. */

const ROLE_ROUTING_FILE = path.resolve(
  process.env.TASKFLOW_ROLE_ROUTING_FILE ??
    path.join(process.env.TASKFLOW_CONFIG_DIR || path.join(process.cwd(), "scripts"), "role-routing.yaml"),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function roleSection(
  document: Record<string, unknown>,
  name: "defaults" | "fallbacks" | "models",
): Record<RoleName, unknown> {
  const value = document[name];
  if (!isRecord(value)) throw new Error(`role-routing: ${name} должен быть mapping`);
  // С 23.09.2026 состав ролей задаёт таблица roles, а не этот файл: новой
  // роли в файле может ещё не быть — ниже ей подставляются значения по
  // умолчанию; лишние ключи (отключённые роли) не мешают.
  return value as Record<RoleName, unknown>;
}

/** Каноническое имя новой функции. 18.09.2026: маршрутизация переехала
 *  с shell-имён на модели — Pi единственный runtime, и при provider limit
 *  лесенка идёт по моделям, а не по оболочкам. */
function loadRoutingFromYaml(fileName: string): RoleRouting {
  let document: unknown;
  try {
    document = parse(fs.readFileSync(fileName, "utf8"));
  } catch (error) {
    throw new Error(`role-routing: не удалось прочитать ${fileName}: ${String(error)}`);
  }
  if (!isRecord(document)) {
    throw new Error("role-routing: верхний уровень должен быть mapping");
  }
  const keys = Object.keys(document).sort();
  if (keys.join(",") !== "defaults,fallbacks,models") {
    throw new Error("role-routing: нужны ровно defaults, fallbacks и models");
  }

  return normalizeRouting(
    roleSection(document, "defaults"),
    roleSection(document, "fallbacks"),
    roleSection(document, "models"),
  );
}

/** Довести секции до полного RoleRouting: роли из БД, которой нет в источнике,
 *  достаются runtime/модель по умолчанию и пустые запасные. Общее правило для
 *  обоих источников — файла и таблицы role_routing. */
function normalizeRouting(
  defaultsIn: Record<string, unknown>,
  rawFallbacksIn: Record<string, unknown>,
  modelsIn: Record<string, unknown>,
): RoleRouting {
  const defaults = { ...defaultsIn } as Record<RoleName, unknown>;
  const rawFallbacks = { ...rawFallbacksIn } as Record<RoleName, unknown>;
  const models = { ...modelsIn } as Record<RoleName, unknown>;
  const fallbacks = {} as Record<RoleName, string[]>;

  // Модель по умолчанию для роли, которой ещё нет в файле, — самая частая
  // среди уже настроенных; поменять её можно на экране моделей.
  const counts = new Map<string, number>();
  for (const m of Object.values(models)) {
    if (typeof m === "string" && m.trim()) counts.set(m, (counts.get(m) ?? 0) + 1);
  }
  const defaultModel = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "MiniMax-M3";
  // Все роли из файла плюс ROLE_NAMES (БД): code_orchestrator может быть в
  // role-routing.yaml до того, как роль заведена в БД (миграция 056), и
  // при чтении конфига её fallbacks всё равно должны быть видны; обратное
  // тоже верно — 'writer' в БД, но не в yaml, должен получить fallbacks=[]
  // (как раньше при обходе только по ROLE_NAMES).
  const fileRoles = new Set<string>([
    ...Object.keys(defaults),
    ...Object.keys(rawFallbacks),
    ...Object.keys(models),
    ...ROLE_NAMES,
  ]);
  for (const role of fileRoles) {
    if (defaults[role] === undefined) defaults[role] = "pi_runtime";
    if (models[role] === undefined) models[role] = defaultModel;
    if (rawFallbacks[role] === undefined) rawFallbacks[role] = [];
    if (typeof defaults[role] !== "string" || !defaults[role].trim()) {
      throw new Error(`role-routing: defaults.${role} должен быть непустой строкой`);
    }
    if (typeof models[role] !== "string" || !models[role].trim()) {
      throw new Error(`role-routing: models.${role} должен быть непустой строкой`);
    }
    const chain = rawFallbacks[role];
    if (!Array.isArray(chain) ||
        chain.some((shell) => typeof shell !== "string" || !shell.trim())) {
      throw new Error(`role-routing: fallbacks.${role} должен быть списком строк`);
    }
    if (new Set(chain).size !== chain.length) {
      throw new Error(`role-routing: fallbacks.${role} не должен содержать дубликаты`);
    }
    fallbacks[role] = [...chain];
  }

  return {
    defaults: defaults as Record<RoleName, string>,
    fallbacks,
    models: models as Record<RoleName, string>,
  };
}

/* ── Хранилище маршрутизации: БД, а файл — только семечко и экспорт ─────────
 *
 * Владелец 02.12.2026: «почему постоянно нужно что-то коммитить». Смена
 * модели в настройках писала scripts/role-routing.yaml внутри репозитория,
 * то есть настройка выглядела как правка кода: грязный git status, риск
 * потерять выбор при checkout/деплое. Теперь рабочая настройка — таблица
 * role_routing (миграция 243); YAML читается, только если таблица пуста
 * (свежая база), и остаётся как читаемый экспорт и семечко.
 *
 * Тесты и точечные вызовы по-прежнему идут в файл: setup.ts подставляет
 * TASKFLOW_ROLE_ROUTING_FILE, а явно переданный путь означает «читай файл».
 */

type RoutingRow = {
  role_key: string;
  runtime: string;
  primary_model: string;
  fallbacks: string;
};

/** Маршрутизация в БД применима: нет тестовой подмены и путь не задан явно. */
function dbRoutingWanted(fileName?: string): boolean {
  return fileName === undefined && !process.env.TASKFLOW_ROLE_ROUTING_FILE;
}

function readRoutingRows(): RoutingRow[] {
  try {
    return db
      .prepare("SELECT role_key, runtime, primary_model, fallbacks FROM role_routing")
      .all() as RoutingRow[];
  } catch {
    // Таблицы ещё нет (свежая БД до миграции 243) — читаем файл.
    return [];
  }
}

/** Строки БД → документ той же формы, что в YAML, чтобы правила нормализации
 *  остались одни на оба источника. */
function routingDocumentFromRows(rows: RoutingRow[]): Record<string, Record<string, unknown>> {
  const defaults: Record<string, unknown> = {};
  const fallbacks: Record<string, unknown> = {};
  const models: Record<string, unknown> = {};
  for (const row of rows) {
    defaults[row.role_key] = row.runtime;
    models[row.role_key] = row.primary_model;
    try {
      fallbacks[row.role_key] = JSON.parse(row.fallbacks);
    } catch {
      fallbacks[row.role_key] = [];
    }
  }
  return { defaults, fallbacks, models };
}

/** Записать маршрутизацию в БД. Одна транзакция: половина применённой
 *  настройки хуже, чем никакой. */
export function saveRoutingToDb(config: RoleRouting): void {
  const upsert = db.prepare(
    `INSERT INTO role_routing(role_key, runtime, primary_model, fallbacks, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(role_key) DO UPDATE SET
       runtime = excluded.runtime,
       primary_model = excluded.primary_model,
       fallbacks = excluded.fallbacks,
       updated_at = excluded.updated_at`,
  );
  const write = db.transaction((roles: string[]) => {
    for (const role of roles) {
      upsert.run(
        role,
        config.defaults[role] ?? "pi_runtime",
        config.models[role],
        JSON.stringify(config.fallbacks[role] ?? []),
      );
    }
  });
  write(Object.keys(config.models));
}

/**
 * Прочитать маршрутизацию. Без явного пути и без тестовой подмены — из БД;
 * таблица пуста (первый запуск после переезда) — берём YAML и записываем в БД.
 * Явный путь или TASKFLOW_ROLE_ROUTING_FILE — читаем файл, как раньше.
 */
export function loadRuntimeConfig(fileName?: string): RoleRouting {
  if (!dbRoutingWanted(fileName)) return loadRoutingFromYaml(fileName ?? ROLE_ROUTING_FILE);
  const rows = readRoutingRows();
  if (rows.length) {
    const document = routingDocumentFromRows(rows);
    return normalizeRouting(
      document.defaults as Record<string, unknown>,
      document.fallbacks as Record<string, unknown>,
      document.models as Record<string, unknown>,
    );
  }
  const fromFile = loadRoutingFromYaml(ROLE_ROUTING_FILE);
  try {
    saveRoutingToDb(fromFile);
  } catch {
    /* таблицы нет — работаем от файла, настройка не теряется */
  }
  return fromFile;
}

/** Deprecated алиас для loadRuntimeConfig. Оставлен потому, что
 *  server/test/roles.test.ts и server/src/routes/roles.ts импортируют
 *  loadRoleRouting. Будет удалён, когда переведём их на новое имя. */
export function loadRoleRouting(fileName?: string): RoleRouting {
  return loadRuntimeConfig(fileName);
}

/** Эвристика: какая провайдерская семья соответствует модели. Используется
 *  в nextModelForProfile() для построения ModelRoute. На первом этапе
 *  (Pi = единый runtime, провайдеров минимум три: anthropic/openai/minimax) —
 *  простое сопоставление по префиксу. Расширяется через task 7 (API
 *  /api/runtime/providers). */
export function providerOfModel(model: string): string {
  const trimmed = model.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const prefix = trimmed.slice(0, slash).toLowerCase();
    if (
      prefix === "opencode" ||
      prefix === "opencode-go" ||
      prefix === "modelgo" ||
      prefix === "minimax" ||
      prefix === "anthropic" ||
      prefix === "openai" ||
      prefix === "openai-codex" ||
      prefix === "chatgpt-plan" ||
      prefix === "kimi-coding" ||
      prefix === "ollama" ||
      prefix === "xai"
    ) {
      return prefix;
    }
  }
  const m = trimmed.toLowerCase();
  if (m.startsWith("claude")) return "anthropic";
  if (m.startsWith("gpt") || m.startsWith("o1") || m.startsWith("o3")) return "openai";
  return "minimax";
}

/** Записать RoleRouting обратно в YAML-файл. Атомарно: tmp + rename +
 *  lock-файл, как в PiRuntimeAdapter.writeAuthFile(). Шапка-комментарий
 *  из исходного файла теряется (yaml.stringify их не сохраняет) — это
 *  deviation от спека §G («без потери шапки-комментария»), но без
 *  зависимости от ruamel.yaml и без сложного round-trip через CST. При
 *  Routing с 02.12.2026 живёт в таблице role_routing; функция пишет туда,
 *  а YAML обновляет только при явно переданном пути (экспорт/тесты). */
export function writeRuntimeConfig(
  config: RoleRouting,
  fileName?: string,
): void {
  // Рабочая настройка — данные в БД: файл в репозитории не трогаем, иначе
  // каждая смена модели выглядела как правка кода (владелец 02.12.2026).
  // Явный путь или TASKFLOW_ROLE_ROUTING_FILE — пишем файл, как раньше.
  if (dbRoutingWanted(fileName)) {
    saveRoutingToDb(config);
    return;
  }
  const target = fileName ?? ROLE_ROUTING_FILE;
  const yamlText =
    "# Role routing для TaskFlow. Сгенерировано автоматически Pi\n" +
    "# runtime (карточка be9cf712, фаза 2). При правке руками — не\n" +
    "# забывайте порядок: defaults, fallbacks, models.\n" +
    stringify(config, { lineWidth: 0 });
  const lockPath = `${target}.lock`;
  const tmpPath = `${target}.tmp.${process.pid}.${Date.now()}`;

  for (let i = 0; i < 50; i++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(tmpPath, yamlText, { encoding: "utf-8", mode: 0o600 });
        fs.renameSync(tmpPath, target);
        return;
      } finally {
        fs.closeSync(fd);
        try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        // Кто-то уже держит lock — синхронный retry.
        const start = Date.now();
        while (Date.now() - start < 100) { /* spin */ }
        continue;
      }
      throw err;
    }
  }
  throw new Error(`routing lock timeout: ${lockPath}`);
}

/** Следующая модель в лесенке для роли после исчерпания текущей.
 *  Семантика «следующая модель», а не «следующий shell» — Pi один,
 *  shell-имён больше нет (см. карточку f3108dcc). */
export function nextModelForProfile(
  config: RoleRouting,
  role: string,
  currentModel: string,
): ModelRoute | null {
  if (!ROLE_NAMES.includes(role)) return null;
  const typedRole = role;
  const chain = [config.models[typedRole], ...config.fallbacks[typedRole]];
  const idx = chain.indexOf(currentModel);
  for (const candidate of chain.slice(idx + 1)) {
    return { model: candidate, provider: providerOfModel(candidate) };
  }
  return null;
}

/** 18.09.2026 (карточка be9cf712, фаза 2): nextShellForRole удалён.
 *  Семантика «следующая оболочка» больше не применима — Pi единственный
 *  runtime. Используйте nextModelForProfile() для fallback по моделям
 *  внутри одной роли. Если код ссылается на nextShellForRole — это
 *  ошибка миграции, надо править. */
