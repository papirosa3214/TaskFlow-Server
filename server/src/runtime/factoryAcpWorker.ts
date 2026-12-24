// ACP-lane фабричного worker (этап 2): безличный исполнитель узла skill или
// worker через внешнего ACP-агента из реестра TaskFlow (lib/externalAgents.ts).
// Та же дисциплина, что у Pi-lane: только инструкция навыка/узла, узкий
// NodeEnvelope, контракт результата и коррекция в ту же сессию; никаких ролей,
// чатов и планов TaskFlow агенту не передаётся.

import { agentBinary, knownAgent } from "../lib/externalAgents.js";
import {
  factoryNodeResultErrors,
  type FactoryNodeEnvelope,
  type FactoryNodeResult,
} from "../lib/factoryTypes.js";
import { createExternalAgentSession } from "./externalAgentSession.js";
import {
  buildFactoryWorkerSystemPrompt,
  buildFactoryWorkerUserPrompt,
  extractFactoryWorkerJson,
} from "./factoryPiWorker.js";
import { outputContractViolation } from "./factoryRunner.js";
import { factoryNodeWorkspace } from "./nodeContext.js";

export interface FactoryAcpWorkerJob {
  instructions: string;
  agentId: string;
  workspacePolicy?: unknown;
  model?: string;
  timeoutSec?: number;
  maxFixRounds?: number;
}

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout();
      } catch {
        /* отмена не должна маскировать таймаут */
      }
      reject(new Error(`таймаут ACP-узла (${Math.round(ms / 1000)} с)`));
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

export async function runFactoryAcpAgentWorker(
  envelope: FactoryNodeEnvelope,
  job: FactoryAcpWorkerJob,
): Promise<FactoryNodeResult> {
  const instructions = typeof job.instructions === "string" ? job.instructions.trim() : "";
  if (!instructions) return { status: "failed", summary: "worker без инструкции", error: "instructions пусты" };
  const agent = knownAgent(job.agentId);
  if (!agent) {
    return {
      status: "blocked",
      summary: "ACP-агент не найден",
      blocked: { kind: "capability", reason: `ACP-агент «${job.agentId}» не найден в реестре TaskFlow` },
    };
  }
  if (agent.adapter !== "acp") {
    return {
      status: "blocked",
      summary: "агент не поддерживает ACP",
      blocked: { kind: "capability", reason: `агент «${job.agentId}» не ACP (${agent.adapter ?? "без адаптера"})` },
    };
  }
  const command = agentBinary(agent.runtime);
  if (!command) {
    return {
      status: "blocked",
      summary: "ACP-агент не установлен",
      blocked: { kind: "capability", reason: `бинарник ACP-агента «${job.agentId}» (${agent.binary}) не найден` },
    };
  }
  const timeoutSec =
    typeof job.timeoutSec === "number" && Number.isFinite(job.timeoutSec) && job.timeoutSec > 0
      ? Math.min(3600, Math.floor(job.timeoutSec))
      : Number(envelope.budget?.timeout_sec) > 0
        ? Math.min(3600, Math.floor(Number(envelope.budget.timeout_sec)))
        : 900;
  const maxFixRounds =
    typeof job.maxFixRounds === "number" && Number.isFinite(job.maxFixRounds) && job.maxFixRounds >= 0
      ? Math.floor(job.maxFixRounds)
      : 2;
  const workspace =
    envelope.workspace?.path ||
    factoryNodeWorkspace({ id: envelope.run_id, task_id: envelope.task_id }, job.workspacePolicy).path;
  const systemPrompt = buildFactoryWorkerSystemPrompt(instructions, envelope);
  let session: any = null;
  try {
    session = await createExternalAgentSession(agent.runtime, {
      cwd: workspace,
      command,
      systemPrompt,
      ...(job.model ? { model: job.model } : {}),
    });
    let prompt = buildFactoryWorkerUserPrompt(envelope);
    let lastProblem = "";
    for (let round = 0; round <= maxFixRounds; round++) {
      await withTimeout(Promise.resolve(session.prompt(prompt)), timeoutSec * 1000, () => {
        try {
          void session.abort?.();
        } catch {
          /* сессия могла завершиться */
        }
      });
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
      summary: "ACP worker не вернул валидный результат",
      error: `после ${maxFixRounds + 1} попыт(ок) ответ не принят: ${lastProblem || "неизвестная причина"}`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: "failed", summary: "ошибка ACP worker", error: message.slice(0, 1000) };
  } finally {
    try {
      session?.dispose?.();
    } catch {
      /* сессия могла не создаться */
    }
  }
}
