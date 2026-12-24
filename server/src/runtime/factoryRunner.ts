// Раннер графа фабрики (MAK-408, этап 1).
//
// Один вход advanceRun(runId): материализует готовые узлы в очередь
// (factory_node_runs), помечает несработавшие ветки skipped, продвигает
// запуск к терминальному статусу по finish_policy и собирает продукт.
// Успех надо заслужить: статус узла ставит только воркер после контракта и
// гейтов, а статус запуска — здесь по факту терминальных попыток.

import { Check, Errors } from "typebox/value";
import db from "../db.js";
import {
  FactoryStoreError,
  addFactoryArtifact,
  getFactoryRun,
  insertNodeRunRow,
  listArtifacts,
  listNodeRuns,
  listRunEdges,
  listRunNodes,
  recordFactoryEvent,
} from "../lib/factoryStore.js";
import type {
  FactoryArtifact,
  FactoryEdgeWhen,
  FactoryFinishPolicy,
  FactoryNodeResult,
  FactoryNodeRun,
  FactoryRun,
  FactoryRunEdge,
  FactoryRunNode,
} from "../lib/factoryTypes.js";

const TERMINAL_NODE_STATUSES = new Set(["succeeded", "failed", "skipped", "blocked", "cancelled"]);
const IN_PROGRESS_NODE_STATUSES = new Set(["queued", "running", "waiting"]);

export function isTerminalNodeStatus(status: string): boolean {
  return TERMINAL_NODE_STATUSES.has(status);
}

function latestByNode(runId: string): Map<string, FactoryNodeRun> {
  const map = new Map<string, FactoryNodeRun>();
  for (const nr of listNodeRuns(runId)) {
    const prior = map.get(nr.node_key);
    if (!prior || nr.attempt >= prior.attempt) map.set(nr.node_key, nr);
  }
  return map;
}

function topologicalOrder(nodes: FactoryRunNode[], edges: FactoryRunEdge[]): string[] {
  const keys = nodes.map((n) => n.node_key);
  const indegree = new Map<string, number>(keys.map((k) => [k, 0]));
  const next = new Map<string, string[]>(keys.map((k) => [k, []]));
  for (const edge of edges) {
    if (!indegree.has(edge.from_node_key) || !indegree.has(edge.to_node_key)) continue;
    indegree.set(edge.to_node_key, (indegree.get(edge.to_node_key) ?? 0) + 1);
    next.get(edge.from_node_key)!.push(edge.to_node_key);
  }
  const queue = keys.filter((k) => (indegree.get(k) ?? 0) === 0);
  const order: string[] = [];
  while (queue.length) {
    const key = queue.shift()!;
    order.push(key);
    for (const to of next.get(key) ?? []) {
      const left = (indegree.get(to) ?? 0) - 1;
      indegree.set(to, left);
      if (left === 0) queue.push(to);
    }
  }
  return order.length === keys.length ? order : keys;
}

function edgeFires(edge: FactoryRunEdge, predecessor: FactoryNodeRun, runId: string, artifacts: FactoryArtifact[]): boolean {
  const when = edge.when as FactoryEdgeWhen;
  if (when === "always") return predecessor.status !== "cancelled";
  if (when === "on_success") return predecessor.status === "succeeded";
  if (when === "on_failure") return predecessor.status === "failed" || predecessor.status === "blocked";
  if (when === "on_artifact") {
    if (predecessor.status !== "succeeded" || !edge.artifact_key) return false;
    return artifacts.some((a) => a.node_key === edge.from_node_key && a.artifact_key === edge.artifact_key);
  }
  return false;
}

function artifactValue(artifact: FactoryArtifact): unknown {
  const payload = artifact.payload ?? {};
  if (Object.keys(payload).length) return payload;
  return { uri: artifact.uri, kind: artifact.kind, summary: artifact.summary };
}

function buildSuccessorInput(
  run: FactoryRun,
  firedEdges: FactoryRunEdge[],
  artifacts: FactoryArtifact[],
): Record<string, unknown> {
  const input: Record<string, unknown> = { ...run.input };
  const allArtifacts: Record<string, unknown> = {};
  for (const artifact of artifacts) allArtifacts[artifact.artifact_key] = artifactValue(artifact);
  input.artifacts = allArtifacts;
  for (const edge of firedEdges) {
    for (const [field, artifactKey] of Object.entries(edge.input_map ?? {})) {
      const fromPred = [...artifacts]
        .reverse()
        .find((a) => a.artifact_key === artifactKey && a.node_key === edge.from_node_key);
      const any = fromPred ?? [...artifacts].reverse().find((a) => a.artifact_key === artifactKey);
      input[field] = any ? artifactValue(any) : null;
    }
  }
  return input;
}

