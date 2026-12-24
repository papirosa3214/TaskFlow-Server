// Типы движка пользовательских скриптов фабрики (этап 1).
//
// Скрипт — это один узел фабрики, который исполняется сегментами. Каждый вызов
// API шага (agent, ask, artifact, …) фиксируется строкой append-only журнала
// factory_script_steps; при рестарте скрипт проигрывается с начала, а
// завершённые шаги возвращают сохранённый результат, не выполняясь заново.
// Типы общие для store, движка и тестового исполнителя.

export const FACTORY_SCRIPT_STEP_KINDS = [
  "agent",
  "ask",
  "artifact",
  "log",
  "parallel",
  "pipeline",
  "phase",
  "wait",
  "checkpoint",
] as const;
export type FactoryScriptStepKind = (typeof FACTORY_SCRIPT_STEP_KINDS)[number];

export const FACTORY_SCRIPT_STEP_STATUSES = [
  "pending",
  "running",
  "waiting",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type FactoryScriptStepStatus = (typeof FACTORY_SCRIPT_STEP_STATUSES)[number];

/** Языки скрипта: в v1 только JavaScript, Python закладывается как отдельный движок. */
export const FACTORY_SCRIPT_LANGUAGES = ["js"] as const;
export type FactoryScriptLanguage = (typeof FACTORY_SCRIPT_LANGUAGES)[number];

/** Исходник скрипта в шаблоне (снимок попадает в узел запуска). */
export interface FactoryScriptSource {
  language: FactoryScriptLanguage;
  source: string;
  timeout_sec?: number;
  memory_mb?: number;
}

/** Строка журнала шагов скрипта. */
export interface FactoryScriptStep {
  id: string;
  run_id: string;
  node_run_id: string | null;
  /** Номер вызова API в запуске, с 1 (дети parallel/pipeline делят seq родителя). */
  seq: number;
  /** Детерминированный ключ идемпотентности: `<seq>:<kind>[:ключ][#повтор][:p0|:i0]`. */
  step_id: string;
  kind: FactoryScriptStepKind;
  status: FactoryScriptStepStatus;
  attempt: number;
  input: Record<string, unknown>;
  /** sha256 канонического JSON входа; после вставки неизменяем. */
  input_hash: string;
  output: unknown;
  error: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  /** Для wait: момент, раньше которого шаг не продолжается. */
  available_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Что получает исполнитель эффекта шага (без песочницы и без журнала). */
export interface FactoryScriptStepContext {
  run_id: string;
  node_run_id: string | null;
  step_id: string;
  seq: number;
  kind: FactoryScriptStepKind;
  input: Record<string, unknown>;
  attempt: number;
}

/**
 * Исполнитель побочных эффектов шага. Движок отвечает за журнал, ключи,
 * хеши и проигрывание; исполнитель делает саму работу (вызов агента, вопрос
 * владельцу, запись артефакта) и должен быть идемпотентен по `step_id`.
 * В тестах подменяется заглушкой, в v1 будет мост к песочнице.
 */
export interface FactoryScriptExecutor {
  run(context: FactoryScriptStepContext): Promise<unknown> | unknown;
}

/** API, которое видит скрипт в песочнице. Все функции JSON-сериализуемы. */
export interface FactoryScriptApi {
  /** Вход запуска (включая owner_answer последней попытки), только чтение. */
  readonly args: Record<string, unknown>;
  phase(name: string): Promise<void>;
  log(message: string, data?: unknown): Promise<void>;
  agent(prompt: string, options?: Record<string, unknown>): Promise<unknown>;
  ask(question: string, options?: string[] | Record<string, unknown>): Promise<unknown>;
  artifact(key: string, kind: string, payload?: unknown, summary?: string): Promise<void>;
  parallel<T>(tasks: Array<() => Promise<T>>, options?: { concurrency?: number }): Promise<T[]>;
  pipeline<I, T>(items: I[], fn: (item: I, index: number) => Promise<T>): Promise<T[]>;
  wait(seconds: number): Promise<void>;
  sleep(seconds: number): Promise<void>;
  checkpoint(name: string): Promise<void>;
}

/** Драйвер скрипта: исполняет пользовательский код. В тестах — обычная функция. */
export type FactoryScriptDriver = (context: {
  args: Record<string, unknown>;
  api: FactoryScriptApi;
}) => Promise<unknown>;

/** Пределы сегмента (в песочнице добавятся память и дедлайн). */
export interface FactoryScriptLimits {
  maxSteps: number;
  maxValueBytes: number;
  maxWaitSeconds: number;
  leaseSeconds: number;
  defaultConcurrency: number;
  maxConcurrency: number;
}

/** Итог одного сегмента проигрывания. */
export type FactoryScriptOutcome =
  | { status: "completed"; result: unknown; steps: number }
  | { status: "suspended"; reason: "ask" | "wait" | "lease"; stepId: string; retryAfterMs?: number }
  | { status: "failed"; error: string; stepId?: string };
