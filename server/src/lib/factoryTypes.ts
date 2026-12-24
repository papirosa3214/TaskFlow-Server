// Общие типы фабрики TaskFlow (MAK-408, этап 1).
// Модель: шаблон процесса — DAG узлов четырёх видов (context / script / skill /
// worker); запуск — снимок графа (factory_nodes / factory_edges) плюс durable
// очередь попыток (factory_node_runs) и артефакты (factory_artifacts).
// Типы общие для store, валидатора графа, раннера и роутов.

import type { FactoryScriptSource } from "./factoryScriptTypes.js";

export const FACTORY_NODE_KINDS = ["trigger", "context", "script", "skill", "worker", "condition", "text", "attachment", "wait", "merge", "loop"] as const;
export type FactoryNodeKind = (typeof FACTORY_NODE_KINDS)[number];

export const FACTORY_EDGE_WHEN = ["always", "on_success", "on_failure", "on_artifact"] as const;
export type FactoryEdgeWhen = (typeof FACTORY_EDGE_WHEN)[number];

export const FACTORY_TEMPLATE_STATUSES = ["draft", "published", "archived"] as const;
export type FactoryTemplateStatus = (typeof FACTORY_TEMPLATE_STATUSES)[number];

export const FACTORY_FINISH_POLICIES = ["auto", "owner_approve"] as const;
export type FactoryFinishPolicy = (typeof FACTORY_FINISH_POLICIES)[number];

