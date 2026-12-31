import {loadResearchSkill} from "./researchSkillHook.js";
import {ActiveTurnCeiling,withoutOwnerWaitClock} from "../lib/activeTurnCeiling.js";
import {withChatModelRequestScope} from "./chatModelRequests.js";
import {remoteThreadState,remoteThreadPilotEnabled} from "./remoteThreadAccess.js";
import {runRemoteAssistantTurn} from "./remoteThreadRuntime.js";
import {ordinaryRoleThread,assistantExecutionThread} from "../lib/threadRoleAccess.js";
import {operationConfirmation} from "./operationConfirmation.js";
import {createScopedAssistantTask,isScopedRoleResult} from "./scopedAssistantTask.js";
import {scopedAssistantServiceTools} from "./scopedAssistantServiceTools.js";
import {sessionReadEvidence,type SessionReadEvidence} from "./sessionReadEvidence.js";
import {scopeForAnswerMessage} from "./changeScopeApprovalStore.js";
import {selectedScopeRevision} from "./scopedGitStage.js";
import { syncTaskFlowChatGPTPlanProvider } from "./taskflowChatGPTPlanProvider.js";
import { goalAttempt } from "./chatGoals.js";
import { requireRoleFilePrompt } from "./roleFilePrompt.js";
import { withOrdinaryBackgroundBash } from "./ordinaryBackgroundBash.js";
import { backgroundJobs } from "./backgroundJobsLive.js";
import { sendServerGuidance, setServerGuidanceContext } from "./serverGuidance.js";
import { SecretarySelfCheckGuard, shouldEnableSecretarySelfCheck } from "./secretarySelfCheckGuard.js";
import { factClaimNudge, newFactClaimState, observeProbe } from "./factClaimGuard.js";
import {ChatWorkflow} from "./chatWorkflow.js";
import { ChatWorkCycle, appliesToWorkCycle } from "./chatWorkCycle.js";
import { routeChatShellReads } from "./chatShellRead.js";
import {assistantScriptTools, ASSISTANT_SCRIPT} from "./assistantChatScripts.js";
import {createNativeCodeModeTool} from "./nativeCodeMode.js";
import {knowledgeRoleAllowed} from "./knowledgeMcp.js";
import { chatBulkTools, chatScriptBash } from "./chatBulkTools.js";
import { chatCodeReadRoot, chatCodeReadTools } from "./chatCodeSearch.js";
import { chatCycleStore } from "./chatWorkCycleStore.js";
import { withToolIntent } from "./toolIntent.js";
import type { Tool } from "./universalTaskflow.js";
import { withBuiltinResultCap } from "./toolResultCap.js";
import { withBuiltinToolAudit } from "./builtinToolAudit.js";
import { hasProviderAuthFailure, clearProviderAuthFailure } from "./providerAuthFailures.js";
import {rememberChatSessionDetails} from "../lib/chatSessionDetails.js";
import {prepareSecretBrokerRuntime,secretBrokerBindings} from "./secretBrokerRuntime.js";
import {storeBrokerOAuthCredential} from "./brokerOAuth.js";
import { roleBashKillError } from "./roleBashGuard.js";
import {chatRuntimeGuidanceEnabled, thrashGuardEnabled, statusRhythmGuardEnabled, memoryConsultationEnabled} from "./secretaryChatPrompt.js";
import {ReadBatchGuard, withReadBatchLimit} from "./readBatchGuard.js";
import {installProviderDiagnostics, installProxyAwareGlobalFetch, registerProviderSession, observeProviderRetries} from "./providerDiagnostics.js";
import { captureBash, withFileChanges } from "../lib/toolFileCapture.js";
import { localCaptureIO } from "../lib/localCaptureIO.js";
import {supportedThinkingLevels,validateChatThinking,thinkingLevelLabels} from "./thinkingLevels.js";
import {safelyCaptureBudgetCases,budgetContinuationPrompt} from "./chatBudgetCases.js";
import { listChatWorkspaces, projectsRoot, resolveChatWorkspace, chatWorkspaceName, type ChatWorkspaceDir } from "../lib/chatWorkspace.js";
import { activeSessionIdOf, sessionWorkspaceKey } from "../lib/chatSessionModel.js";
import { cleanThreadHistoryStart } from "../lib/cleanThreads.js";
import { MemoryConsultationGuard, memoryReminderForChat } from "./memoryConsultationGuard.js";
import { ServiceTurnTracker } from "./serviceTurn.js";
import { logGuardHit } from "./guardJournal.js";
import { ensurePlanItemClosed, mergeChatFinalText } from "./chatPlanClose.js";
import { PlanHintGuard, assistantTextOf } from "./chatPlanHints.js";
import { ChatPreparationDeadline } from "./chatPreparationDeadline.js";
import {chatExecutionMode} from "./chatExecutionMode.js";
import {installSteeringBoundary} from "./steeringBoundary.js";
import {installContextHygiene} from "./contextHygiene.js";
import {projectRetiredChatSuffixes} from "./retiredChatSuffix.js";
import {localSourceTools} from "./sourceFileRefs.js";
import {transientRoleFormatRetry, type ActiveFormatRetry} from "./roleFormatRetry.js";
import {ThrashGuard, stepDigest} from "./thrashGuard.js";
import {StatusRhythmGuard} from "./statusRhythmGuard.js";
import {registerChatSteering,_resetChatSteeringForTests} from "./chatSteering.js";
import {
  buildRoleToolCatalog,
  catalogAuthorize,
  installNativeToolCore,
  installNativeToolSchemas,
} from "./roleToolCatalog.js";
import { chatMcpOnDemand } from "./chatMcpOnDemand.js";
import { assistantChatReadStarter, assistantToolFamilies } from "./assistantToolFamilies.js";
import { assistantGitHubTool } from "./assistantGitHub.js";
import { secretBrokerMcpToolNames } from "./secretBrokerMcp.js";
import { doanyMcpToolPatterns } from "./doanyMcp.js";
import {
  PLANNING_TOOLS,
  modeAllowsTool,
  stripGoalMark,
  type ChatWorkMode,
} from "./chatWorkMode.js";
import { getSetting } from "../lib/serverSettings.js";
import {
  registerTurnTrace,
  startTurnTrace,
  unregisterTurnTrace,
  type TurnTrace,
} from "../lib/langfuseTrace.js";
import { filterByLiveCatalog, liveGatewayModelIds, type LiveAuthResolver } from "../lib/liveModelCatalog.js";
import { reserveChatItemAction, guardChatActions, assertChatBudgetAtTurnEnd } from "./chatActionBudget.js";
import { withTurnBudget, isTurnBudgetErrorResult, researchBudgetIncompleteReason, resetTurnBudget } from "./turnBudget.js";
import {
  chatDeliveryRow,
  chatPlanViewOf,
  chatPlanView,
  chatPlanModelView,
  readChatWorkPlan,
  stopChatWorkPlan,
} from "../lib/subtaskWorkPlan.js";
import {
  chatInstructionArgs,
  createTaskResourceLoader,
} from "./instructionResources.js";
import { parseModelRef } from "../lib/attemptModel.js";
import { resolveCatalogModel } from "./modelCatalog.js";
import { closeChatSession, measureChatSession, openChatSession, recordHermesChatContext } from "./chatContextUsage.js";
import { COMPACTION_SETTINGS, compactByMessageCount, contextMessageCount, observeDirectCompaction } from "./compactionFallback.js";
import { piMayCompact } from "./compactionPolicy.js";
import { maybeCompactByTokens, tokenThresholdEnabled } from "./tokenCompaction.js";
import { providerAvailable } from "../lib/modelLadder.js";
import {
  ensureRoleHome,
  prepareChatSessionDirectory,
  chatSessionCwd,
  prepareChatWorkspace,
  roleHome,
  sessionHistoryFile,
  touchSessionContext,
} from "./roleHome.js";
import { homedir } from "node:os";
import type { CliAgentSession } from "./cliAgentSession.js";
import { createExternalAgentSession, externalRunMcpServers } from "./externalAgentSession.js";
import { openCodeWarmChats } from "./openCodeWarmChat.js";
import { mcpToolOf } from "./runToolRegistry.js";
import { presentHermesApproval } from "./hermesApprovalQuestions.js";
import { hermesPilotEnabled, hermesPilotKey, nativeHermesTurn } from "./hermesNativeChat.js";
import { resolveHermesModelSelection } from "./hermesModelCatalog.js";
import { adoptPiSessionFile } from "./piSessionFile.js";
import { externalAgentBoost } from "./externalAgentActions.js";
import { agentBinary } from "../lib/externalAgents.js";
import { roleRunToken } from "./roleRunAccess.js";
import { externalRuntime, roleUserId } from "../roleRouting.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  createAgentSession,
  createCodingTools,
  createReadOnlyTools,
  SessionManager,
  SettingsManager,
  getPackageDir,
  ModelRuntime,
  RpcClient,
  type JsonAgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import db from "../db.js";
import {
  ROLE_NAMES,
  loadRoleRouting,
  providerOfModel,
  roleTitle,
  type RoleName,
} from "../roleRouting.js";
import type {
  AgentAttempt,
  AgentProfile,
  AgentRun,
  AuthMethod,
  Model,
  ProviderConnection,
  Runtime,
} from "./types.js";
import { RUNTIME_ID_PI } from "./types.js";
import {
  UnsupportedInFacadeError,
  type ConnectProviderInput,
  type RuntimeAdapter,
  type StartRunInput,
  type StartRunResult,
} from "./RuntimeAdapter.js";
import { beginTurnCommits, withTurnCommitCapture } from "./turnCommits.js";
import { startVisorHook, type VisorHook } from "./visorHooks.js";
import {
  acquireChatRoleLock,
  isChatContextEditInProgress,
  releaseChatRoleLock,
  waitChatContextEditEnd,
  upsertChatSession,
  makeChatRunId,
} from "./chatSession.js";
import { currentChatGeneration } from "./chatQueue.js";
import { authSessionManager, type AuthSessionView } from "./AuthSession.js";
import { prepareRoleRunAccess, releaseRoleRunAccess } from "./roleRunAccess.js";
import { composeLayer } from "../lib/roleContextResolver.js";
import { ModelNotAvailableError, RuntimeUnavailableError } from "./errors.js";
import { chatStepLabel } from "./chatStepLabel.js";
import { enabledWorkflowPrompt } from "../lib/chatWorkflows.js";

const ROLE_PROFILES_DIR =
  process.env.TASKFLOW_ROLE_PROFILES_DIR ??
  path.join(process.env.HOME ?? ".", ".pi", "agent", "taskflow-profiles");

// 18.09.2026 (правка SDK): вся самописная обвязка вокруг `pi auth check`
// / `pi --list-models` / `~/.pi/agent/auth.json` удалена. Источник
// правды — ModelRuntime из @earendil-works/pi-coding-agent.
//
// 18.09.2026 (доработка после ревью владельца): переписаны lifecycle
// AgentRun, sessionId, providers/models, OAuth. См. комментарии по месту.

type AuthStatus = Awaited<ReturnType<ModelRuntime["getProviderAuthStatus"]>>;
type SdkModel = ReturnType<ModelRuntime["getModels"]>[number];
type SdkProvider = ReturnType<ModelRuntime["getProviders"]>[number];

/** Путь к JS-энтрипоинту Pi для RpcClient. Важно: RpcClient спавнит
 *  `node <cliPath> --mode rpc`, поэтому это должен быть именно JS-файл
 *  (`dist/cli.js` из установленного SDK), а НЕ shell-обёртка
 *  `~/.local/bin/pi` — она для человека в терминале. Берём CLI из того же
 *  пакета, что и SDK, чтобы версии клиента и агента совпадали.
 *  PI_BIN_PATH — аварийный override. */
function resolvePiCliPath(): string {
  const override = process.env.PI_BIN_PATH?.trim();
  if (override) return override;
  return path.join(getPackageDir(), "dist", "cli.js");
}

/** Singleton ModelRuntime. ModelRuntime.create() — асинхронный (поднимает
 *  каталог провайдеров, читает credentials, проверяет доступность
 *  моделей), поэтому держим его в lazy-переменной. */
let modelRuntime: ModelRuntime | null = null;
let modelRuntimePending: Promise<ModelRuntime> | null = null;
let catalogRefreshPending: Promise<void> | null = null;
let catalogRefreshAfter = 0;

/** Demand-driven refresh: no credentials leave the SDK; failed providers retain cached models. */
async function refreshConnectedCatalog(rt: ModelRuntime): Promise<void> {
  if (catalogRefreshPending) return catalogRefreshPending;
  if (Date.now() < catalogRefreshAfter) return;
  catalogRefreshPending = (async () => {
    try {
      const providers = rt.getProviders().filter(p =>
        p.id === "opencode" || rt.getProviderAuthStatus(p.id).configured,
      ).map(p => p.id);
      const result = await rt.refresh({
        allowNetwork: true, providers, signal: AbortSignal.timeout(15_000),
      });
      if (result?.aborted || result?.errors?.size) throw new Error("Provider catalog refresh incomplete");
      catalogRefreshAfter = Date.now() + 6 * 60 * 60 * 1000;
    } catch {
      catalogRefreshAfter = Date.now() + 5 * 60 * 1000;
      console.warn("model-catalog: refresh failed; retaining cached catalog, retry in five minutes");
      // Persistent daily deduplication survives process restarts.
      try {
        const type = "model_catalog_watch";
        const recent = db.prepare("SELECT 1 FROM notifications WHERE type=? AND created_at > datetime(?,?) LIMIT 1").get(type, "now", "-1 day");
        const owner = db.prepare("SELECT id FROM users WHERE role=? AND COALESCE(archived,0)=0 LIMIT 1").get("owner") as { id: string } | undefined;
        if (!recent && owner) db.prepare("INSERT INTO notifications (id,user_id,type,text) VALUES (?,?,?,?)").run(
          crypto.randomUUID(), owner.id, type,
          "Не удалось обновить каталог моделей провайдеров. Выбор использует сохранённый список; новые модели могут отсутствовать. Повтор через 5 минут. Проверьте доступность провайдеров и журнал сервера.",
        );
      } catch (error) { console.warn("model-catalog: watcher notification failed", error instanceof Error ? error.message : "unknown"); }
    }
  })().finally(() => { catalogRefreshPending = null; });
  return catalogRefreshPending;
}


