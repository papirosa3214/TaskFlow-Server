// Внешние агенты: каталог известных CLI-агентов и их поиск на машине.
//
// Владелец 19.10.2026: агенты не программируются по одному — нажал «Обновить»,
// сервер нашёл на .110 установленные бинарники и сам завёл каждого участником
// со своим именем и иконкой. Внутренние роли (Pi) это не трогает.
//
// Запуск участника требует адаптера. ACP-агенты используют один общий протокол.
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import db from "../db.js";
import { refreshRoles, roleUserId } from "../roleRouting.js";
import { AVATAR_DIR } from "../routes/avatars.js";

/** claude-stream-json — Claude Code (`-p --output-format stream-json`, по подписке);
 *  acp — агент сам говорит по Agent Client Protocol (runtime/acpAgentSession.ts). */
export type AgentAdapter = "claude-stream-json" | "acp";

export interface KnownAgent {
  /** Значение roles.runtime. */
  runtime: string;
  /** Ключ роли участника (учётка role_<key>). */
  key: string;
  title: string;
  summary: string;
  binary: string;
  adapter: AgentAdapter | null;
  /** Аргументы запуска в режиме ACP (для adapter = "acp"). */
  acpArgs?: string[];
  /** Переменные окружения, которые нужны именно этому агенту. */
  env?: Record<string, string>;
  color: string;
  initials: string;
  /** Иконка из установки самого агента (первый существующий путь). */
  localIcons?: string[];
  /** Логотип simpleicons.org (slug), если локальной нет. */
  simpleIcon?: string;
  /** Модели для пилюли в окне ввода чата (id уходит агенту в --model). */
  models?: Array<{ id: string; title: string }>;
  /** Модель по умолчанию для своего каталога агента (Pi), пока владелец не
   *  выбрал другую в пилюле. Без неё Pi берёт «автоматическую» — на этой
   *  машине это провайдер без рабочего входа. */
  defaultModel?: string;
}

const HOME = os.homedir();

export const KNOWN_AGENTS: KnownAgent[] = [
  {
    runtime: "claude-code",
    key: "claude_code",
    title: "Claude Code",
    binary: "claude",
    adapter: "claude-stream-json",
    summary:
      "внешний агент Claude Code в своём окружении: память, MCP, скиллы. Код, разбор, исследование.",
    color: "#D97757",
    initials: "CC",
    simpleIcon: "claude",
    models: [{ id: "opus", title: "Opus" }, { id: "sonnet", title: "Sonnet" }, { id: "haiku", title: "Haiku" }],
  },
  {
    runtime: "codex",
    key: "codex",
    title: "Codex",
    binary: "codex-acp",
    adapter: "acp",
    acpArgs: [],
    summary: "внешний агент Codex (OpenAI) в своём окружении.",
    color: "#10A37F",
    initials: "CX",
  },
  {
    runtime: "gemini",
    key: "gemini",
    title: "Gemini CLI",
    binary: "gemini",
    adapter: "acp",
    acpArgs: ["--acp"],
    summary: "внешний агент Gemini CLI в своём окружении.",
    color: "#4285F4",
    initials: "GM",
    simpleIcon: "googlegemini",
  },
  {
    runtime: "hermes",
    key: "hermes",
    title: "Гермес",
    binary: "hermes",
    adapter: "acp",
    acpArgs: ["acp"],
    summary: "внешний агент Hermes в своём окружении.",
    color: "#8E7CC3",
    initials: "HM",
    localIcons: [
      path.join(HOME, ".hermes/hermes-agent/assets/icon-master.svg"),
    ],
  },
  {
    runtime: "opencode",
    key: "opencode",
    title: "OpenCode",
    binary: "opencode",
    adapter: "acp",
    acpArgs: ["acp"],
    summary: "внешний агент OpenCode в своём окружении.",
    color: "#211E1E",
    initials: "OC",
  },
  {
    runtime: "grok-build",
    key: "grok_build",
    title: "Grok Build",
    // The local launcher pins the Grok subscription profile and clears API keys.
    // Do not fall back to a bare grok binary or the xAI REST provider.
    binary: "taskflow-grok-build",
    adapter: "acp",
    acpArgs: ["agent", "--no-leader", "stdio"],
    summary: "отдельный агент Grok Build с собственным входом по подписке.",
    color: "#292929",
    initials: "GB",
    // Verified subscription model until ACP supplies the host catalogue.
    models: [{ id: "grok-4.7", title: "Grok 4.7" }],
  },
  {
    runtime: "pi-acp",
    key: "pi_acp",
    title: "Pi",
    binary: "pi-acp",
    adapter: "acp",
    acpArgs: [],
    summary:
      "внешний агент Pi в своём окружении: модель, скиллы и инструменты запуска TaskFlow через свой каталог агента.",
    color: "#6E56CF",
    initials: "PI",
    // Значок самого pi: без него участник получал квадрат с буквами.
    simpleIcon: "pi",
    // Бесплатная модель OpenCode Go (contributor) — без отдельного ключа, кроме
    // уже настроенного opencode-go. Используется, пока владелец не выбрал
    // другую в пилюле (06.12.2026).
    defaultModel: "opencode-go/beam-contributor",
  },
  {
    runtime: "cursor",
    key: "cursor",
    title: "Cursor Agent",
    binary: "cursor-agent",
    adapter: "acp",
    acpArgs: ["acp", "--trust"],
    summary: "внешний агент Cursor Agent (ACP) в своём окружении.",
    color: "#111111",
    initials: "CU",
    simpleIcon: "cursor",
  },
  {
    runtime: "droid",
    key: "droid",
    title: "Factory Droid",
    binary: "droid",
    adapter: "acp",
    acpArgs: ["exec", "--output-format", "acp-daemon"],
    env: { DROID_DISABLE_AUTO_UPDATE: "true", FACTORY_DROID_AUTO_UPDATE_ENABLED: "false" },
    summary: "внешний агент Factory Droid (ACP) в своём окружении.",
    color: "#5B5BD6",
    initials: "DR",
  },
  {
    runtime: "goose",
    key: "goose",
    title: "Goose",
    binary: "goose",
    adapter: "acp",
    acpArgs: ["acp"],
    summary: "внешний агент Goose (ACP) в своём окружении.",
    color: "#2F7D5B",
    initials: "GO",
  },
];

