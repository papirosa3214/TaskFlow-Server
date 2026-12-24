// Выбор адаптера внешнего агента по каталогу (lib/externalAgents.ts):
// Claude Code — stream-json по подписке, остальные — по ACP.
//
// Операции TaskFlow агент получает одним набором — инструментами MCP-сервера
// `taskflow_run` (scripts/run-mcp-bridge.mjs): фабрика регистрирует операции
// запуска (runtime/runToolRegistry.ts) и снимает регистрацию при dispose.
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBinary, knownAgent } from "../lib/externalAgents.js";
import db from "../db.js";
import { createAcpAgentSession, listAcpCapabilities, type AcpModel } from "./acpAgentSession.js";
import { createCliAgentSession, type CliAgentSession, type CliSessionInput } from "./cliAgentSession.js";
import { piBinary, piRunMcpServers, preparePiRunAgentDir } from "./piExternalAgent.js";
import { registerRunTools, type RunTool } from "./runToolRegistry.js";

const BRIDGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/run-mcp-bridge.mjs");
const MAIL_BRIDGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/mail-mcp-bridge.mjs");
export const RUN_MCP_SERVER = "taskflow_run";
export const MAIL_MCP_SERVER = "taskflow_mail";

export interface ExternalRunTools {
  runId: string;
  /** Учётка участника, которому выдан запуск. */
  userId: string;
  /** Пропуск участника (JWT) — им мост ходит на сервер. */
  token: string;
  tools: RunTool[];
  /** Warm OpenCode chat: bridge lifetime belongs to its leased turn registry. */
  leaseManaged?: boolean;
}

function bridgeEnv(run: ExternalRunTools): Record<string, string> {
  return {
    TASKFLOW_API: process.env.TASKFLOW_API || `http://127.0.0.1:${process.env.PORT || 3001}`,
    TASKFLOW_RUN_ID: run.runId,
    TASKFLOW_TOKEN: run.token,
  };
}

/** Exactly the same two injected servers on cold start and native session/load. */
export function externalRunMcpServers(run: ExternalRunTools) {
  const env = Object.entries(bridgeEnv(run)).map(([name,value])=>({name,value}));
  return [
    {name: RUN_MCP_SERVER, command: process.execPath, args: [BRIDGE], env},
    {name: MAIL_MCP_SERVER, command: process.execPath, args: [MAIL_BRIDGE], env},
  ];
}

const MODELS_TTL_MS = 10 * 60_000;
const catalogCache = new Map<string, { at: number; value: ExternalAgentCatalog }>();

/** Человеческие имена провайдеров агента: в id они служебные. */
const PROVIDER_TITLES: Record<string, string> = {
  modelgo: "ModelGO",
  "opencode-console": "OpenCode",
  "opencode-go": "OpenCode GO",
  "xai-oauth": "xAI Grok",
  nous: "Nous",
};

/**
 * «custom:modelgo:gemini-3.5-flash-lite» → «ModelGO · gemini-3.5-flash-lite».
 * Одни и те же имена живут у разных провайдеров (две gemini-3.5-flash-lite —
 * ModelGO и OpenCode, и у одной нет баланса). Без провайдера в подписи пилюля
 * не даёт выбрать осознанно (владелец 02.12.2026: «а где провайдер модельго»).
 */
export function readableModelTitle(id: string, fallback?: string | null): string {
  const parts = id.split(":");
  let provider = "";
  let model = id;
  if (parts.length >= 3 && parts[0] === "custom") {
    provider = parts[1];
    model = parts.slice(2).join(":");
  } else if (parts.length === 2) {
    provider = parts[0];
    model = parts[1];
  }
  if (!provider) return fallback ?? id;
  const label = PROVIDER_TITLES[provider] ?? provider.replace(/[-_]/g, " ").replace(/^./, (c) => c.toUpperCase());
  return `${label} · ${model}`;
}

/** Что внешний агент называет о себе: модели и уровни размышлений. */
export interface ExternalAgentCatalog {
  models: AcpModel[];
  /** Уровни размышлений в словаре TaskFlow (off = ACP none); пусто — не меняет. */
  thinkingLevels: string[];
  currentModel: string | null;
  currentThinkingLevel: string | null;
}

