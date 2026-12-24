// Движок пользовательских скриптов фабрики (этап 1, без песочницы).
//
// Модель durable execution: скрипт всегда проигрывается с начала, а каждый
// вызов API шага (agent, ask, artifact, log, phase, wait, checkpoint,
// parallel, pipeline) ищется в append-only журнале factory_script_steps по
// детерминированному ключу step_id. Строка succeeded возвращает сохранённый
// результат без повторного эффекта; waiting (ask/wait) приостанавливает
// сегмент; running с живой арендой уступает другому держателю; running с
// протухшей арендой перехватывается; pending/нет строки исполняется.
//
// Песочница здесь не нужна: драйвер скрипта и исполнитель эффектов шага
// подменяются. В v1 драйвером будет QuickJS в worker_threads, а исполнителем
// мост к агенту/вопросам/артефактам. Совпадение step_id при другом входе
// считается недетерминизмом и роняет сегмент.

import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { FACTORY_ARTIFACT_KINDS } from "../lib/factoryTypes.js";
import {
  claimScriptStep,
  completeScriptStep,
  failScriptStep,
  getScriptStep,
  getScriptStepById,
  insertScriptStep,
  markScriptStepWaiting,
  releaseScriptStep,
  renewScriptStepLease,
  setScriptRunState,
} from "../lib/factoryScriptStore.js";
import type {
  FactoryScriptApi,
  FactoryScriptExecutor,
  FactoryScriptDriver,
  FactoryScriptLanguage,
  FactoryScriptLimits,
  FactoryScriptOutcome,
  FactoryScriptStep,
  FactoryScriptStepKind,
} from "../lib/factoryScriptTypes.js";

export const DEFAULT_FACTORY_SCRIPT_LIMITS: FactoryScriptLimits = {
  maxSteps: 500,
  maxValueBytes: 1024 * 1024,
  maxWaitSeconds: 3600,
  leaseSeconds: 120,
  defaultConcurrency: 4,
  maxConcurrency: 8,
};

export class FactoryScriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FactoryScriptError";
  }
}

/** Внутренний сигнал остановки сегмента: не ошибка, попытка завершается без провала. */
class ScriptSuspend extends Error {
  readonly reason: "ask" | "wait" | "lease";
  readonly stepId: string;
  readonly retryAfterMs?: number;
  constructor(reason: "ask" | "wait" | "lease", stepId: string, retryAfterMs?: number) {
    super(`скрипт приостановлен: ${reason} (${stepId})`);
    this.name = "ScriptSuspend";
    this.reason = reason;
    this.stepId = stepId;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface RunFactoryScriptInput {
  runId: string;
  nodeRunId?: string | null;
  /** Владелец аренды шага (обычно worker id попытки). */
  workerId: string;
  /** Вход запуска плюс owner_answer последней попытки. */
  args: Record<string, unknown>;
  driver: FactoryScriptDriver;
  executor: FactoryScriptExecutor;
  limits?: Partial<FactoryScriptLimits>;
  /** Часы для wait и тестов; по умолчанию Date.now. */
  now?: () => number;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Канонический JSON: ключи объектов отсортированы, undefined выброшен. */
export function canonicalJson(value: unknown): string {
  const normalize = (raw: unknown): unknown => {
    if (raw === null) return null;
    if (Array.isArray(raw)) return raw.map(normalize);
    if (typeof raw === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(raw as object).sort()) {
        const item = normalize((raw as Record<string, unknown>)[key]);
        if (item !== undefined) out[key] = item;
      }
      return out;
    }
    if (typeof raw === "number" && !Number.isFinite(raw)) return null;
    if (typeof raw === "function" || typeof raw === "symbol" || typeof raw === "bigint") return undefined;
    return raw;
  };
  return JSON.stringify(normalize(value)) ?? "null";
}

export function scriptInputHash(input: unknown): string {
  return crypto.createHash("sha256").update(canonicalJson(input), "utf8").digest("hex");
}

/** Читаемый (и стабильный) ключ шага без хешей: `<seq>:<kind>[:ключ][#повтор]`. */
export function scriptStepKey(seq: number, kind: FactoryScriptStepKind, explicitKey?: string, repeat = 1): string {
  const key = typeof explicitKey === "string" ? explicitKey.trim() : "";
  const base = key ? `${seq}:${kind}:${key}` : `${seq}:${kind}`;
  return repeat > 1 ? `${base}#${repeat}` : base;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 4000);
  return String(error).slice(0, 4000);
}

function jsonClone(value: unknown, label: string, maxBytes: number): unknown {
  let text: string;
  try {
    text = JSON.stringify(value === undefined ? null : value) ?? "null";
  } catch {
    throw new FactoryScriptError(`${label}: значение не сериализуется в JSON`);
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new FactoryScriptError(`${label}: значение больше лимита ${maxBytes} байт`);
  }
  return JSON.parse(text);
}

function jsonObject(value: Record<string, unknown>, label: string, maxBytes: number): Record<string, unknown> {
  const cloned = jsonClone(value, label, maxBytes);
  if (!isPlainObject(cloned)) throw new FactoryScriptError(`${label}: нужен JSON-объект`);
  return cloned;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}

class ScriptRun {
  private readonly runId: string;
  private readonly nodeRunId: string | null;
  private readonly workerId: string;
  private readonly driver: FactoryScriptDriver;
  private readonly executor: FactoryScriptExecutor;
  private readonly limits: FactoryScriptLimits;
  private readonly now: () => number;
  // Область ключей своя у каждой асинхронной цепочки: parallel-полосы не
  // должны видеть seq/prefix друг друга после await.
  private readonly rootScope = { prefix: "", seq: 0, occurrences: new Map<string, number>() };
  private readonly scopeStore = new AsyncLocalStorage<{
    prefix: string;
    seq: number;
    occurrences: Map<string, number>;
  }>();
  private steps = 0;