export function externalAgentsFile(): string {
  return process.env.TASKFLOW_EXTERNAL_AGENTS_FILE || path.join(HOME, ".config", "taskflow", "agents.json");
}

let customCache: { file: string; mtimeMs: number; size: number; agents: KnownAgent[] } | null = null;

function customAgent(raw: unknown, usedRuntime: Set<string>, usedKey: Set<string>): KnownAgent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const text = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const runtime = text(r.runtime, 64);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(runtime) || usedRuntime.has(runtime)) return null;
  const key = text(r.key, 64) || runtime.replace(/-/g, "_");
  if (!/^[a-z0-9][a-z0-9_]{0,63}$/.test(key) || usedKey.has(key) || key === "pi" || key === "secretary") return null;
  const binary = text(r.binary, 500);
  if (!binary || binary.includes("\0")) return null;
  const adapter = r.adapter === undefined ? "acp" : r.adapter;
  if (adapter !== "acp") return null;
  const rawArgs = r.acpArgs ?? r.args ?? [];
  if (!Array.isArray(rawArgs) || rawArgs.some((a) => typeof a !== "string")) return null;
  const acpArgs = rawArgs.map((a) => String(a));
  let env: Record<string, string> | undefined;
  if (r.env !== undefined) {
    if (!r.env || typeof r.env !== "object" || Array.isArray(r.env)) return null;
    const entries = Object.entries(r.env as Record<string, unknown>).filter(
      ([name, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && typeof value === "string",
    );
    if (entries.length) env = Object.fromEntries(entries) as Record<string, string>;
  }
  const modelsRaw = r.models;
  let models: Array<{ id: string; title: string }> | undefined;
  if (Array.isArray(modelsRaw)) {
    models = modelsRaw
      .map((m) => {
        if (!m || typeof m !== "object") return null;
        const o = m as Record<string, unknown>;
        const id = text(o.id, 200);
        if (!id) return null;
        return { id, title: text(o.title, 200) || id };
      })
      .filter((m): m is { id: string; title: string } => !!m);
  }
  const color = text(r.color, 16);
  const initials = text(r.initials, 4) || runtime.slice(0, 2).toUpperCase();
  const summary = text(r.summary, 500) || `внешний ACP-агент (${binary})`;
  const localIcons = Array.isArray(r.localIcons) ? r.localIcons.filter((x): x is string => typeof x === "string") : undefined;
  const simpleIcon = text(r.simpleIcon, 80) || undefined;
  const defaultModel = text(r.defaultModel, 200) || undefined;
  usedRuntime.add(runtime);
  usedKey.add(key);
  return {
    runtime,
    key,
    title: text(r.title, 200) || runtime,
    summary,
    binary,
    adapter,
    acpArgs,
    ...(env ? { env } : {}),
    color: /^#[0-9a-fA-F]{3,8}$/.test(color) ? color : "#4B5563",
    initials,
    ...(localIcons?.length ? { localIcons } : {}),
    ...(simpleIcon ? { simpleIcon } : {}),
    ...(models?.length ? { models } : {}),
    ...(defaultModel ? { defaultModel } : {}),
  };
}

/** Пользовательские ACP-агенты из ~/.config/taskflow/agents.json (или $TASKFLOW_EXTERNAL_AGENTS_FILE). */
export function loadCustomAgents(): KnownAgent[] {
  const file = externalAgentsFile();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    customCache = null;
    return [];
  }
  if (customCache && customCache.file === file && customCache.mtimeMs === stat.mtimeMs && customCache.size === stat.size) {
    return customCache.agents;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    console.warn(`[externalAgents] ${file}: не читается (${error instanceof Error ? error.message : error})`);
    customCache = { file, mtimeMs: stat.mtimeMs, size: stat.size, agents: [] };
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" && Array.isArray((parsed as any).agents) ? (parsed as any).agents : [];
  const usedRuntime = new Set(KNOWN_AGENTS.map((a) => a.runtime));
  const usedKey = new Set(KNOWN_AGENTS.map((a) => a.key));
  const agents: KnownAgent[] = [];
  for (const raw of list) {
    const agent = customAgent(raw, usedRuntime, usedKey);
    if (agent) agents.push(agent);
    else console.warn(`[externalAgents] ${file}: пропущена некорректная запись агента (${String((raw as any)?.runtime ?? "?")})`);
  }
  customCache = { file, mtimeMs: stat.mtimeMs, size: stat.size, agents };
  return agents;
}

/** Встроенные и пользовательские внешние агенты: единый каталог для поиска и «Обновить». */
export function allAgents(): KnownAgent[] {
  return [...KNOWN_AGENTS, ...loadCustomAgents()];
}

/** Где искать бинарники: у systemd-сервиса PATH короткий, а агенты стоят в npm-global и ~/.local. */
const EXTRA_DIRS = [
  path.join(HOME, ".npm-global/bin"),
  path.join(HOME, ".local/bin"),
  path.join(HOME, ".opencode/bin"),
  "/usr/local/bin",
  "/usr/bin",
];

export interface DiscoveredAgent {
  runtime: string;
  key: string;
  title: string;
  installed: boolean;
  path: string | null;
  version: string | null;
  /** Есть адаптер — может работать участником. */
  supported: boolean;
  /** Заведён участником и включён. */
  enabled: boolean;
}

export function findBinary(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (binary.includes("/") || binary.includes(path.sep)) {
    const full = path.resolve(binary);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      return null;
    }
  }
  const dirs = [...(env.PATH ?? "").split(":").filter(Boolean), ...EXTRA_DIRS];
  for (const dir of dirs) {
    const full = path.join(dir, binary);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      /* дальше */
    }
  }
  return null;
}

