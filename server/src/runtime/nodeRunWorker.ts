// Воркер очереди узлов фабрики (MAK-408, этап 1).
//
// Забирает готовый узел с арендой (claimNextNodeRun), продлевает аренду, пока
// узел считается, отдаёт конверт исполнителю вида (context/script — сейчас,
// skill/worker — на этапе 2), проверяет контракт результата, сохраняет
// артефакты и двигает граф (advanceRun). Протухшие аренды возвращаются в
// очередь/закрываются в expireNodeRunLeases при каждом тике.

import crypto from "node:crypto";
import {
  addFactoryArtifact,
  getNodeRunRowById,
  latestContextFor,
} from "../lib/factoryStore.js";
import { FactoryStoreError } from "../lib/factoryStore.js";
import {
  factoryNodeResultErrors,
  type FactoryNodeEnvelope,
  type FactoryNodeKind,
  type FactoryNodeResult,
} from "../lib/factoryTypes.js";
import { advanceRun, contractViolation } from "./factoryRunner.js";
import {
  factoryExecutorKinds,
  resolveFactoryNodeExecutor,
} from "./factoryExecutors.js";
import { isFactoryScriptEngineNode, scriptEngineNodeExecutor } from "./factoryScriptNode.js";
import { factoryNodeWorkspace } from "./nodeContext.js";
import { openFactoryQuestion } from "./factoryQuestions.js";
import {
  claimNextNodeRun,
  completeNodeRunAttempt,
  expireNodeRunLeases,
  failNodeRunAttempt,
  renewNodeRunLease,
  requeueNodeRunAttempt,
} from "./nodeRunQueue.js";

export interface ProcessNodeOptions {
  workerId?: string;
  leaseSeconds?: number;
  heartbeatMs?: number;
  /** Виды узлов, которые готов взять этот вызов (по умолчанию — с исполнителем). */
  kinds?: readonly FactoryNodeKind[];
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && !!v.trim()) : [];
}

function defaultTools(kind: FactoryNodeKind): string[] {
  if (kind === "context") return [];
  if (kind === "script") return [];
  return ["read", "grep", "find", "ls"];
}

function buildEnvelope(
  run: { id: string; task_id: string | null },
  nodeRunId: string,
  node: { node_key: string; kind: FactoryNodeKind; config: Record<string, unknown>; output_contract: Record<string, unknown> },
  attempt: number,
  input: Record<string, unknown>,
): FactoryNodeEnvelope {
  const contextArtifact = latestContextFor(run.id);
  const ctxPayload = (contextArtifact?.payload ?? {}) as Record<string, unknown>;
  const config = node.config ?? {};
  const modelPolicy =
    config.model_policy && typeof config.model_policy === "object" && !Array.isArray(config.model_policy)
      ? (config.model_policy as Record<string, unknown>)
      : {};
  return {
    run_id: run.id,
    task_id: run.task_id,
    node_key: node.node_key,
    node_run_id: nodeRunId,
    attempt,
    kind: node.kind,
    config,
    output_contract: node.output_contract ?? {},
    input,
    context: {
      artifact_id: contextArtifact?.id ?? null,
      text: typeof ctxPayload.text === "string" ? ctxPayload.text : "",
      refs: stringList(ctxPayload.refs),
    },
    tools: Array.isArray(config.tools) ? stringList(config.tools) : defaultTools(node.kind),
    workspace: factoryNodeWorkspace(run, config.workspace_policy),
    budget: {
      timeout_sec: numberOr(config.timeout_sec, 900),
      max_turns: numberOr(config.max_turns, 12),
    },
    model_policy: modelPolicy,
  };
}

/**
 * Забрать и выполнить один узел. Возвращает false, если подходящей работы
 * в очереди нет. Экспорт нужен и циклу воркера, и точечным тестам.
 */
