import { legacyTaskWorkEnabled, legacyTaskMessage } from "./legacyTaskPolicy.js";
// Транзакционный доступ к таблицам фабрики (MAK-408, этап 1):
// шаблоны (версии/публикация), запуски со снимком графа, попытки узлов
// (durable-очередь), артефакты, решения владельца и журнал событий.
// Логика исполнения узлов — в factoryRunner/nodeRunQueue/nodeRunWorker.

import crypto from "node:crypto";
import { Check, Errors } from "typebox/value";
import db from "../db.js";
import { logEvent } from "../agentState.js";
import {
  parseFactoryTemplateInput,
  FactoryValidationError,
  factoryRootKeys,
} from "./factoryTemplateSchema.js";
import {
  FACTORY_ARTIFACT_KINDS,
  FACTORY_NODE_KINDS,
  FACTORY_NODE_RUN_STATUSES,
  type FactoryArtifact,
  type FactoryArtifactDraft,
  type FactoryEdgeDef,
  type FactoryEdgeWhen,
  type FactoryFinishPolicy,
  type FactoryNodeDef,
  type FactoryNodeKind,
  type FactoryNodeRun,
  type FactoryRun,
  type FactoryRunEdge,
  type FactoryRunNode,
  type FactoryRunStatus,
  type FactoryTemplate,
  type FactoryTemplateStatus,
} from "./factoryTypes.js";
import type { FactoryScriptSource } from "./factoryScriptTypes.js";
import { cancelOpenScriptSteps, getScriptRunState, listScriptSteps } from "./factoryScriptStore.js";

export class FactoryStoreError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "FactoryStoreError";
    this.statusCode = statusCode;
  }
}

function fail(statusCode: number, message: string): never {
  throw new FactoryStoreError(statusCode, message);
}

const uid = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;