  readonly args: Record<string, unknown>;

  constructor(input: RunFactoryScriptInput) {
    this.runId = input.runId;
    this.nodeRunId = input.nodeRunId ?? null;
    this.workerId = input.workerId;
    this.driver = input.driver;
    this.executor = input.executor;
    this.limits = { ...DEFAULT_FACTORY_SCRIPT_LIMITS, ...(input.limits ?? {}) };
    this.now = input.now ?? Date.now;
    this.args = Object.freeze({ ...(input.args ?? {}) });
  }

  get stepCount(): number {
    return this.steps;
  }

  api(): FactoryScriptApi {
    return {
      args: this.args,
      phase: (name: string) => this.phase(name),
      log: (message: string, data?: unknown) => this.log(message, data),
      agent: (prompt: string, options?: Record<string, unknown>) => this.agent(prompt, options),
      ask: (question: string, options?: string[] | Record<string, unknown>) => this.ask(question, options),
      artifact: (key: string, kind: string, payload?: unknown, summary?: string) =>
        this.artifact(key, kind, payload, summary),
      parallel: <T>(tasks: Array<() => Promise<T>>, options?: { concurrency?: number }) =>
        this.parallel(tasks, options),
      pipeline: <I, T>(items: I[], fn: (item: I, index: number) => Promise<T>) => this.pipeline(items, fn),
      wait: (seconds: number) => this.wait(seconds),
      sleep: (seconds: number) => this.wait(seconds),
      checkpoint: (name: string) => this.checkpoint(name),
    };
  }

  async run(): Promise<FactoryScriptOutcome> {
    try {
      const result = await this.driver({ args: this.args, api: this.api() });
      return {
        status: "completed",
        result: jsonClone(result, "результат скрипта", this.limits.maxValueBytes),
        steps: this.steps,
      };
    } catch (error) {
      if (error instanceof ScriptSuspend) {
        return {
          status: "suspended",
          reason: error.reason,
          stepId: error.stepId,
          ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
        };
      }
      return { status: "failed", error: errorMessage(error) };
    }
  }

  // ── API шагов ────────────────────────────────────────────────────────────

  private async phase(name: string): Promise<void> {
    await this.effect("phase", { name: String(name ?? "").slice(0, 200) });
  }

  private async log(message: string, data?: unknown): Promise<void> {
    const text = String(message ?? "").slice(0, 4000);
    await this.effect("log", data === undefined ? { message: text } : { message: text, data });
  }

