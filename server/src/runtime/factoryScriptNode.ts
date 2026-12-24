// Узел script-v2: пользовательский скрипт фабрики в песочнице.
//
// Мост между durable-движком (factoryScriptEngine), песочницей QuickJS
// (scriptSandbox) и побочными эффектами шага: вызов агента, вопрос владельцу,
// запись артефакта. Движок ведёт журнал и проигрывание, песочница исполняет
// код, а этот файл даёт ей API шагов и превращает итог сегмента в результат
// узла. Включается только при config.engine === "script-v2" и флаге
// FACTORY_SCRIPT_ENGINE; DAG-шаблоны идут прежним путём.

import { addFactoryArtifact, getFactoryRun, latestArtifact } from "../lib/factoryStore.js";
import { factoryScriptEngineEnabled } from "../lib/factoryScriptConfig.js";
import type { FactoryArtifactKind, FactoryNodeEnvelope, FactoryNodeResult } from "../lib/factoryTypes.js";
import type { FactoryScriptExecutor } from "../lib/factoryScriptTypes.js";
import { runFactoryScript } from "./factoryScriptEngine.js";
import { askScriptOwner } from "./factoryQuestions.js";
import { workerNodeExecutor, type FactoryNodeExecutor } from "./factoryExecutors.js";
import { createScriptSandboxDriver } from "./scriptSandbox.js";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Варианты ответа из ask(question, options): массив строк или { options: [...] }. */
function askOptionLabels(options: unknown): string[] | undefined {
  const raw = Array.isArray(options)
    ? options
    : isPlainObject(options) && Array.isArray(options.options)
      ? options.options
      : undefined;
  if (!raw) return undefined;
  const labels = raw
    .filter((item): item is string => typeof item === "string" && !!item.trim())
    .map((item) => item.trim());
  return labels.length ? labels : undefined;
}

/**
 * Нужен ли для узла новый движок скриптов. slug нужен для обкатки по списку
 * FACTORY_SCRIPT_ENGINE_SLUGS: при непустом списке флаг действует только для
 * разрешённых шаблонов.
 */
export function isFactoryScriptEngineNode(
  config: Record<string, unknown> | null | undefined,
  slug?: string | null,
): boolean {
  const templateSlug = slug ?? (typeof config?.slug === "string" ? config.slug : null);
  return config?.engine === "script-v2" && factoryScriptEngineEnabled(templateSlug);
}

function scriptSource(config: Record<string, unknown>): {
  source: string;
  language: string;
  timeoutSec: number | undefined;
  memoryMb: number | undefined;
} {
  const raw = isPlainObject(config.script) ? config.script : {};
  return {
    source: typeof raw.source === "string" ? raw.source : "",
    language: typeof raw.language === "string" ? raw.language : "js",
    timeoutSec: typeof raw.timeout_sec === "number" ? raw.timeout_sec : undefined,
    memoryMb: typeof raw.memory_mb === "number" ? raw.memory_mb : undefined,
  };
}