export async function getModelRuntime(): Promise<ModelRuntime> {
  if (modelRuntime) return modelRuntime;
  modelRuntimePending ??= (async () => {
    try {
      const bindings=secretBrokerBindings();
      const rt = await ModelRuntime.create();
      // The broker wraps the already-instrumented runtime. This lets the model
      // request gate run before the broker's actual outbound fetch.
      installProviderDiagnostics(rt);
      await prepareSecretBrokerRuntime(rt,bindings);
      installProxyAwareGlobalFetch();
      modelRuntime = rt;
      return rt;
    } catch (error) {
      throw new RuntimeUnavailableError(
        `ModelRuntime.create() failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally { modelRuntimePending = null; }
  })();
  return modelRuntimePending;
}

/** Сбрасывает singleton — нужно тестам и после смены credentials, если
 *  SDK не увидел запись. */
export function resetModelRuntime(): void {
  modelRuntime = null;
  modelRuntimePending = null;
  catalogRefreshPending = null;
  catalogRefreshAfter = 0;
}

/** Какой уровень размышлений сервер передаёт в `createAgentSession` по
 *  фактической capability модели.
 *
 *  - reasoning модель → `null` (не передаём опцию): SDK сам возьмёт
 *    `medium` из defaults и для новой сессии запишет в jsonl; для
 *    resumed с persisted `"off"` миграция ниже (setThinkingLevel +
 *    persist) поднимет до `medium` и обновит jsonl.
 *  - не-reasoning → `"off"` explicit: SDK запишет в jsonl и для
 *    resumed, и для новой. Даже если persisted в чужой сессии был
 *    `"medium"`, мы фиксируем `"off"` и провайдер не получит
 *    `reasoning.effort`.
 *
 *  Владелец 02.10.2026: жёсткое `"off"` для всех моделей гасило
 *  thinking в чате. MAK-121 (chat/work расхождение): inProcessRun раньше
 *  ставил `"off"` для ЛЮБОЙ модели, PiRuntimeAdapter чата — только
 *  для deep_research, и resumed-сессии с persisted `"off"` оставались
 *  без размышлений.
 */
export function resolveThinkingLevel(
  model: { reasoning?: boolean; thinkingLevelMap?: Record<string, unknown>; thinkingLevels?: string[] } | null | undefined,
  role?: string,
): "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null {
  if (!model?.reasoning) return "off";
  // Legacy callers without a role keep SDK defaults.
  if (!role) return null;
  const config = JSON.parse(fs.readFileSync(process.env.TASKFLOW_CONFIG_DIR ? path.join(process.env.TASKFLOW_CONFIG_DIR, "role-thinking.json") : new URL("../../scripts/role-thinking.json", import.meta.url), "utf8"));
  const requested = config.roles?.[role] ?? config.default;
  const levels = ["off", "low", "medium", "high", "xhigh", "max"] as const;
  if (!levels.includes(requested)) throw new Error("Invalid role thinking level: " + requested);
  // Уровень должен быть не только «не null» в thinkingLevelMap, но и реально
  // поддерживаться моделью (её thinkingLevels). Иначе Pi шлёт upstream
  // reasoning_effort, который шлюз отвергает (например, «minimal» для
  // beam-contributor/iceman-contributor-free).
  const supported = Array.isArray(model?.thinkingLevels) ? model.thinkingLevels : null;
  const available = levels.filter(level => model.thinkingLevelMap?.[level] !== null &&
    (!(level === "max" || level === "xhigh") || model.thinkingLevelMap?.[level] !== undefined) &&
    (!supported || level === "off" || supported.includes(level)));
  // Clamp down to the strongest level supported by a fallback model.
  return [...levels.slice(0, levels.indexOf(requested) + 1)].reverse().find(level => available.includes(level)) ?? "off";
}

/** Полный каталог моделей Pi (все модели, независимо от того,
 *  авторизован провайдер или нет). Именно каталог — источник правды для
 *  «модель существует» (спека §10, §14). Если каталог недоступен —
 *  RuntimeUnavailableError (503), а не пустой список. */
async function loadModelCatalog(): Promise<SdkModel[]> {
  const rt = await getModelRuntime();
  await refreshConnectedCatalog(rt);
  await syncTaskFlowChatGPTPlanProvider(rt);
  let all = rt.getModels() as readonly SdkModel[];
  if (all.length === 0) {
    try {
      await rt.refresh();
    } catch (error) {
      throw new RuntimeUnavailableError(
        `Pi model catalog refresh failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    all = rt.getModels() as readonly SdkModel[];
  }
  if (all.length === 0) {
    const err = rt.getError();
    // Пустой каталог без ошибки SDK — это легитимное «провайдеров/моделей
    // нет». Пустой каталог с ошибкой — Pi недоступен (503).
    if (err) throw new RuntimeUnavailableError(err);
  }
  return [...all];
}

function providerAuthMethods(provider: SdkProvider): AuthMethod[] {
  const methods: AuthMethod[] = [];
  const auth = (
    provider as unknown as {
      auth?: { apiKey?: unknown; oauth?: unknown };
    }
  ).auth;
  if (auth?.apiKey) methods.push("api_key");
  if (auth?.oauth) methods.push("oauth");
  return methods;
}

function mapProviderStatus(status: AuthStatus): ProviderConnection["status"] {
  return status.configured ? "connected" : "disconnected";
}

interface ProfileConfig {
  mcpServers?: {
    taskflow?: {
      env?: Record<string, string>;
    };
  };
}

function readPromptSize(role: RoleName): { source: string; size: number } {
  // Инструкция роли — AGENTS.md в папке роли (один источник, 20.10.2026).
  const file = roleHome(role).agents;
  try {
    const stat = fs.statSync(file);
    return { source: file, size: stat.size };
  } catch {
    return { source: file, size: 0 };
  }
}

function readRoleTools(role: RoleName): string[] {
  const file = path.join(ROLE_PROFILES_DIR, `${role}.json`);
  try {
    const config = JSON.parse(fs.readFileSync(file, "utf8")) as ProfileConfig;
    const tools = config.mcpServers?.taskflow?.env?.TASKFLOW_MCP_TOOLS;
    if (!tools) return [];
    return tools
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function readRoleSkills(role: RoleName) {
  return db
    .prepare(
      `SELECT skill_name, description FROM role_skills WHERE role = ? ORDER BY skill_name`,
    )
    .all(role) as Array<{ skill_name: string; description: string | null }>;
}

function readRoleAccount(role: RoleName) {
  return db
    .prepare(
      `SELECT id, name, permissions, status, last_seen_at
         FROM users
        WHERE role_key = ? AND role = 'agent' AND type = 'ai'
        ORDER BY created_at LIMIT 1`,
    )
    .get(role) as
    | {
        id: string;
        name: string;
        permissions: string | null;
        status: string | null;
        last_seen_at: string | null;
      }
    | undefined;
}

/** userId, которого попытка будет записана как executor. Исполнитель —
 *  ролевая учётка; иначе любой ai-пользователь (страховка до посева ролей).
 *  null = записать attempt нельзя (нет пользователя), run всё равно идёт. */
function resolveExecutorId(
  role: string | null,
  _agentId: string,
): string | null {
  if (role && (ROLE_NAMES as readonly string[]).includes(role)) {
    const account = readRoleAccount(role as RoleName);
    if (account) return account.id;
  }
  const anyAi = db
    .prepare(
      `SELECT id FROM users WHERE role IS NOT NULL OR type = 'ai'
        ORDER BY created_at LIMIT 1`,
    )
    .get() as { id: string } | undefined;
  return anyAi?.id ?? null;
}

async function piAlive(): Promise<boolean> {
  try {
    const { unitState } = await import("../routes/agent-service.js");
    return (await unitState()).active;
  } catch {
    return false;
  }
}

async function buildProfile(
  role: RoleName,
  alive: boolean,
): Promise<AgentProfile> {
  const routing = loadRoleRouting();
  const account = readRoleAccount(role);
  const skills = readRoleSkills(role).map((s) => ({
    name: s.skill_name,
    description: s.description,
  }));
  const tools = readRoleTools(role);
  const prompt = readPromptSize(role);
  const work = db
    .prepare(
      `SELECT agent_state FROM tasks
        WHERE status = 'active' AND dispatched_role = ?
          AND agent_state IN ('in_progress', 'blocked')
        LIMIT 1`,
    )
    .get(role) as { agent_state: string } | undefined;
  let status: AgentProfile["status"] = "ready";
  if (!account) status = "unavailable";
  else if (!alive) status = "unavailable";
  else if (work?.agent_state === "in_progress") status = "working";
  else if (work?.agent_state === "blocked") status = "blocked";
  return {
    id: role,
    role,
    title: account?.name ?? roleTitle(role),
    account_id: account?.id ?? "",
    runtime_id: RUNTIME_ID_PI,
    prompt,
    skills,
    tools,
    permissions: account?.permissions ?? null,
    modelPolicy: {
      primary: routing.models[role],
      fallbacks: routing.fallbacks[role],
    },
    status,
  };
}

// ===== Активные запуски (in-memory) =====

/** Последний фактический результат хода (turn). НЕтерминальный: нужен
 *  только чтобы отличить финальный провал от успеха в момент
 *  agent_settled. Успешная continuation/compaction перезаписывает его. */
interface TurnResult {
  stopReason: string | null;
  errorMessage: string | null;
}

interface ActiveRun {
  runId: string;
  taskId: string;
  agentId: string;
  provider: string | null;
  model: string | null;
  sessionId: string | null;
  client: RpcClient;
  startedAt: string;
  retrying: boolean;
  cancelled: boolean;
  /** Последний ход. На agent_settled решает failed/completed. */
  lastTurn: TurnResult | null;
  settled: boolean;
  finish: Promise<void>;
  /** Временный файл подключения роли к трекеру — удаляется при завершении. */
  mcpConfigPath: string | null;
}

const activeRuns = new Map<string, ActiveRun>();
const taskVisors = new Map<string, VisorHook>();

/** Достаёт результат последнего assistant-хода из agent_end.messages.
 *  Возвращает null, если ход не несёт терминального stopReason. */
function parseTurnResult(messages: unknown): TurnResult | null {
  if (!Array.isArray(messages)) return null;
  const lastAssistant = [...messages]
    .reverse()
    .find(
      (m) =>
        m &&
        typeof m === "object" &&
        (m as { role?: string }).role === "assistant",
    ) as { stopReason?: string; errorMessage?: string } | undefined;
  if (!lastAssistant?.stopReason) return null;
  return {
    stopReason: lastAssistant.stopReason,
    errorMessage: lastAssistant.errorMessage ?? null,
  };
}

/** Обновляет активность/последний ход. НЕ завершает run и НЕ пишет
 *  терминальный итог: результат вычисляется только на agent_settled. */
function recordRunActivity(
  run: ActiveRun,
  event: { type: string; [k: string]: unknown },
): void {
  switch (event.type) {
    case "agent_end": {
      // agent_end — промежуточное событие: Pi после него может сделать
      // retry, продолжить, выполнить compaction и снова запустить loop.
      // Никакого терминального stopReason/blocked/stop здесь быть не может.
      const willRetry = event.willRetry === true;
      if (willRetry) run.retrying = true;
      // Запоминаем фактический итог хода как НЕтерминальный — следующий
      // успешный ход (например, после compaction) перезапишет эту ошибку.
      const turn = parseTurnResult(event.messages);
      if (turn) run.lastTurn = turn;
      break;
    }
    case "auto_retry_start":
      run.retrying = true;
      break;
    case "auto_retry_end":
      run.retrying = false;
      if (event.success === false) {
        run.lastTurn = {
          stopReason: "error",
          errorMessage:
            typeof event.finalError === "string"
              ? event.finalError
              : "retry_failed",
        };
      } else {
        // Успешный retry снимает промежуточную ошибку.
        run.lastTurn = null;
      }
      break;
    case "compaction_start":
    case "compaction_end":
    case "session_info_changed":
    case "message_update":
    case "message_end":
      // просто активность
      break;
    default:
      break;
  }
}

interface AttemptRow {
  id: string;
  model: string | null;
  provider: string | null;
  started_at: string;
  ended_at: string | null;
  outcome: string | null;
  reason: string | null;
  session_id: string | null;
}

function mapAttemptStatus(row: AttemptRow): AgentAttempt["status"] {
  if (!row.ended_at) return "running";
  if (row.outcome === "cancelled") return "cancelled";
  if (row.outcome === "failed") return "failed";
  return "completed";
}

function attemptsForTask(taskId: string): AgentAttempt[] {
  const rows = db
    .prepare(
      `SELECT id, model, provider, started_at, ended_at, outcome, reason, session_id
         FROM attempts
        WHERE task_id = ? AND subtask_id IS NULL
        ORDER BY started_at ASC, rowid ASC`,
    )
    .all(taskId) as AttemptRow[];
  return rows.map((row) => ({
    id: row.id,
    model: row.model,
    provider: row.provider,
    status: mapAttemptStatus(row),
    outcome: row.outcome,
    started_at: row.started_at,
    finished_at: row.ended_at,
    reason: row.reason,
  }));
}

/** Закрывает ранее активную попытку задачи, чтобы partial unique index
 *  «одна активная попытка на задачу» не падал при повторном запуске. */
function closeActiveAttempts(taskId: string): void {
  db.prepare(
    `UPDATE attempts
        SET ended_at = datetime('now'),
            outcome = COALESCE(outcome, 'superseded')
      WHERE task_id = ? AND subtask_id IS NULL AND ended_at IS NULL`,
  ).run(taskId);
}

function createAttempt(input: {
  runId: string;
  taskId: string;
  executorId: string;
  model: string;
  provider: string | null;
  routingRole: string | null;
}): void {
  db.prepare(
    `INSERT INTO attempts
       (id, task_id, subtask_id, executor_id, runner, model, provider,
        routing_role, started_at)
     VALUES
       (@id, @taskId, NULL, @executorId, 'pi', @model, @provider,
        @routingRole, datetime('now'))`,
  ).run({
    id: input.runId,
    taskId: input.taskId,
    executorId: input.executorId,
    model: input.model,
    provider: input.provider,
    routingRole: input.routingRole,
  });
}

/** Итог run определяется НЕ boolean `success` (его в Pi нет), а
 *  stopReason / cancel / ошибкой. Pi event type не равен TaskFlow status. */
async function finalizeRun(
  run: ActiveRun,
  outcome: AgentRun["status"],
  stopReason: string | null,
): Promise<void> {
  if (run.settled) return;
  run.settled = true;
  const visor = taskVisors.get(run.runId);
  if (visor) { visor.finish(); visor.stop(); taskVisors.delete(run.runId); }
  releaseRoleRunAccess(run.mcpConfigPath);

  const attemptOutcome =
    outcome === "completed"
      ? "completed"
      : outcome === "cancelled"
        ? "cancelled"
        : "failed";
  const nextState = outcome === "completed" ? "review" : "blocked";

  try {
    db.prepare(
      `UPDATE attempts
          SET ended_at = datetime('now'),
              outcome = ?,
              reason = ?,
              stop_reason = ?,
              session_id = COALESCE(?, session_id)
        WHERE id = ?`,
    ).run(attemptOutcome, stopReason, stopReason, run.sessionId, run.runId);
  } catch {
    /* задача/попытка могла быть удалена */
  }

  try {
    db.prepare(
      `UPDATE tasks
          SET agent_state = ?,
              agent_finished_at = datetime('now'),
              stop_reason = ?,
              agent_session_id = COALESCE(agent_session_id, ?),
              updated_at = datetime('now')
        WHERE id = ?`,
    ).run(nextState, stopReason, run.sessionId, run.taskId);
  } catch {
    /* ignore */
  }
  if (nextState === "review") {
    // Дочерняя сдана — может, пора исполнять родителя (его свои пункты).
    void import("../routes/dispatch.js")
      .then((m) => m.admitParentAfterChildren(run.taskId))
      .catch((err) => console.warn("родитель после дочерней:", err));
  }

  // client.stop() вызывается ТОЛЬКО здесь — не на agent_end. На agent_end
  // Pi может ещё продолжать (retry/compaction), гасить процесс нельзя.
  try {
    await run.client.stop();
  } catch {
    /* процесс уже умер — окей */
  }

  activeRuns.delete(run.runId);
}

/** Гарантия «один task = максимум один active Pi run». Проверяем именно
 *  in-memory activeRuns (по taskId), а не только БД: closeActiveAttempts()
 *  закрывает запись, но оставшийся процесс Pi продолжал бы работать и
 *  позже перезаписал состояние задачи. Предыдущий run штатно отменяем
 *  (это безопаснее 409 для сценариев retry/fallback). */
async function cancelActiveRunsForTask(taskId: string): Promise<void> {
  const running = [...activeRuns.values()].filter(
    (run) => run.taskId === taskId && !run.settled,
  );
  for (const run of running) {
    run.cancelled = true;
    try {
      await run.client.abort();
    } catch {
      /* процесс мог уже завершиться */
    }
    await finalizeRun(run, "cancelled", "cancelled");
  }
}

/** Итог вычисляется ТОЛЬКО на agent_settled. Единственный источник
 *  «плохого» исхода — явная отмена (cancelRun) или последний фактический
 *  ход с stopReason error/aborted. Промежуточные agent_end эту функцию не
 *  зовут. */
function resultStatus(run: ActiveRun): {
  outcome: AgentRun["status"];
  reason: string | null;
} {
  if (run.cancelled) return { outcome: "cancelled", reason: "cancelled" };
  const turn = run.lastTurn;
  if (turn?.stopReason === "error") {
    return { outcome: "failed", reason: turn.errorMessage ?? "error" };
  }
  if (turn?.stopReason === "aborted") {
    return { outcome: "cancelled", reason: "aborted" };
  }
  return { outcome: "completed", reason: null };
}

export const piRuntime: RuntimeAdapter = {
  id: RUNTIME_ID_PI,

  async status(): Promise<Runtime> {
    const alive = await piAlive();
    return {
      id: RUNTIME_ID_PI,
      kind: "pi",
      status: alive ? "ready" : "down",
      version: process.env.PI_VERSION ?? "unknown",
      endpoint: process.env.PI_ENDPOINT ?? "cli",
    };
  },

  async listProfiles(): Promise<AgentProfile[]> {
    const alive = await piAlive();
    return Promise.all(ROLE_NAMES.map((r) => buildProfile(r, alive)));
  },

  async listModels(): Promise<Model[]> {
    // Каталог Pi — источник правды. Если Pi недоступен — 503, не [].
    const catalog = await loadModelCatalog();
    const rt = await getModelRuntime();

    const availableKeys = new Set<string>();
    const failedProviders = new Set<string>();
    try {
      for (const p of rt.getProviders()) {
        if (hasProviderAuthFailure(p.id)) failedProviders.add(p.id);
      }
      const available = await rt.getAvailable();
      for (const m of available) {
        const sm = m as SdkModel;
        if (failedProviders.has(sm.provider)) continue;
        availableKeys.add(`${sm.provider}:${sm.id}`);
      }
    } catch {
      // Авторизационный снимок не собрался — каталог всё равно отдаём,
      // просто помечаем всё как недоступное. Это не «Pi недоступен».
    }

    const seen = new Set<string>();
    const models: Model[] = [];
    for (const m of catalog) {
      const sm = m as SdkModel;
      const key = `${sm.provider}:${sm.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      models.push({
        id: sm.id,
        provider: sm.provider,
        runtime_id: RUNTIME_ID_PI,
        available: availableKeys.has(key) && !failedProviders.has(sm.provider),
        name: sm.name,
        contextWindow: sm.contextWindow,
        maxTokens: sm.maxTokens,
        thinking: sm.reasoning,
        thinkingLevels: await supportedThinkingLevels(sm),
        thinkingLevelLabels: thinkingLevelLabels(sm),
        images: Array.isArray(sm.input)
          ? sm.input.includes("image")
          : undefined,
      });
    }
    // Каталог models.dev держит в шлюзах opencode модели, которые уже не
    // обслуживаются: выбор такой модели даёт 400 «Model is unavailable» или
    // 410 «ModelDeprecated» (06.11.2026 — mimo-v2.5 и mimo-v2.5-pro в
    // opencode-go). Сверяем с живыми каталогами шлюзов и провайдеров
    // (кэш 1 час). xai и minimax требуют ключ — берём его у Pi, без ключа
    // их список не фильтруется.
    const liveAuth: LiveAuthResolver = async (provider) => {
      try {
        const auth = await rt.getAuth(provider);
        const apiKey = auth?.auth?.apiKey;
        if (!apiKey) return null;
        return { authorization: `Bearer ${apiKey}`, ...(auth?.auth?.headers ?? {}) };
      } catch {
        return null;
      }
    };
    return filterByLiveCatalog(models, await liveGatewayModelIds(Date.now(), liveAuth));
  },

  async listProviders(): Promise<ProviderConnection[]> {
    let rt: ModelRuntime;
    try {
      rt = await getModelRuntime();
    } catch (error) {
      throw error instanceof RuntimeUnavailableError
        ? error
        : new RuntimeUnavailableError(String(error));
    }
    // Источник списка провайдеров — ModelRuntime.getProviders(), НЕ
    // checkAuth(). checkAuth отвечает «есть ли рабочая авторизация», а не
    // «существует ли провайдер». Неподключённые провайдеры обязаны
    // оставаться в UI (спека §9).
    let providers: readonly SdkProvider[];
    try {
      providers = rt.getProviders();
    } catch (error) {
      throw new RuntimeUnavailableError(
        `Pi providers unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const now = new Date().toISOString();
    return providers.map((p) => {
      let status: ProviderConnection["status"] = "disconnected";
      try {
        status = mapProviderStatus(
          rt.getProviderAuthStatus(p.id) as AuthStatus,
        );
      } catch {
        status = "expired";
      }
      // Pi считает провайдера настроенным, пока в auth.json есть запись; сбой
      // обновления токена в ходе роли он «подключённым» не снимает.
      if (status === "connected" && hasProviderAuthFailure(p.id)) status = "expired";
      let authType: "api_key" | "oauth" | null = null;
      try {
        authType =
          (rt.checkAuth(p.id) as unknown as { type?: "api_key" | "oauth" })
            ?.type ?? null;
      } catch {
        authType = null;
      }
      return {
        id: p.id,
        name: p.name,
        runtime_id: RUNTIME_ID_PI,
        status,
        authType,
        authMethods: providerAuthMethods(p),
        managedBy: "pi" as const,
        lastCheckedAt: now,
      };
    });
  },

  async connectProvider(
    provider: string,
    body: ConnectProviderInput,
  ): Promise<ProviderConnection> {
    const apiKey = body.apiKey?.trim();
    if (!apiKey) {
      throw new Error(`apiKey required for ${provider}`);
    }
    const rt = await getModelRuntime();

    // Штатный persistent credential mechanism Pi: ModelRuntime.login с
    // типом api_key. Провайдер сам запрашивает ключ через interaction.prompt
    // (нам ключ уже известен — отдаём его), а SDK пишет credential в свой
    // CredentialStore (auth.json) через modify(). Runtime setRuntimeApiKey
    // для этого НЕ годится: он in-memory и умирает с процессом (спека §8).
    await rt.login(provider, "api_key", {
      signal: new AbortController().signal,
      notify: () => {
        /* api_key flow не эмитит событий */
      },
      prompt: () => Promise.resolve(apiKey),
    } as never);

    const status = rt.getProviderAuthStatus(provider) as AuthStatus;
    if (!status.configured) {
      throw new Error(
        `api_key for ${provider} не сохранился: getProviderAuthStatus.configured=false`,
      );
    }
    const providerInfo = rt.getProvider(provider) as SdkProvider | undefined;
    return {
      id: provider,
      name: providerInfo?.name,
      runtime_id: RUNTIME_ID_PI,
      status: "connected",
      authType: "api_key",
      authMethods: providerInfo
        ? providerAuthMethods(providerInfo)
        : ["api_key"],
      managedBy: "pi",
      lastCheckedAt: new Date().toISOString(),
    };
  },

  async startAuthSession(provider: string): Promise<AuthSessionView> {
    const rt = await getModelRuntime();
    console.info(`provider-auth: запуск входа ${provider}`);
    const session = authSessionManager.startOAuth(provider, rt, async (credential) => {
      await storeBrokerOAuthCredential(provider, credential as any);
      clearProviderAuthFailure(provider);
      console.info(`provider-auth: вход ${provider} выполнен`);
    });
    console.info(`provider-auth: сессия входа ${provider} создана, статус ${session.status}`);
    return session.toView();
  },

  getAuthSession(id: string): AuthSessionView | null {
    return authSessionManager.get(id)?.toView() ?? null;
  },

  submitAuthInput(id: string, value: string): void {
    authSessionManager.submitInput(id, value);
  },

  cancelAuthSession(id: string): void {
    authSessionManager.cancel(id);
  },

  async startRun(input: StartRunInput): Promise<StartRunResult> {
    // 18.09.2026: startRun честно запускает выбранную model/provider через
    // официальный RpcClient. Возвращает реальный sessionId из
    // client.getState(). AgentRun завершается ТОЛЬКО по agent_settled.
    const task = db
      .prepare(
        `SELECT id, assignee_id, dispatched_role, role FROM tasks WHERE id = ?`,
      )
      .get(input.taskId) as
      | {
          id: string;
          assignee_id: string | null;
          dispatched_role: string | null;
          role: string | null;
        }
      | undefined;
    if (!task) {
      throw new Error(`task ${input.taskId} not found`);
    }

    const routing = loadRoleRouting();
    const role = task.dispatched_role ?? task.role ?? input.agentId;
    let provider = input.provider?.trim() || undefined;
    let model = input.model?.trim() || undefined;
    if (!model && role && (ROLE_NAMES as readonly string[]).includes(role)) {
      model = routing.models[role as RoleName];
    }
    if (!provider && model) {
      provider = providerOfModel(model);
    }

    // Модель обязана существовать в каталоге Pi. Различаем «Pi недоступен»
    // (RuntimeUnavailableError → 503) и «модели нет» (ModelNotAvailableError
    // → 422).
    const catalog = await loadModelCatalog();
    const match =
      catalog.find(
        (m) => m.id === model && (!provider || m.provider === provider),
      ) ?? catalog.find((m) => m.id === model);
    if (!match) {
      throw new ModelNotAvailableError(model ?? "(default)", provider ?? null);
    }
    provider = match.provider;
    model = match.id;

    const runId = `run_${crypto.randomUUID()}`;
    // Доступ роли к трекеру — пропуск, подписанный сервером, во временном
    // файле подключения (см. roleRunAccess.ts): ключи из хранилища не нужны.
    const mcpConfigPath = prepareRoleRunAccess(runId, role);
    const client = new RpcClient({
      cliPath: resolvePiCliPath(),
      cwd: input.cwd ?? process.cwd(),
      ...(mcpConfigPath
        ? {
            args: [
              "--mcp-config",
              mcpConfigPath,
              ...(await chatInstructionArgs(
                role,
                mcpConfigPath,
                "work",
                input.cwd ?? process.cwd(),
              )),
            ],
          }
        : {}),
      provider,
      model,
      // NODE_USE_ENV_PROXY=1 — без него Pi встроенный fetch игнорирует
      // HTTPS_PROXY и провайдеры отвечают 403 (гео-блок).
      env: { ...process.env, NODE_USE_ENV_PROXY: "1" },
    });

    // Один task = максимум один active Pi run: гасим предыдущий процесс.
    await cancelActiveRunsForTask(input.taskId);

    const executorId = resolveExecutorId(role, input.agentId);
    closeActiveAttempts(input.taskId);
    if (executorId) {
      try {
        createAttempt({
          runId,
          taskId: input.taskId,
          executorId,
          model,
          provider: provider ?? null,
          routingRole: (ROLE_NAMES as readonly string[]).includes(role)
            ? role
            : null,
        });
      } catch {
        /* attempt — не критично для запуска */
      }
    }
    // Снимок effective system prompt на старте попытки (дизайн §8):
    // если у роли есть override слоёв prompt/rules/local_policy — он
    // идёт в Pi через тот же путь, что и в inProcessRun. Здесь тот же
    // composeLayer(), чтобы UI и in-process показывали одну и ту же
    // effective-версию.
    if ((ROLE_NAMES as readonly string[]).includes(role)) {
      try {
        const composed = [
          composeLayer(role, "role.prompt")?.effective || "",
        ]
          .filter(Boolean)
          .join("\n\n");
        db.prepare(
          "UPDATE attempts SET system_prompt_snapshot = ? WHERE id = ?",
        ).run(composed, runId);
        db.prepare(
          "UPDATE tasks SET composed_prompt_snapshot = ? WHERE id = ?",
        ).run(composed, input.taskId);
      } catch {
        /* колонки ещё нет — после миграции 081 */
      }
    }
    try {
      db.prepare(
        `UPDATE tasks
            SET current_attempt_id = ?, agent_state = 'in_progress',
                agent_started_at = datetime('now'), updated_at = datetime('now')
          WHERE id = ?`,
      ).run(runId, input.taskId);
    } catch {
      /* ignore */
    }

    const run: ActiveRun = {
      runId,
      taskId: input.taskId,
      agentId: input.agentId,
      provider: provider ?? null,
      model,
      sessionId: null,
      client,
      startedAt: new Date().toISOString(),
      retrying: false,
      cancelled: false,
      lastTurn: null,
      settled: false,
      finish: Promise.resolve(),
      mcpConfigPath,
    };
    activeRuns.set(runId, run);
    const taskVisor = startVisorHook({
      runId,
      chatId: "",
      roleId: input.agentId,
      taskId: input.taskId,
      prompt: input.prompt,
      mode: "task",
    });
    taskVisors.set(runId, taskVisor);

    client.onEvent((event: JsonAgentSessionEvent) => {
      const e = event as unknown as { type: string; [k: string]: unknown };
      if (e.type === "session_start") {
        // Резервный источник sessionId, если getState() недоступен.
        const sid = (e as { sessionId?: string }).sessionId;
        if (typeof sid === "string" && sid && !run.sessionId) {
          run.sessionId = sid;
        }
        return;
      }
      if (e.type === "agent_settled") {
        const { outcome, reason } = resultStatus(run);
        void finalizeRun(run, outcome, reason);
        return;
      }
      // Всё остальное — активность, run не завершаем.
      taskVisor.observe(event);
      recordRunActivity(run, e);
    });

    try {
      await client.start();
      // sessionId берём через getState(), а не ждём session_start.
      try {
        const state = await client.getState();
        if (state?.sessionId) run.sessionId = state.sessionId;
        // Проверяем, что Pi реально поднял запрошенную модель.
        const actual = state?.model as
          { provider?: string; id?: string } | undefined;
        if (actual?.id) {
          run.model = actual.id;
          run.provider = actual.provider ?? run.provider;
          db.prepare(
            `UPDATE attempts SET model = ?, provider = ? WHERE id = ?`,
          ).run(run.model, run.provider, runId);
        }
      } catch {
        // getState упал — sessionId останется из session_start (если был).
      }
      if (run.sessionId) {
        try {
          db.prepare(`UPDATE attempts SET session_id = ? WHERE id = ?`).run(
            run.sessionId,
            runId,
          );
          db.prepare(
            `UPDATE tasks SET agent_session_id = ?, updated_at = datetime('now') WHERE id = ?`,
          ).run(run.sessionId, input.taskId);
        } catch {
          /* ignore */
        }
      }
      await client.prompt(input.prompt);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await finalizeRun(run, "failed", reason);
      throw new RuntimeUnavailableError(
        `Pi startRun failed for ${input.taskId}: ${reason}`,
      );
    }

    return {
      runId,
      sessionId: run.sessionId,
      status: "running",
    };
  },

  async sendMessage(_runId: string, _text: string): Promise<void> {
    throw new UnsupportedInFacadeError(
      "PiRuntimeAdapter.sendMessage() недоступен: диалог с запущенным " +
        "Pi-заходом ведётся через claim/message API карточки, а не через runtime.",
    );
  },

  async cancelRun(runId: string): Promise<void> {
    const run = activeRuns.get(runId);
    if (!run) {
      throw new UnsupportedInFacadeError(
        `PiRuntimeAdapter.cancelRun(${runId}): активный заход не найден. ` +
          "Отмена задачи — через /api/tasks/:id/cancel.",
      );
    }
    run.cancelled = true;
    try {
      await run.client.abort();
    } catch {
      /* процесс мог уже завершиться */
    }
    await finalizeRun(run, "cancelled", "cancelled");
  },

  async getRun(runId: string): Promise<AgentRun> {
    // runId — это id попытки (attempts.id), уникальный на каждый запуск.
    const attempt = db
      .prepare(
        `SELECT a.id, a.task_id, a.executor_id, a.model, a.provider,
                a.session_id, a.started_at, a.ended_at, a.outcome, a.reason,
                t.dispatched_role, t.assignee_id, t.agent_session_id AS task_session
           FROM attempts a
           JOIN tasks t ON t.id = a.task_id
          WHERE a.id = ?`,
      )
      .get(runId) as
      | {
          id: string;
          task_id: string;
          executor_id: string;
          model: string | null;
          provider: string | null;
          session_id: string | null;
          started_at: string;
          ended_at: string | null;
          outcome: string | null;
          reason: string | null;
          dispatched_role: string | null;
          assignee_id: string | null;
          task_session: string | null;
        }
      | undefined;

    if (attempt) {
      return {
        id: attempt.id,
        task_id: attempt.task_id,
        agent_id: attempt.dispatched_role ?? attempt.assignee_id ?? "",
        runtime_id: RUNTIME_ID_PI,
        provider: attempt.provider,
        model: attempt.model,
        session_id: attempt.session_id ?? attempt.task_session,
        status:
          mapAttemptStatus(attempt as AttemptRow) === "running"
            ? "running"
            : mapAttemptStatus(attempt as AttemptRow) === "cancelled"
              ? "cancelled"
              : mapAttemptStatus(attempt as AttemptRow) === "failed"
                ? "failed"
                : "completed",
        started_at: attempt.started_at,
        finished_at: attempt.ended_at,
        stop_reason: attempt.reason,
        attempts: attemptsForTask(attempt.task_id),
      };
    }

    // Обратная совместимость: раньше runId был taskId. Планировщик/UI могли
    // звать getRun(taskId).
    const task = db
      .prepare(
        `SELECT id, assignee_id, dispatched_role, agent_session_id,
                agent_started_at, agent_finished_at, stop_reason, agent_state
           FROM tasks WHERE id = ?`,
      )
      .get(runId) as
      | {
          id: string;
          assignee_id: string | null;
          dispatched_role: string | null;
          agent_session_id: string | null;
          agent_started_at: string | null;
          agent_finished_at: string | null;
          stop_reason: string | null;
          agent_state: string | null;
        }
      | undefined;
    if (!task) {
      throw new Error(`AgentRun ${runId}: не найдена ни попытка, ни задача`);
    }
    return {
      id: `run_${task.id}`,
      task_id: task.id,
      agent_id: task.dispatched_role ?? task.assignee_id ?? "",
      runtime_id: RUNTIME_ID_PI,
      provider: null,
      model: null,
      session_id: task.agent_session_id,
      status:
        task.agent_state === "in_progress"
          ? "running"
          : task.agent_state === "review"
            ? "completed"
            : task.agent_state === "blocked"
              ? "failed"
              : "queued",
      started_at: task.agent_started_at ?? new Date().toISOString(),
      finished_at: task.agent_finished_at,
      stop_reason: task.stop_reason,
      attempts: attemptsForTask(task.id),
    };
  },
};

/** Множество id моделей из полного каталога Pi. Используется для валидации
 *  routing: несуществующая модель → 422, недоступный Pi → 503 (ловит роут). */
export async function getAvailableModelIds(): Promise<Set<string>> {
  const catalog = await loadModelCatalog();
  return new Set(catalog.map((m) => m.id));
}

/** Проверяет, что модель есть в каталоге Pi. Принимает и «голый» id (`MiniMax-M3`), и ссылку
 *  `провайдер/модель` (`opencode-go/deepseek-v4.1-flash`): именно так маршруты ролей хранят модели
 *  не-основных провайдеров, иначе провайдер угадывался бы по имени и выходил MiniMax. */
export async function modelExists(ref: string): Promise<boolean> {
  const value = ref.trim();
  const catalog = await loadModelCatalog();
  if (catalog.some((m) => m.id === value)) return true;
  const slash = value.indexOf("/");
  if (slash <= 0) return false;
  const provider = value.slice(0, slash);
  const id = value.slice(slash + 1);
  return catalog.some((m) => m.provider === provider && m.id === id);
}

// ===== Живая онлайн-сессия Пи для чата (Этап 2 плана от 21.09.2026) =====
//
// Та же машинерия, что у startRun (RpcClient, провайдер/модель из routing,
// валидация каталога), но БЕЗ taskId/attempt/claim/agent_state. Никаких
// попыток в attempts, никаких правок tasks.agent_state, никакой аренды.
// Онлайн-сессия Пи живёт параллельно карточкам: карточка про свой путь
// (claim→heartbeat→review), чат про свой (чат→чат→чат). Это и есть
// «изоляция» из требований плана.
//
// Состояние сессии — в chat_sessions (chat_id, role_id) → pi_session_id,
// одна строка на пару. In-memory `activeChatRuns` — только рантайм-лок,
// чтобы не словить гонку «два сообщения подряд на одну пару». После
// рестарта процесса карта пуста, но sessionId в таблице сохраняется и
// следующее сообщение продолжает контекст.

/** Аргументы старта живой сессии Пи в чате. Никакого taskId — чат живёт
 *  отдельной осью, карточки и аренда остаются нетронутыми. */
import { hasFreshAnswer, type AssistantMark } from "../chat-core/context/freshAnswer.js";
import { turnAnswer } from "../chat-core/context/turnAnswer.js";
import { maybeDistillEssence } from "./essenceBatch.js";

/** Отметка «что модель уже успела сказать в этой сессии» (владелец 01.12.2026).
 *  Нужна, чтобы отличить ответ этого хода от прежнего: без неё при ходе без
 *  нового ответа в чат ложилась копия прошлого (три одинаковых сообщения
 *  в чате 8b8c2624 за 30.11.2026). */
function assistantMark(session: any): AssistantMark | null {
  const messages = session?.state?.messages;
  // Измерять нечем — не выдумываем: ход идёт прежней дорогой (так работают
  // прогоны с подменённой сессией и рантаймы без состояния сообщений).
  if (!Array.isArray(messages)) return null;
  let count = 0;
  let lastKey: string | null = null;
  for (const message of messages) {
    if (message?.role !== "assistant") continue;
    count++;
    lastKey = String(message?.id ?? message?.timestamp ?? count);
  }
  return { count, lastKey };
}

export interface StartChatRunInput {
  /** Durable queue row id, distinct from the triggering chat message id. */
  deliveryId?: string;
  /** Working directory resolved before starting this turn. Null explicitly uses the session folder. */
  assignedWorkspace?: ChatWorkspaceDir | null;
  /** Навыки, реально подключённые к ходу: имя папки и русский заголовок.
   *  Нужны, чтобы владелец видел, чем роль пользуется (см. SavedSteps.skills). */
  onSkills?: (skills: Array<{ name: string; title: string }>) => void;
  /** Settles after the visible reply is persisted, never merely on SDK completion. */
  deliveryOutcome?: Promise<boolean>;
  mode?: ChatWorkMode;
  workRoute?: import("../lib/jevAssist.js").ChatRoute;
  goalId?: string;
  /** Fix presentation only; do not start a goal step or close plan items. */
  goalFormatRetryOnly?: boolean;
  /** Server-generated format correction, scoped to this ordinary Pi retry. */
  transientFormatRetry?: boolean;
  chatId: string;
  messageId?: string;
  role: RoleName;
  /** Owner-only pilot: send only this text to the native Hermes gateway. */
  hermesNativeText?: string;
  /** id ролевой учётки (role_<role>) — будет автором сообщения-ответа. */
  roleId: string;
  prompt: string;
  /** Модель, выбранная в окне ввода на этот ход; не задана — модель роли. */
  model?: string;
  thinkingLevel?: string;
  /** Сохранённый ранее pi_session_id — продолжит ту же сессию. Если
   *  null/undefined — стартует новую. */
  sessionId?: string | null;
  /** Общий потолок на один ход (у Помощника — время работы без ожидания владельца). По умолчанию 30 минут.
   *  Обрывает ход раньше не он, а тишина — см. idleMs. */
  timeoutMs?: number;
  /** Сколько роль может молчать (ни одного события рантайма), прежде чем
   *  ход оборвётся. По умолчанию 3 минуты. Пока идёт вызов инструмента
   *  (длинная команда, сборка), тишина не считается — такой ход ограничен
   *  только общим потолком. */
  idleMs?: number;
  /** Сырые события рантайма хода — для живого хода в окне чата
   *  (chatLiveTurn.ts). Необязательный. */
  onEvent?: (event: unknown) => void;
  /** Вызывается на каждом начале использования инструмента в ходе — для
   *  живой ленты «что роль делает сейчас» в чате (owner UI). Необязательный:
   *  вызовы без колбэка (если такие появятся) работают как раньше. */
  onStep?: (tool: string) => void;
  /** Режим «Цель»: промежуточный ответ роли между ходами — сервер кладёт его в чат. */
  onGoalProgress?: (text: string) => void;
  /** Только сжать сохранённую сессию (кнопка «Сжать»), без хода роли. */
  compactOnly?: boolean;
  /** Ход идёт внутри дочерней сессии вызова роли (type='child'): глубина вызова
   *  равна единице, поэтому инструменты вызова и уточнения роли ребёнку не
   *  выдаются. Признак передаётся явно из roleCallTool, а не угадывается. */
  roleCallChild?: boolean;
  /** Чистый тред: сохранить pi_session_id вне chat_sessions (в sessions). */
  saveSessionId?: (sessionId: string) => void;
}

/** Результат одного захода онлайн-сессии: runId живёт в логах, sessionId
 *  сохраняется в chat_sessions, text — ответ ассистента для укладки в
 *  chat_messages (может быть пустой строкой — это легитимный ответ). */
export interface StartChatRunResult {
  runId: string;
  sessionId: string | null;
  text: string;
  /** Ответ поднят служебной подсказкой сторожа (не владельцем) и после неё
   *  роль ничего не делала: в ленте это служебная строка, не ответ (владелец 16.11.2026). */
  workNotice?: string;
  serviceTurn?: boolean;
  /** Появился ли в этом ходе новый ответ модели. `false` — модель ничего не
   *  написала, и прежний ответ повторять нельзя (владелец 01.12.2026). */
  freshAnswer?: boolean;
  readEvidence?:SessionReadEvidence;
}

/** Активная онлайн-сессия чата. Только рантайм-лок; источник правды
 *  по sessionId — таблица chat_sessions. */
interface ActiveChatRun {
  runId: string;
  chatId: string;
  role: RoleName;
  roleId: string;
  /** Прервать ход: сессия Pi внутри сервера (`session.abort`). */
  abort: () => Promise<void>;
  /** Дождаться фактической остановки хода (`session.waitForIdle`).
   *  `abort()` просит остановиться; `waitForIdle` — дождаться, пока
   *  выполняемое действие действительно завершилось. Без него «остановленный»
   *  ход может ещё секунду-другую работать в фоне. */
  waitIdle?: () => Promise<void>;
  /** Дождаться самого конца хода: журнал сессии закрыт (`session.dispose`),
   *  замок роли снят. Нужен «Стопу»: пока ход не закончил запись, снимать
   *  замок нельзя (ревью 19.11.2026). */
  finished: Promise<void>;
  startedAt: string;
  cancelled: boolean;
}

const activeChatRuns = new Map<string, ActiveChatRun>();

/** Стандартные лимиты на одну онлайн-сессию. Документированы как константы,
 *  чтобы тесты могли на них опереться, а продакшен подменить через
 *  переменные окружения при росте нагрузки. */
//
// Владелец 27.09.2026: прежние «60 секунд на весь ход» обрывали роль посреди
// работы (в журнале — «Timeout collecting events» у Помощника владельца и QA), причём
// молча. Теперь ход живёт, пока роль что-то делает: обрыв — только по
// тишине (idle) или по общему потолку (ceiling), и о нём пишется в чат.
// Сторож тишины ВЫКЛЮЧЕН по умолчанию (0) — владелец 12.10.2026: «если
// агент долго занимается, его вырубает с чата… такой инструмент здесь
// точно не нужен». Живой пример: 11.10 23:16 в чат упало «Остановил ход:
// 3 мин не было никаких действий», хотя роль работала. Тишина в чате
// неотличима от работы: пока идёт долгий вызов инструмента или модель
// думает, событий может не быть минутами. Общий потолок CEILING (30 мин)
// остаётся единственной границей — он ловит и зависшие ходы, но не
// мешает длинной работе. Вернуть сторож можно переменной окружения
// TASKFLOW_CHAT_RUN_IDLE_MS, если понадобится.
export const CHAT_RUN_IDLE_MS = 0;
export const CHAT_RUN_CEILING_MS = 30 * 60_000;

function resolveChatRunTimeout(override?: number): number {
  // Явный 0 — «без потолка»: ход идёт, пока модель не закончит или пока
  // владелец не остановит (дочерняя сессия, карточки 11.11.2026).
  if (override === 0) return 0;
  const raw =
    override && override > 0
      ? override
      : Number(process.env.TASKFLOW_CHAT_RUN_TIMEOUT_MS) || CHAT_RUN_CEILING_MS;
  return Math.min(raw, CHAT_RUN_CEILING_MS);
}

/** 0 — сторож тишины выключен (дефолт), см. CHAT_RUN_IDLE_MS. */
function resolveChatRunIdle(override?: number): number {
  if (override && override > 0) return override;
  const raw = process.env.TASKFLOW_CHAT_RUN_IDLE_MS;
  if (raw === undefined || raw === "") return CHAT_RUN_IDLE_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : CHAT_RUN_IDLE_MS;
}

/** Ход оборван сторожем: code = CHAT_RUN_IDLE (тишина) или
 *  CHAT_RUN_CEILING (общий потолок). limitMs — сработавший предел. */
export class ChatRunTimeoutError extends Error {
  readonly code: "CHAT_RUN_IDLE" | "CHAT_RUN_CEILING";
  readonly limitMs: number;
  constructor(code: "CHAT_RUN_IDLE" | "CHAT_RUN_CEILING", limitMs: number) {
    super(
      code === "CHAT_RUN_IDLE"
        ? `ход роли оборван: ${limitMs} мс без событий`
        : `ход роли оборван: превышен потолок ${limitMs} мс`,
    );
    this.name = "ChatRunTimeoutError";
    this.code = code;
    this.limitMs = limitMs;
  }
}

/** Снять все активные онлайн-сессии Пи — единственная «глобальная» кнопка.
 *  Нужна для тестов и для аварийной остановки; в проде процесс один и
 *  сервис не перезапускают ради одного чата. */
/** Сколько «Стоп» ждёт закрытия журнала сессии, прежде чем вернуть управление. */
const CHAT_STOP_WAIT_MS = 15_000;

/** Потолок «Стопа» целиком: abort + waitForIdle + dispose. Меняется в тестах. */
function chatStopWaitMs(): number {
  const configured = Number(process.env.TASKFLOW_CHAT_STOP_WAIT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : CHAT_STOP_WAIT_MS;
}

/** Сколько ход пережидает короткую правку журнала контекста (удаление
 *  сообщения), прежде чем ответить CHAT_RUN_BUSY. */
const CHAT_CONTEXT_EDIT_WAIT_MS = 10_000;

export async function stopAllChatRuns(): Promise<void> {
  const runs = [...activeChatRuns.values()];
  for (const run of runs) {
    run.cancelled = true;
    try {
      await run.abort();
    } catch {
      /* процесс мог уже завершиться */
    }
    // Замок отпускает сам ход после закрытия журнала (ревью 19.11.2026): если
    // снять его здесь, отложенная правка контекста успеет записать
    // `context_edit` в старый лист, и правка уйдёт в ветку-сестру.
    await waitAtMost(
      (async () => {
        try {
          await run.waitIdle?.();
        } catch {
          /* ход мог завершиться сам */
        }
        await waitChatRunFinished(run);
      })(),
      chatStopWaitMs(),
    );
  }
  activeChatRuns.clear();
}

/** Дождаться конца хода с потолком: залипший cleanup не должен вешать вызов. */
function waitChatRunFinished(run: ActiveChatRun): Promise<void> {
  return Promise.race([
    run.finished,
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, chatStopWaitMs());
      (timer as any).unref?.();
    }),
  ]);
}

/** Дождаться работы не дольше `ms`. `false` — потолок вышел, работа осталась
 *  в фоне и дочистится сама. */
function waitAtMost(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(1, ms));
    (timer as any).unref?.();
  });
  return Promise.race([
    work.then(
      () => true,
      () => true,
    ),
    limit,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Живая онлайн-сессия Пи в чате. Не трогает attempts/tasks/agent_state;
 *  ответ сохраняется в chat_messages отдельно (вызывающей стороной —
 *  routes/chats.ts), здесь только RpcClient, валидация и сохранение
 *  pi_session_id в chat_sessions.
 *
 *  Жизненный цикл:
 *    1. Захватываем слот (chat, role) — если уже занят, ошибка «живая
 *       сессия уже идёт», без ожидания: параллельный ход для одной роли в
 *       одном чате не нужен и будет просто дороже по токенам.
 *    2. Валидируем роль и модель в каталоге (тот же путь, что у startRun).
 *    3. Поднимаем RpcClient: если есть сохранённый sessionId — передаём
 *       `--session-id` через args, иначе Pi создаст сессию сам и отдаст
 *       id через getState().
 *    4. Шлём promptAndWait(prompt, timeoutMs): один ответ на одно
 *       сообщение. timeoutMs ограничивает общий wall-time; Pi сам
 *       следит за retry/compaction, наш потолок — сверху.
 *    5. Достаём финальный текст через getLastAssistantText (Pi хранит
 *       свою историю сообщений и возвращает последний assistant turn).
 *    6. Апсёртим sessionId в chat_sessions, отдаём результат.
 *    7. Освобождаем слот в любом исходе (finally) — чтобы ошибка одного
 *       хода не подвешивала дальнейшие. */
/** Описание работы чата для подбора навыков (владелец 19.11.2026): тот же
 *  набор полей, что карточный путь передаёт загрузчику
 *  (`createTaskResourceLoader`). С `work = undefined` отбор
 *  `selectSkillsByJev` не вызывался вовсе, и в чате подключались все навыки
 *  роли. Тема чата — как заголовок карточки, текущее сообщение владельца —
 *  как описание. */
export function chatWorkForSkills(chatId: string, prompt: string): { title: string; description: string | null } {
  const row = db.prepare("SELECT title FROM chats WHERE id = ?").get(chatId) as { title: string | null } | undefined;
  const title = (row?.title ?? "").trim();
  const text = prompt.trim();
  return { title: title || "Чат роли", description: text || null };
}


function persistChatRunSession(input: StartChatRunInput, sessionId: string): void {
  if (input.saveSessionId) {
    input.saveSessionId(sessionId);
    return;
  }
  upsertChatSession(
    input.chatId,
    input.roleId,
    sessionId,
    currentChatGeneration(input.chatId, input.roleId),
  );
}

export async function startChatRun(input: StartChatRunInput): Promise<StartChatRunResult> {
  return withoutOwnerWaitClock(()=>startChatRunUnbound(input));
}

async function startChatRunUnbound(input: StartChatRunInput): Promise<StartChatRunResult> {
  // A fresh goal requires identity from the chat route, not a trailing line
  // written by the model. Formatting a saved answer remains a one-shot call.
  if (input.mode === "goal" && !input.compactOnly && !input.goalFormatRetryOnly &&
      (!input.goalId || !input.messageId)) throw chatRunCancelledError();
  const generation=currentChatGeneration(input.chatId,input.roleId);
  let attempt=input;
  // Each item may reset once. The durable item entry prevents another reset
  // for that item, even across server restarts or later owner messages.
  for(;;){
    try { return await startChatRunOnce(attempt); }
    catch(error){
      if((error as {code?:string}).code!=="CHAT_ACTION_CONTINUE")throw error;
      if(currentChatGeneration(input.chatId,input.roleId)!==generation)throw chatRunCancelledError();
      const continuation=budgetContinuationPrompt(input.chatId,input.roleId);
      if(!continuation)throw chatRunCancelledError();
      attempt={...input,sessionId:undefined,prompt:continuation+"\n\nИсходный контекст поручения:\n"+input.prompt};
    }
  }
}

async function startChatRunOnce(
  input: StartChatRunInput,
  planAtStart = readChatWorkPlan(input.chatId, input.roleId),
): Promise<StartChatRunResult> {
  const generationAtStart = currentChatGeneration(input.chatId, input.roleId);
  const closeFence = {
    deliveryId: input.deliveryId ?? chatDeliveryRow(input.chatId, input.roleId, input.messageId)?.delivery_id,
    sessionGeneration: generationAtStart,
    ...(planAtStart ? { currentItemId: chatPlanViewOf(planAtStart).current_item_id } : {}),
  };
  const role: RoleName = input.role;
  const remoteState=remoteThreadState();
  const remotePlacement=remoteState?.placement(input.chatId)??null;
  if(remoteState?.getDraft(input.chatId))throw Error("Первое сообщение удалённого треда пока не принято.");
  if(remotePlacement&&(!remoteThreadPilotEnabled()||role!=="secretary"||!ordinaryRoleThread(input.chatId,input.roleId)||
     input.roleCallChild||input.transientFormatRetry||input.saveSessionId||
     input.hermesNativeText!==undefined||externalRuntime(role)))
    throw Error("Действие не поддерживается выбранной удалённой средой. Запуск на ВМ запрещён.");
  // Журнал смысла (владелец 02.12.2026): раз в 3–5 ходов — один вызов
  // локальной модели по новым сообщениям. Фоном: ход роли его не ждёт.
  void maybeDistillEssence({ chatId: input.chatId, role: String(role) });
  if (!(ROLE_NAMES as readonly string[]).includes(role)) {
    throw new Error(`startChatRun: неизвестная роль «${role}»`);
  }
  if (!acquireChatRoleLock(input.chatId, input.roleId)) {
    // Тот же замок на секунды берёт правка журнала контекста (удаление
    // сообщения). Ход пережидает её, а не отвечает молчанием: иначе
    // возобновлённый ход и правка писали бы в один журнал параллельно
    // (ревью 19.11.2026).
    if (isChatContextEditInProgress(input.chatId, input.roleId)) {
      await waitChatContextEditEnd(input.chatId, input.roleId, CHAT_CONTEXT_EDIT_WAIT_MS);
    }
    if (!acquireChatRoleLock(input.chatId, input.roleId)) {
      // code = CHAT_RUN_BUSY: ход этой роли в этом чате уже идёт и ответит
      // сам — вызывающая сторона молчит, а не пишет в чат об ошибке.
      throw Object.assign(
        new Error(
          `startChatRun: для пары (chat=${input.chatId}, role=${input.roleId}) ` +
            `уже идёт живая сессия — дождитесь ответа или отмените её`,
        ),
        { code: "CHAT_RUN_BUSY" },
      );
    }
  }

  const runId = makeChatRunId();
  // Трассировка хода (владелец 07.12.2026, Langfuse): выключена по умолчанию —
  // без LANGFUSE_ENABLED=1 startTurnTrace возвращает null и никуда не ходит.
  // Паспорт хода — в атрибутах корневого спана: роль, модель, режим, план.
  let turnTrace: TurnTrace | null = null;
  try {
    const planView = planAtStart ? chatPlanViewOf(planAtStart) : null;
    turnTrace = startTurnTrace({
      runId,
      chatId: input.chatId,
      role,
      model: input.model ?? null,
      mode: input.mode ?? "work",
      prompt: input.prompt,
    });
    if (turnTrace) {
      turnTrace.attribute("taskflow.has_plan", Boolean(planAtStart));
      turnTrace.attribute("taskflow.plan_items", planView ? planView.items.length : 0);
      turnTrace.attribute("taskflow.role_call_child", input.roleCallChild === true);
      registerTurnTrace(input.chatId, input.roleId, turnTrace);
    }
  } catch (traceError) {
    // Трассировка — украшение: её сбой не должен ронять ход.
    console.warn("[langfuse] трейс хода не открыт:", traceError instanceof Error ? traceError.message : String(traceError));
    turnTrace = null;
  }
  /** Закрыть трейс хода: снимаем с реестра и отправляем пакет. Не бросает. */
  const closeTurnTrace = (errorText: string | null): void => {
    if (!turnTrace) return;
    const trace = turnTrace;
    turnTrace = null;
    unregisterTurnTrace(input.chatId, input.roleId);
    try {
      trace.attribute("taskflow.status", errorText ? "error" : "ok");
      if (errorText) trace.attribute("taskflow.error", errorText.slice(0, 500));
      trace.end({ status: errorText ? "error" : "ok", error: errorText }).catch(() => {});
    } catch (traceError) {
      console.warn("[langfuse] трейс хода не закрыт:", traceError instanceof Error ? traceError.message : String(traceError));
    }
  };
  const visor: VisorHook = startVisorHook({
    runId,
    chatId: input.chatId,
    roleId: input.roleId,
    taskId: null,
    prompt: input.prompt,
    mode: "chat",
  });
  const emitEvent = (event: unknown): void => {
    visor.observe(event);
    input.onEvent?.(event);
  };
  // Ход закончился = сессия закрыта и замок снят. Обещание живёт от старта до
  // внешнего finally: «Стоп» ждёт его, а не отпускает замок раньше времени.
  let markRunFinished: () => void = () => {};
  const runFinished = new Promise<void>((resolve) => {
    markRunFinished = resolve;
  });
  // Коммиты хода привязываем к сообщению-триггеру: тот же ключ знает маршрут
  // чата, когда сохраняет ответ роли (routes/chats.ts).
  const commitTurnId = `chat:${input.messageId}`;
  beginTurnCommits(commitTurnId, { chatId: input.chatId, taskId: null });

  if (input.hermesNativeText !== undefined && hermesPilotEnabled(input.chatId, role) && input.messageId) {
    const controller = new AbortController();
    const run: ActiveChatRun = {
      runId, chatId: input.chatId, role, roleId: input.roleId,
      abort: async () => { controller.abort(); },
      waitIdle: async () => {},
      finished: runFinished, startedAt: new Date().toISOString(), cancelled: false,
    };
    activeChatRuns.set(runId, run);
    let errorText: string | null = null;
    try {
      const seenTools = new Set<string>();
      const finishedTools = new Set<string>();
      const contextSession = activeSessionIdOf(input.chatId) ?? input.chatId;
      const result = await nativeHermesTurn({
        key: hermesPilotKey(input.chatId, contextSession),
        messageId: input.messageId, text: input.hermesNativeText, signal: controller.signal,
        modelOverride: await resolveHermesModelSelection(input.model),
        onDelta: delta => input.onEvent?.({ type:"message_update", assistantMessageEvent:{ type:"text_delta", delta } }),
        // A public lifecycle event, not an internal TaskFlow execution: don't
        // run TaskFlow tool guards or copy the raw argument/output data.
        onTool: ({id,name,state,label,specific}) => {
          if (finishedTools.has(id)) return;
          if (!seenTools.has(id)) {
            seenTools.add(id);
            input.onEvent?.({type:"message_update",assistantMessageEvent:{type:"toolcall_start",id,toolName:name,publicToolDescription:label}});
            if (state === "running") input.onStep?.(name);
          }
          if (state !== "running") {
            if(specific) input.onEvent?.({type:"public_tool_description",toolCallId:id,publicToolDescription:label});
            finishedTools.add(id);
            input.onEvent?.({type:"tool_execution_end",toolCallId:id,toolName:name,isError:state==="error"});
          }
        },
        onInterim: text => input.onEvent?.({type:"hermes_public_comment",text}),
        onApproval:(request,respond)=>presentHermesApproval(input.chatId,input.roleId,request,respond),
      });
      if (result.context) recordHermesChatContext(input.chatId,input.roleId,contextSession,result.sessionId,result.context);
      return { runId, ...result };
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
      if (run.cancelled) throw chatRunCancelledError();
      throw error;
    } finally {
      activeChatRuns.delete(runId);
      closeTurnTrace(errorText);
      visor.finish();
      visor.stop();
      releaseChatRoleLock(input.chatId, input.roleId);
      markRunFinished();
    }
  }

  if (externalRuntime(role)) {
    // У внешнего агента свой рантайм: трейс закрывается здесь же, иначе он
    // остался бы в реестре навсегда.
    let externalError: string | null = null;
    try {
      return await runExternalChat(input, runId);
    } catch (error) {
      externalError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      closeTurnTrace(externalError);
      visor.finish();
      visor.stop();
      releaseChatRoleLock(input.chatId, input.roleId);
    }
  }

  const preparation = new ChatPreparationDeadline();
  /** Текст ошибки хода — только для атрибутов трейса; сам ход её пробрасывает. */
  let lastTurnError: string | null = null;
  let goalRun: ReturnType<typeof goalAttempt> = null;
  try {
    if (input.goalId && input.messageId) {
      goalRun = goalAttempt(input.chatId,input.roleId,input.goalId,input.messageId,getSetting("chat_goal_max_turns"));
      if (!goalRun) throw chatRunCancelledError();
    }
    // Модель/провайдер берём из routing роли — ровно как в startRun.
    // Различие: input.provider/model не предусмотрены, чат ходит всегда
    // на «своей» для роли модели (маркировка роли и есть намерение).
    const routing = loadRoleRouting();
    const model = routing.models[role];
    const provider = providerOfModel(model);

    const catalog = await preparation.wait(loadModelCatalog());
    // «opencode-go/deepseek-…» в каталоге Pi лежит как id «deepseek-…» +
    // provider «opencode-go»: без разбора ссылки модели с префиксом в чате
    // не находились никогда — ни основная, ни запасные (20.10.2026).
    const findInCatalog = (id: string) =>
      // Явный выбор «провайдер/модель» не подменяется моделью с тем же
      // именем у другого провайдера (карточка e11eae7a, пункт 1).
      resolveCatalogModel(catalog as any, id, providerOfModel(model));
    // Владелец 12.10.2026: «у нас должен был быть настроен запасной провайдер…
    // лимиты кончились и не переключаются». ХОД ЧАТА вообще не смотрел на
    // цепочку: бралась только основная модель роли, поэтому в чате не
    // переключался НИКТО — ни Помощник владельца (у которого цепочка была настроена),
    // ни кто-либо ещё. `pickFailoverModel` живёт в ветке шагов задачи и в чат
    // не заходит. Теперь идём по цепочке [основная, ...запасные] и берём
    // первую модель, чей провайдер сейчас не помечен как упёршийся в лимит.
    // Выбор в окне ввода чата — первым в цепочке (только на этот ход).
    const chain = [
      input.model,
      model,
      ...(routing.fallbacks[role] ?? []),
    ].filter(Boolean) as string[];
    // Явный выбор владельца в этом ходе главнее отметки лимита: если он
    // указал модель, пробуем её первой, а отметку учитываем только для
    // запасных (владелец 08.12.2026: «что я выбрал, пусть будет главным»).
    const explicit = input.model ? findInCatalog(input.model) : null;
    const match = explicit ?? chain
      .map(findInCatalog)
      .find((m): m is NonNullable<typeof m> => {
        // Провайдер — из каталога: по голому id «deepseek-…» угадывался
        // minimax, и его лимит отбрасывал модели чужих провайдеров.
        return !!m && providerAvailable(m.provider);
      });
    if (!match) {
      throw new ModelNotAvailableError(model, provider);
    }
    const resolvedProvider = match.provider;
    const resolvedModel = match.id;

    if(remotePlacement){
      const deliveryId=closeFence.deliveryId??(input.compactOnly?"remote-compact:"+runId:undefined);
      const messageId=input.messageId??(input.compactOnly?deliveryId:undefined);
      if(!messageId||!deliveryId)throw Error("Нет долговечной доставки удалённого сообщения.");
      const runtime=await preparation.wait(getModelRuntime());
      const piModel=runtime.getModel(resolvedProvider,resolvedModel);
      if(!piModel)throw new ModelNotAvailableError(model,provider);
      const roleFiles=requireRoleFilePrompt(role,Boolean(goalRun));
      const behaviorPrompt=enabledWorkflowPrompt(input.chatId);
      const systemPrompt=Object.values(roleFiles.sections).filter(Boolean).join("\n\n")+(behaviorPrompt?"\n\n"+behaviorPrompt:"");
      const controller=new AbortController();
      const run:ActiveChatRun={runId,chatId:input.chatId,role,roleId:input.roleId,
        abort:async()=>{controller.abort();},waitIdle:async()=>{},finished:runFinished,startedAt:new Date().toISOString(),cancelled:false};
      activeChatRuns.set(runId,run);
      let ceilingError:ChatRunTimeoutError|undefined;
      const limit=resolveChatRunTimeout(input.timeoutMs);
      const ceiling=new ActiveTurnCeiling(limit,()=>{ceilingError=new ChatRunTimeoutError("CHAT_RUN_CEILING",limit);controller.abort();});
      try{
        const thinking=(await validateChatThinking(piModel,input.thinkingLevel))??resolveThinkingLevel(piModel,role);
        let remotePrompt=input.prompt;
        if(goalRun){
          if(!goalRun.begin())throw chatRunCancelledError();
          remotePrompt+="\n\n"+goalRun.prompt();
        }
        const goal=goalRun?{tool:goalRun.tool,next:(answer:string)=>{
          const text=stripGoalMark(answer.trim());
          if(!goalRun!.finish(text))return null;
          if(text)input.onGoalProgress?.(text);
          return goalRun!.begin()?goalRun!.prompt(true):null;
        }}:undefined;
        const remoteRun=()=>runRemoteAssistantTurn({placement:remotePlacement,chatId:input.chatId,roleId:input.roleId,
          messageId,deliveryId,generation:generationAtStart,runId,
          sessionId:input.sessionId??null,prompt:remotePrompt,systemPrompt,model:piModel,runtime,mode:input.mode??"work",goal,manualCompact:!!input.compactOnly,
          thinking:thinking==="off"?undefined:thinking??undefined,
          signal:controller.signal,activeCeiling:ceiling,onEvent:emitEvent,onStep:input.onStep,onSession:id=>{
            if(currentChatGeneration(input.chatId,input.roleId)!==generationAtStart)throw chatRunCancelledError();
            persistChatRunSession(input,id);
          }});
        const result=await (input.compactOnly?withChatModelRequestScope({chatId:input.chatId,messageId,role},remoteRun):remoteRun());
        if(run.cancelled||controller.signal.aborted)throw chatRunCancelledError();
        const backgroundPending=backgroundJobs().list({role}).some(job=>job.chatId===input.chatId&&
          (job.state==="queued"||job.state==="running"||Boolean(db.prepare("SELECT 1 FROM chat_message_queue WHERE chat_id=? AND role_id=? AND delivery_id=? AND status IN ('pending','picked')").get(input.chatId,input.roleId,"bg:"+job.id))));
        if(!input.compactOnly&&input.mode!=="plan"&&!goalRun&&!input.goalFormatRetryOnly&&!backgroundPending)ensurePlanItemClosed(input.chatId,input.roleId,closeFence);
        return {runId,sessionId:result.sessionId,text:result.text,freshAnswer:!input.compactOnly};
      }catch(error){if(run.cancelled)throw chatRunCancelledError();if(ceilingError)throw ceilingError;if(controller.signal.aborted)throw chatRunCancelledError();throw error;}
      finally{ceiling.dispose();activeChatRuns.delete(runId);}
    }

    // Ход чата — внутри сервера (владелец 02.10.2026: «у нас всё должно быть
    // на сервере»). Раньше здесь поднимался отдельный процесс Pi с
    // `--mcp-config`, а тот — `mcp_server.py`; после `--no-extensions` флаг
    // стал неизвестен, и чаты легли. Теперь та же сессия Pi живёт в процессе
    // сервера, инструменты трекера — прямые вызовы маршрутов от имени роли.
    const home = ensureRoleHome(role);
    // Выбранная папка сохраняется; по умолчанию у каждой переписки своя cwd.
    const chatWorkspace = input.assignedWorkspace === undefined
      ? resolveChatWorkspace(input.chatId, input.messageId) : input.assignedWorkspace;
    // Папка своя у каждой сессии (§9): корневая сессия треда держит
    // историческую папку по chat_id, ветка и child — свою.
    const activeSession = activeSessionIdOf(input.chatId);
    const historyStart = input.saveSessionId ? cleanThreadHistoryStart(input.chatId) : 0;
    const sessionKey = historyStart > 0
      ? `fresh-${historyStart}`
      : activeSession ? sessionWorkspaceKey(input.chatId, activeSession) : input.chatId;
    const cwd = chatWorkspace?.cwd ?? chatSessionCwd(role, input.chatId, sessionKey);
    const mode: ChatWorkMode = input.mode ?? "work";
    // Owner's ordinary Assistant thread always uses the selected local folder
    // (or that session's own files). No old hub fallback on a failed selection.
    const scopePilot = role==="secretary" && assistantExecutionThread(input.chatId,input.roleId) &&
      (process.env.TASKFLOW_SCOPED_ASSISTANT_CHAT_ID===input.chatId || process.env.TASKFLOW_SCOPED_ASSISTANT_CHAT_ID==="*");
    let scopedTask:Awaited<ReturnType<typeof createScopedAssistantTask>>|undefined;
    if(scopePilot && !input.compactOnly){
      if(!input.messageId)throw Error("Инструменты Помощника доступны по поручению владельца.");
      if(!chatWorkspace && input.assignedWorkspace===undefined && chatWorkspaceName(input.chatId))
        throw Error("Выбранная рабочая папка недоступна. Выбери доступную папку; старый хаб отключён.");
      const resumed=scopeForAnswerMessage(input.chatId,input.roleId,input.messageId);
      const root=chatWorkspace?.cwd??prepareChatWorkspace(role,input.chatId,sessionKey);
      const baseRevision=await selectedScopeRevision(resumed?.proposal.context.root??root);
      if(resumed && ((resumed.proposal.context.workspaceRoot??resumed.proposal.context.root)!==root || resumed.proposal.context.baseRevision!==baseRevision))
        throw Error("После согласования выбрана другая папка или ревизия.");
      const context=resumed?.proposal.context??{chatId:input.chatId,roleId:input.roleId,requestId:input.messageId,machineId:"server-110",root,baseRevision};
      scopedTask=await preparation.wait(createScopedAssistantTask(context,undefined,resumed?{stageDir:resumed.stageDir,baselineHash:resumed.proposal.baseline,questionId:resumed.questionId}:undefined,isScopedRoleResult(context)), task=>{void task.dispose();});
    }

    // Паспорт хода в трейсе: модель и режим известны только здесь (модель
    // могла уехать по цепочке запасных провайдеров).
    turnTrace?.attribute("taskflow.model", resolvedModel);
    turnTrace?.attribute("taskflow.provider", resolvedProvider);
    turnTrace?.attribute("taskflow.mode", mode);
    const sessionDirectory = await preparation.wait(prepareChatSessionDirectory(
      role,
      input.chatId,
      input.sessionId,
      undefined, undefined, cwd, sessionKey,
    ));
    const known = input.sessionId
      ? (await preparation.wait(SessionManager.list(cwd, sessionDirectory))).find(
          (s) => s.id === input.sessionId,
        )
      : undefined;
    // Сохранённая сессия — продолжаем её; файла нет — заводим новую с тем же
    // id (как делал `--session-id` у Pi CLI), чтобы chat_sessions не терял её.
    const sessionManager = known
      ? SessionManager.open(known.path, sessionDirectory, cwd)
      : SessionManager.create(
          cwd,
          sessionDirectory,
          input.sessionId ? { id: input.sessionId } : undefined,
        );
    const createFormatRetry = input.transientFormatRetry ? transientRoleFormatRetry(sessionManager) : undefined;
    let activeFormatRetry: ActiveFormatRetry | undefined;
    // История и файлы используют один ключ TaskFlow, а не идентификатор Pi.
    const canonicalHistory = sessionHistoryFile(role,sessionKey,input.chatId);
    if (!known && !fs.existsSync(canonicalHistory)) sessionManager.setSessionFile(canonicalHistory);
    touchSessionContext(role,sessionKey,{cwd,model:resolvedModel,provider:resolvedProvider,last_turn_at:new Date().toISOString()},input.chatId);

    const runtime: any = await preparation.wait(getModelRuntime());
    const piModel =
      runtime.getModel?.(resolvedProvider, resolvedModel) ??
      ((await preparation.wait(runtime.getAvailable?.() ?? [])) ?? []).find(
        (m: any) => m.id === resolvedModel,
      );
    if (!piModel) throw new ModelNotAvailableError(model, provider);

    // Чек-лист чата ведёт сервер (владелец 25.10.2026): в начало хода кладём
    // не просьбу «не забудь», а сам план с текущим этапом — роль не держит его
    // в голове и не выбирает шаг по ощущению.
    const rawRoleFiles = requireRoleFilePrompt(role,Boolean(goalRun));
    const skillTrigger = input.messageId ? db.prepare(
      "SELECT m.text FROM chat_messages m JOIN users u ON u.id=m.from_user_id WHERE m.chat_id=? AND m.id=? AND u.type='human' AND COALESCE(m.is_session_marker,0)=0"
    ).get(input.chatId,input.messageId) as {text:string}|undefined : undefined;
    // Auto activation is role- and turn-scoped. Continuations may use only the last
    // response of this same role in this same chat, not another thread's history.
    const previousSkillSteps = role==="researcher" && skillTrigger ? db.prepare(
      "SELECT steps FROM chat_messages WHERE chat_id=? AND from_user_id=? AND steps IS NOT NULL AND COALESCE(is_session_marker,0)=0 ORDER BY julianday(created_at) DESC LIMIT 1"
    ).get(input.chatId,input.roleId) as {steps:string}|undefined : undefined;
    let previousResearch=false;
    try { const saved=JSON.parse(previousSkillSteps?.steps??"{}"); previousResearch=Array.isArray(saved?.resource_usage?.loaded_skill_names)&&saved.resource_usage.loaded_skill_names.includes("deep-research") || Array.isArray(saved?.skills)&&saved.skills.some((skill:{name?:string})=>skill.name==="deep-research"); }catch{}
    const researchSkill=loadResearchSkill({role,mode,compactOnly:input.compactOnly,request:skillTrigger?.text??(input.roleCallChild?input.prompt:""),previousResearch});
    const basePreamble = rawRoleFiles.sections.preamble;
    const preamble = researchSkill ? [basePreamble,researchSkill.instruction].filter(Boolean).join("\n\n") : basePreamble;
    const sections = { ...rawRoleFiles.sections, preamble };
    const roleFiles = preamble === rawRoleFiles.sections.preamble
      ? rawRoleFiles
      : { ...rawRoleFiles, sections, text: Object.values(sections).filter(Boolean).join("\n\n") };
    const behaviorPrompt = input.chatId && !input.compactOnly ? enabledWorkflowPrompt(input.chatId) : null;
    const scopedInstruction = !scopedTask ? "" :
      (scopedTask.stage.directMode
       ?"\n\nВладелец отключил подтверждения. Все пять штатных инструментов работают непосредственно на реальной Linux-ВМ, cwd — выбранная папка. Абсолютные пути, сеть и Bash доступны с правами пользователя. Изменения уже применяются, propose/apply не нужны. Не запрашивай разрешение повторно."
       :scopedTask.stage.machineOnly?"\n\nСнимок папки недоступен. Читай реальную файловую систему. Для связанных изменений передай root конкретной узкой реальной папки в taskflow_change_scope propose, а затем работай в /workspace; не запускай каждый скрипт отдельно.": "\n\nДля точных изменений файлов используй проверяемую копию /workspace. Читай реальные файлы по абсолютному пути через read/grep; диагностику средствами сервера и известные безопасные команды Bash выполняй без вопросов. Для изменений другой конкретной папки передай её абсолютный root в taskflow_change_scope propose. Не используй target=machine для обхода пакета. Для системных операций, сетевых скриптов и операций, эффект которых нельзя проверить по области, сервер согласует конкретный скрипт отдельно. ") +
      (mode==="plan" ? "В режиме плана read и grep; правки и Bash запрещены." :
       scopedTask.readOnlyContinuation ? "Это проверенный сервером результат вызванной роли или подтверждённой команды владельца; продолжи исходное поручение. Используй taskflow_owner_command_result для полного вывода, не проси пользователя присылать его. Файлы доступны только для чтения." :
        scopedTask.stage.directMode ? " Не используй taskflow_change_scope; обычные инструменты уже выполняются напрямую." : scopedTask.stage.writeBlockReason ? scopedTask.stage.writeBlockReason :
        (operationConfirmation(input.chatId) ? 'Обычные документы вне кодовой базы (Markdown, TXT, отчёты) создавай/правь без вопросов, затем apply. Для кода, приложений, инструкций ролей и серверной конфигурации: один taskflow_change_scope action=propose с полным набором защищённых диапазонов, files[].path относительно /workspace, например {"path":"src/file.ts","type":"modify","ranges":[{"start":10,"end":15}]}. По умолчанию в пакете разрешены необходимые зависимые текстовые правки после локальной проверки. После согласия работай автономно в /workspace. Не переписывай файлы памяти: используй taskflow_recall и taskflow_remember.' :
          "Подтверждения отключены владельцем. Не запрашивай согласование и не вызывай propose.") +
        " После проверки изменений файлов вызови taskflow_change_scope action=apply; если файлы не менял, apply не нужен. После applied/cancelled не повторяй status/cancel.") +
      " Если знаешь файл и нужные строки, сразу read точного диапазона (offset/limit). Если место неизвестно, сначала grep; если контекста поиска хватает, read не нужен. Для урезанного вывода используй taskflow_tool_result, не повторяй исходный вызов. Диагностику реальной ВМ без вопросов делай через taskflow_diagnose (network, http, services, ports) и taskflow_logs (unit taskflow-server.service, manager user), Для свободного Bash или target=machine доступна реальная сеть; не делай вывод о реальной сети по ограниченной копии. Для документов используй taskflow_library, taskflow_doc_write и taskflow_chat_share_material, а не Bash. Память, навыки и вызов роли — отдельные нативные инструменты, если доступны в этом режиме. Старый шлюз отключён. Для работы на подключённом Mac вызови bash с machine=mac и нужным cwd: сервер автоматически назначит рабочую ветку и каталог, не создавай собственные worktree. MCP отдельно: taskflow_integrations и taskflow_integration_call. Для ручных кнопок владельца в HTML используй TaskFlow.runCommand(command,label) только в обработчике нажатия; не запускай автоматически.";
    const systemPrompt=roleFiles.text+scopedInstruction+(behaviorPrompt ? "\n\n"+behaviorPrompt : "");
    const resourceLoader = await preparation.wait(createTaskResourceLoader(
      role,
      cwd,
      systemPrompt,
      chatWorkForSkills(input.chatId, skillTrigger?.text ?? ""),
      true,
      [],
      {skillIndex:false, readOnly: mode !== "work", autoSuggestSkills:false, roleFiles:true, validateCompaction:true, scopedTask:!!scopedTask},
    ), resource => resource.disposeResources());
    try { input.onSkills?.([...resourceLoader.usedSkills().filter(skill=>skill.name!==researchSkill?.name),...(researchSkill?[{name:researchSkill.name,title:researchSkill.title}]:[])]); } catch { /* показ навыков не должен ломать ход */ }
    // Один набор во всех режимах чата (владелец 07.11.2026): ни «План», ни чат задачи
    // встроенные инструменты не урезают.
    const allowed = (_name: string) => true;
    const builtin = [
      ...new Map(
        [...createCodingTools(cwd), ...createReadOnlyTools(cwd)].map((t) => [
          t.name,
          t,
        ]),
      ).values(),
    ]
      .filter((t) => allowed(t.name))
      .map((t) => withTurnCommitCapture(commitTurnId, cwd, t))
      .map((t) => ({
        ...t,
        description:
          composeLayer(role, "tool.builtin." + t.name)?.effective ??
          t.description,
        // Диф под ответом в чате: что bash поменял в git-репозитории папки
        // роли (LOCK-ASSISTANT-TOOL-DIFFS-20261028).
        ...(t.name === "bash"
          ? {
              execute: async (id: string, args: any, signal?: AbortSignal, onUpdate?: any) => {
                // Bash чатового хода исполняется от пользователя сервера: остановка
                // по шаблону или kill сервера уронили бы его (06.11.2026, builder:
                // `pkill -f "dist/index.js"`). Отказ — до запуска команды.
                const killError = roleBashKillError(args?.command);
                if (killError) throw new Error(killError);
                const { result, files } = await captureBash(localCaptureIO(), cwd, () =>
                  t.execute(id, args, signal, onUpdate),
                );
                return withFileChanges(result, ".110", files);
              },
            }
          : {}),
      }));
    const readBatch = new ReadBatchGuard({role, chatId:input.chatId});
    const bashIndex = builtin.findIndex(tool => tool.name === "bash");
    if (bashIndex >= 0) {
      const bash = builtin[bashIndex];
      const scoped = role === "secretary"
        ? withReadBatchLimit(withOrdinaryBackgroundBash(bash, {role, chatId:input.chatId, cwd}, backgroundJobs()),
            readBatch)
        : bash;
      builtin[bashIndex] = chatScriptBash(role, scoped);
    }
    // Дела владельца в комнате чата: у Помощника это один из каналов, где с ним
    // говорят, поэтому инструмент должен быть и здесь.
    const secretary: Tool[] = [];
    const cycleStore=chatCycleStore(input.chatId,input.roleId,input.messageId);
    const workEnabled=!scopedTask&&appliesToWorkCycle(input,chatExecutionMode(input.chatId));
    const workRoute=workEnabled && input.messageId ? cycleStore.intake(input.messageId,input.workRoute) : undefined;
    // Проверяющий получает отдельный контекст и не получает инструментов исполнителя.
    const workflow=new ChatWorkflow(cycleStore,ROLE_NAMES.filter(candidate=>candidate!==role));
    const cycle=workEnabled ? new ChatWorkCycle(cycleStore.state,cycleStore,workRoute,workflow) : undefined;
    const externalScope={role,executionMode:chatExecutionMode(input.chatId,input.messageId)};
    const scopeAllows=catalogAuthorize(externalScope);
    const external=await preparation.wait(chatMcpOnDemand({role,mode,chatId:input.chatId,cwd:scopedTask?.cwd??cwd,restricted:false,directOnly:!!scopedTask},{
      authorize:name=>(scopeAllows(name)|| (!!scopedTask?.authorizeExternalOperation && /delete|purge|remove/i.test(name))) && modeAllowsTool(mode,name),
      ownerApprove:scopedTask?.authorizeExternalOperation,
      invoke:(tool,id,args,signal)=>cycle ? cycle.run(tool.name,args,()=>tool.execute(id,args,signal),signal) : tool.execute(id,args,signal),
    }), resource=>resource.close());
    const scopedTools=scopedTask ? [
      ...scopedAssistantServiceTools({actor:input.roleId,role,mode,runId,chatId:input.chatId,messageId:input.messageId!,sessionId:sessionManager.getSessionId(),model:resolvedModel,continuation:scopedTask.readOnlyContinuation||input.roleCallChild}),
      ...scopedTask.tools.filter(tool=>(!scopedTask.stage.directMode||tool.name!=="taskflow_change_scope")&&(mode!=="plan" || tool.name==="read" || tool.name==="grep")),
      ...external.tools,
      ...(goalRun?[goalRun.tool]:[]),
    ] : [];
    const github = role === "secretary" && mode === "work" && !input.roleCallChild &&
      input.messageId && ordinaryRoleThread(input.chatId,input.roleId) && db.prepare(
        "SELECT 1 FROM chat_messages m JOIN users u ON u.id=m.from_user_id WHERE m.chat_id=? AND m.id=? AND u.role='owner' AND u.type='human'",
      ).get(input.chatId,input.messageId) ? [assistantGitHubTool()] : [];
    const cycleBuiltins = cycle ? builtin.map(tool=>cycle.wrap(tool)) : builtin;
    const privateRoom = cycle && ordinaryRoleThread(input.chatId,input.roleId) ? db.prepare(
      "SELECT workspace FROM chats WHERE id=?",
    ).get(input.chatId) as {workspace: string | null} | undefined : undefined;
    const workspaceUnavailable = input.assignedWorkspace === undefined && !chatWorkspace && !!privateRoom?.workspace;
    const codeScope={privateRoom:!!privateRoom,workspace:chatWorkspace,workspaceUnavailable};
    const codeTools = chatCodeReadTools(cycleBuiltins,cycle,codeScope);
    const scopedCodeTools = privateRoom && !workspaceUnavailable && role === "secretary"
      ? localSourceTools(codeTools,{
          scope:JSON.stringify([role,input.chatId,activeSession]),cwd,
          ...(chatWorkspace ? {} : {projects:projectsRoot()}),
          codeRoot:chatCodeReadRoot(codeScope),
        }) : codeTools;
    const routedBuiltins = privateRoom && !workspaceUnavailable ? routeChatShellReads(scopedCodeTools, {
      cwd, home: homedir(), roleSkills:roleHome(role).skills, ...(chatWorkspace ? {} : {projects:projectsRoot()}),
    }) : scopedCodeTools;
    const assistantScripts = role === "secretary" && cycle && !goalRun && input.messageId &&
      db.prepare("SELECT 1 FROM chat_messages m JOIN users u ON u.id=m.from_user_id WHERE m.chat_id=? AND m.id=? AND u.role='owner'")
        .get(input.chatId,input.messageId);
    const builtins = assistantScripts
      ? assistantScriptTools(routedBuiltins,{
          root:projectsRoot(), projects:listChatWorkspaces, workspace:chatWorkspace, unavailable:workspaceUnavailable,
        }).map(tool=>tool.name===ASSISTANT_SCRIPT ? cycle.wrap(tool) : tool)
      : routedBuiltins;
    const projectWorkspace = chatWorkspace && !workspaceUnavailable ? chatWorkspace : {cwd:process.cwd()};
    const chatBuiltins = [...chatBulkTools(role, builtins).filter(tool=>role!=="secretary" || tool.name!=="bash")
      .map(tool=>role==="researcher"?tool:withReadBatchLimit(tool, readBatch))];
    const builtinTools = withBuiltinResultCap(withBuiltinToolAudit(chatBuiltins, {
      role,
      model: resolvedProvider + "/" + resolvedModel,
      mode,
      runId: sessionManager.getSessionId(),
      chatId: input.chatId,
      sessionId: sessionManager.getSessionId(),
    }), {
      role,
      chatId: input.chatId,
      sessionId: sessionManager.getSessionId(),
    });
    const toolCatalog = scopedTask?undefined:buildRoleToolCatalog(
      {
        role,
        model: resolvedModel,
        mode,
        runId: sessionManager.getSessionId(),
        budgetId: runId,
        ...(researchSkill?{preloadedSkillNames:[researchSkill.name]}:{}),
        chatId: input.chatId,
        messageId: input.messageId,
        workspace: {cwd: projectWorkspace.cwd, chatId: input.chatId, branch: (projectWorkspace as {branch?:string|null}).branch ?? null},
        ...(input.roleCallChild ? { roleCallChild: true } : {}),
      },
      [...external.tools, ...secretary, ...github],cycle,external.gateway,builtinTools,
    );

    // Inject Code Mode as a native tool, not a second gateway. The bindings
    // are the current session's existing authorized readers, before the
    // single-read guard (it is a bounded batch), but after workspace scoping.
    const codeAudit={role,model:resolvedProvider+"/"+resolvedModel,mode,runId:sessionManager.getSessionId(),chatId:input.chatId,sessionId:sessionManager.getSessionId()};
    const nativeReaderTools=scopedTask?withBuiltinToolAudit(scopedTools,codeAudit):[...withBuiltinToolAudit(builtins,codeAudit),...toolCatalog!.customTools];
    const codeMode=modeAllowsTool(mode,ASSISTANT_SCRIPT)
      ? createNativeCodeModeTool(nativeReaderTools.filter(t=>modeAllowsTool(mode,t.name)),
          scopedTask?undefined:chatBuiltins.find(t=>t.name===ASSISTANT_SCRIPT),
          name=>!scopedTask?.isClosed()||!["read","grep","find","ls","taskflow_host_read","taskflow_host_grep","taskflow_host_find","taskflow_host_ls"].includes(name),
          knowledgeRoleAllowed(role))
      : undefined;
    if(codeMode){
      // Native descriptions define the default for chained reads. Leave
      // targeted single reads available, not an extra rejection/model round.
      const describeRead=(tools:Tool[])=>{
        for(const t of tools)if(t.name==="read"||t.name==="grep")
          t.description+=" Для нескольких связанных чтений/поисков и подсчётов используй taskflow_script (Code Mode) за один вызов.";
      };
      if(scopedTask){describeRead(scopedTools);scopedTools.push(codeMode);}
      else {
        describeRead(chatBuiltins);describeRead(builtinTools);
        const remove=chatBuiltins.findIndex(t=>t.name===ASSISTANT_SCRIPT);
        if(remove>=0)chatBuiltins.splice(remove,1);
        chatBuiltins.push(codeMode);
        const old=builtinTools.findIndex(t=>t.name===ASSISTANT_SCRIPT);
        if(old>=0)builtinTools.splice(old,1);
        builtinTools.push(...withBuiltinResultCap(withBuiltinToolAudit([codeMode],{
          role,model:resolvedProvider+"/"+resolvedModel,mode,runId:sessionManager.getSessionId(),chatId:input.chatId,sessionId:sessionManager.getSessionId(),
        }),{role,chatId:input.chatId,sessionId:sessionManager.getSessionId()}));
      }
    }
    const requestedTools = role === "secretary" ? new Set<string>(scopedTools.map(t=>t.name)) : undefined;
    if(codeMode)requestedTools?.add(ASSISTANT_SCRIPT);
    const assistantCatalog = requestedTools && !scopedTask
      ? assistantToolFamilies([...chatBuiltins,...toolCatalog!.customTools,...(goalRun ? [goalRun.tool] : [])])
      : undefined;
    const assistantReadStarter=assistantCatalog?assistantChatReadStarter(assistantCatalog):[];
    for(const name of assistantReadStarter)requestedTools?.add(name);
    if (assistantScripts && mode==="work" && requestedTools && assistantCatalog) {
      // In a working Assistant turn expose file reading and search as well.
      for (const name of ["read","grep"])
        if (assistantCatalog.visible.has(name)) requestedTools.add(name);
    }
    const replacements = new Set(assistantCatalog?.groups.map(tool=>tool.name));
    if (requestedTools && assistantCatalog) {
      toolCatalog!.loader.configureDiscovery(
        [...chatBuiltins,...toolCatalog!.customTools,...(goalRun ? [goalRun.tool] : []),...assistantCatalog.groups],
        names=>names.forEach(name=>requestedTools.add(name)),assistantCatalog.visible,
      );
      const discoveryTool = toolCatalog!.customTools.find(tool=>tool.name===toolCatalog!.loader.tool.name);
      if (discoveryTool) discoveryTool.description = toolCatalog!.loader.tool.description;
    }
    // A replay of the HTTP handshake already has one retry, so this narrowly
    // scoped chat must not replay that entire model step a second time in Pi.
    const quickHeaderRetry = Boolean(role === "secretary" && privateRoom && mode === "work" &&
      !input.roleCallChild && input.messageId &&
      piModel.provider === "opencode-go" && piModel.api === "openai-completions");
    const turnBudgetMode = (scopedTask?mode:toolCatalog!.context.mode) as any;
    registerProviderSession(sessionManager.getSessionId(),
      {role, chat_id:input.chatId, message_id:input.messageId, run_id:runId, origin:"chat"},requestedTools,assistantCatalog?.groups.some(tool=>tool.name==="taskflow_skill"),quickHeaderRetry);
    let session: any;
    let budgetFailure: Error | null = null;
    let budgetRefusals = 0;
    const budgetEvents: unknown[] = [];
    let activeCeiling:ActiveTurnCeiling|undefined;
    const withActiveTime=(tool:any)=>role!=="secretary"||typeof tool.execute!=="function"?tool:{...tool,execute(id:string,...args:any[]){
      const work=()=>tool.execute(id,...args);
      return activeCeiling?activeCeiling.withTool(id,work):work();
    }};
    try {
      ({ session } = await preparation.wait(createAgentSession({
        cwd:scopedTask?.cwd??cwd,
        model: piModel,
        thinkingLevel: (await validateChatThinking(piModel,input.thinkingLevel)) ?? resolveThinkingLevel(piModel, role) ?? undefined,
        modelRuntime: runtime,
        resourceLoader,
        // `tools` у SDK — список ИМЁН разрешённых инструментов. Объекты сюда
        // нельзя: ни одно имя не совпадёт, и роль останется без инструментов
        // («у меня нет инструментов», владелец 02.10.2026). Встроенные с
        // описаниями владельца — через customTools: одноимённый перекрывает.
        tools: scopedTask?scopedTools.map(t=>t.name):[...chatBuiltins.map((t) => t.name), ...toolCatalog!.registeredNames, ...(assistantCatalog?.groups.map(tool=>tool.name) ?? []), ...(goalRun ? [goalRun.tool.name] : []), ...secretBrokerMcpToolNames(role, mode !== "work"), ...doanyMcpToolPatterns(role, mode !== "work")],
        // Встроенные (bash/read/write/grep) идут мимо каталога, поэтому предел
        // вывода нужен здесь: это и есть самый частый источник огромных
        // выводов, и без обёртки он остался бы неограниченным (ревью 30.11.2026).
        customTools: (scopedTask?withBuiltinResultCap(withTurnBudget(withBuiltinToolAudit(scopedTools,{role,model:resolvedProvider+"/"+resolvedModel,mode,runId,chatId:input.chatId,sessionId:sessionManager.getSessionId()}).map((tool:any)=>withToolIntent(tool)),runId,turnBudgetMode),{role,chatId:input.chatId,sessionId:sessionManager.getSessionId()}):withTurnBudget([
          // Учёт встроенных вызовов чатового хода (bash/read/edit/write) —
          // внутрь предела: длительность считается по всему вызову.
          ...builtinTools,
          ...toolCatalog!.customTools,
          ...(goalRun ? [goalRun.tool] : []),
        ].filter(tool=>!replacements.has(tool.name)).concat(assistantCatalog?.groups ?? []).map((tool: any) => withToolIntent(tool)), runId, turnBudgetMode,toolCatalog!.researchBudget)).map(withActiveTime),
        sessionManager,
        settingsManager: SettingsManager.inMemory({
          // Владелец 19.11.2026: выжимку делает модель роли, а не локальный
          // урез, поэтому пределы те же, что у карточки (keepRecentTokens
          // 16 000): короткий ответ и небольшой оставленный хвост.
          // Один владелец операции (MAK-156): если порогами владеет сервер,
          // автоматическое сжатие Pi выключается — иначе одна ревизия
          // сжимается дважды и результаты конфликтуют. Ручной session.compact()
          // этой настройкой не управляется.
          compaction: { ...COMPACTION_SETTINGS, enabled: piMayCompact(tokenThresholdEnabled()) },
          retry: quickHeaderRetry ? {enabled:false,maxRetries:0} : {
            enabled: getSetting("pi_retry_enabled"),
            maxRetries: getSetting("pi_retry_max_retries"),
            baseDelayMs: getSetting("pi_retry_base_delay_ms"),
            maxAgentDelayMs: getSetting("pi_retry_max_delay_ms"),
            provider: { maxRetries: 0, maxRetryDelayMs: getSetting("pi_retry_max_delay_ms") },
          },
        }),
      } as any), resource => resource.session.dispose()));
    } catch (error) {
      preparation.dispose();
      throw error;
    }
    preparation.transfer();

    observeProviderRetries(session, sessionManager.getSessionId());
    if(!scopedTask)installNativeToolSchemas(session, toolCatalog!, assistantCatalog
      ? [...toolCatalog!.customTools.filter(tool=>!replacements.has(tool.name)),...assistantCatalog.groups]
      : undefined);
    // Активно только ядро операций: остальное подключает taskflow_tools по
    // требованию (setActiveToolsByName). Реестр сессии полный — подключать можно
    // всё, что роль имеет право вызывать.
    if(scopedTask)session.setActiveToolsByName(scopedTools.map(t=>t.name));
    else installNativeToolCore(session, toolCatalog!, [...chatBuiltins.map((t:any)=>t.name), ...assistantReadStarter, ...(assistantCatalog?.groups.some(tool=>tool.name==="taskflow_skill") ? ["taskflow_skill"] : []), ...(goalRun ? [goalRun.tool.name] : [])]);

    // Актуальное окно контекста живой сессии для панели чата
    // (карточка e11eae7a, пункт 4): замеряем по настоящей сессии Pi.
    const liveSessionId: string | null =
      session.sessionId ?? input.sessionId ?? sessionManager.getSessionId() ?? null;
    if (!input.saveSessionId) {
      rememberChatSessionDetails(input.chatId,input.roleId,liveSessionId,resolvedProvider+"/"+resolvedModel,sessionManager.getCwd());
    }
    setServerGuidanceContext(session, { role, chatId: input.chatId });
    // Сессию сохраняем СРАЗУ, а не только после успешного ответа (владелец
    // 31.10.2026). Иначе первый же ход, прерванный владельцем, оставлял
    // chat_sessions пустым, и следующий ход начинал разговор заново —
    // ровно то, что владелец запретил: остановка не должна стирать память.
    if (liveSessionId)
      persistChatRunSession(input, liveSessionId);

    installSteeringBoundary(session);
    // Старые выводы инструментов не летят в модель килобайтами (19.11.2026).
    const essencePilot = role === "secretary" && process.env.TASKFLOW_ESSENCE_PROJECTION_CHAT_ID === input.chatId;
    installContextHygiene(session, {
      provider: resolvedProvider,
      ...(role!=="secretary" && ordinaryRoleThread(input.chatId,input.roleId) ? {
        retiredChatSuffixProjection:(messages:any[])=>projectRetiredChatSuffixes(messages,{chatId:input.chatId,roleId:input.roleId,generation:generationAtStart}),
      } : {}),
      ...(createFormatRetry ? {activeFormatRetry: () => activeFormatRetry} : {}),
      roleFiles:{prompt:roleFiles,turnData:()=>{
        const facts=chatPlanView(input.chatId,input.roleId);
        return [
          mode!=="work" ? "Режим: "+mode : "",
          facts && facts.items.length ? "Чек-лист: "+JSON.stringify(role==="secretary"?chatPlanModelView(facts):facts) : "",
        ].filter(Boolean).join("\n\n");
      }},
      historyToolBudget: essencePilot && (input.messageId || input.compactOnly) ? {chatId:input.chatId, messageId:input.messageId ?? ""} : undefined,
    });
    openChatSession({
      chatId: input.chatId,
      roleId: input.roleId,
      session,
      sessionId: liveSessionId,
      provider: resolvedProvider,
      model: resolvedModel,
    });
    // Role policy also replaces the level restored from an older session.
    const roleThinking = (await validateChatThinking(piModel,input.thinkingLevel)) ?? resolveThinkingLevel(piModel, role);
    if (roleThinking && session.thinkingLevel !== roleThinking && typeof session.setThinkingLevel === "function") {
      session.setThinkingLevel(roleThinking);
    }
    // Перед ходом — сжатие, если пора. Два режима, и ровно один активен:
    //   • флаг порогов выключен — прежнее правило владельца 10.11.2026: больше
    //     пятидесяти реплик в контексте — сжимаем;
    //   • флаг включён — решает бюджет по токенам (MAK-156): high по окну,
    //     гистерезис, аварийный режим на прогноз переполнения.
    const compactLabel = `${role} chat ${input.chatId}`;
    // Обычное сжатие не держит ответ: ход отдаёт текст, выжимка идёт после.
    // Ручное сжатие (`compactOnly`) откладывать нельзя — оно и есть ход.
    const deferredCompaction: { run: null | (() => Promise<void>) } = { run: null };
    if (!input.compactOnly && tokenThresholdEnabled()) {
      const decision = await maybeCompactByTokens(session, {
        // Ключ включает сессию: новая сессия треда — новый отсчёт гистерезиса,
        // а не унаследованный от прошлой истории.
        key: `${liveSessionId ?? input.chatId}:${input.roleId}`,
        label: compactLabel,
        provider: resolvedProvider,
        messageCount: contextMessageCount(session),
        estimateUnmeasured: true,
        chatId: input.chatId,
        role,
        model: resolvedModel,
        defer: (run) => { deferredCompaction.run = run; },
        log: (message) => console.warn(message),
      }).catch((error) => {
        console.warn("[chats] сжатие по токенам не прошло:", error);
        return null;
      });
      // Замера нет (новая или только что сжатая сессия) — остаётся прежнее
      // правило по числу сообщений: молча терять ограничитель нельзя.
      if (decision?.reason === "no_measurement") {
        await compactByMessageCount(session, {
          label: compactLabel,
          sessionId: liveSessionId ?? input.chatId,
          chatId: input.chatId,
          role,
          model: resolvedModel,
          provider: resolvedProvider,
          log: (message) => console.warn(message),
        }).catch(
          (error) => {
            console.warn("[chats] сжатие по числу сообщений не прошло:", error);
            return null;
          },
        );
      }
    } else if (!input.compactOnly) {
      await compactByMessageCount(session, {
        label: compactLabel,
        sessionId: liveSessionId ?? input.chatId,
        chatId: input.chatId,
        role,
        model: resolvedModel,
        provider: resolvedProvider,
        log: (message) => console.warn(message),
      }).catch((error) => {
        // Сжатие — улучшение, а не условие хода: не вышло — работаем как раньше.
        console.warn("[chats] сжатие по числу сообщений не прошло:", error);
        return null;
      });
    }


    const run: ActiveChatRun = {
      runId,
      chatId: input.chatId,
      role,
      roleId: input.roleId,
      abort: () => session.abort(),
      waitIdle: () => session.waitForIdle?.() ?? Promise.resolve(),
      finished: runFinished,
      startedAt: new Date().toISOString(),
      cancelled: false,
    };
    activeChatRuns.set(runId, run);
    const steering = input.deliveryOutcome
      ? registerChatSteering({chatId:input.chatId,roleId:input.roleId,executionMode:chatExecutionMode(input.chatId,input.messageId),workMode:mode,steer:text=>session.steer(text),outcome:input.deliveryOutcome})
      : null;

    // Сторож тишины: каждое событие рантайма — признак жизни. Пока идёт
    // вызов инструмента, тишина не копится (команда может честно работать
    // минуты), ход держит только общий потолок.
    const thrash = new ThrashGuard();
    // Ритм статуса (владелец 15.11.2026): после N шагов без сообщения в чат —
    // одна фраза о том, где роль и на каком пункте она стоит.
    const statusRhythm = new StatusRhythmGuard();
    const memoryConsultation = new MemoryConsultationGuard();
    const secretarySelfCheck = shouldEnableSecretarySelfCheck(role, "chat")
      ? new SecretarySelfCheckGuard()
      : null;
    // «Факт без источника» (владелец 03.12.2026): адрес, порт или метка службы
    // в ответе роли, которых она в этом ходе не читала, — повод напомнить про
    // источник. Разбор 03.12.2026: выдуманный эндпоинт установки на iPhone.
    const factClaims = newFactClaimState();
    const planHints = new PlanHintGuard(input.chatId, input.roleId);
    const idleMs = resolveChatRunIdle(input.idleMs);
    const runningTools = new Set<string>();
    let lastActivity = Date.now();
    let watchdogFired: ChatRunTimeoutError | null = null;
    let rejectWatchdog: (error: ChatRunTimeoutError) => void = () => {};
    const watchdog = new Promise<never>((_, reject) => {
      rejectWatchdog = reject;
    });
    watchdog.catch(() => {});

    // Итог последнего хода модели: без него ошибка провайдера давала пустой
    // текст, и роль в чате просто молчала.
    const turnState: { last: TurnResult | null } = { last: null };
    // Подсказка сторожа ушла в сессию после ответа владельцу и работа после
    // неё ещё не началась (владелец 16.11.2026, уточнено 29.11.2026): такой
    // ответ — служебная строка, а не реплика роли. Ответ на вопрос владельца
    // служебным не становится, даже если подсказка пришла в том же ходе.
    const serviceTurn = new ServiceTurnTracker();

    // Рабочая папка роли — живому ходу: относительные пути правок файлов
    // считаются от неё («Изменения кода» под ответом, 27.10.2026).
    try { emitEvent({ type: "taskflow_workspace", cwd }); } catch { /* украшение */ }
    const unsubscribe = session.subscribe((event: any) => {
      if(event?.type!=="message_update")budgetEvents.push(event);
      steering?.observe(event);
      const selfCheckNudge = secretarySelfCheck?.observeEvent(event);
      lastActivity = Date.now();
      if (event?.type === "agent_end") {
        const turn = parseTurnResult(event.messages);
        if (turn) turnState.last = turn;
      } else if (event?.type === "auto_retry_end") {
        turnState.last =
          event.success === false
            ? {
                stopReason: "error",
                errorMessage:
                  typeof event.finalError === "string"
                    ? event.finalError
                    : "retry_failed",
              }
            : null;
      }
      if (event?.type === "tool_execution_start" && event.toolCallId) {
        runningTools.add(event.toolCallId);
        if(role==="secretary")activeCeiling?.toolStarted(event.toolCallId);
      }
      // Что роль реально читала в этом ходе: нужно стражу фактов, чтобы
      // отличить проверенный адрес от выдуманного.
      if (event?.type === "tool_execution_end")
        observeProbe(factClaims, String(event.toolName ?? ""), event.args, event.result);
      if (event?.type === "message_end" && !input.compactOnly) {
        const claimText = assistantTextOf(event);
        const claimNudge = claimText ? factClaimNudge(claimText, factClaims) : null;
        if (claimNudge) {
          logGuardHit({ guard: "factClaim", role, chatId: input.chatId, trigger: "message_end", text: claimNudge });
          // Audit only: do not inject a new model turn after the answer.
        }
      }
      // Служебная подсказка сторожа (владелец 16.11.2026): она уходит в сессию
      // обычным сообщением и поднимает отдельный прогон модели. Служебным
      // считается только хвост после собственного ответа роли (serviceTurn.ts).
      if (event?.type === "tool_execution_start") {
        serviceTurn.observe(String(event.toolName ?? ""), String((event as any)?.args?.action ?? ""));
      }
      // Сторож топтания: повторы одного вызова и длинные серии чтений без
      // изменений — указание в тот же ход (владелец 23.10.2026).
      if (event?.type === "tool_execution_start" && chatRuntimeGuidanceEnabled(role)) {
        const memoryNudge = memoryConsultationEnabled() ? memoryConsultation.observe(String(event.toolName ?? ""), event.args) : null;
        const thrashNudge = thrashGuardEnabled(role) ? thrash.observe({
          tool: String(event.toolName ?? ""),
          args: (event as any).args,
          argsDigest: stepDigest((event as any).args),
        }) : null;
        const statusNudge = statusRhythmGuardEnabled(role) ? statusRhythm.observe(String(event.toolName ?? ""), (event as any).args) : null;
        // Срабатывания — в журнал (владелец 21.11.2026).
        const guardHit = { role, chatId: input.chatId, trigger: String(event.toolName ?? "") };
        if (memoryNudge) logGuardHit({ ...guardHit, guard: "memoryConsultation", text: memoryNudge });
        if (thrashNudge) logGuardHit({ ...guardHit, guard: "thrash", text: thrashNudge });
        if (statusNudge) logGuardHit({ ...guardHit, guard: "statusRhythm", text: statusNudge });
        const visibleMemoryNudge = memoryNudge && memoryReminderForChat(memoryNudge, {
          workMode: mode,
          executionMode: chatExecutionMode(input.chatId, input.messageId),
          activeGoal: Boolean(goalRun),
          compactOnly: Boolean(input.compactOnly),
        });
        const nudge = [visibleMemoryNudge, thrashNudge, statusNudge].filter(Boolean).join("\n\n");
        if (nudge) { serviceTurn.nudge(); void sendServerGuidance(session, { source: "runtime_guards", text: nudge, toolCallId: event.toolCallId }).catch(() => {}); }
      }
      else if (event?.type === "tool_execution_end" && event.toolCallId) {
        if(scopedTask?.isClosed() && requestedTools?.has("taskflow_change_scope")){
          for(const name of ["read","grep","write","edit","taskflow_change_scope",...(scopedTask.stage.directMode||scopedTask.readOnlyContinuation?["bash"]:[])])requestedTools.delete(name);
          session.setActiveToolsByName([...requestedTools]);
        }
        runningTools.delete(event.toolCallId);
        if(role==="secretary")activeCeiling?.toolFinished(event.toolCallId);
        if (event.isError && isTurnBudgetErrorResult(event.result)) {
          budgetRefusals += 1;
          // Первый отказ — ещё шанс дать итог; если модель снова зовёт
          // инструмент после исчерпанного бюджета — ход остановлен сервером.
          if (budgetRefusals >= 2) {
            budgetFailure ??= Object.assign(
              new Error(researchBudgetIncompleteReason(runId) ?? "Остановил ход: исчерпан лимит вызовов инструментов за ход."),
              { code: "CHAT_RUN_BUDGET" },
            );
            session.abort().catch(() => {});
          }
        }
        if (selfCheckNudge) {
          logGuardHit({ guard: "secretarySelfCheck", role, chatId: input.chatId,
            trigger: String(event.toolName ?? ""), text: selfCheckNudge });
          serviceTurn.nudge();
          void sendServerGuidance(session, { source: "runtime_guards", text: selfCheckNudge, toolCallId: event.toolCallId }).catch(() => {});
        }
      }
      // Подсказка «сдай пункт» по смыслу промежуточного сообщения (06.11.2026); ничего не закрывает.
      if (event?.type === "message_end" && !input.compactOnly && input.mode !== "plan" && chatRuntimeGuidanceEnabled(role)) {
        const text = assistantTextOf(event);
        if (text) void planHints.observe(text).then((hint) => { if (hint) { serviceTurn.nudge(); return sendServerGuidance(session, { source: "plan_hint", text: hint }); } }).catch(() => {});
      }
      // Шаг берётся и из запуска инструмента (там имя уже известно), и из
      // потока модели. Раньше был только `toolcall_start`, где имени ещё нет, —
      // строка действий в Telegram висела с «Работаю над ответом…».
      const stepLabel = chatStepLabel(event);
      if (stepLabel) input.onStep?.(stepLabel);
      try {
        emitEvent(event);
      } catch (error) {
        // Живая лента — украшение, её сбой не должен ронять ход роли.
        console.warn("[chats] onEvent живого хода упал:", error);
      }
    });

    let finalText = "";
    let finalSessionId: string | null =
      session.sessionId ?? input.sessionId ?? null;
    // До первого prompt: сколько ответов модели уже было. Всё, что не выросло
    // после хода — не ответ на это сообщение, а прошлая реплика.
    const markBefore = assistantMark(session);
    let freshAnswer = false;
    const timeoutMs = resolveChatRunTimeout(input.timeoutMs);
    // Потолок — на каждый ход: в режиме «Цель» ходов много, и общий
    // 30-минутный потолок оборвал бы долгую цель посередине.
    const armCeiling = () => {
      activeCeiling?.dispose();
      // timeoutMs === 0 — потолка нет: обещание, которое не срабатывает.
      if (timeoutMs <= 0) return new Promise<never>(() => {});
      const ceiling = new Promise<never>((_, reject) => {
        activeCeiling=new ActiveTurnCeiling(timeoutMs,()=>{
          stopChatWorkPlan(input.chatId, input.roleId, "budget_exhausted");
          session.abort().catch(() => {});
          reject(new ChatRunTimeoutError("CHAT_RUN_CEILING", timeoutMs));
        });
      });
      ceiling.catch(() => {});
      return ceiling;
    };
    const idleTimer = setInterval(
      () => {
        if (idleMs <= 0 || watchdogFired || runningTools.size > 0) return;
        if (Date.now() - lastActivity < idleMs) return;
        watchdogFired = new ChatRunTimeoutError("CHAT_RUN_IDLE", idleMs);
        stopChatWorkPlan(input.chatId, input.roleId, "budget_exhausted");
        session.abort().catch(() => {});
        rejectWatchdog(watchdogFired);
      },
      Math.min(5_000, Math.max(50, Math.floor(idleMs / 4))),
    );

    let workNotice:string|undefined;
    try {
      // Один user message = один ответ; сверху — общий потолок, сбоку —
      // сторож тишины.
      const promptOnce = async (text: string, formatRetry = false) => {
        const correction = formatRetry ? createFormatRetry?.(text) : undefined;
        if (correction) {
          const previous = session.agent.state.messages.findLast((message: any) => message.role === "assistant");
          activeFormatRetry = {text, startedAt: Date.now(), afterAssistant: previous?.timestamp};
        }
        try {
          const deadline=armCeiling();
          const response = correction
            ? session.sendCustomMessage(correction, {triggerTurn: true})
            : session.prompt(text);
          await Promise.race([response, watchdog, deadline]);
          measureChatSession(input.chatId, input.roleId);
        } catch (error) {
          if((error as {code?:string}).code==="CHAT_ACTION_BUDGET"){
            budgetFailure=error as Error;
            stopChatWorkPlan(input.chatId,input.roleId,"budget_exhausted");
            db.prepare("UPDATE chat_sessions SET pi_session_id='' WHERE chat_id=? AND role_id=?").run(input.chatId,input.roleId);
          }
          if((error as {code?:string}).code==="CHAT_ACTION_CONTINUE")budgetFailure=error as Error;
          if (run.cancelled) throw chatRunCancelledError();
          if (budgetFailure) throw budgetFailure;
          if (watchdogFired) throw watchdogFired;
          throw error;
        } finally {
          activeCeiling?.dispose();
          activeFormatRetry = undefined;
        }
      };
      if (input.compactOnly) {
        // Manual compaction delegates to the SDK exactly once. A provider
        // failure must not be replaced by a destructive local pseudo-summary.
        await observeDirectCompaction(session, {
          reason: "manual", chatId: input.chatId, role, model: resolvedModel, provider: resolvedProvider,
        }, () => {const deadline=armCeiling();return Promise.race([session.compact(),deadline]);}, () => ({
          mode: "pi", summaryModel: `${resolvedProvider}/${resolvedModel}`,
        }));
      } else if (goalRun) {
        let prompt = input.prompt + "\n\n" + goalRun.prompt();
        while (!run.cancelled && goalRun.begin()) {
          await promptOnce(prompt);
          if(run.cancelled) break;
          const text = stripGoalMark((session.getLastAssistantText?.() ?? "").trim());
          if (!goalRun.finish(text)) break;
          if (text) input.onGoalProgress?.(text);
          prompt = goalRun.prompt(true);
        }
      } else {
        if(cycle && !run.cancelled)await cycle.dispatch();
        if(run.cancelled)throw chatRunCancelledError();
        await promptOnce(input.prompt, input.transientFormatRetry);
      }
      const backgroundPending = () => role === "secretary" && backgroundJobs().list({role}).some(job =>
        job.chatId === input.chatId && (job.state === "queued" || job.state === "running" || Boolean(
          db.prepare("SELECT 1 FROM chat_message_queue WHERE chat_id=? AND role_id=? AND delivery_id=? AND status IN ('pending','picked')")
            .get(input.chatId,input.roleId,"bg:"+job.id),
        )),
      );
      if (!input.compactOnly && input.mode !== "plan" && !goalRun && !input.goalFormatRetryOnly && !run.cancelled && !backgroundPending() && !cycle?.paused())
        ensurePlanItemClosed(input.chatId, input.roleId, closeFence);
      const markAfter = assistantMark(session);
      const measured = markBefore && markAfter;
      freshAnswer = measured ? hasFreshAnswer(markBefore, markAfter) : true;
      finalSessionId = session.sessionId ?? finalSessionId;
      if (run.cancelled) throw chatRunCancelledError();
      const researchIncomplete = researchBudgetIncompleteReason(runId);
      if (researchIncomplete) budgetFailure ??= Object.assign(new Error(researchIncomplete + " Уже собранные материалы остаются в текущей сессии; продолжение — отдельным поручением."),{code:"CHAT_RUN_BUDGET"});
      if (budgetFailure) throw budgetFailure;
      const lastTurn = turnState.last;
      // Что считать ответом — правило в chat-core: `getLastAssistantText()`
      // отдаёт последнюю реплику сессии, а не этого хода. При ошибке модели
      // (410) туда попадал текст прошлых ходов и уходил в ленту как ответ.
      finalText = turnAnswer({
        answeredText: stripGoalMark((session.getLastAssistantText?.() ?? "").trim()),
        fresh: freshAnswer,
        modelError: lastTurn?.stopReason === "error",
        compactOnly: Boolean(input.compactOnly),
        merge: mergeChatFinalText,
      });
      if(cycle){
        workNotice=cycle.finalNotice()??undefined;
        if(workNotice)finalText=workNotice;
      }
      if ((!finalText || (cycle && !workNotice)) && lastTurn?.stopReason === "error") {
        throw Object.assign(
          new Error(lastTurn.errorMessage || "модель вернула ошибку"),
          { code: "CHAT_RUN_MODEL_ERROR" },
        );
      }
      // Ответ уже собран и уйдёт в ленту — теперь можно выжимать историю.
      // Держим замок чата до конца: параллельный ход не должен открыть ту же
      // сессию, пока идёт сжатие.
      const pendingCompaction = deferredCompaction.run;
      deferredCompaction.run = null;
      if (pendingCompaction) {
        try {
          await pendingCompaction();
        } catch (error) {
          console.warn("[chats] отложенное сжатие не прошло:", error);
        }
      }
    } finally {
      safelyCaptureBudgetCases(input.chatId,input.roleId,{sessionFile:sessionManager.getSessionFile(),systemPrompt,events:budgetEvents,error:budgetFailure});
      if(toolCatalog?.researchBudget) resetTurnBudget(runId);
      steering?.close();
      closeChatSession(input.chatId, input.roleId);
      clearInterval(idleTimer);
      activeCeiling?.dispose();
      unsubscribe?.();
      try {
        session.dispose();
      } catch {
        /* уже закрыта */
      }
      resourceLoader.disposeResources();
      await scopedTask?.finishTurn(run.cancelled).catch(error=>console.warn("[scope] cleanup",String(error)));
      await external.close().catch(() => {});
      activeChatRuns.delete(runId);
    }

    if (finalSessionId) {
      // Сохраняем pi_session_id ДЛЯ СЛЕДУЮЩЕГО СООБЩЕНИЯ. Это
      // единственная запись в БД, которую делает онлайн-сессия —
      // tasks/attempts/agent_state остаются нетронутыми.
      // Поколение пишется рядом с сессией: поколение уехало (прерывание,
      // /new-session) — значит файл сессии больше не источник правды.
      persistChatRunSession(input, finalSessionId);
    }

    return { runId, sessionId: finalSessionId, text: finalText, ...(workNotice ? { workNotice } : {}), serviceTurn: serviceTurn.serviceTurn, freshAnswer,
      readEvidence:(()=>{try{return sessionReadEvidence(sessionManager.getBranch());}catch{return {paths:[],complete:false};}})() };
  } catch (turnError) {
    // Исход хода для трейса: ошибку не глотаем, только запоминаем текст.
    lastTurnError = turnError instanceof Error ? turnError.message : String(turnError);
    const goalErrorCode=(turnError as {code?:string})?.code;
    if(goalErrorCode!=="CHAT_ACTION_CONTINUE")
      goalRun?.interrupt(goalErrorCode!=="CHAT_RUN_CANCELLED" && goalErrorCode!=="CHAT_ACTION_BUDGET");
    throw turnError;
  } finally {
    // Трейс закрываем здесь: ход к этому моменту завершён (успех или ошибка),
    // а замок роли ещё держится — модель и режим в атрибутах уже проставлены.
    closeTurnTrace(lastTurnError);
    visor.finish();
    visor.stop();
    preparation.dispose();
    // Порядок важен: dispose сессии уже прошёл, замок снимаем последним, и
    // только после этого считаем ход закрытым — отложенная правка контекста
    // иначе пишет в старый лист, и её `context_edit` уходит в ветку-сестру.
    releaseChatRoleLock(input.chatId, input.roleId);
    markRunFinished();
  }
}

/**
 * Ход внешнего агента (Claude Code и т. п.) в живом чате. Агент работает в
 * своём окружении; от TaskFlow — инструкция-буст, правила чата и MCP-сервер
 * taskflow_run с операциями чата от имени участника. Сессия агента
 * продолжается между сообщениями: её id хранится в chat_sessions, как у Pi.
 */
async function runExternalChat(
  input: StartChatRunInput,
  runId: string,
): Promise<StartChatRunResult> {
  const role = input.role;
  const runtimeKey = externalRuntime(role)!;
  const command = agentBinary(runtimeKey);
  if (!command)
    throw new Error(
      `внешний агент «${roleTitle(role)}» не найден на машине — нажми «Найти агентов» в «Команде»`,
    );
  const mode: ChatWorkMode = input.mode ?? "work";
  // Домашняя папка, как при обычном запуске агента, а не песочница роли.
  const cwd = homedir();
  // Единое правило разрешений режима (server/src/runtime/chatWorkMode.ts).
  const allowed = (name: string) => modeAllowsTool(mode, name);
  const catalog = buildRoleToolCatalog({
    role,
    model: null,
    mode,
    runId,
    chatId: input.chatId,
    messageId: input.messageId,
    ...(input.roleCallChild ? { roleCallChild: true } : {}),
  });
  const operations = withTurnBudget(catalog.customTools.filter(
    (t: any) => t.name !== "taskflow" && allowed(t.name),
  ), runId, mode);
  const token = roleRunToken(role);
  const preparation = new ChatPreparationDeadline();
  let session: CliAgentSession;
  let warmLease: Awaited<ReturnType<typeof openCodeWarmChats.acquire>> | undefined;
  let completed = false;
  const systemPrompt = externalAgentBoost(roleTitle(role), operations, "chat");
  const sessionInput = {
    cwd,
    command,
    env: token ? { TASKFLOW_TOKEN: token } : undefined,
    resumeSessionId: input.sessionId ?? null,
    model: input.model,
    thinkingLevel: input.thinkingLevel,
    onModel: (model: string) => {
      db.prepare("UPDATE roles SET last_model = ? WHERE key = ?").run(model, role);
    },
    systemPrompt,
  };
  const started = performance.now();
  const metrics = (stage: string) => {
    if (runtimeKey === "opencode") console.info("[external-chat-latency]", JSON.stringify({
      timestamp: new Date().toISOString(), chat_id: input.chatId, message_id: input.messageId,
      run_id: runId, runtime: runtimeKey, reused: warmLease?.reused ?? false,
      stage, elapsed_ms: Math.round(performance.now()-started),
    }));
  };
  try {
    if (runtimeKey === "opencode" && token) {
      // The ACP process is pinned to this exact conversation generation,
      // model/effort, work mode and exposed schema. Native session/load
      // rotates the run-specific bridges, retaining only global MCPs.
      // Do not export the ordinary long-lived role JWT into the warm process.
      const key = JSON.stringify([input.chatId, input.roleId, currentChatGeneration(input.chatId,input.roleId), activeSessionIdOf(input.chatId)]);
      const signature = crypto.createHash("sha256").update(JSON.stringify([
        command, cwd, role, input.roleId, input.model ?? null, input.thinkingLevel ?? null, mode,
        Boolean(input.roleCallChild), systemPrompt, operations.map(mcpToolOf),
      ])).digest("hex");
      const bridgeRun = (bridgeToken: string) => ({
        runId, userId: roleUserId(role), token: bridgeToken, tools: operations, leaseManaged: true,
      });
      warmLease = await preparation.wait(openCodeWarmChats.acquire({
        key, signature, sessionId: input.sessionId ?? null, runId,
        userId: roleUserId(role), tools: operations,
        create: bridgeToken => createExternalAgentSession(runtimeKey, {
          ...sessionInput, env: {TASKFLOW_TOKEN: ""}, runTools: bridgeRun(bridgeToken),
        }),
        rebind: async (native,bridgeToken) => {
          if (!native.reloadAcpRun) throw new Error("ACP reload unavailable");
          await native.reloadAcpRun(externalRunMcpServers(bridgeRun(bridgeToken)));
        },
      }), lease => lease.release(false));
      session = warmLease.session;
    } else {
      session = await preparation.wait(createExternalAgentSession(runtimeKey, {
        ...sessionInput,
        runTools: token ? { runId, userId: roleUserId(role), token, tools: operations } : undefined,
      }), resource => resource.dispose());
    }
    preparation.transfer();
  } finally { preparation.dispose(); }
  metrics("adapter_acquired");
  const run: ActiveChatRun = {
    runId,
    chatId: input.chatId,
    role,
    roleId: input.roleId,
    abort: () => session.abort(),
    // Внешний CLI-агент не отдаёт waitForIdle: ждать нечего, его abort
    // завершает процесс.
    waitIdle: async () => undefined,
    // Процесс внешнего агента закрывается его abort; отдельного «конца записи»
    // у него нет, поэтому ждать нечего.
    finished: Promise.resolve(),
    startedAt: new Date().toISOString(),
    cancelled: false,
  };
  activeChatRuns.set(runId, run);
  const steering=input.deliveryOutcome
    ? registerChatSteering({chatId:input.chatId,roleId:input.roleId,executionMode:chatExecutionMode(input.chatId,input.messageId),workMode:mode,steer:text=>session.steer(text),outcome:input.deliveryOutcome})
    : null;
  // Рабочая папка роли — живому ходу: относительные пути правок файлов
  // считаются от неё («Изменения кода» под ответом, 27.10.2026).
  try { input.onEvent?.({ type: "taskflow_workspace", cwd }); } catch { /* украшение */ }
  let firstChunk = false;
  const unsubscribe = session.subscribe((event: any) => {
    const delta = event?.assistantMessageEvent;
    if (!firstChunk && (delta?.type === "thinking_delta" || delta?.type === "text_delta") && typeof delta.delta === "string" && delta.delta.length) {
      firstChunk = true;
      metrics("first_content_chunk");
    }
    steering?.observe(event);
    { const stepLabel = chatStepLabel(event); if (stepLabel) input.onStep?.(stepLabel); }
    try {
      input.onEvent?.(event);
    } catch (error) {
      console.warn("[chats] onEvent живого хода упал:", error);
    }
  });
  const timeoutMs = resolveChatRunTimeout(input.timeoutMs);
  let ceilingTimer: ReturnType<typeof setTimeout> | undefined;
  // Схема владельца 04.12.2026: история сессии Pi — в папке роли.
  const piSessionKey = (() => {
    const active = activeSessionIdOf(input.chatId);
    return active ? sessionWorkspaceKey(input.chatId, active) : input.chatId;
  })();
  try {
    metrics("prompt_start");
    await Promise.race([
      session.prompt(
        input.prompt,
      ),
      new Promise<never>((_, reject) => {
        // timeoutMs === 0 — потолка нет (дочерняя сессия, 11.11.2026).
        if (timeoutMs <= 0) return;
        ceilingTimer = setTimeout(() => {
          void session.abort();
          reject(new ChatRunTimeoutError("CHAT_RUN_CEILING", timeoutMs));
        }, timeoutMs);
      }),
    ]);
    if (run.cancelled) throw chatRunCancelledError();
    const last = session.state.messages[session.state.messages.length - 1];
    if (last?.stopReason === "error")
      throw Object.assign(
        new Error(last.errorMessage || "внешний агент вернул ошибку"),
        { code: "CHAT_RUN_MODEL_ERROR" },
      );
    const text = stripGoalMark(
      (last?.content ?? []).map((c: any) => c?.text ?? "").join("\n").trim(),
    );
    if (session.sessionId)
      persistChatRunSession(input, session.sessionId);
    completed = true;
    return { runId, sessionId: session.sessionId, text };
  } finally {
    steering?.close();
    clearTimeout(ceilingTimer);
    unsubscribe();
    const piSessionId = session.sessionId ?? null;
    if (warmLease) warmLease.release(completed && !run.cancelled, input.deliveryOutcome);
    else session.dispose();
    metrics("turn_end");
    if (runtimeKey === "pi-acp") adoptPiSessionFile(role, piSessionKey, piSessionId, { chatId: input.chatId });
    activeChatRuns.delete(runId);
  }
}

/** Отменить активную онлайн-сессию. Используется, когда владелец явно
 *  прервал разговор (например, через «Стоп» в UI). Неизвестный runId —
 *  no-op (тихий отказ), а не 404: вызывающая сторона могла опоздать
 *  с отменой, и упасть на чужой гонке — хуже, чем промолчать. */
export async function cancelChatRun(runId: string): Promise<boolean> {
  const run = activeChatRuns.get(runId);
  if (!run) return false;
  run.cancelled = true;
  // Замок не отпускаем сами (ревью 19.11.2026). Раньше «Стоп» снимал его
  // сразу после abort, а ход ещё закрывал журнал: отложенная правка контекста
  // (удалённое сообщение) успевала записать `context_edit` в старый лист,
  // правка становилась веткой-сестрой и не применялась. Теперь ждём конца
  // хода: startChatRun снимает замок в своём finally после session.dispose()
  // и только затем расписывается в run.finished.
  //
  // Один общий потолок на abort + waitForIdle + закрытие журнала (ревью
  // 19.11.2026): `session.abort()` сам ждёт waitForIdle без предела, и HTTP
  // «Стоп» мог висеть бесконечно. Потолок вышел — отвечаем, а ход дочищается
  // в фоне своим finally (dispose → замок), поэтому замок не снимаем раньше
  // времени.
  await waitAtMost(
    (async () => {
      try {
        await run.abort();
      } catch {
        /* процесс мог уже завершиться */
      }
      try {
        await run.waitIdle?.();
      } catch {
        /* ход мог завершиться сам, пока просили остановку */
      }
      await waitChatRunFinished(run);
    })(),
    chatStopWaitMs(),
  );
  // Ход закрыт (или ждать больше нельзя): слот убираем, чтобы следующее
  // сообщение не наткнулось на мёртвый ход. Замок снимает сам ход в его
  // finally — здесь его не трогаем ни в каком исходе.
  activeChatRuns.delete(runId);
  return true;
}

/** Ход, остановленный владельцем: вызывающая сторона кладёт в чат то,
 *  что роль успела написать, а не сообщение об ошибке. */
function chatRunCancelledError(): Error {
  return Object.assign(new Error("ход остановлен владельцем"), {
    code: "CHAT_RUN_CANCELLED",
  });
}

/** Остановить идущие ходы в чате: всех ролей или одной (roleId). Кнопка
 *  «Остановить» в окне чата. Возвращает число остановленных ходов. */
export async function cancelChatRunsFor(
  chatId: string,
  roleId?: string,
): Promise<number> {
  const runs = [...activeChatRuns.values()].filter(
    (run) => run.chatId === chatId && (!roleId || run.roleId === roleId),
  );
  let stopped = 0;
  for (const run of runs) {
    if (await cancelChatRun(run.runId)) stopped += 1;
  }
  return stopped;
}

/** Дождаться фактической остановки ходов роли в чате (после abort).
 *
 *  Граница прерывания (карточка 252c400e) требует именно этого: «ход
 *  остановлен» должно означать «действие уже прекратилось», иначе частичный
 *  ответ собирается на ходу, а внешняя работа продолжает жить в фоне.
 *  Предел времени обязателен: ход, который не встаёт, не должен висеть
 *  вечно. */
export async function waitChatRunsIdle(
  chatId: string,
  roleId: string | undefined,
  timeoutMs: number,
): Promise<boolean> {
  const runs = [...activeChatRuns.values()].filter(
    (run) => run.chatId === chatId && (!roleId || run.roleId === roleId),
  );
  if (!runs.length) return true;
  const wait = Promise.all(
    runs.map(async (run) => {
      try {
        await run.waitIdle?.();
      } catch {
        /* ход мог завершиться вместе с отменой */
      }
    }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), Math.max(1, timeoutMs));
    timer.unref?.();
  });
  try {
    const outcome = await Promise.race([wait.then(() => "idle" as const), limit]);
    return outcome === "idle";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Тестовая утилита: сбросить in-memory карту активных чат-сессий и
 *  локи. В проде не нужна — после рестарта процесса всё и так пусто. */
export function _resetActiveChatRunsForTests(): void {
  activeChatRuns.clear();
  // Реестр подмешивания живёт рядом с ходами: без сброса уточнение ушло бы
  // в ход, которого уже нет.
  _resetChatSteeringForTests();
}
