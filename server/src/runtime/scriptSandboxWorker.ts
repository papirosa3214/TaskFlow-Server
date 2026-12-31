// Песочница пользовательского скрипта фабрики: QuickJS в worker_threads.
//
// Этот файл исполняется как отдельный worker, поэтому он намеренно ни от чего
// не зависит, кроме node:worker_threads и quickjs-emscripten: типы стираются
// Node, в собранном dist рядом лежит скомпилированный .js.
//
// Правила:
//   • глобалы QuickJS закрыты по умолчанию (нет process/require/fs/fetch/таймеров),
//     Date и Math.random отключены ради детерминизма;
//   • единственный мост к хосту — __hostCall(name, payloadJson), который
//     возвращает QuickJS-промис: ответ приходит из основного потока;
//   • память ограничена runtime.setMemoryLimit, время — interrupt handler-ом;
//   • скрипт крутится в цикле «прокачать задачи QuickJS → подождать ответы
//     хоста», пока главный промис не завершится, не упадёт или не выйдет срок.

import { parentPort, workerData } from "node:worker_threads";
import { getQuickJS } from "quickjs-emscripten";
import type { QuickJSContext, QuickJSHandle, QuickJSRuntime } from "quickjs-emscripten";

interface SandboxInit {
  source: string;
  args: Record<string, unknown>;
  timeoutMs: number;
  memoryMb: number;
  codeMode?:boolean;
}

interface CallMessage {
  type: "call";
  id: number;
  name: string;
  payload: string;
}

interface ReplyMessage {
  type: "reply";
  id: number;
  ok: boolean;
  result?: string;
  error?: string;
}

type HostMessage = ReplyMessage;

const port = parentPort;
if (!port) throw new Error("scriptSandboxWorker: нужен parentPort");
const init = workerData as SandboxInit;

const PRELUDE = String.raw`
"use strict";
const __decode = (text) => JSON.parse(text);
const __call = async (name, payload) =>
  __decode(await __hostCall(name, JSON.stringify(payload === undefined ? null : payload)));
globalThis.args = Object.freeze(__args);
globalThis.phase = (name) => __call("phase", { name: String(name ?? "") });
globalThis.log = (message, data) =>
  __call("log", data === undefined ? { message: String(message ?? "") } : { message: String(message ?? ""), data });
globalThis.agent = (prompt, options) => __call("agent", { prompt: String(prompt ?? ""), options: options ?? {} });
globalThis.ask = (question, options) => __call("ask", { question: String(question ?? ""), options: options ?? null });
globalThis.artifact = (key, kind, payload, summary) =>
  __call("artifact", {
    key: String(key ?? ""),
    kind: String(kind ?? ""),
    payload: payload === undefined ? {} : payload,
    summary: summary === undefined ? "" : String(summary),
  });
globalThis.wait = (seconds) => __call("wait", { seconds });
globalThis.sleep = globalThis.wait;
globalThis.checkpoint = (name) => __call("checkpoint", { name: String(name ?? "") });
// v1: задачи выполняются по очереди в исходном порядке. Так ключи шагов
// остаются детерминированными при проигрывании: один вызов в единицу времени.
globalThis.parallel = async (tasks) => {
  if (!Array.isArray(tasks)) throw new Error("parallel: нужен массив функций");
  const results = [];
  for (let index = 0; index < tasks.length; index++) {
    if (typeof tasks[index] !== "function") throw new Error("parallel: элемент " + index + " не функция");
    results.push(await tasks[index]());
  }
  return results;
};
globalThis.pipeline = async (items, fn) => {
  if (!Array.isArray(items)) throw new Error("pipeline: нужен массив элементов");
  if (typeof fn !== "function") throw new Error("pipeline: нужна функция обработки");
  const results = [];
  for (let index = 0; index < items.length; index++) results.push(await fn(items[index], index));
  return results;
};
`;

const CODE_PRELUDE = String.raw`
"use strict";
globalThis.tools = Object.freeze({call: async (name,args={}) =>
  JSON.parse(await __hostCall("call",JSON.stringify({name,args}))) });
`;

const HARDEN = String.raw`
"use strict";
globalThis.Date = undefined;
Math.random = () => {
  throw new Error("Math.random запрещён в скрипте фабрики");
};
Object.freeze(Math);
delete globalThis.eval;
delete globalThis.Function;
Object.freeze(globalThis);
`;