/** Эффекты шага скрипта: агент, вопрос, артефакт; log/phase/checkpoint только в журнале. */
function stepExecutor(env: FactoryNodeEnvelope): FactoryScriptExecutor {
  return {
    async run(context) {
      switch (context.kind) {
        case "log":
        case "phase":
        case "checkpoint":
          return { ok: true };
        case "artifact": {
          const key = String(context.input.key ?? "").trim();
          const existing = latestArtifact(env.run_id, key);
          if (existing) return { artifact_id: existing.id, reused: true };
          const artifact = addFactoryArtifact({
            runId: env.run_id,
            nodeRunId: env.node_run_id,
            nodeKey: env.node_key,
            draft: {
              key,
              kind: String(context.input.kind ?? "json") as FactoryArtifactKind,
              payload: isPlainObject(context.input.payload) ? context.input.payload : {},
              summary: typeof context.input.summary === "string" ? context.input.summary : "",
            },
          });
          return { artifact_id: artifact.id };
        }
        case "agent": {
          const options = isPlainObject(context.input.options) ? context.input.options : {};
          // options.model: 'strong'/'standard' задают ярус, иначе это ссылка на модель.
          const modelPolicy: Record<string, unknown> = isPlainObject(options.model_policy)
            ? { ...options.model_policy }
            : {};
          if (typeof options.model === "string" && options.model.trim()) {
            const model = options.model.trim();
            if (model === "strong" || model === "standard") modelPolicy.tier = model;
            else modelPolicy.model = model;
          }
          const config: Record<string, unknown> = {
            ...env.config,
            prompt: String(context.input.prompt ?? ""),
            skill_id: typeof options.skill_id === "string" ? options.skill_id : undefined,
            ...(Object.keys(modelPolicy).length ? { model_policy: modelPolicy } : {}),
            ...(options.tools !== undefined ? { tools: options.tools } : {}),
            ...(options.tool_preset !== undefined ? { tool_preset: options.tool_preset } : {}),
            ...(options.max_turns !== undefined ? { max_turns: options.max_turns } : {}),
            ...(options.timeout_sec !== undefined ? { timeout_sec: options.timeout_sec } : {}),
          };
          const result = await workerNodeExecutor({ ...env, config });
          // Провал агента не должен выглядеть успешным шагом: иначе при
          // проигрывании он вернётся как готовый результат.
          if (result.status !== "succeeded") {
            throw new Error(
              result.error || result.summary || `agent-шаг завершился со статусом ${result.status}`,
            );
          }
          // Артефакты агента пишем сразу: повторный шаг с тем же ключом не дублируется.
          for (const draft of result.artifacts ?? []) {
            if (!latestArtifact(env.run_id, draft.key)) {
              addFactoryArtifact({ runId: env.run_id, nodeRunId: env.node_run_id, nodeKey: env.node_key, draft });
            }
          }
          return result;
        }
        case "ask": {
          const run = getFactoryRun(env.run_id);
          if (!run) throw new Error(`запуск ${env.run_id} не найден`);
          const question = String(context.input.question ?? "").trim() || "Нужен ответ владельца";
          askScriptOwner({
            run,
            nodeRunId: env.node_run_id,
            nodeKey: env.node_key,
            question,
            stepId: context.step_id,
            options: askOptionLabels(context.input.options),
          });
          return { question };
        }
        default:
          throw new Error(`шаг «${context.kind}» не поддержан script-v2`);
      }
    },
  };
}

/** Исполнитель узла script-v2. */
export const scriptEngineNodeExecutor: FactoryNodeExecutor = async (env) => {
  const script = scriptSource(env.config);
  if (!script.source.trim()) {
    return { status: "failed", summary: "script-v2 без исходника", error: "config.script.source пуст" };
  }
  if (script.language !== "js") {
    return {
      status: "failed",
      summary: `язык «${script.language}» не поддержан`,
      error: "в v1 песочница исполняет только JavaScript (js)",
    };
  }
  const timeoutSec = numberOr(script.timeoutSec, env.budget?.timeout_sec ?? 900);
  const memoryMb = numberOr(script.memoryMb, 64);
  try {
    const outcome = await runFactoryScript({
      runId: env.run_id,
      nodeRunId: env.node_run_id,
      workerId: `script-node-${env.node_run_id}-${env.attempt}`,
      args: env.input,
      driver: createScriptSandboxDriver({ source: script.source, timeoutMs: timeoutSec * 1000, memoryMb }),
      executor: stepExecutor(env),
    });
    if (outcome.status === "completed") {
      const summary = "Скрипт выполнен";
      return {
        status: "succeeded",
        summary,
        output: { result: outcome.result, steps: outcome.steps },
      } satisfies FactoryNodeResult;
    }
    if (outcome.status === "suspended") {
      const reason =
        outcome.reason === "ask"
          ? "Скрипт ждёт ответа владельца"
          : outcome.reason === "wait"
            ? "Скрипт ждёт паузу шага"
            : "Шаг скрипта исполняется другим воркером";
      return {
        status: "blocked",
        summary: reason,
        blocked: { kind: outcome.reason, reason },
        // wait: воркер вернёт попытку в очередь по сроку, а не оставит её blocked.
        ...(outcome.retryAfterMs !== undefined ? { metrics: { retry_after_ms: outcome.retryAfterMs } } : {}),
      } satisfies FactoryNodeResult;
    }
    return { status: "failed", summary: "Скрипт завершился ошибкой", error: outcome.error };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: "failed", summary: "Скрипт не выполнен", error: message.slice(0, 4000) };
  }
};