const parseJson = <T>(text: unknown, fallback: T): T => {
  if (typeof text !== "string" || !text.trim()) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

// ── шаблоны ─────────────────────────────────────────────────────────────────

type TemplateRow = {
  id: string;
  slug: string;
  version: number;
  name: string;
  description: string | null;
  status: FactoryTemplateStatus;
  kind: string | null;
  script_json: string | null;
  nodes_json: string;
  edges_json: string;
  input_schema_json: string | null;
  output_schema_json: string | null;
  finish_policy: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

function mapTemplate(row: TemplateRow): FactoryTemplate {
  return {
    id: row.id,
    slug: row.slug,
    version: row.version,
    name: row.name,
    description: row.description ?? "",
    status: row.status,
    kind: row.kind === "script" ? "script" : "dag",
    script: parseJson<FactoryScriptSource | null>(row.script_json, null),
    nodes: parseJson<FactoryNodeDef[]>(row.nodes_json, []),
    edges: parseJson<FactoryEdgeDef[]>(row.edges_json, []),
    input_schema: parseJson<Record<string, unknown>>(row.input_schema_json, {}),
    output_schema: parseJson<Record<string, unknown>>(row.output_schema_json, {}),
    finish_policy: (row.finish_policy as FactoryFinishPolicy) ?? "auto",
    created_by: row.created_by ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Сохранить новую версию шаблона (draft). Версия по умолчанию — max+1. */
export function createFactoryTemplate(raw: unknown, createdBy: string | null): FactoryTemplate {
  if (!isPlainObject(raw)) {
    throw new FactoryValidationError(["шаблон должен быть JSON-объектом"]);
  }
  let version = raw.version;
  if (version === undefined) {
    const slug = typeof raw.slug === "string" ? raw.slug.trim() : "";
    const row = db
      .prepare("SELECT COALESCE(MAX(version), 0) AS m FROM factory_templates WHERE slug = ?")
      .get(slug) as { m: number };
    version = row.m + 1;
  }
  const parsed = parseFactoryTemplateInput({ ...raw, version });
  const exists = db
    .prepare("SELECT 1 FROM factory_templates WHERE slug = ? AND version = ?")
    .get(parsed.slug, parsed.version);
  if (exists) fail(409, `шаблон ${parsed.slug} версии ${parsed.version} уже существует — нужна новая версия`);

  const id = uid("ft");
  db.prepare(
    `INSERT INTO factory_templates
       (id, slug, version, name, description, status, kind, script_json, nodes_json, edges_json,
        input_schema_json, output_schema_json, finish_policy, created_by)
     VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    parsed.slug,
    parsed.version,
    parsed.name,
    parsed.description ?? "",
    parsed.kind,
    parsed.script ? JSON.stringify(parsed.script) : null,
    JSON.stringify(parsed.nodes),
    JSON.stringify(parsed.edges),
    JSON.stringify(parsed.input_schema),
    JSON.stringify(parsed.output_schema),
    parsed.finish_policy,
    createdBy,
  );
  return getFactoryTemplateById(id)!;
}

export function getFactoryTemplateById(id: string): FactoryTemplate | null {
  const row = db.prepare("SELECT * FROM factory_templates WHERE id = ?").get(id) as TemplateRow | undefined;
  return row ? mapTemplate(row) : null;
}

/** Шаблон по slug: конкретная версия (любой статус) или последняя опубликованная. */
export function getFactoryTemplate(
  slug: string,
  version?: number | null,
): FactoryTemplate | null {
  const row = version
    ? (db
        .prepare("SELECT * FROM factory_templates WHERE slug = ? AND version = ?")
        .get(slug, version) as TemplateRow | undefined)
    : (db
        .prepare(
          "SELECT * FROM factory_templates WHERE slug = ? AND status = 'published' ORDER BY version DESC LIMIT 1",
        )
        .get(slug) as TemplateRow | undefined);
  return row ? mapTemplate(row) : null;
}

export function listFactoryTemplates(options: { status?: string | null; slug?: string | null } = {}): FactoryTemplate[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (options.status) {
    if (!["draft", "published", "archived"].includes(options.status)) {
      fail(400, "status: одно из draft | published | archived");
    }
    where.push("status = ?");
    params.push(options.status);
  }
  if (options.slug) {
    where.push("slug = ?");
    params.push(options.slug);
  }
  const sql =
    "SELECT * FROM factory_templates" +
    (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY slug ASC, version DESC";
  return (db.prepare(sql).all(...params) as TemplateRow[]).map(mapTemplate);
}

/** Опубликовать конкретную версию шаблона. */
export function publishFactoryTemplate(slug: string, version: number): FactoryTemplate {
  const row = getFactoryTemplate(slug, version);
  if (!row) fail(404, `шаблон ${slug} версии ${version} не найден`);
  db.prepare(
    "UPDATE factory_templates SET status = 'published', updated_at = datetime('now') WHERE slug = ? AND version = ?",
  ).run(slug, version);
  return getFactoryTemplate(slug, version)!;
}

// ── запуски ─────────────────────────────────────────────────────────────────

type RunRow = {
  id: string;
  task_id: string | null;
  template_id: string | null;
  template_slug: string;
  template_version: number;
  status: FactoryRunStatus;
  input_json: string | null;
  result_json: string | null;
  error: string | null;
  idempotency_key: string | null;
  script_source_hash: string | null;
  created_by: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

type NodeRow = {
  id: string;
  run_id: string;
  node_key: string;
  kind: FactoryNodeKind;
  title: string | null;
  config_json: string | null;
  output_contract_json: string | null;
  position: number;
};

type EdgeRow = {
  id: string;
  run_id: string;
  from_node_key: string;
  to_node_key: string;
  when: FactoryEdgeWhen;
  artifact_key: string | null;
  input_map_json: string | null;
};

type NodeRunRow = {
  id: string;
  run_id: string;
  node_key: string;
  task_id: string | null;
  attempt: number;
  status: FactoryNodeRun["status"];
  input_json: string | null;
  output_json: string | null;
  error: string | null;
  available_at: string;
  worker_id: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
};

type ArtifactRow = {
  id: string;
  run_id: string;
  node_run_id: string | null;
  node_key: string;
  artifact_key: string;
  kind: string;
  uri: string | null;
  payload_json: string | null;
  summary: string | null;
  created_at: string;
};

export function mapFactoryRun(row: RunRow): FactoryRun {
  return {
    id: row.id,
    task_id: row.task_id,
    template_id: row.template_id ?? null,
    template_slug: row.template_slug,
    template_version: row.template_version,
    status: row.status,
    input: parseJson<Record<string, unknown>>(row.input_json, {}),
    result: row.result_json ? parseJson<unknown>(row.result_json, null) : null,
    error: row.error ?? null,
    idempotency_key: row.idempotency_key ?? null,
    script_source_hash: row.script_source_hash ?? null,
    created_by: row.created_by ?? null,
    created_at: row.created_at,
    started_at: row.started_at ?? null,
    finished_at: row.finished_at ?? null,
  };
}

export function mapFactoryNodeRun(row: NodeRunRow): FactoryNodeRun {
  return {
    id: row.id,
    run_id: row.run_id,
    node_key: row.node_key,
    task_id: row.task_id,
    attempt: row.attempt,
    status: row.status,
    input: parseJson<Record<string, unknown>>(row.input_json, {}),
    output: row.output_json ? parseJson<unknown>(row.output_json, null) : null,
    error: row.error ?? null,
    available_at: row.available_at,
    worker_id: row.worker_id ?? null,
    lease_owner: row.lease_owner ?? null,
    lease_expires_at: row.lease_expires_at ?? null,
    started_at: row.started_at ?? null,
    finished_at: row.finished_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function mapFactoryArtifact(row: ArtifactRow): FactoryArtifact {
  return {
    id: row.id,
    run_id: row.run_id,
    node_run_id: row.node_run_id ?? null,
    node_key: row.node_key,
    key: row.artifact_key,
    artifact_key: row.artifact_key,
    kind: (FACTORY_ARTIFACT_KINDS.includes(row.kind as any) ? row.kind : "json") as FactoryArtifact["kind"],
    uri: row.uri ?? null,
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    summary: row.summary ?? "",
    created_at: row.created_at,
  };
}

function mapRunNode(row: NodeRow): FactoryRunNode {
  return {
    id: row.id,
    run_id: row.run_id,
    node_key: row.node_key,
    kind: row.kind,
    title: row.title ?? row.node_key,
    config: parseJson<Record<string, unknown>>(row.config_json, {}),
    output_contract: parseJson<Record<string, unknown>>(row.output_contract_json, {}),
    position: row.position,
  };
}

function mapRunEdge(row: EdgeRow): FactoryRunEdge {
  return {
    id: row.id,
    run_id: row.run_id,
    from_node_key: row.from_node_key,
    to_node_key: row.to_node_key,
    when: row.when,
    artifact_key: row.artifact_key ?? null,
    input_map: parseJson<Record<string, string>>(row.input_map_json, {}),
  };
}

export function getFactoryRun(runId: string): FactoryRun | null {
  const row = db.prepare("SELECT * FROM factory_runs WHERE id = ?").get(runId) as RunRow | undefined;
  return row ? mapFactoryRun(row) : null;
}

export function getFactoryRunRow(runId: string): FactoryRun | null {
  return getFactoryRun(runId);
}

export function listFactoryRuns(options: {
  taskId?: string | null;
  templateSlug?: string | null;
  standalone?: boolean;
  status?: string | null;
  limit?: number;
} = {}): FactoryRun[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (options.taskId) {
    where.push("task_id = ?");
    params.push(options.taskId);
  }
  if (options.standalone) where.push("task_id IS NULL");
  if (options.templateSlug) {
    where.push("template_slug = ?");
    params.push(options.templateSlug);
  }
  if (options.status) {
    where.push("status = ?");
    params.push(options.status);
  }
  const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 50)));
  const sql =
    "SELECT * FROM factory_runs" +
    (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY created_at DESC, rowid DESC LIMIT ?";
  return (db.prepare(sql).all(...params, limit) as RunRow[]).map(mapFactoryRun);
}

export function listRunNodes(runId: string): FactoryRunNode[] {
  return (
    db.prepare("SELECT * FROM factory_nodes WHERE run_id = ? ORDER BY position ASC, rowid ASC").all(runId) as NodeRow[]
  ).map(mapRunNode);
}

export function listRunEdges(runId: string): FactoryRunEdge[] {
  return (
    db.prepare("SELECT * FROM factory_edges WHERE run_id = ? ORDER BY rowid ASC").all(runId) as EdgeRow[]
  ).map(mapRunEdge);
}

export function listNodeRuns(runId: string): FactoryNodeRun[] {
  return (
    db
      .prepare("SELECT * FROM factory_node_runs WHERE run_id = ? ORDER BY node_key ASC, attempt ASC")
      .all(runId) as NodeRunRow[]
  ).map(mapFactoryNodeRun);
}

export function listArtifacts(runId: string): FactoryArtifact[] {
  return (
    db
      .prepare("SELECT * FROM factory_artifacts WHERE run_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(runId) as ArtifactRow[]
  ).map(mapFactoryArtifact);
}

export function getFactoryRunDetail(runId: string) {
  const run = getFactoryRun(runId);
  if (!run) fail(404, `запуск ${runId} не найден`);
  const artifacts = listArtifacts(runId);
  const product =
    run.result !== null && run.result !== undefined
      ? run.result
      : artifacts.filter((a) => a.kind === "result" || a.artifact_key === "product").at(-1)?.payload ?? null;
  return {
    run,
    nodes: listRunNodes(runId),
    edges: listRunEdges(runId),
    node_runs: listNodeRuns(runId),
    artifacts,
    product,
    // Журнал шагов скрипта: для DAG-запусков всегда пуст.
    steps: listScriptSteps(runId),
    script_state: getScriptRunState(runId),
  };
}

function checkInputSchema(schema: Record<string, unknown>, input: Record<string, unknown>): void {
  if (!schema || Object.keys(schema).length === 0) return;
  try {
    if (Check(schema as any, input)) return;
    const issues = [...Errors(schema as any, input)]
      .slice(0, 5)
      .map((e: any) => `${e.instancePath || "/"}: ${e.message}`)
      .join("; ");
    throw new FactoryValidationError([`input не соответствует input_schema: ${issues}`]);
  } catch (error) {
    if (error instanceof FactoryValidationError) throw error;
    // Схема может быть неполной/незнакомой валидатору — не роняем запуск из-за неё.
  }
}

/** Запустить шаблон: снимок графа + постановка входных узлов в очередь. */
export function startFactoryRun(input: {
  slug: string;
  input?: unknown;
  taskId?: string | null;
  standalone?: boolean;
  idempotencyKey?: string | null;
  createdBy: string | null;
  version?: number | null;
}): { run: FactoryRun; created: boolean } {
  const slug = String(input.slug ?? "").trim();
  if (!input.standalone && !legacyTaskWorkEnabled()) fail(410, legacyTaskMessage);
  if (input.standalone && input.taskId != null) fail(400, "Нельзя передавать задачу для самостоятельного запуска.");
  const runInput = input.input === undefined ? {} : input.input;
  if (!isPlainObject(runInput)) fail(400, "input: должен быть JSON-объектом");
  const idem =
    typeof input.idempotencyKey === "string" && input.idempotencyKey.trim()
      ? input.idempotencyKey.trim().slice(0, 200)
      : null;

  return db.transaction(() => {
    if (idem) {
      const prior = db
        .prepare("SELECT * FROM factory_runs WHERE idempotency_key = ?")
        .get(idem) as RunRow | undefined;
      if (prior) {
        if (prior.template_slug !== slug || (prior.task_id === null) !== Boolean(input.standalone)) {
          fail(409, "idempotency_key уже использован для другого шаблона");
        }
        return { run: mapFactoryRun(prior), created: false };
      }
    }
    const template = getFactoryTemplate(slug, input.version ?? null);
    if (!template) fail(404, `опубликованный шаблон ${slug} не найден`);
    if (template.status !== "published") fail(409, `шаблон ${slug} версии ${template.version} не опубликован`);
    checkInputSchema(template.input_schema, runInput);
    if (input.standalone) {
      const active = db.prepare(
        "SELECT * FROM factory_runs WHERE template_slug=? AND task_id IS NULL AND status IN ('queued','running','blocked','waiting_owner')",
      ).get(slug) as RunRow | undefined;
      if (active) return { run: mapFactoryRun(active), created: false };
    }

    const scriptSource = template.kind === "script" ? template.script : null;
    const scriptSourceHash = scriptSource
      ? crypto.createHash("sha256").update(scriptSource.source, "utf8").digest("hex")
      : null;
    // script-шаблон снимается одним узлом script: движок, источник и лимиты
    // попадают в конфиг узла, чтобы запуск не зависел от правки шаблона.
    const scriptConfig = scriptSource
      ? {
          engine: "script-v2",
          language: scriptSource.language,
          script: scriptSource,
          ...(scriptSource.timeout_sec ? { timeout_sec: scriptSource.timeout_sec } : {}),
          ...(scriptSource.memory_mb ? { memory_mb: scriptSource.memory_mb } : {}),
        }
      : null;
    const snapshotNodes: FactoryNodeDef[] =
      template.kind === "script"
        ? template.nodes.length
          ? template.nodes.map((node) => ({ ...node, config: { ...(node.config ?? {}), ...scriptConfig } }))
          : [
              {
                key: "script",
                kind: "script",
                title: template.name,
                config: scriptConfig ?? {},
                output_contract: {},
              },
            ]
        : template.nodes;
    const snapshotEdges: FactoryEdgeDef[] = template.kind === "script" ? [] : template.edges;

    let taskId = typeof input.taskId === "string" ? input.taskId.trim() || null : null;
    if (taskId) {
      const task = db.prepare("SELECT id, archived_at FROM tasks WHERE id = ?").get(taskId) as
        | { id: string; archived_at: string | null }
        | undefined;
      if (!task) fail(404, `задача ${taskId} не найдена`);
      if (task.archived_at) fail(409, "задача в архиве");
    } else if (!input.standalone) {
      taskId = crypto.randomUUID();
      const goal = typeof runInput.goal === "string" ? runInput.goal.trim() : "";
      const title = `Фабрика: ${template.name}`.slice(0, 200);
      db.prepare(
        `INSERT INTO tasks (id, title, description, creator_id, status) VALUES (?, ?, ?, ?, 'active')`,
      ).run(taskId, title, goal || null, input.createdBy);
    }

    const runId = uid("fr");
    const runInsert = db.prepare(
      `INSERT INTO factory_runs
         (id, task_id, template_id, template_slug, template_version, status, input_json, idempotency_key, script_source_hash, created_by)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
    );
    try {
      runInsert.run(
        runId,
        taskId,
        template.id,
        template.slug,
        template.version,
        JSON.stringify(runInput),
        idem,
        scriptSourceHash,
        input.createdBy,
      );
    } catch (error) {
      // Гонка по уникальному idempotency_key: возвращаем уже созданный запуск.
      if (idem && /UNIQUE/i.test(String(error))) {
        const prior = db
          .prepare("SELECT * FROM factory_runs WHERE idempotency_key = ?")
          .get(idem) as RunRow | undefined;
        if (prior) {
          if (prior.template_slug !== slug || (prior.task_id === null) !== Boolean(input.standalone)) fail(409, "idempotency_key уже использован для другого шаблона");
          return { run: mapFactoryRun(prior), created: false };
        }
      }
      throw error;
    }

    const insertNode = db.prepare(
      `INSERT INTO factory_nodes (id, run_id, node_key, kind, title, config_json, output_contract_json, position)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    snapshotNodes.forEach((node, position) => {
      insertNode.run(
        uid("fn"),
        runId,
        node.key,
        node.kind,
        node.title,
        JSON.stringify(node.config ?? {}),
        JSON.stringify(node.output_contract ?? {}),
        position,
      );
    });
    const insertEdge = db.prepare(
      `INSERT INTO factory_edges (id, run_id, from_node_key, to_node_key, "when", artifact_key, input_map_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const edge of snapshotEdges) {
      insertEdge.run(
        uid("fe"),
        runId,
        edge.from,
        edge.to,
        edge.when,
        edge.artifact_key ?? null,
        JSON.stringify(edge.input_map ?? {}),
      );
    }
    const roots = factoryRootKeys(snapshotNodes, snapshotEdges);
    const rootKeys = new Set(roots);
    for (const node of snapshotNodes.filter((n) => rootKeys.has(n.key))) {
      insertNodeRunRow({
        runId,
        nodeKey: node.key,
        taskId,
        attempt: 1,
        status: "queued",
        input: runInput,
      });
    }
    recordFactoryEvent(taskId, input.createdBy, runId, "factory.run.created", { status: "queued", template: template.slug, version: template.version });
    for (const key of roots) {
      const node = snapshotNodes.find((n) => n.key === key)!;
      recordFactoryEvent(taskId, input.createdBy, runId, "factory.node.queued", { node_key: key, kind: node.kind, attempt: 1 });
    }
    return { run: getFactoryRun(runId)!, created: true };
  })();
}

/** Отменить запуск: активные и ожидающие попытки узлов → cancelled. */
export function cancelFactoryRun(runId: string, actorId: string | null): FactoryRun {
  return db.transaction(() => {
    const run = getFactoryRun(runId);
    if (!run) fail(404, `запуск ${runId} не найден`);
    if (run!.status === "cancelled") return run!;
    if (["succeeded", "failed"].includes(run!.status)) {
      fail(409, `запуск уже завершён (${run!.status}) — отменять нечего`);
    }
    db.prepare(
      "UPDATE factory_runs SET status = 'cancelled', finished_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
    ).run(runId);
    db.prepare(
      `UPDATE factory_node_runs
          SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
              worker_id = NULL, finished_at = datetime('now'), updated_at = datetime('now')
        WHERE run_id = ? AND status IN ('queued','running','waiting','blocked')`,
    ).run(runId);
    db.prepare(
      `UPDATE chat_questions SET status = 'cancelled'
        WHERE status = 'open' AND id IN (SELECT id FROM factory_questions WHERE run_id = ? AND status = 'open')`,
    ).run(runId);
    db.prepare(
      "UPDATE factory_questions SET status = 'cancelled', answered_at = datetime('now') WHERE run_id = ? AND status = 'open'",
    ).run(runId);
    cancelOpenScriptSteps(runId);
    recordFactoryEvent(run!.task_id, actorId, runId, "factory.run.cancelled", { status: "cancelled" });
    return getFactoryRun(runId)!;
  })();
}

/** Решение владельца по продукту запуска в waiting_owner. */
export function decideFactoryRun(
  runId: string,
  decision: "approve" | "reject",
  comment: string | null,
  actorId: string | null,
): FactoryRun {
  if (decision !== "approve" && decision !== "reject") fail(400, 'decision: "approve" | "reject"');
  return db.transaction(() => {
    const run = getFactoryRun(runId);
    if (!run) fail(404, `запуск ${runId} не найден`);
    if (run!.status !== "waiting_owner") {
      fail(409, `решение доступно только для запуска в waiting_owner (сейчас ${run!.status})`);
    }
    if (decision === "approve") {
      db.prepare(
        "UPDATE factory_runs SET status = 'succeeded', finished_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
      ).run(runId);
      recordFactoryEvent(run!.task_id, actorId, runId, "factory.run.succeeded", {
        status: "succeeded",
        decision: "approve",
        ...(comment ? { comment } : {}),
      });
    } else {
      db.prepare(
        "UPDATE factory_runs SET status = 'failed', error = ?, finished_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
      ).run(comment?.slice(0, 1000) || "продукт отклонён владельцем", runId);
      recordFactoryEvent(run!.task_id, actorId, runId, "factory.run.failed", {
        status: "failed",
        decision: "reject",
        ...(comment ? { comment } : {}),
      });
    }
    return getFactoryRun(runId)!;
  })();
}

// ── попытки узлов и артефакты (вызывают раннер и воркер) ───────────────────

export function recordFactoryEvent(
  taskId: string | null,
  actorId: string | null,
  runId: string,
  kind: string,
  detail: Record<string, unknown> = {},
): void {
  if (taskId === null) {
    db.prepare("INSERT INTO factory_run_events(id,run_id,kind,actor_id,detail_json) VALUES(?,?,?,?,?)")
      .run(uid("fre"), runId, kind, actorId, JSON.stringify(detail));
    return;
  }
  logEvent({
    taskId,
    actorId,
    kind,
    field: runId,
    toValue: JSON.stringify(detail),
  });
}

export interface InsertNodeRunInput {
  runId: string;
  nodeKey: string;
  taskId: string | null;
  attempt: number;
  status: FactoryNodeRun["status"];
  input?: Record<string, unknown>;
  output?: unknown;
  error?: string | null;
  availableAt?: string | null;
}

export function insertNodeRunRow(input: InsertNodeRunInput): FactoryNodeRun {
  const id = uid("fnr");
  db.prepare(
    `INSERT INTO factory_node_runs
       (id, run_id, node_key, task_id, attempt, status, input_json, output_json, error, available_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`,
  ).run(
    id,
    input.runId,
    input.nodeKey,
    input.taskId,
    input.attempt,
    input.status,
    JSON.stringify(input.input ?? {}),
    input.output === undefined ? null : JSON.stringify(input.output),
    input.error ?? null,
    input.availableAt ?? null,
  );
  return getNodeRunRowById(id)!;
}

export function getNodeRunRowById(id: string): FactoryNodeRun | null {
  const row = db.prepare("SELECT * FROM factory_node_runs WHERE id = ?").get(id) as NodeRunRow | undefined;
  return row ? mapFactoryNodeRun(row) : null;
}

export function getNodeRunRowRaw(id: string): NodeRunRow | null {
  return (db.prepare("SELECT * FROM factory_node_runs WHERE id = ?").get(id) as NodeRunRow | undefined) ?? null;
}

/** Последняя попытка узла в запуске (максимальный attempt). */
export function latestNodeRunFor(runId: string, nodeKey: string): FactoryNodeRun | null {
  const row = db
    .prepare(
      "SELECT * FROM factory_node_runs WHERE run_id = ? AND node_key = ? ORDER BY attempt DESC, rowid DESC LIMIT 1",
    )
    .get(runId, nodeKey) as NodeRunRow | undefined;
  return row ? mapFactoryNodeRun(row) : null;
}

export function addFactoryArtifact(input: {
  runId: string;
  nodeRunId?: string | null;
  nodeKey: string;
  draft: FactoryArtifactDraft;
}): FactoryArtifact {
  const run = getFactoryRun(input.runId);
  if (run?.task_id === null && run.status === "cancelled") {
    fail(409, "Самостоятельный запуск отменён.");
  }
  const draft = input.draft;
  const id = uid("fa");
  db.prepare(
    `INSERT INTO factory_artifacts (id, run_id, node_run_id, node_key, artifact_key, kind, uri, payload_json, summary)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.runId,
    input.nodeRunId ?? null,
    input.nodeKey,
    draft.key,
    draft.kind,
    draft.uri ?? null,
    JSON.stringify(draft.payload ?? {}),
    draft.summary ?? "",
  );
  const row = db.prepare("SELECT * FROM factory_artifacts WHERE id = ?").get(id) as ArtifactRow;
  return mapFactoryArtifact(row);
}

/** Последний артефакт запуска по ключу (или null). */
export function latestArtifact(runId: string, artifactKey: string): FactoryArtifact | null {
  const row = db
    .prepare(
      "SELECT * FROM factory_artifacts WHERE run_id = ? AND artifact_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .get(runId, artifactKey) as ArtifactRow | undefined;
  return row ? mapFactoryArtifact(row) : null;
}

/** Последний контекстный артефакт запуска — context для NodeEnvelope. */
export function latestContextFor(runId: string): FactoryArtifact | null {
  const row = db
    .prepare(
      "SELECT * FROM factory_artifacts WHERE run_id = ? AND kind = 'context' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .get(runId) as ArtifactRow | undefined;
  return row ? mapFactoryArtifact(row) : null;
}

/** События запуска из журнала карточки (cursor — rowid журнала). */
export function listFactoryEvents(runId: string, since = 0): {
  events: Array<{
    id: string;
    cursor: number;
    kind: string;
    run_id: string;
    detail: Record<string, unknown>;
    task_id: string | null;
    created_at: string;
  }>;
} {
  const run = getFactoryRun(runId);
  if (!run) fail(404, `запуск ${runId} не найден`);
  const cursor = Math.max(0, Math.floor(since));
  if (run!.task_id === null) {
    const rows = db.prepare(
      "SELECT rowid AS cursor, id, kind, detail_json, created_at FROM factory_run_events WHERE run_id=? AND rowid>? ORDER BY rowid LIMIT 500",
    ).all(runId, cursor) as { id: string; cursor: number; kind: string; detail_json: string; created_at: string }[];
    return { events: rows.map(row => ({
      id: row.id, cursor: row.cursor, kind: row.kind, run_id: runId, task_id: null,
      detail: parseJson<Record<string, unknown>>(row.detail_json, {}), created_at: row.created_at,
    })) };
  }
  const rows = db
    .prepare(
      `SELECT rowid AS cursor, id, task_id, kind, field, to_value, created_at
         FROM task_events
        WHERE task_id = ? AND field = ? AND kind LIKE 'factory.%' AND rowid > ?
        ORDER BY rowid ASC LIMIT 500`,
    )
    .all(run!.task_id, runId, Math.max(0, Math.floor(since))) as Array<{
    cursor: number;
    id: string;
    task_id: string | null;
    kind: string;
    field: string;
    to_value: string | null;
    created_at: string;
  }>;
  return {
    events: rows.map((row) => ({
      id: row.id,
      cursor: row.cursor,
      kind: row.kind,
      run_id: row.field,
      detail: parseJson<Record<string, unknown>>(row.to_value, {}),
      task_id: row.task_id,
      created_at: row.created_at,
    })),
  };
}

/** Проверка: вид узла из снимка (для очереди/раннера). */
export function factoryNodeKindOf(row: FactoryRunNode): FactoryNodeKind {
  return FACTORY_NODE_KINDS.includes(row.kind) ? row.kind : "worker";
}

export { FACTORY_NODE_RUN_STATUSES };