function enqueueNode(run: FactoryRun, node: FactoryRunNode, attempt: number, input: Record<string, unknown>): FactoryNodeRun {
  const row = insertNodeRunRow({
    runId: run.id,
    nodeKey: node.node_key,
    taskId: run.task_id,
    attempt,
    status: "queued",
    input,
  });
  recordFactoryEvent(run.task_id, null, run.id, "factory.node.queued", {
    node_key: node.node_key,
    kind: node.kind,
    attempt,
  });
  return row;
}

function skipNode(run: FactoryRun, node: FactoryRunNode): FactoryNodeRun {
  const row = insertNodeRunRow({
    runId: run.id,
    nodeKey: node.node_key,
    taskId: run.task_id,
    attempt: 1,
    status: "skipped",
    input: run.input,
    output: { status: "skipped", summary: "ветка не сработала" },
  });
  db.prepare("UPDATE factory_node_runs SET finished_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(
    row.id,
  );
  recordFactoryEvent(run.task_id, null, run.id, "factory.node.skipped", {
    node_key: node.node_key,
    attempt: 1,
    status: "skipped",
  });
  return row;
}

/** Продукт запуска: артефакт result/product, иначе output последнего успешного узла. */
function finalizeProduct(
  run: FactoryRun,
  nodes: FactoryRunNode[],
  latest: Map<string, FactoryNodeRun>,
): Record<string, unknown> {
  const artifacts = listArtifacts(run.id);
  const existingProduct = [...artifacts].reverse().find((a) => a.artifact_key === "product");
  if (existingProduct) {
    const payload = existingProduct.payload ?? {};
    return Object.keys(payload).length ? payload : { summary: existingProduct.summary, uri: existingProduct.uri };
  }
  // Продукт — отдельный артефакт product (kind=result): если узел уже оставил
  // артефакт result (например, skill), берём его payload, но product всё равно
  // фиксируем отдельной записью.
  const resultArtifact = [...artifacts].reverse().find((a) => a.kind === "result");
  const lastSucceeded = [...nodes]
    .sort((a, b) => b.position - a.position)
    .map((n) => latest.get(n.node_key))
    .find((nr): nr is FactoryNodeRun => !!nr && nr.status === "succeeded");
  const result = (lastSucceeded?.output ?? {}) as FactoryNodeResult;
  const raw = (result as unknown as Record<string, unknown>).output !== undefined ? result.output : null;
  const fromResultArtifact = resultArtifact && Object.keys(resultArtifact.payload ?? {}).length
    ? resultArtifact.payload
    : null;
  const product =
    fromResultArtifact ??
    (raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {
          summary: result.summary ?? "",
          artifacts: (result.artifacts ?? []).map((a) => ({
            key: a.key,
            kind: a.kind,
            summary: a.summary ?? "",
            ...(a.uri ? { uri: a.uri } : {}),
          })),
        });
  addFactoryArtifact({
    runId: run.id,
    nodeRunId: lastSucceeded?.id ?? null,
    nodeKey: lastSucceeded?.node_key ?? "",
    draft: {
      key: "product",
      kind: "result",
      payload: product,
      summary: typeof result.summary === "string" ? result.summary : "",
    },
  });
  return product;
}

/**
 * Продвинуть запуск: поставить готовые узлы в очередь, пропустить
 * несработавшие ветки, завершить запуск, когда все узлы терминальны.
 */