export async function processOneNode(options: ProcessNodeOptions = {}): Promise<boolean> {
  const workerId = options.workerId ?? `node-worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const leaseSeconds = Math.max(2, Math.floor(options.leaseSeconds ?? 120));
  const kinds = (options.kinds ?? factoryExecutorKinds()).filter((k) => !!resolveFactoryNodeExecutor(k));
  if (!kinds.length) return false;
  const claimed = claimNextNodeRun({ workerId, leaseSeconds, kinds });
  if (!claimed) return false;
  const { nodeRun, run, node } = claimed;
  const heartbeatMs = Math.max(250, Math.floor(options.heartbeatMs ?? (leaseSeconds * 1000) / 3));
  const heartbeat = setInterval(() => {
    try {
      renewNodeRunLease({ nodeRunId: nodeRun.id, workerId, leaseSeconds });
    } catch {
      /* аренду продлим на следующем тике; ошибка записи не роняет ход */
    }
  }, heartbeatMs);
  (heartbeat as any).unref?.();

  const failAttempt = (error: unknown) => {
    const failed = failNodeRunAttempt({ nodeRunId: nodeRun.id, workerId, error });
    if (failed?.outcome === "failed") advanceRun(run.id);
  };

  try {
    // script-v2 идёт через движок скриптов только при включённом флаге;
    // DAG-шаблоны и старый script-узел остаются на прежнем исполнителе.
    const executor = isFactoryScriptEngineNode(node.config, run.template_slug)
      ? scriptEngineNodeExecutor
      : resolveFactoryNodeExecutor(node.kind);
    if (!executor) {
      failAttempt(new Error(`исполнитель узла «${node.kind}» не зарегистрирован`));
      return true;
    }
    const envelope = buildEnvelope(run, nodeRun.id, node, nodeRun.attempt, nodeRun.input);
    const raw = await executor(envelope);
    // «Стоп» отзывает аренду. Запоздалый результат не пишет артефакты и не двигает граф.
    const current = getNodeRunRowById(nodeRun.id);
    if (current?.status !== "running" || current.lease_owner !== workerId) return true;
    const shapeErrors = factoryNodeResultErrors(raw);
    if (shapeErrors.length) {
      failAttempt(new Error("неверный результат узла: " + shapeErrors.join("; ")));
      return true;
    }
    const result = raw as FactoryNodeResult;
    if (result.status === "succeeded") {
      const violation = contractViolation(node, result);
      if (violation) {
        failAttempt(new Error(violation));
        return true;
      }
    }
    for (const draft of result.artifacts ?? []) {
      addFactoryArtifact({ runId: run.id, nodeRunId: nodeRun.id, nodeKey: node.node_key, draft });
    }
    if (result.status === "failed") {
      failAttempt(new Error(result.error || result.summary || "узел завершился ошибкой"));
      return true;
    }
    if (result.status === "blocked" || result.status === "needs_input") {
      // script-v2: wait не вопрос владельцу. Возвращаем ту же попытку в очередь
      // со сроком, чтобы продолжение подхватилось само по available_at.
      const retryAfterMs =
        typeof result.metrics?.retry_after_ms === "number" ? result.metrics.retry_after_ms : 0;
      // wait(0) или уже истёкший срок (округление в 0) тоже продолжается сам:
      // не меньше секунды задержки, чтобы не крутить попытку вхолостую.
      if (result.blocked?.kind === "wait") {
        const requeued = requeueNodeRunAttempt({
          nodeRunId: nodeRun.id,
          workerId,
          delaySeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        });
        if (requeued) return true;
      }
      const reason = result.blocked?.reason || result.error || result.summary || "нужен ввод или продолжение";
      const completed = completeNodeRunAttempt({
        nodeRunId: nodeRun.id,
        workerId,
        status: "blocked",
        output: result,
        error: reason,
      });
      if (completed) {
        try {
          openFactoryQuestion({ run, nodeRunId: completed.id, nodeKey: node.node_key, question: reason });
        } catch (questionError) {
          console.warn("[factory-node-worker] вопрос владельцу не открыт:", questionError);
        }
      }
    } else if (result.status === "skipped") {
      completeNodeRunAttempt({
        nodeRunId: nodeRun.id,
        workerId,
        status: "skipped",
        output: result,
        error: result.error ?? null,
      });
    } else {
      completeNodeRunAttempt({ nodeRunId: nodeRun.id, workerId, status: "succeeded", output: result });
    }
    advanceRun(run.id);
  } catch (error) {
    try {
      failAttempt(error);
    } catch (failError) {
      console.warn("[factory-node-worker] не удалось отметить провал узла:", failError);
    }
  } finally {
    clearInterval(heartbeat);
  }
  return true;
}

let stopCurrentWorker: (() => Promise<void>) | null = null;

/**
 * Запустить цикл воркера очереди узлов. Вызывается из server listen после
 * старта (как roleRunWorker); в buildApp/тестах не стартует.
 */
export function startNodeRunWorker(options?: {
  pollMs?: number;
  workerId?: string;
  concurrency?: number;
  leaseSeconds?: number;
}): () => Promise<void> {
  if (stopCurrentWorker) return stopCurrentWorker;
  const baseId = options?.workerId ?? `node-worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const pollMs = Math.max(50, Math.floor(options?.pollMs ?? 500));
  const lanes = Math.max(1, Math.min(8, Math.floor(options?.concurrency ?? 4)));
  let stopping = false;
  const loops: Array<Promise<void> | null> = Array.from({ length: lanes }, () => null);

  const tick = (): void => {
    if (stopping) return;
    try {
      const expiredRuns = expireNodeRunLeases();
      for (const runId of expiredRuns) {
        try {
          advanceRun(runId);
        } catch (error) {
          console.warn("[factory-node-worker] advanceRun после истечения аренды упал:", error);
        }
      }
    } catch (error) {
      console.warn("[factory-node-worker] expireNodeRunLeases упал:", error);
    }
    for (let lane = 0; lane < lanes; lane++) {
      if (loops[lane]) continue;
      loops[lane] = (async () => {
        while (!stopping) {
          const handled = await processOneNode({
            workerId: `${baseId}-${lane}`,
            leaseSeconds: options?.leaseSeconds,
          }).catch((error) => {
            if (!(error instanceof FactoryStoreError)) {
              console.warn("[factory-node-worker] processOneNode упал:", error);
            }
            return false;
          });
          if (!handled) break;
        }
      })().finally(() => {
        loops[lane] = null;
      });
    }
  };

  tick();
  const timer = setInterval(tick, pollMs);
  timer.unref();
  stopCurrentWorker = async () => {
    stopping = true;
    clearInterval(timer);
    await Promise.all(loops.filter(Boolean));
    stopCurrentWorker = null;
  };
  return stopCurrentWorker;
}