function versionOf(full: string): string | null {
  try {
    const out = execFileSync(full, ["--version"], {
      timeout: 15_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const line = out
      .split("\n")
      .map((l) => l.trim())
      .find((l) => /\d+\.\d+/.test(l));
    return line ? line.slice(0, 80) : null;
  } catch {
    return null;
  }
}

/** Путь к бинарнику участника-внешнего агента (по его runtime). */
export function agentBinary(runtime: string): string | null {
  const agent = knownAgent(runtime);
  return agent ? findBinary(agent.binary) : null;
}

export function knownAgent(runtime: string): KnownAgent | undefined {
  return allAgents().find((a) => a.runtime === runtime);
}

function badgeSvg(agent: KnownAgent): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${agent.color}"/>` +
    `<text x="32" y="41" font-family="-apple-system,Helvetica,Arial,sans-serif" font-size="24" font-weight="600" fill="#fff" text-anchor="middle">${agent.initials}</text></svg>`
  );
}

async function iconSvg(
  agent: KnownAgent,
  fetcher: typeof fetch,
): Promise<string> {
  for (const file of agent.localIcons ?? []) {
    try {
      const svg = fs.readFileSync(file, "utf8");
      if (svg.includes("<svg")) return svg;
    } catch {
      /* дальше */
    }
  }
  if (agent.simpleIcon) {
    try {
      const res = await fetcher(
        `https://cdn.simpleicons.org/${agent.simpleIcon}/${agent.color.slice(1)}`,
        { signal: AbortSignal.timeout(8_000) },
      );
      const svg = res.ok ? await res.text() : "";
      if (svg.includes("<svg")) return svg;
    } catch {
      /* сети нет — значок с буквами */
    }
  }
  return badgeSvg(agent);
}