let runtime: QuickJSRuntime | null = null;
let context: QuickJSContext | null = null;
let finished = false;
let completedNormally = false;
let nextCallId = 1;
let outstanding = 0;
let wake: (() => void) | null = null;
const pendingCalls = new Map<
  number,
  {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    deferred: { dispose: () => void };
  }
>();

// Время считается только пока QuickJS реально исполняет код: ожидание ответа
// агента или вопроса владельцу не съедает бюджет сегмента.
let consumedMs = 0;
let activeSince: number | null = Date.now();

function deadlineExceeded(): boolean {
  if (activeSince === null) return false;
  return consumedMs + (Date.now() - activeSince) > init.timeoutMs;
}

function pauseClock(): void {
  if (activeSince === null) return;
  consumedMs += Date.now() - activeSince;
  activeSince = null;
}

function resumeClock(): void {
  if (activeSince === null) activeSince = Date.now();
}

function notify(): void {
  const current = wake;
  wake = null;
  current?.();
}

function waitForWake(): Promise<void> {
  return new Promise<void>((resolve) => {
    wake = resolve;
  });
}

port.on("message", (message: HostMessage) => {
  if (!message || message.type !== "reply") return;
  const pending = pendingCalls.get(message.id);
  if (!pending) return;
  pendingCalls.delete(message.id);
  outstanding -= 1;
  if (message.ok) {
    let value: unknown = null;
    try {
      value = JSON.parse(message.result ?? "null");
    } catch {
      value = null;
    }
    pending.resolve(value);
  } else {
    pending.reject(new Error(message.error ?? "шаг не выполнен"));
  }
  notify();
});

function hostCall(name: string, payload: string, deferred: { dispose: () => void }): Promise<unknown> {
  const id = nextCallId++;
  outstanding += 1;
  const promise = new Promise<unknown>((resolve, reject) => {
    pendingCalls.set(id, { resolve, reject, deferred });
  });
  port!.postMessage({ type: "call", id, name, payload } satisfies CallMessage);
  return promise;
}

function formatHandle(ctx: QuickJSContext, handle: QuickJSHandle): string {
  try {
    const dumped = ctx.dump(handle);
    if (dumped && typeof dumped === "object") {
      const record = dumped as Record<string, unknown>;
      const message = typeof record.message === "string" ? record.message : "";
      const name = typeof record.name === "string" ? record.name : "";
      const stack = typeof record.stack === "string" ? record.stack : "";
      const text = [name, message].filter(Boolean).join(": ") || stack;
      if (text) return text.slice(0, 4000);
    }
    if (dumped === undefined) return "undefined";
    return String(dumped).slice(0, 4000);
  } finally {
    handle.dispose?.();
  }
}

function explain(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (deadlineExceeded()) return `таймаут скрипта: ${Math.ceil(init.timeoutMs / 1000)} с`;
  return text.slice(0, 4000) || "скрипт завершился ошибкой";
}

