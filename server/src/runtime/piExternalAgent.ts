// Окружение Pi для внешнего запуска (runtime `pi-acp`): свой каталог агента с
// единственным MCP-сервером запуска `taskflow_run`.
//
// Почему свой каталог, а не глобальные настройки владельца:
//   1. `mcp.json` проекта (`<cwd>/.pi/mcp.json`) читается только после доверия
//      проекту — у запуска доверия нет и быть не должно;
//   2. серверный `PI_CODING_AGENT_DIR` не трогает среду владельца: интерактивные
//      расширения (Inbox, вызванные роли, память сессии) не поднимаются в безлюдном
//      ходе, а два одновременных запуска не делят один `mcp.json`.
// Отсюда же берутся вход и каталог моделей — симлинком, чтобы ключи не
// копировались, а модель `modelgo/…` оставалась доступной.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Бинарник pi для ACP-адаптера. У systemd-сервиса PATH короче шелла: mise-шим
 * `pi` туда не входит, и адаптер с голым `pi` не нашёл бы агента (03.12.2026).
 * Пусто — оставляем как есть: адаптер скажет свою ошибку.
 */
export function piBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = (env.PI_ACP_PI_COMMAND ?? "").trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  const home = os.homedir();
  const candidates = [
    path.join(home, ".local/share/mise/shims/pi"),
    path.join(home, ".local/share/mise/installs/pi/latest/pi/pi"),
    path.join(home, ".local/bin/pi"),
    "/usr/local/bin/pi",
  ];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  for (const dir of (env.PATH ?? "").split(":")) {
    if (!dir) continue;
    const candidate = path.join(dir, "pi");
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Где живут сессии Pi-участника между запусками. Каталог агента на один запуск
 * удаляется, а разговор должен продолжаться: файлы сессий лежат в каталоге
 * сессий владельца, переживают уборку и открываются в терминале.
 */
export function piSessionsDir(source?: string): string {
  // Каталог сессий владельца, а не свой: разговор, начатый в TaskFlow, должен
  // открываться в терминале на .110 (`pi -r`, `pi --session <id>`). Раскладка
  // та же — `<каталог>/<папка-разговора>/<файл>.jsonl`, поэтому подкаталог
  // создаёт уже сам pi.
  const dir = path.join(source ?? piSourceDir(), "sessions");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Стандартный каталог Pi владельца (или уже заданный извне). */
export function piSourceDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.PI_CODING_AGENT_DIR ?? "").trim();
  return configured || path.join(os.homedir(), ".pi", "agent");
}

/** Файлы, без которых Pi не выйдет в сеть провайдера. */
export const PI_AUTH_FILES = ["auth.json", "models.json", "models-store.json"] as const;

export interface PiRunAgentDir {
  dir: string;
  /** Убрать каталог: он живёт ровно один запуск. */
  dispose: () => void;
}

/**
 * Собрать каталог агента для одного запуска: `mcp.json` с серверами запуска,
 * симлинки на вход и каталог моделей, `defaultModel` из настроек владельца.
 * Пакеты владельца не переносятся: у запуска нет интерактивных расширений.
 */
export function preparePiRunAgentDir(input: {
  /** Серверы в формате `mcpServers` pi: имя → {command,args,env,exposure}. */
  servers: Record<string, unknown>;
  /** Откуда взять вход и модели. */
  source?: string;
  /** Каталог (по умолчанию — временный). Нужен тестам. */
  dir?: string;
  /** Модель по умолчанию, если в настройках владельца её нет. */
  defaultModel?: string;
}): PiRunAgentDir {
  const source = input.source ?? piSourceDir();
  const dir = input.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "pi-taskflow-run-"));
  fs.mkdirSync(dir, { recursive: true });
  // Сессии — в каталог владельца, симлинком: файл разговора должен находиться
  // и в терминале, и следующим ходом TaskFlow.
  const sessions = piSessionsDir(source);
  try {
    fs.symlinkSync(sessions, path.join(dir, "sessions"));
  } catch {
    fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
  }
  for (const file of PI_AUTH_FILES) {
    const from = path.join(source, file);
    if (!fs.existsSync(from)) continue;
    const to = path.join(dir, file);
    try {
      fs.symlinkSync(from, to);
    } catch {
      fs.copyFileSync(from, to);
    }
  }
  const model = defaultModelOf(path.join(source, "settings.json")) ?? input.defaultModel?.trim() ?? "";
  const startup = startupModelSettings(model);
  if (startup) fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(startup, null, 2) + "\n", { mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, "mcp.json"),
    JSON.stringify({ mcpServers: input.servers }, null, 2) + "\n",
    { mode: 0o600 },
  );
  return {
    dir,
    dispose: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* каталог мог исчезнуть — уборка не должна ронять ход */
      }
    },
  };
}

/**
 * `modelgo/deepseek-v4.1-flash` → `{defaultProvider, defaultModel}`: у Pi это
 * две настройки, а не одна строка. Без провайдера модель с чужим id не
 * находится, и Pi уходит на «автоматическую» — то есть на сломанный вход.
 */
export function startupModelSettings(model: string): { defaultProvider?: string; defaultModel: string } | null {
  const value = model.trim();
  if (!value) return null;
  const slash = value.indexOf("/");
  return slash > 0
    ? { defaultProvider: value.slice(0, slash), defaultModel: value.slice(slash + 1) }
    : { defaultModel: value };
}

/** MCP-сервер из mcp.json владельца (например, agentmemory). */
export function ownerPiMcpServer(name: string, source = piSourceDir()): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(source, "mcp.json"), "utf8")) as {
      mcpServers?: Record<string, unknown>;
    };
    const server = parsed?.mcpServers?.[name];
    if (!server || typeof server !== "object" || Array.isArray(server)) return null;
    const config = server as Record<string, unknown>;
    return typeof config.command === "string" && config.command.trim() ? config : null;
  } catch {
    return null;
  }
}

/** Серверы запуска Pi: свои мосты плюс AgentMemory из конфигурации владельца. */
export function piRunMcpServers(
  servers: Record<string, unknown>,
  source = piSourceDir(),
): Record<string, unknown> {
  const memory = ownerPiMcpServer("agentmemory", source);
  return memory ? { ...servers, agentmemory: memory } : servers;
}

/** Модель по умолчанию из настроек владельца; без неё — заданная каталогом. */
function defaultModelOf(settingsPath: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { defaultModel?: unknown };
    return typeof parsed.defaultModel === "string" && parsed.defaultModel.trim()
      ? parsed.defaultModel.trim()
      : null;
  } catch {
    return null;
  }
}