  private async agent(prompt: string, options?: Record<string, unknown>): Promise<unknown> {
    const opts = isPlainObject(options) ? { ...options } : {};
    const key = typeof opts.key === "string" ? opts.key : undefined;
    delete opts.key;
    return this.effect("agent", { prompt: String(prompt ?? ""), options: opts }, { key });
  }

  private async ask(question: string, options?: string[] | Record<string, unknown>): Promise<unknown> {
    return this.effect(
      "ask",
      { question: String(question ?? ""), options: options ?? null },
      {
        settle: (claimed, output) => {
          markScriptStepWaiting({ id: claimed.id, output });
          throw new ScriptSuspend("ask", claimed.step_id);
        },
      },
    );
  }

  private async artifact(key: string, kind: string, payload?: unknown, summary?: string): Promise<void> {
    const artifactKey = String(key ?? "").trim();
    if (!artifactKey) throw new FactoryScriptError("artifact: нужен непустой ключ");
    if (!FACTORY_ARTIFACT_KINDS.includes(kind as (typeof FACTORY_ARTIFACT_KINDS)[number])) {
      throw new FactoryScriptError(`artifact: вид должен быть одним из ${FACTORY_ARTIFACT_KINDS.join(" | ")}`);
    }
    await this.effect("artifact", {
      key: artifactKey,
      kind,
      payload: payload ?? {},
      summary: String(summary ?? "").slice(0, 2000),
    });
  }

  private async checkpoint(name: string): Promise<void> {
    await this.effect("checkpoint", { name: String(name ?? "").slice(0, 200) }, { checkpoint: true });
  }

  private async parallel<T>(tasks: Array<() => Promise<T>>, options?: { concurrency?: number }): Promise<T[]> {
    if (!Array.isArray(tasks) || tasks.some((task) => typeof task !== "function")) {
      throw new FactoryScriptError("parallel: нужен массив функций");
    }
    const concurrency = clamp(
      options?.concurrency ?? this.limits.defaultConcurrency,
      1,
      this.limits.maxConcurrency,
    );
    return (await this.effect("parallel", { count: tasks.length }, {
      run: async (parent) => {
        const results: unknown[] = new Array(tasks.length);
        const failures: unknown[] = [];
        let cursor = 0;
        const lanes = Math.max(1, Math.min(concurrency, tasks.length));
        await Promise.all(
          Array.from({ length: lanes }, async () => {
            while (true) {
              const index = cursor++;
              if (index >= tasks.length) return;
              this.beginChildStep();
              try {
                results[index] = await this.runStep({
                  kind: "parallel",
                  stepId: `${parent.stepId}:p${index}`,
                  seq: parent.seq,
                  stepInput: { index },
                  run: async () =>
                    this.withScope(`${parent.stepId}:p${index}:`, async () => tasks[index]()),
                });
              } catch (error) {
                failures.push(error);
              }
            }
          }),
        );
        if (failures.length) throw pickFailure(failures);
        return results;
      },
    })) as T[];
  }

  private async pipeline<I, T>(items: I[], fn: (item: I, index: number) => Promise<T>): Promise<T[]> {
    if (!Array.isArray(items)) throw new FactoryScriptError("pipeline: нужен массив элементов");
    if (typeof fn !== "function") throw new FactoryScriptError("pipeline: нужна функция обработки");
    return (await this.effect("pipeline", { count: items.length }, {
      run: async (parent) => {
        const results: unknown[] = [];
        for (let index = 0; index < items.length; index++) {
          this.beginChildStep();
          results.push(
            await this.runStep({
              kind: "pipeline",
              stepId: `${parent.stepId}:i${index}`,
              seq: parent.seq,
              stepInput: { index, item: items[index] },
              run: async () =>
                this.withScope(`${parent.stepId}:i${index}:`, async () => fn(items[index], index)),
            }),
          );
        }
        return results;
      },
    })) as T[];
  }