export const FACTORY_RUN_STATUSES = [
  "queued",
  "running",
  "blocked",
  "waiting_owner",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type FactoryRunStatus = (typeof FACTORY_RUN_STATUSES)[number];

export const FACTORY_NODE_RUN_STATUSES = [
  "queued",
  "running",
  "waiting",
  "blocked",
  "succeeded",
  "failed",
  "skipped",
  "cancelled",
] as const;
export type FactoryNodeRunStatus = (typeof FACTORY_NODE_RUN_STATUSES)[number];

export const FACTORY_NODE_RESULT_STATUSES = [
  "succeeded",
  "failed",
  "blocked",
  "needs_input",
  "skipped",
] as const;
export type FactoryNodeResultStatus = (typeof FACTORY_NODE_RESULT_STATUSES)[number];

export const FACTORY_ARTIFACT_KINDS = [
  "context",
  "text",
  "json",
  "patch",
  "file",
  "report",
  "result",
  "log",
] as const;
export type FactoryArtifactKind = (typeof FACTORY_ARTIFACT_KINDS)[number];

export interface FactoryNodeDef {
  key: string;
  kind: FactoryNodeKind;
  title: string;
  config: Record<string, unknown>;
  output_contract: Record<string, unknown>;
}

export interface FactoryEdgeDef {
  from: string;
  to: string;
  when: FactoryEdgeWhen;
  artifact_key: string | null;
  input_map: Record<string, string>;
}

export const FACTORY_TEMPLATE_KINDS = ["dag", "script"] as const;
export type FactoryTemplateKind = (typeof FACTORY_TEMPLATE_KINDS)[number];

export interface FactoryTemplateInput {
  slug: string;
  version?: number;
  name: string;
  description?: string;
  kind?: FactoryTemplateKind;
  script?: FactoryScriptSource;
  finish_policy?: FactoryFinishPolicy;
  input_schema?: Record<string, unknown>;
  output_schema?: Record<string, unknown>;
  nodes: FactoryNodeDef[];
  edges?: Partial<FactoryEdgeDef>[];
}

export interface FactoryTemplate {
  id: string;
  slug: string;
  version: number;
  name: string;
  description: string;
  status: FactoryTemplateStatus;
  kind: FactoryTemplateKind;
  script: FactoryScriptSource | null;
  nodes: FactoryNodeDef[];
  edges: FactoryEdgeDef[];
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown>;
  finish_policy: FactoryFinishPolicy;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface FactoryRun {
  id: string;
  task_id: string | null;
  template_id: string | null;
  template_slug: string;
  template_version: number;
  status: FactoryRunStatus;
  input: Record<string, unknown>;
  result: unknown;
  error: string | null;
  idempotency_key: string | null;
  /** sha256 исходника script-шаблона, зафиксированный при старте запуска. */
  script_source_hash: string | null;
  created_by: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface FactoryRunNode {
  id: string;
  run_id: string;
  node_key: string;
  kind: FactoryNodeKind;
  title: string;
  config: Record<string, unknown>;
  output_contract: Record<string, unknown>;
  position: number;
}

export interface FactoryRunEdge {
  id: string;
  run_id: string;
  from_node_key: string;
  to_node_key: string;
  when: FactoryEdgeWhen;
  artifact_key: string | null;
  input_map: Record<string, string>;
}

export interface FactoryNodeRun {
  id: string;
  run_id: string;
  node_key: string;
  task_id: string | null;
  attempt: number;
  status: FactoryNodeRunStatus;
  input: Record<string, unknown>;
  output: unknown;
  error: string | null;
  available_at: string;
  worker_id: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface FactoryArtifactDraft {
  key: string;
  kind: FactoryArtifactKind;
  uri?: string | null;
  payload?: Record<string, unknown>;
  summary?: string;
}

export interface FactoryArtifact extends FactoryArtifactDraft {
  id: string;
  run_id: string;
  node_run_id: string | null;
  node_key: string;
  artifact_key: string;
  payload: Record<string, unknown>;
  summary: string;
  created_at: string;
}

/** Конверт, который получает исполнитель узла (NodeEnvelope из плана). */
export interface FactoryNodeEnvelope {
  run_id: string;
  task_id: string | null;
  node_key: string;
  node_run_id: string;
  attempt: number;
  kind: FactoryNodeKind;
  config: Record<string, unknown>;
  output_contract: Record<string, unknown>;
  input: Record<string, unknown>;
  context: { artifact_id: string | null; text: string; refs: string[] };
  tools: string[];
  workspace: { kind: string; path: string };
  budget: { timeout_sec: number; max_turns: number };
  model_policy: Record<string, unknown>;
}

/** Результат узла (NodeResult из плана). */
export interface FactoryNodeResult {
  status: FactoryNodeResultStatus;
  summary: string;
  artifacts?: FactoryArtifactDraft[];
  error?: string | null;
  blocked?: { kind: string; reason: string } | null;
  metrics?: Record<string, unknown>;
  /** Дополнительные поля контракта узла (например, проверенный ответ). */
  output?: unknown;
}

/** Типовая проверка формы результата; пустой список — ошибок нет. */
export function factoryNodeResultErrors(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["результат узла должен быть объектом"];
  const result = value as Record<string, unknown>;
  const errors: string[] = [];
  if (!FACTORY_NODE_RESULT_STATUSES.includes(result.status as FactoryNodeResultStatus)) {
    errors.push("status должен быть одним из: " + FACTORY_NODE_RESULT_STATUSES.join(" | "));
  }
  if (typeof result.summary !== "string") errors.push("summary должен быть строкой");
  if (result.artifacts !== undefined) {
    if (!Array.isArray(result.artifacts)) errors.push("artifacts должен быть массивом");
    else
      for (const [i, raw] of result.artifacts.entries()) {
        const a = raw as Record<string, unknown> | null;
        if (!a || typeof a !== "object" || Array.isArray(a)) {
          errors.push(`artifacts[${i}] должен быть объектом`);
          continue;
        }
        if (typeof a.key !== "string" || !a.key.trim()) errors.push(`artifacts[${i}].key обязателен`);
        if (!FACTORY_ARTIFACT_KINDS.includes(a.kind as FactoryArtifactKind)) {
          errors.push(`artifacts[${i}].kind должен быть одним из: ${FACTORY_ARTIFACT_KINDS.join(" | ")}`);
        }
      }
  }
  if (result.blocked !== undefined && result.blocked !== null) {
    const b = result.blocked as Record<string, unknown>;
    if (!b || typeof b !== "object" || typeof b.kind !== "string" || typeof b.reason !== "string") {
      errors.push("blocked должен быть { kind, reason }");
    }
  }
  return errors;
}
