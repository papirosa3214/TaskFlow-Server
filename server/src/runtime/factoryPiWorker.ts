// Pi-lane фабричного worker (MAK-408 / этап 2): безличный исполнитель узла
// skill или worker. Никаких ролей, планов, слотов и чатов: только инструкция
// навыка/узла, узкий NodeEnvelope и allowlist инструментов.
//
// Сессия Pi создаётся на один узел, systemPrompt собирается здесь (без
// role-файлов), модель — из model_policy/model каталога, результат — строгий
// JSON NodeResult с коррекцией в ту же сессию до max_fix_rounds раз.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  factoryNodeResultErrors,
  type FactoryNodeEnvelope,
  type FactoryNodeResult,
} from "../lib/factoryTypes.js";
import { parseModelRef } from "../lib/attemptModel.js";
import { loadRoleRouting } from "../roleRouting.js";
import { pickStartModel } from "./providerFailover.js";
import { getModelRuntime } from "./PiRuntimeAdapter.js";
import { outputContractViolation } from "./factoryRunner.js";
import { factoryRunWorkspace } from "./nodeContext.js";

/** Allowlist инструментов фабричного worker. Никаких taskflow_* и планов. */
export const FACTORY_WORKER_TOOL_ALLOWLIST = [
  "read",
  "grep",
  "find",
  "ls",
  "edit",
  "write",
  "bash",
] as const;

export const FACTORY_WORKER_TOOL_PRESETS: Record<string, readonly string[]> = {
  read_only: ["read", "grep", "find", "ls"],
  edit_test: ["read", "grep", "find", "ls", "edit", "write", "bash"],
};

export function resolveFactoryWorkerTools(input: { tools?: unknown; toolPreset?: unknown }): string[] {
  const allowed = new Set<string>(FACTORY_WORKER_TOOL_ALLOWLIST);
  if (Array.isArray(input.tools) && input.tools.length) {
    return [...new Set(input.tools.filter((t): t is string => typeof t === "string" && allowed.has(t)))];
  }
  const preset =
    typeof input.toolPreset === "string" && FACTORY_WORKER_TOOL_PRESETS[input.toolPreset]
      ? input.toolPreset
      : "read_only";
  return [...FACTORY_WORKER_TOOL_PRESETS[preset]];
}

function toolContractText(contract: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof contract.artifact_key === "string" && contract.artifact_key.trim()) {
    parts.push(`обязательный артефакт: key="${contract.artifact_key.trim()}"` + (typeof contract.kind === "string" && contract.kind.trim() ? `, kind="${contract.kind.trim()}"` : ""));
  }
  if (contract.schema && typeof contract.schema === "object") {
    parts.push("output должен соответствовать JSON Schema: " + JSON.stringify(contract.schema));
  }
  return parts.length ? parts.join("; ") : "особых требований к артефактам нет";
}

export function buildFactoryWorkerSystemPrompt(instructions: string, envelope: FactoryNodeEnvelope): string {
  return [
    "Ты — безличный worker фабрики TaskFlow (движок процессов).",
    "Ты не роль и не участник чата: у тебя нет памяти прошлых ходов, планов, слотов и доски TaskFlow.",
    "Работай только в рабочей папке узла. Не выдумывай факты и пути: используй только то, что есть в конверте и на диске.",
    "",
    "## Инструкция узла",
    instructions.trim(),
    "",
    "## Контракт результата",
    toolContractText(envelope.output_contract ?? {}),
    "",
    "Верни ТОЛЬКО один JSON-объект NodeResult, без markdown и комментариев:",
    '{"status":"succeeded|failed|blocked|needs_input|skipped","summary":"1-3 предложения","artifacts":[{"key":"...","kind":"context|text|json|patch|file|report|result|log","uri":null,"payload":{},"summary":"..."}],"error":null,"blocked":null,"metrics":{},"output":{}}',
  ].join("\n");
}

export function buildFactoryWorkerUserPrompt(envelope: FactoryNodeEnvelope): string {
  return "Конверт узла (вход, контекст, бюджет):\n" + JSON.stringify(envelope, null, 2) + "\n\nВерни только JSON NodeResult.";
}

export function extractFactoryWorkerJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: "пустой ответ модели" };
  const candidates: string[] = [trimmed];
  const fenced = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1].trim());
  candidates.push(...fenced);
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { ok: true, value: parsed };
      }
    } catch {
      /* пробуем следующий вариант */
    }
  }
  return { ok: false, error: "в ответе нет JSON-объекта" };
}

function lastAssistantText(session: any): string {
  const messages: any[] = Array.isArray(session?.state?.messages) ? session.state.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    const content = Array.isArray(message.content) ? message.content : [];
    const text = content
      .filter((block: any) => block?.type === "text")
      .map((block: any) => String(block.text ?? ""))
      .join("")
      .trim();
    if (text) return text;
  }
  return "";
}

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout();
      } catch {
        /* отмена не должна маскировать таймаут */
      }
      reject(new Error(`таймаут узла (${Math.round(ms / 1000)} с)`));
    }, ms);
    (timer as any).unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export interface FactoryWorkerJob {
  instructions: string;
  tools?: unknown;
  toolPreset?: unknown;
  modelPolicy?: Record<string, unknown>;
  maxTurns?: number;
  timeoutSec?: number;
  maxFixRounds?: number;
}