export function advanceRun(runId: string): FactoryRun {
  return db.transaction(() => {
    const initial = getFactoryRun(runId);
    if (!initial) throw new FactoryStoreError(404, `запуск ${runId} не найден`);
    if (initial.status !== "queued" && initial.status !== "running") return initial;

    const nodes = listRunNodes(runId);
    const edges = listRunEdges(runId);
    const byKey = new Map(nodes.map((n) => [n.node_key, n]));
    const order = topologicalOrder(nodes, edges);

    let changed = true;
    while (changed) {
      changed = false;
      const latest = latestByNode(runId);
      for (const key of order) {
        if (latest.has(key)) continue;
        const node = byKey.get(key);
        if (!node) continue;
        const incoming = edges.filter((e) => e.to_node_key === key);
        if (incoming.length === 0) {
          // Корень обычно поставлен в очередь ещё при старте запуска; страховка.
          enqueueNode(initial, node, 1, initial.input);
          changed = true;
          continue;
        }
        const predecessorsResolved = incoming.every((e) => {
          const pred = latest.get(e.from_node_key);
          return !!pred && TERMINAL_NODE_STATUSES.has(pred.status);
        });
        if (!predecessorsResolved) continue;
        const artifacts = listArtifacts(runId);
        const fired = incoming.filter((e) => edgeFires(e, latest.get(e.from_node_key)!, runId, artifacts));
        if (fired.length !== incoming.length) {
          skipNode(initial, node);
        } else {
          enqueueNode(initial, node, 1, buildSuccessorInput(initial, fired, artifacts));
        }
        changed = true;
      }
    }

    const latest = latestByNode(runId);
    if (latest.size < nodes.length) return getFactoryRun(runId)!;
    const current = nodes.map((n) => latest.get(n.node_key)!);
    if (current.some((nr) => IN_PROGRESS_NODE_STATUSES.has(nr.status))) return getFactoryRun(runId)!;

    const failedNode = current.find((nr) => nr.status === "failed");
    if (failedNode) {
      const error = `узел ${failedNode.node_key}: ${failedNode.error ?? "завершился с ошибкой"}`.slice(0, 1000);
      db.prepare(
        "UPDATE factory_runs SET status = 'failed', error = ?, finished_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
      ).run(error, runId);
      recordFactoryEvent(initial.task_id, null, runId, "factory.run.failed", {
        status: "failed",
        node_key: failedNode.node_key,
        error,
      });
      return getFactoryRun(runId)!;
    }

    const blockedNode = current.find((nr) => nr.status === "blocked");
    if (blockedNode) {
      const out = (blockedNode.output ?? {}) as Record<string, unknown>;
      const blocked = (out.blocked ?? {}) as Record<string, unknown>;
      const reason =
        typeof blocked.reason === "string" && blocked.reason
          ? blocked.reason
          : blockedNode.error || (typeof out.summary === "string" ? out.summary : "узел заблокирован");
      const error = `узел ${blockedNode.node_key}: ${reason}`.slice(0, 1000);
      db.prepare(
        "UPDATE factory_runs SET status = 'blocked', error = ?, updated_at = datetime('now') WHERE id = ?",
      ).run(error, runId);
      recordFactoryEvent(initial.task_id, null, runId, "factory.run.blocked", {
        status: "blocked",
        node_key: blockedNode.node_key,
        reason,
      });
      return getFactoryRun(runId)!;
    }

    const product = finalizeProduct(initial, nodes, latest);
    const finishPolicy = templateFinishPolicy(initial);
    if (finishPolicy === "owner_approve") {
      db.prepare(
        "UPDATE factory_runs SET status = 'waiting_owner', result_json = ?, error = NULL, updated_at = datetime('now') WHERE id = ?",
      ).run(JSON.stringify(product), runId);
      recordFactoryEvent(initial.task_id, null, runId, "factory.run.waiting_owner", {
        status: "waiting_owner",
      });
      return getFactoryRun(runId)!;
    }
    db.prepare(
      "UPDATE factory_runs SET status = 'succeeded', result_json = ?, error = NULL, finished_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
    ).run(JSON.stringify(product), runId);
    recordFactoryEvent(initial.task_id, null, runId, "factory.run.succeeded", { status: "succeeded" });
    return getFactoryRun(runId)!;
  })();
}

function templateFinishPolicy(run: FactoryRun): FactoryFinishPolicy {
  if (!run.template_id) return "auto";
  const row = db.prepare("SELECT finish_policy FROM factory_templates WHERE id = ?").get(run.template_id) as
    | { finish_policy: string }
    | undefined;
  return row?.finish_policy === "owner_approve" ? "owner_approve" : "auto";
}

/**
 * Проверить контракт результата узла (output_contract_json): обязательный
 * артефакт (artifact_key) и допустимые kind. Возвращает текст нарушения или
 * null. Это гейт «заявления против факта»: успех без объявленного артефакта
 * не принимается.
 */
/** Проверить контракт результата по чистому output_contract узла или навыка. */
export function outputContractViolation(
  contract: Record<string, unknown> | undefined,
  result: FactoryNodeResult,
): string | null {
  if (result.status !== "succeeded") return null;
  const contractValue = contract ?? {};
  const requiredKey = typeof contractValue.artifact_key === "string" ? contractValue.artifact_key.trim() : "";
  if (requiredKey) {
    const found = (result.artifacts ?? []).some((a) => a.key === requiredKey);
    if (!found) return `нарушен контракт узла: нужен артефакт «${requiredKey}»`;
  }
  const requiredKind = typeof contractValue.kind === "string" ? contractValue.kind.trim() : "";
  if (requiredKind && requiredKey) {
    const found = (result.artifacts ?? []).find((a) => a.key === requiredKey);
    if (found && found.kind !== requiredKind) {
      return `нарушен контракт узла: артефакт «${requiredKey}» должен быть вида ${requiredKind}, а не ${found.kind}`;
    }
  }
  const schema = contractValue.schema;
  if (schema && typeof schema === "object" && !Array.isArray(schema)) {
    const value: unknown = (result as unknown as Record<string, unknown>).output ?? result;
    try {
      if (!Check(schema as any, value)) {
        const issues = [...Errors(schema as any, value)]
          .slice(0, 3)
          .map((e: any) => `${e.instancePath || "/"}: ${e.message}`)
          .join("; ");
        return `нарушен контракт узла (output): ${issues}`;
      }
    } catch {
      /* неполная схема не должна ронять приёмку */
    }
  }
  return null;
}

export function contractViolation(
  node: FactoryRunNode,
  result: FactoryNodeResult,
): string | null {
  if (result.status !== "succeeded") return null;
  return outputContractViolation(node.output_contract, result);
}
