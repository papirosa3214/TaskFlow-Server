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

  return async ({ args, api }) => runSandbox(options.source,args,apiHandlers(api),{timeoutMs,memoryMb});
}

type SandboxHandler = (payload: Record<string, unknown>) => unknown;
type SandboxRunOptions = {timeoutMs:number;memoryMb:number;codeMode?:boolean;signal?:AbortSignal};
export function runCodeSandbox(source:string,call:SandboxHandler,signal?:AbortSignal):Promise<unknown> {
  return runSandbox(source,{}, {call},{timeoutMs:30_000,memoryMb:32,codeMode:true,signal});
}

/** One QuickJS worker transport. Factory clocks pause on long human/agent
 * steps; Code Mode is read-only and has a hard wall-clock and call budget. */
function runSandbox(source:string,args:Record<string,unknown>,handlers:Record<string,SandboxHandler>,options:SandboxRunOptions):Promise<unknown>{
    const {timeoutMs,memoryMb,codeMode=false,signal}=options;
    signal?.throwIfAborted();
    return new Promise<unknown>((resolve, reject) => {
      // execArgv наследуется от родителя: в vitest это его загрузчик, в dist
      // ничего дополнительно не нужно (Node 22+ стирает типы .ts сам).
      const worker = new Worker(sandboxWorkerUrl(), {
        workerData: { source, args, timeoutMs, memoryMb, codeMode },
      });
      let settled = false;
      // Жёсткий таймаут считает только исполнение песочницы: на время вызовов
      // шагов (agent, ask) часы останавливаются, иначе ожидание ответа съедает
      // бюджет и убивает живой worker.
      let hardTimer: ReturnType<typeof setTimeout> | null = null;
      let remainingMs = timeoutMs + (codeMode?0:HARD_TIMEOUT_GRACE_MS);
      let timerStartedAt = 0;
      let pendingCalls = 0;
      let calls=0,totalBytes=0;
      const abort=()=>finish(reject,signal?.reason??Error("Скрипт отменён"));
      const finish = (settle: (value: unknown) => void, value: unknown): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort",abort);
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
        if (codeMode || !hardTimer) return;
        clearTimeout(hardTimer);
        hardTimer = null;
        remainingMs = Math.max(0, remainingMs - (Date.now() - timerStartedAt));
      };
      const releaseCall = (): void => {
        pendingCalls = Math.max(0, pendingCalls - 1);
        if (pendingCalls === 0 && !settled) armTimer();
      };
      armTimer();
      signal?.addEventListener("abort",abort,{once:true});
      if(signal?.aborted) abort();

      worker.on("message", (message: WorkerMessage) => {
        if(settled)return;
        if (message.type === "call") {
          if(codeMode && (++calls>30 || pendingCalls>=4 || Buffer.byteLength(message.payload)>16_384)){
            finish(reject,Error("Превышен лимит вызовов или аргументов Code Mode"));return;
          }
          pendingCalls += 1;
          pauseTimer();
          const handler = Object.hasOwn(handlers,message.name)?handlers[message.name]:undefined;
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
                const serialized=JSON.stringify(result??null);
                if(codeMode && (Buffer.byteLength(serialized)>65_536 || (totalBytes+=Buffer.byteLength(serialized))>512_000)){
                  finish(reject,Error("Превышен лимит промежуточного вывода Code Mode"));return;
                }
                worker.postMessage({type:"reply",id:message.id,ok:true,result:serialized});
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
          if(codeMode && Buffer.byteLength(message.result)>8192){
            finish(reject,Error("Превышен лимит итогового вывода Code Mode: верни компактную выборку"));return;
          }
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
}