async function runScript(): Promise<unknown> {
  const QuickJS = await getQuickJS();
  const rt = QuickJS.newRuntime();
  runtime = rt;
  rt.setMemoryLimit(init.memoryMb * 1024 * 1024);
  rt.setMaxStackSize(512 * 1024);
  rt.setInterruptHandler(() => deadlineExceeded());
  const ctx = rt.newContext();
  context = ctx;

  const argsHandle = ctx.newString(JSON.stringify(init.args ?? {}));
  ctx.setProp(ctx.global, "__args", argsHandle);
  argsHandle.dispose();

  const hostFn = ctx.newFunction("__hostCall", (nameHandle: QuickJSHandle, payloadHandle: QuickJSHandle) => {
    const name = ctx.getString(nameHandle);
    const payload = ctx.getString(payloadHandle);
    // Свою promise-обёртку делаем вручную: newPromise(promise) не освобождает
    // значение, которым разрешается промис, а QuickJS-хендлы обязаны быть
    // освобождены до JS_FreeRuntime (иначе runtime падает на проверке GC).
    const deferred = ctx.newPromise();
    hostCall(name, payload, deferred).then(
      (value) => {
        if (!ctx.alive) return;
        const handle = ctx.newString(JSON.stringify(value === undefined ? null : value));
        try {
          deferred.resolve(handle);
        } finally {
          handle.dispose();
          // handle промиса принадлежит нам: в VM ушла копия, свою освобождаем.
          deferred.dispose();
        }
      },
      (error: unknown) => {
        if (!ctx.alive) return;
        const handle = ctx.newError(error instanceof Error ? error.message : String(error));
        try {
          deferred.reject(handle);
        } finally {
          handle.dispose();
          deferred.dispose();
        }
      },
    );
    return deferred.handle;
  });
  ctx.setProp(ctx.global, "__hostCall", hostFn);
  hostFn.dispose();

  const prelude = ctx.evalCode(init.codeMode?CODE_PRELUDE:PRELUDE, "prelude.js", { type: "global" });
  if (prelude.error) throw new Error(formatHandle(ctx, prelude.error));
  prelude.value.dispose();

  const harden = ctx.evalCode(HARDEN, "harden.js", { type: "global" });
  if (harden.error) throw new Error(formatHandle(ctx, harden.error));
  harden.value.dispose();

  const wrapped = `(async () => { "use strict";\n${init.source}\n})()`;
  const main = ctx.evalCode(wrapped, "script.js", { type: "global" });
  if (main.error) throw new Error(formatHandle(ctx, main.error));
  const mainPromise = main.value;

  let completed = false;
  try {
    while (true) {
      const jobs = rt.executePendingJobs();
      if (jobs.error) throw new Error(formatHandle(jobs.error.context ?? ctx, jobs.error));
      const state = ctx.getPromiseState(mainPromise);
      if (state.type === "fulfilled") {
        const value = ctx.dump(state.value);
        state.value.dispose();
        completed = true;
        return value;
      }
      if (state.type === "rejected") {
        const message = formatHandle(ctx, state.error);
        throw new Error(message || "скрипт завершился ошибкой");
      }
      if (outstanding > 0) {
        pauseClock();
        await waitForWake();
        // Ответы хоста разрешают QuickJS-промисы в микрозадачах; setImmediate
        // гарантирует, что все они отработали до следующей прокачки задач.
        await new Promise<void>((resolve) => setImmediate(resolve));
        resumeClock();
        continue;
      }
      if (!rt.hasPendingJob()) throw new Error("скрипт завис: нет задач и незавершённых вызовов");
    }
  } finally {
    mainPromise.dispose();
    if (completed) {
      // Добиваем очередь задач: оставшиеся реакции цепочки промисов держат
      // объекты, а JS_FreeRuntime падает, если gc_obj_list не пуст.
      for (let guard = 0; guard < 100 && rt.hasPendingJob(); guard++) {
        const jobs = rt.executePendingJobs();
        if (jobs.error) {
          jobs.error.dispose();
          break;
        }
      }
    }
  }
}

let finalMessage: { type: "done"; result: string } | { type: "error"; error: string } | null = null;
try {
  const value = await runScript();
  completedNormally = true;
  let text: string;
  try {
    text = JSON.stringify(value ?? null);
  } catch {
    text = "null";
  }
  finalMessage = { type: "done", result: text };
} catch (error) {
  finalMessage = { type: "error", error: explain(error) };
} finally {
  finished = true;
  // Освобождаем QuickJS до ответа родителю: иначе он успевает завершить
  // воркер прямо посреди освобождения рантайма.
  teardown();
}
if (finalMessage) port.postMessage(finalMessage);

function teardown(): void {
  // После ошибки (таймаут, OOM, исключение) в контексте остаётся незавершённое
  // состояние, и QuickJS-рантайм нельзя освобождать без падения: воркер всё
  // равно завершается родителем сразу после ответа.
  if (!completedNormally) return;
  // Необработанные вызовы (скрипт вернулся, не дождавшись шага) держат
  // QuickJS-промисы: закрываем их, иначе JS_FreeRuntime упадёт на проверке GC.
  for (const pending of pendingCalls.values()) {
    try {
      pending.deferred.dispose();
    } catch {
      /* промис мог быть уже освобождён */
    }
  }
  pendingCalls.clear();
  if (runtime?.alive) {
    for (let guard = 0; guard < 100 && runtime.hasPendingJob(); guard++) {
      const jobs = runtime.executePendingJobs();
      if (jobs.error) {
        jobs.error.dispose();
        break;
      }
    }
  }
  try {
    context?.dispose();
  } catch {
    /* контекст мог быть уже освобождён после ошибки */
  }
  try {
    runtime?.dispose();
  } catch {
    /* рантайм мог быть уже освобождён после ошибки */
  }
}