/** Сохранить иконку под именем с хешем (аватарки кешируются навсегда) и вернуть адрес. */
function storeIcon(agent: KnownAgent, svg: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(svg)
    .digest("hex")
    .slice(0, 12);
  const name = `agent-${agent.runtime}-${hash}.svg`;
  fs.mkdirSync(AVATAR_DIR, { recursive: true });
  const full = path.join(AVATAR_DIR, name);
  if (!fs.existsSync(full)) fs.writeFileSync(full, svg);
  return `/api/avatars/${name}`;
}

function participantEnabled(agent: KnownAgent): boolean {
  const row = db
    .prepare("SELECT enabled, runtime FROM roles WHERE key = ?")
    .get(agent.key) as { enabled: number; runtime: string } | undefined;
  return !!row && row.enabled === 1 && row.runtime === agent.runtime;
}

/** Только посмотреть, что установлено (без изменений). */
export function discoverExternalAgents(): DiscoveredAgent[] {
  return allAgents().map((agent) => {
    const full = findBinary(agent.binary);
    return {
      runtime: agent.runtime,
      key: agent.key,
      title: agent.title,
      installed: !!full,
      path: full,
      version: full ? versionOf(full) : null,
      supported: agent.adapter !== null,
      enabled: participantEnabled(agent),
    };
  });
}

/**
 * Кнопка «Обновить»: установленный агент с адаптером заводится участником,
 * пропавший — отключается (не удаляется: история его задач остаётся). Чужую
 * внутреннюю роль с тем же ключом не трогаем.
 *
 * Ручное выключение владельца неприкосновенно (владелец 15.11.2026): роль,
 * выключенная им (`roles.disabled_source='owner'`), обнаружением обратно не
 * включается — только его явным действием. Автоматически выключенную роль
 * (пропал бинарник, `disabled_source='discovery'`) возвращаем, когда агент
 * снова на месте.
 */
export async function syncExternalAgents(
  fetcher: typeof fetch = fetch,
  only?: string[],
): Promise<DiscoveredAgent[]> {
  const found = discoverExternalAgents();
  for (const item of found) {
    if (only && !only.includes(item.runtime)) continue;
    const agent = knownAgent(item.runtime)!;
    const role = db
      .prepare("SELECT runtime, enabled, disabled_source FROM roles WHERE key = ?")
      .get(agent.key) as
      | { runtime: string; enabled: number; disabled_source: string | null }
      | undefined;
    if (role && role.runtime !== agent.runtime) continue;
    const userId = roleUserId(agent.key);
    if (item.installed && item.supported) {
      const avatar = storeIcon(agent, await iconSvg(agent, fetcher));
      db.transaction(() => {
        if (!role) {
          const position = (
            db
              .prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM roles")
              .get() as { p: number }
          ).p;
          db.prepare(
            "INSERT INTO roles (key, title, summary, enabled, position, prompt, runtime) VALUES (?, ?, ?, 1, ?, NULL, ?)",
          ).run(agent.key, agent.title, agent.summary, position, agent.runtime);
        } else {
          // Вручную выключенную роль не включаем: её поднимает только владелец.
          db.prepare(
            "UPDATE roles SET enabled = 1, disabled_source = NULL WHERE key = ? AND COALESCE(disabled_source, '') <> 'owner'",
          ).run(agent.key);
        }
        if (!db.prepare("SELECT 1 FROM users WHERE id = ?").get(userId)) {
          db.prepare(
            `INSERT INTO users (id, name, email, password_hash, role, role_key, type, is_system_bot, profile, initials, avatar_color, avatar_url)
            VALUES (?, ?, ?, '!no-login', 'agent', ?, 'ai', 1, ?, ?, ?, ?)`,
          ).run(
            userId,
            agent.title,
            `${agent.key.replace(/_/g, "-")}@taskflow.local`,
            agent.key,
            agent.key,
            agent.initials,
            agent.color,
            avatar,
          );
        } else {
          // Аватарку, поставленную владельцем руками, не трогаем — меняем только свою авто-иконку.
          db.prepare(
            "UPDATE users SET archived = 0, avatar_url = CASE WHEN avatar_url IS NULL OR avatar_url LIKE '/api/avatars/agent-%' THEN ? ELSE avatar_url END WHERE id = ?",
          ).run(avatar, userId);
        }
      })();
    } else if (role) {
      // Отключаем только включённую: ручное выключение владельца не переписываем
      // на «discovery», иначе следующий обход включил бы роль обратно.
      db.prepare(
        "UPDATE roles SET enabled = 0, disabled_source = 'discovery' WHERE key = ? AND enabled = 1",
      ).run(agent.key);
    }
  }
  refreshRoles();
  return discoverExternalAgents();
}
