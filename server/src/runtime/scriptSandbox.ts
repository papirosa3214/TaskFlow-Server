// Драйвер песочницы скриптов фабрики: QuickJS в отдельном worker_threads.
//
// Движок (factoryScriptEngine) остаётся в основном потоке и отвечает за журнал,
// ключи, хеши и проигрывание. Песочница исполняет только пользовательский код,
// а API шагов пробрасывает назад в движок через __hostCall: каждый вызов шага
// превращается в RPC «worker → основной поток → ответ».
//
// Поток нужен из-за синхронной природы QuickJS: долгий или зацикленный скрипт
// не должен блокировать event loop сервера. Жёсткий таймаут страхует
// interrupt handler: если поток не ответил, worker.terminate() закрывает его.

import { Worker } from "node:worker_threads";
import type { FactoryScriptApi, FactoryScriptDriver } from "../lib/factoryScriptTypes.js";

export interface ScriptSandboxOptions {
  /** Исходник пользовательского скрипта (JS). */
  source: string;
  /** Дедлайн сегмента в миллисекундах (по умолчанию 15 минут). */
  timeoutMs?: number;
  /** Лимит памяти QuickJS в мегабайтах (по умолчанию 64). */
  memoryMb?: number;
}

interface CallMessage {
  type: "call";
  id: number;
  name: string;
  payload: string;
}

interface DoneMessage {
  type: "done";
  result: string;
}

interface ErrorMessage {
  type: "error";
  error: string;
}

type WorkerMessage = CallMessage | DoneMessage | ErrorMessage;

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_MEMORY_MB = 64;
const HARD_TIMEOUT_GRACE_MS = 5000;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 4000);
}

/**
 * Путь к воркеру: в исходниках (tsx/vitest) это .ts и Node стирает типы сам,
 * в собранном dist рядом лежит скомпилированный .js.
 */
function sandboxWorkerUrl(): URL {
  const file = import.meta.url.endsWith(".ts") ? "./scriptSandboxWorker.ts" : "./scriptSandboxWorker.js";
  return new URL(file, import.meta.url);
}

function apiHandlers(api: FactoryScriptApi): Record<string, (payload: Record<string, unknown>) => unknown> {
  return {
    phase: (payload) => api.phase(String(payload.name ?? "")),
    log: (payload) => api.log(String(payload.message ?? ""), payload.data),
    agent: (payload) => api.agent(String(payload.prompt ?? ""), asObject(payload.options)),
    ask: (payload) =>
      payload.options === null || payload.options === undefined
        ? api.ask(String(payload.question ?? ""))
        : api.ask(String(payload.question ?? ""), payload.options as string[] | Record<string, unknown>),
    artifact: (payload) =>
      api.artifact(
        String(payload.key ?? ""),
        String(payload.kind ?? ""),
        payload.payload,
        typeof payload.summary === "string" && payload.summary ? payload.summary : undefined,
      ),
    wait: (payload) => api.wait(Number(payload.seconds)),
    checkpoint: (payload) => api.checkpoint(String(payload.name ?? "")),
  };
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Создать драйвер FactoryScriptDriver, исполняющий исходник в песочнице.
 * Драйвер одноразовый: каждый вызов runFactoryScript поднимает свой worker.
 */
export function createScriptSandboxDriver(options: ScriptSandboxOptions): FactoryScriptDriver {
  const timeoutMs = clamp(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 100, 24 * 60 * 60 * 1000);
  const memoryMb = clamp(options.memoryMb ?? DEFAULT_MEMORY_MB, 1, 1024);

  return async ({ args, api }) => {
    const handlers = apiHandlers(api);
    return await new Promise<unknown>((resolve, reject) => {
      // execArgv наследуется от родителя: в vitest это его загрузчик, в dist
      // ничего дополнительно не нужно (Node 22+ стирает типы .ts сам).
      const worker = new Worker(sandboxWorkerUrl(), {
        workerData: { source: options.source, args, timeoutMs, memoryMb },
      });
      let settled = false;
      // Жёсткий таймаут считает только исполнение песочницы: на время вызовов
      // шагов (agent, ask) часы останавливаются, иначе ожидание ответа съедает
      // бюджет и убивает живой worker.
      let hardTimer: ReturnType<typeof setTimeout> | null = null;
      let remainingMs = timeoutMs + HARD_TIMEOUT_GRACE_MS;
      let timerStartedAt = 0;
      let pendingCalls = 0;
      const finish = (settle: (value: unknown) => void, value: unknown): void => {
        if (settled) return;
        settled = true;
        if (hardTimer) clearTimeout(hardTimer);
        hardTimer = null;
        void worker.terminate().catch(() => undefined);
        settle(value);
      };
      const armTimer = (): void => {
        if (settled || hardTimer) return;
        timerStartedAt = Date.now();
        hardTimer = setTimeout(() => {
          hardTimer = null;
          finish(reject, new Error(`таймаут песочницы: ${Math.ceil(timeoutMs / 1000)} с`));
        }, remainingMs);
        hardTimer.unref?.();
      };
      const pauseTimer = (): void => {
        if (!hardTimer) return;
        clearTimeout(hardTimer);
        hardTimer = null;
        remainingMs = Math.max(0, remainingMs - (Date.now() - timerStartedAt));
      };
      const releaseCall = (): void => {
        pendingCalls = Math.max(0, pendingCalls - 1);
        if (pendingCalls === 0 && !settled) armTimer();
      };
      armTimer();

      worker.on("message", (message: WorkerMessage) => {
        if (message.type === "call") {
          pendingCalls += 1;
          pauseTimer();
          const handler = handlers[message.name];
          if (!handler) {
            worker.postMessage({
              type: "reply",
              id: message.id,
              ok: false,
              error: `неизвестный вызов шага: ${message.name}`,
            });
            releaseCall();
            return;
          }
          let payload: Record<string, unknown> = {};
          try {
            payload = (JSON.parse(message.payload) ?? {}) as Record<string, unknown>;
          } catch {
            payload = {};
          }
          Promise.resolve()
            .then(() => handler(payload))
            .then(
              (result) => {
                if (settled) return;
                worker.postMessage({
                  type: "reply",
                  id: message.id,
                  ok: true,
                  result: JSON.stringify(result === undefined ? null : result),
                });
                releaseCall();
              },
              (error: unknown) => {
                if (settled) return;
                worker.postMessage({ type: "reply", id: message.id, ok: false, error: errorMessage(error) });
                releaseCall();
                // Ошибка шага (включая приостановку ask) важнее ответа воркера:
                // движок должен получить её как есть.
                finish(reject, error);
              },
            );
          return;
        }
        if (message.type === "done") {
          let result: unknown = null;
          try {
            result = JSON.parse(message.result);
          } catch {
            result = null;
          }
          finish(resolve, result);
          return;
        }
        if (message.type === "error") finish(reject, new Error(message.error || "песочница завершилась ошибкой"));
      });
      worker.on("error", (error) => finish(reject, error));
      worker.on("exit", (code) => {
        if (!settled) finish(reject, new Error(`песочница завершилась с кодом ${code}`));
      });
    });
  };
}