  private async wait(seconds: number): Promise<void> {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) throw new FactoryScriptError("wait: нужно неотрицательное число секунд");
    if (Math.ceil(value) > this.limits.maxWaitSeconds) {
      throw new FactoryScriptError(`wait: не больше ${this.limits.maxWaitSeconds} секунд; дольше — через ask`);
    }
    this.beginApiCall();
    const seq = this.currentScope().seq;
    const stepId = this.nextStepId("wait");
    const stepInput = { seconds: Math.ceil(value) };
    const hash = scriptInputHash(stepInput);
    const row = getScriptStep(this.runId, stepId);
    if (!row) {
      const availableAt = new Date(this.now() + stepInput.seconds * 1000).toISOString();
      insertScriptStep({
        runId: this.runId,
        nodeRunId: this.nodeRunId,
        seq,
        stepId,
        kind: "wait",
        input: stepInput,
        inputHash: hash,
        status: "waiting",
        availableAt,
      });
      throw new ScriptSuspend("wait", stepId, stepInput.seconds * 1000);
    }
    if (row.input_hash !== hash) throw this.determinismError(seq, stepId);
    if (row.status === "succeeded") return;
    if (row.status === "failed" || row.status === "cancelled") throw this.stepNotRunnable(row);
    const due = row.available_at ? Date.parse(row.available_at) : 0;
    if (due > this.now()) throw new ScriptSuspend("wait", stepId, due - this.now());
    completeScriptStep({ id: row.id, output: stepInput });
  }

  // ── ядро журнала ─────────────────────────────────────────────────────────

  private currentScope(): { prefix: string; seq: number; occurrences: Map<string, number> } {
    return this.scopeStore.getStore() ?? this.rootScope;
  }