async function resolveWorkerModel(policy: Record<string, unknown>): Promise<{
  runtime: any;
  model: any;
}> {
  const runtime: any = await getModelRuntime();
  const explicit = typeof policy?.model === "string" && policy.model.trim() ? policy.model.trim() : "";
  const tier = typeof policy?.tier === "string" ? policy.tier : "standard";
  const ref =
    explicit ||
    (process.env.FACTORY_WORKER_MODEL || "").trim() ||
    pickStartModel(loadRoleRouting(), tier === "strong" ? "critic_verifier" : "builder");
  const { provider, id } = parseModelRef(ref);
  const model =
    runtime.getModel?.(provider, id) ??
    ((await runtime.getAvailable?.()) ?? []).find((m: any) => m.id === id);
  if (!model) throw new Error(`модель «${ref}» недоступна`);
  return { runtime, model };
}

export async function runFactoryAgentWorker(
  envelope: FactoryNodeEnvelope,
  job: FactoryWorkerJob,
): Promise<FactoryNodeResult> {
  const instructions = typeof job.instructions === "string" ? job.instructions.trim() : "";
  if (!instructions) return { status: "failed", summary: "worker без инструкции", error: "instructions пусты" };
  const timeoutSec =
    typeof job.timeoutSec === "number" && Number.isFinite(job.timeoutSec) && job.timeoutSec > 0
      ? Math.min(3600, Math.floor(job.timeoutSec))
      : Number(envelope.budget?.timeout_sec) > 0
        ? Math.min(3600, Math.floor(Number(envelope.budget.timeout_sec)))
        : 900;
  const maxTurns =
    typeof job.maxTurns === "number" && Number.isFinite(job.maxTurns) && job.maxTurns > 0
      ? Math.floor(job.maxTurns)
      : Number(envelope.budget?.max_turns) > 0
        ? Math.floor(Number(envelope.budget.max_turns))
        : 12;
  const maxFixRounds =
    typeof job.maxFixRounds === "number" && Number.isFinite(job.maxFixRounds) && job.maxFixRounds >= 0
      ? Math.floor(job.maxFixRounds)
      : 2;
  const tools = resolveFactoryWorkerTools(job);
  const workspace = envelope.workspace?.path || factoryRunWorkspace(envelope.run_id);
  fs.mkdirSync(workspace, { recursive: true });
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "taskflow-factory-worker-"));
  let session: any = null;
  let loader: any = null;
  let turns = 0;
  let abortReason = "";
  try {
    const { runtime, model } = await resolveWorkerModel(job.modelPolicy ?? envelope.model_policy ?? {});
    const settings = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    loader = new DefaultResourceLoader({
      cwd: workspace,
      agentDir,
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noContextFiles: true,
      systemPrompt: buildFactoryWorkerSystemPrompt(instructions, envelope),
      appendSystemPrompt: [],
    });
    await loader.reload();
    const thinkingLevel =
      typeof job.modelPolicy?.effort === "string"
        ? job.modelPolicy.effort
        : typeof envelope.model_policy?.effort === "string"
          ? envelope.model_policy.effort
          : model?.reasoning
            ? "medium"
            : "off";
    const created = await createAgentSession({
      cwd: workspace,
      agentDir,
      model,
      modelRuntime: runtime,
      thinkingLevel: thinkingLevel as any,
      tools,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(),
      settingsManager: settings,
    });
    session = created.session;
    session?.subscribe?.((event: any) => {
      if (event?.type === "message_end" && event?.message?.role === "assistant") {
        turns += 1;
        if (turns > maxTurns) {
          abortReason = `превышен лимит ходов worker (${maxTurns})`;
          try {
            session?.abort?.();
          } catch {
            /* отмена могла не успеть */
          }
        }
      }
    });
    const abortOnTimeout = () => {
      abortReason = abortReason || `таймаут узла (${timeoutSec} с)`;
      try {
        session?.abort?.();
      } catch {
        /* уже закрыта */
      }
    };
    const userPrompt = buildFactoryWorkerUserPrompt(envelope);
    let prompt = userPrompt;
    let lastProblem = "";
    for (let round = 0; round <= maxFixRounds; round++) {
      await withTimeout(Promise.resolve(session.prompt(prompt)), timeoutSec * 1000, abortOnTimeout);
      if (abortReason) {
        return { status: "failed", summary: "worker остановлен", error: abortReason };
      }
      const text = lastAssistantText(session);
      const parsed = extractFactoryWorkerJson(text);
      if (!parsed.ok) {
        lastProblem = `ответ не JSON: ${parsed.error}`;
        prompt = `Твой предыдущий ответ не прошёл проверку: ${lastProblem}. Верни ТОЛЬКО JSON-объект NodeResult по контракту, без markdown.`;
        continue;
      }
      const shapeErrors = factoryNodeResultErrors(parsed.value);
      if (shapeErrors.length) {
        lastProblem = `ответ не соответствует форме NodeResult: ${shapeErrors.join("; ")}`;
        prompt = `Исправь ответ: ${lastProblem}. Верни только JSON NodeResult.`;
        continue;
      }
      const result = parsed.value as FactoryNodeResult;
      const violation = outputContractViolation(envelope.output_contract, result);
      if (violation) {
        lastProblem = violation;
        prompt = `Ответ не прошёл контракт: ${violation}. Исправь результат и верни только JSON NodeResult.`;
        continue;
      }
      return result;
    }
    return {
      status: "failed",
      summary: "worker не вернул валидный результат",
      error: `после ${maxFixRounds + 1} попыт(ок) ответ не принят: ${lastProblem || "неизвестная причина"}`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: "failed", summary: "ошибка запуска worker", error: message.slice(0, 1000) };
  } finally {
    try {
      session?.dispose?.();
    } catch {
      /* сессия могла не создаться */
    }
    try {
      loader?.disposeResources?.();
    } catch {
      /* ресурсы могли не загрузиться */
    }
    try {
      fs.rmSync(agentDir, { recursive: true, force: true });
    } catch {
      /* временная папка могла исчезнуть */
    }
  }
}