/**
 * Модели и уровни размышлений для пилюль: ACP-агент называет их сам, у
 * остальных — список моделей из каталога, уровней нет.
 *
 * Опрос агента (процесс + ACP-сессия) — ДОРОГОЙ и оставляет пустую карточку в
 * его приложении, поэтому он не на каждом открытии пикера: результат лежит в
 * `agent_capabilities`, а опрос идёт только когда там пусто или явно попросили
 * `refresh` (владелец 02.12.2026: «чтобы у Гермеса не появлялись пустые сессии»).
 */
export async function externalAgentCatalog(
  runtime: string,
  options: { refresh?: boolean; probeWhenEmpty?: boolean } = {},
): Promise<ExternalAgentCatalog> {
  const agent = knownAgent(runtime);
  const empty: ExternalAgentCatalog = {
    models: agent?.models ?? [],
    thinkingLevels: [],
    currentModel: runtime === "grok-build" ? agent?.models?.[0]?.id ?? null : null,
    currentThinkingLevel: null,
  };
  if (agent?.adapter !== "acp") return empty;
  const stored = readAgentCapabilities(runtime);
  if (stored && !options.refresh) return stored;
  // Без прошлого ответа агента не трогаем, если об этом не попросили явно:
  // показ пикера не должен стоить нового процесса и новой сессии.
  if (!stored && !options.refresh && !options.probeWhenEmpty) return empty;
  const cached = catalogCache.get(runtime);
  if (cached && Date.now() - cached.at < MODELS_TTL_MS && !options.refresh) return cached.value;
  const command = findBinary(agent.binary);
  if (!command) return stored ?? empty;
  try {
    const capabilities = await listAcpCapabilities({ command, args: agent.acpArgs ?? [], cwd: os.tmpdir(), env: agent.env });
    const value: ExternalAgentCatalog = {
      models: capabilities.models.map((model) => ({ id: model.id, title: readableModelTitle(model.id, model.title) })),
      thinkingLevels: capabilities.thinkingLevels,
      currentModel: capabilities.currentModel,
      currentThinkingLevel: capabilities.currentThinkingLevel,
    };
    if (value.models.length || value.thinkingLevels.length) {
      catalogCache.set(runtime, { at: Date.now(), value });
      saveAgentCapabilities(runtime, value, null);
    }
    return value;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[externalAgents] ${runtime}: модели не получены:`, message);
    saveAgentCapabilities(runtime, stored ?? empty, message);
    // Агент не ответил, но прошлый ответ есть — отдаём его, а не пустоту.
    return stored ?? empty;
  }
}

/** Прошлый ответ агента из БД: пикер работает без запуска процесса. */
export function readAgentCapabilities(runtime: string): ExternalAgentCatalog | null {
  try {
    const row = db
      .prepare(
        `SELECT models, thinking_levels, current_model, current_thinking_level
           FROM agent_capabilities WHERE runtime_key = ?`,
      )
      .get(runtime) as
      | { models: string; thinking_levels: string; current_model: string | null; current_thinking_level: string | null }
      | undefined;
    if (!row) return null;
    const models = JSON.parse(row.models) as AcpModel[];
    const thinkingLevels = JSON.parse(row.thinking_levels) as string[];
    if (!Array.isArray(models) || !models.length) {
      // Пустой прошлый ответ не считаем каталогом: иначе пикер навсегда пуст.
      return thinkingLevels.length ? { models: [], thinkingLevels, currentModel: row.current_model, currentThinkingLevel: row.current_thinking_level } : null;
    }
    return { models, thinkingLevels, currentModel: row.current_model, currentThinkingLevel: row.current_thinking_level };
  } catch {
    return null;
  }
}

/** Запомнить ответ агента: следующий пикер возьмёт его из БД, не поднимая агента. */
export function saveAgentCapabilities(runtime: string, value: ExternalAgentCatalog, error: string | null): void {
  try {
    db.prepare(
      `INSERT INTO agent_capabilities(runtime_key, models, thinking_levels, current_model, current_thinking_level, synced_at, error)
       VALUES (?, ?, ?, ?, ?, datetime('now'), ?)
       ON CONFLICT(runtime_key) DO UPDATE SET
         models = excluded.models,
         thinking_levels = excluded.thinking_levels,
         current_model = excluded.current_model,
         current_thinking_level = excluded.current_thinking_level,
         synced_at = excluded.synced_at,
         error = excluded.error`,
    ).run(
      runtime,
      JSON.stringify(value.models ?? []),
      JSON.stringify(value.thinkingLevels ?? []),
      value.currentModel ?? null,
      value.currentThinkingLevel ?? null,
      error,
    );
  } catch {
    /* таблицы нет — работаем как раньше, от памяти процесса */
  }
}

/** Модели внешнего агента для пилюли (без уровней размышлений). */
export async function externalAgentModels(runtime: string): Promise<AcpModel[]> {
  return (await externalAgentCatalog(runtime)).models;
}

export async function createExternalAgentSession(
  runtime: string,
  input: CliSessionInput & { runTools?: ExternalRunTools },
): Promise<CliAgentSession> {
  const agent = knownAgent(runtime);
  if (agent?.adapter !== "acp" && agent?.adapter !== "claude-stream-json")
    throw new Error(`для внешнего агента «${agent?.title ?? runtime}» нет адаптера`);
  const { runTools, ...rest } = input;
  // The old client can send a model from its global Pi fallback. Never pass
  // that override (or its effort) to the subscription-only Grok session.
  if (runtime === "grok-build" && rest.model) {
    const { models } = await externalAgentCatalog(runtime);
    if (!models.some((model) => model.id === rest.model)) {
      rest.model = undefined;
      rest.thinkingLevel = undefined;
    }
  }
  const unregister = runTools && !runTools.leaseManaged ? registerRunTools(runTools.runId, runTools.userId, runTools.tools) : () => {};
  try {
    const env = runTools ? bridgeEnv(runTools) : null;
    const mergedEnv = { ...(rest.env ?? {}), ...(agent.env ?? {}) };
    // Pi получает операции запуска не параметром ACP (адаптер их не прокидывает
    // в pi), а своим каталогом агента с mcp.json: см. runtime/piExternalAgent.ts.
    const pi = agent.runtime === "pi-acp" ? piBinary() : null;
    const piRun =
      agent.runtime === "pi-acp" && env
        ? preparePiRunAgentDir({
            defaultModel: agent.defaultModel,
            servers: piRunMcpServers({
              [RUN_MCP_SERVER]: {
                command: process.execPath,
                args: [BRIDGE],
                env,
                // Напрямую, а не через codemode: в ленте задачи должен быть
                // виден сам вызов операции, а не скрипт вокруг него.
                exposure: "direct",
              },
              [MAIL_MCP_SERVER]: {
                command: process.execPath,
                args: [MAIL_BRIDGE],
                env,
                exposure: "direct",
              },
            }),
          })
        : null;
    const session = await (async () => {
      if (piRun) {
        return createAcpAgentSession({
          ...rest,
          env: {
            ...mergedEnv,
            PI_CODING_AGENT_DIR: piRun.dir,
            // Адаптер поднимает `pi` из PATH; у сервиса его там нет.
            ...(pi ? { PI_ACP_PI_COMMAND: pi } : {}),
          },
          args: agent.acpArgs ?? [],
          publicPiActions: true,
          mcpServers: [],
        });
      }
      return agent.adapter === "acp"
        ? createAcpAgentSession({
            ...rest,
            args: agent.acpArgs ?? [],
            env: mergedEnv,
            ...(agent.runtime === "pi-acp" ? {publicPiActions:true} : {}),
            mcpServers: runTools ? externalRunMcpServers(runTools) : [],
          })
        : createCliAgentSession({
            ...rest,
            env: mergedEnv,
            mcpConfig: env
              ? JSON.stringify({ mcpServers: {
                  [RUN_MCP_SERVER]: { type: "stdio", command: process.execPath, args: [BRIDGE], env },
                  [MAIL_MCP_SERVER]: { type: "stdio", command: process.execPath, args: [MAIL_BRIDGE], env },
                } })
              : undefined,
          });
    })();
    const dispose = session.dispose.bind(session);
    session.dispose = () => {
      unregister();
      piRun?.dispose();
      dispose();
    };
    return session;
  } catch (error) {
    unregister();
    throw error;
  }
}