  /** Дочерняя область ключей: parallel/pipeline изолируют seq своей задачи. */
  private async withScope<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
    return this.scopeStore.run({ prefix, seq: 0, occurrences: new Map() }, fn);
  }

  private beginApiCall(): void {
    this.currentScope().seq += 1;
    this.beginChildStep();
  }

  private beginChildStep(): void {
    this.steps += 1;
    if (this.steps > this.limits.maxSteps) {
      throw new FactoryScriptError(`лимит шагов сегмента: больше ${this.limits.maxSteps} вызовов`);
    }
  }

  private nextStepId(kind: FactoryScriptStepKind, explicitKey?: string): string {
    const scope = this.currentScope();
    const key =
      typeof explicitKey === "string" && explicitKey.trim()
        ? explicitKey.trim().slice(0, 64).replace(/[^A-Za-z0-9_.-]+/g, "_")
        : "";
    const base = `${scope.prefix}${scope.seq}:${kind}${key ? `:${key}` : ""}`;
    const repeat = (scope.occurrences.get(base) ?? 0) + 1;
    scope.occurrences.set(base, repeat);
    return repeat > 1 ? `${base}#${repeat}` : base;
  }

  private async effect(
    kind: FactoryScriptStepKind,
    stepInput: Record<string, unknown>,
    options?: {
      key?: string;
      checkpoint?: boolean;
      run?: (step: { stepId: string; seq: number }) => Promise<unknown>;
      settle?: (claimed: FactoryScriptStep, output: unknown) => void;
    },
  ): Promise<unknown> {
    this.beginApiCall();
    const seq = this.currentScope().seq;
    const stepId = this.nextStepId(kind, options?.key);
    const value = await this.runStep({
      kind,
      stepId,
      seq,
      stepInput,
      settle: options?.settle,
      run: options?.run
        ? () => options.run!({ stepId, seq })
        : async (claimed) =>
            this.executor.run({
              run_id: this.runId,
              node_run_id: this.nodeRunId,
              step_id: stepId,
              seq,
              kind,
              input: claimed.input,
              attempt: claimed.attempt,
            }),
    });
    if (options?.checkpoint) {
      const name = typeof stepInput.name === "string" ? stepInput.name : "";
      setScriptRunState(this.runId, {
        checkpoint: name,
        step_id: stepId,
        at: new Date(this.now()).toISOString(),
      });
    }
    return value;
  }

  private async runStep(input: {
    kind: FactoryScriptStepKind;
    stepId: string;
    seq: number;
    stepInput: Record<string, unknown>;
    run: (claimed: FactoryScriptStep) => Promise<unknown>;
    settle?: (claimed: FactoryScriptStep, output: unknown) => void;
  }): Promise<unknown> {
    const stepInput = jsonObject(input.stepInput, `вход шага ${input.stepId}`, this.limits.maxValueBytes);
    const hash = scriptInputHash(stepInput);
    let row = getScriptStep(this.runId, input.stepId);
    if (!row) {
      row = insertScriptStep({
        runId: this.runId,
        nodeRunId: this.nodeRunId,
        seq: input.seq,
        stepId: input.stepId,
        kind: input.kind,
        input: stepInput,
        inputHash: hash,
      }).step;
    }
    if (row.input_hash !== hash) throw this.determinismError(input.seq, input.stepId);
    if (row.status === "succeeded") return row.output;
    if (row.status === "waiting") throw new ScriptSuspend("ask", input.stepId);
    if (row.status === "failed" || row.status === "cancelled") throw this.stepNotRunnable(row);
    if (!claimScriptStep({ id: row.id, owner: this.workerId, leaseSeconds: this.limits.leaseSeconds })) {
      throw new ScriptSuspend("lease", input.stepId);
    }
    const claimed = getScriptStepById(row.id) ?? row;
    // Аренда шага продлевается, пока шаг исполняется: долгий agent не должен
    // оставить протухшую аренду и быть перехваченным другой попыткой.
    const renewMs = Math.max(250, Math.floor((this.limits.leaseSeconds * 1000) / 3));
    const renewal = setInterval(() => {
      try {
        renewScriptStepLease({ id: claimed.id, owner: this.workerId, leaseSeconds: this.limits.leaseSeconds });
      } catch {
        /* аренду продлим на следующем тике; ошибка записи не роняет шаг */
      }
    }, renewMs);
    (renewal as any).unref?.();
    try {
      const output = jsonClone(
        await input.run(claimed),
        `результат шага ${input.stepId}`,
        this.limits.maxValueBytes,
      );
      if (input.settle) {
        input.settle(claimed, output);
        return output;
      }
      const done = completeScriptStep({ id: claimed.id, output });
      if (!done) throw new FactoryScriptError(`шаг ${input.stepId}: результат не записан в журнал`);
      return done.output;
    } catch (error) {
      if (error instanceof ScriptSuspend) {
        // ask уже перевёл шаг в waiting; wait/lease оставлять с живой арендой
        // нельзя — продолжение в том же окне получило бы claim-фейл и ложный
        // «ждёт ввода» вместо автопродолжения.
        if (error.reason !== "ask") releaseScriptStep({ id: claimed.id, owner: this.workerId });
        throw error;
      }
      failScriptStep({ id: claimed.id, error: errorMessage(error) });
      throw error;
    } finally {
      clearInterval(renewal);
    }
  }

  private determinismError(seq: number, stepId: string): FactoryScriptError {
    return new FactoryScriptError(
      `недетерминированный скрипт: шаг ${seq} изменился (${stepId}: другой вход при том же ключе)`,
    );
  }

  private stepNotRunnable(row: FactoryScriptStep): FactoryScriptError {
    if (row.status === "cancelled") return new FactoryScriptError(`шаг ${row.step_id} отменён`);
    return new FactoryScriptError(`шаг ${row.step_id} завершился ошибкой: ${row.error ?? "без текста"}`);
  }
}

function pickFailure(failures: unknown[]): unknown {
  return failures.find((error) => error instanceof ScriptSuspend) ?? failures[0];
}

/**
 * Проиграть скрипт до конца, до приостановки (ask/wait/аренда) или до ошибки.
 * Вызывается на каждую попытку узла: журнал делает попытку продолжением
 * прошлой, а не повторным исполнением.
 */
export async function runFactoryScript(input: RunFactoryScriptInput): Promise<FactoryScriptOutcome> {
  if (!isPlainObject(input.args)) throw new FactoryScriptError("args: нужен JSON-объект");
  const script = new ScriptRun(input);
  return script.run();
}

/** Язык скрипта v1 (оставлен для конверта узла и будущих движков). */
export const FACTORY_SCRIPT_V1_LANGUAGE: FactoryScriptLanguage = "js";
