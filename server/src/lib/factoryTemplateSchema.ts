// Валидация шаблона фабрики и чистые функции графа (MAK-408, этап 1).
//
// Шаблон — DAG: узлы четырёх видов, рёбра с условием перехода. Всё, что можно
// проверить до запуска (уникальность ключей, ссылки рёбер, циклы, вход и
// терминал, on_artifact с artifact_key), проверяется здесь и отбивается до
// записи в БД. Отдельный класс ошибки несёт список нарушений для ответа 400.

import {
  FACTORY_EDGE_WHEN,
  FACTORY_FINISH_POLICIES,
  FACTORY_NODE_KINDS,
  type FactoryEdgeDef,
  type FactoryEdgeWhen,
  type FactoryFinishPolicy,
  type FactoryNodeDef,
  type FactoryNodeKind,
  type FactoryTemplateKind,
} from "./factoryTypes.js";
import { factoryScriptEngineEnabled } from "./factoryScriptConfig.js";
import type { FactoryScriptSource } from "./factoryScriptTypes.js";

export class FactoryValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(errors.join("; "));
    this.name = "FactoryValidationError";
    this.errors = errors;
  }
}

const SLUG = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const NODE_KEY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_NODES = 100;
const MAX_EDGES = 500;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

export const FACTORY_CONDITION_OPS = [
  "exists",
  "not_exists",
  "empty",
  "non_empty",
  "equals",
  "not_equals",
  "contains",
  "gt",
  "gte",
  "lt",
  "lte",
  "matches",
] as const;

const SKILL_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Проверить config узла по его виду: форма полей ловится до запуска. */
function validateFactoryNodeConfig(
  kind: FactoryNodeKind,
  key: string,
  config: Record<string, unknown>,
  errors: string[],
): void {
  const where = `nodes.${key}.config`;
  const strList = (field: string) => {
    const value = config[field];
    if (value === undefined) return;
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v.trim())) {
      errors.push(`${where}.${field}: массив непустых строк`);
    }
  };
  switch (kind) {
    case "trigger": {
      if (config.event !== undefined && (typeof config.event !== "string" || !config.event.trim())) {
        errors.push(`${where}.event: непустая строка`);
      }
      strList("events");
      break;
    }
    case "condition": {
      if (config.op !== undefined) {
        if (typeof config.op !== "string" || !FACTORY_CONDITION_OPS.includes(config.op as (typeof FACTORY_CONDITION_OPS)[number])) {
          errors.push(`${where}.op: одно из ${FACTORY_CONDITION_OPS.join(" | ")}`);
        }
      }
      for (const field of ["path", "source", "true_key", "false_key"]) {
        if (config[field] !== undefined && (typeof config[field] !== "string" || !String(config[field]).trim())) {
          errors.push(`${where}.${field}: непустая строка`);
        }
      }
      break;
    }
    case "text": {
      if (config.text !== undefined && typeof config.text !== "string") errors.push(`${where}.text: строка`);
      if (config.from_input !== undefined && (typeof config.from_input !== "string" || !config.from_input.trim())) {
        errors.push(`${where}.from_input: непустая строка`);
      }
      if (config.format !== undefined && typeof config.format !== "string") errors.push(`${where}.format: строка`);
      break;
    }
    case "wait": {
      if (config.seconds !== undefined && (typeof config.seconds !== "number" || !Number.isFinite(config.seconds) || config.seconds < 0 || config.seconds > 300)) {
        errors.push(`${where}.seconds: число от 0 до 300`);
      }
      if (config.until !== undefined && (typeof config.until !== "string" || Number.isNaN(Date.parse(String(config.until))))) {
        errors.push(`${where}.until: ISO-дата/время`);
      }
      break;
    }
    case "loop": {
      if (config.max_iterations !== undefined && (typeof config.max_iterations !== "number" || !Number.isInteger(config.max_iterations) || config.max_iterations < 1 || config.max_iterations > 50)) {
        errors.push(`${where}.max_iterations: целое от 1 до 50`);
      }
      if (config.builtin !== undefined && (typeof config.builtin !== "string" || !config.builtin.trim())) {
        errors.push(`${where}.builtin: непустая строка`);
      }
      if (config.op !== undefined && (typeof config.op !== "string" || !FACTORY_CONDITION_OPS.includes(config.op as (typeof FACTORY_CONDITION_OPS)[number]))) {
        errors.push(`${where}.op: одно из ${FACTORY_CONDITION_OPS.join(" | ")}`);
      }
      for (const field of ["path", "top_key"]) {
        if (config[field] !== undefined && (typeof config[field] !== "string" || !String(config[field]).trim())) {
          errors.push(`${where}.${field}: непустая строка`);
        }
      }
      break;
    }
    case "merge": {
      strList("include");
      if (config.mode !== undefined && config.mode !== "all" && config.mode !== "any") {
        errors.push(`${where}.mode: "all" или "any"`);
      }
      break;
    }
    case "attachment": {
      strList("paths");
      strList("attachment_ids");
      if (config.include_task_attachments !== undefined && typeof config.include_task_attachments !== "boolean") {
        errors.push(`${where}.include_task_attachments: true или false`);
      }
      break;
    }
    case "skill":
    case "worker": {
      if (config.skill_id !== undefined) {
        if (typeof config.skill_id !== "string" || !SKILL_ID.test(config.skill_id.trim())) {
          errors.push(`${where}.skill_id: латиница/цифры/_/- , до 64 символов`);
        }
      }
      if (config.version !== undefined && (typeof config.version !== "number" || !Number.isInteger(config.version) || config.version < 1)) {
        errors.push(`${where}.version: целое положительное число`);
      }
      if (config.prompt !== undefined && typeof config.prompt !== "string") errors.push(`${where}.prompt: строка`);
      if (config.instruction !== undefined && typeof config.instruction !== "string") errors.push(`${where}.instruction: строка`);
      strList("mcp_tools");
      strList("tools");
      if (config.tool_preset !== undefined && typeof config.tool_preset !== "string") errors.push(`${where}.tool_preset: строка`);
      break;
    }
    default:
      break;
  }
}

/**
 * Проверить и нормализовать вход шаблона (тело POST /api/factories/templates).
 * Возвращает копию с проставленными значениями по умолчанию или бросает
 * FactoryValidationError со списком всех нарушений (не первое).
 */
export interface ParsedFactoryTemplateInput {
  slug: string;
  version: number;
  name: string;
  description: string;
  kind: FactoryTemplateKind;
  script: FactoryScriptSource | null;
  finish_policy: FactoryFinishPolicy;
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown>;
  nodes: FactoryNodeDef[];
  edges: FactoryEdgeDef[];
}

/**
 * Проверить и нормализовать вход шаблона (тело POST /api/factories/templates).
 * Возвращает копию с проставленными значениями по умолчанию или бросает
 * FactoryValidationError со списком всех нарушений (не первое).
 */
export function parseFactoryTemplateInput(raw: unknown): ParsedFactoryTemplateInput {
  const errors: string[] = [];
  if (!isPlainObject(raw)) throw new FactoryValidationError(["шаблон должен быть JSON-объектом"]);
  const body = raw as Record<string, unknown>;

  const slug = typeof body.slug === "string" ? body.slug.trim() : "";
  if (!SLUG.test(slug)) errors.push("slug: латиница/цифры/_/- , 2–64 символа, с буквы или цифры");

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) errors.push("name: обязательное непустое название");
  else if (name.length > 200) errors.push("name: не длиннее 200 символов");

  userspaceString(body.description, "description", errors);

  let version = 1;
  if (body.version !== undefined) {
    if (typeof body.version !== "number" || !Number.isInteger(body.version) || body.version < 1 || body.version > 1_000_000) {
      errors.push("version: целое положительное число");
    } else version = body.version;
  }

  let finishPol: FactoryFinishPolicy = "auto";
  if (body.finish_policy !== undefined) {
    if (!FACTORY_FINISH_POLICIES.includes(body.finish_policy as FactoryFinishPolicy)) {
      errors.push("finish_policy: одно из " + FACTORY_FINISH_POLICIES.join(" | "));
    } else finishPol = body.finish_policy as FactoryFinishPolicy;
  }

  // Вид шаблона: dag (как раньше) или script (движок скриптов под флагом).
  let kind: FactoryTemplateKind = "dag";
  if (body.kind !== undefined) {
    if (body.kind !== "dag" && body.kind !== "script") errors.push('kind: "dag" или "script"');
    else kind = body.kind;
  }
  let script: FactoryScriptSource | null = null;
  if (kind === "script") {
    if (!factoryScriptEngineEnabled(slug)) {
      errors.push("kind=script: движок скриптов выключен (FACTORY_SCRIPT_ENGINE=on)");
    }
    const rawScript = body.script;
    if (!isPlainObject(rawScript)) {
      errors.push("script: обязательный объект { language, source, timeout_sec?, memory_mb? }");
    } else {
      const language = rawScript.language === undefined ? "js" : rawScript.language;
      if (language !== "js") errors.push('script.language: в v1 только "js"');
      const source = typeof rawScript.source === "string" ? rawScript.source : "";
      if (!source.trim()) errors.push("script.source: обязательный непустой исходник");
      else if (Buffer.byteLength(source, "utf8") > 64 * 1024) errors.push("script.source: не больше 64 КБ");
      const timeout = rawScript.timeout_sec;
      if (
        timeout !== undefined &&
        (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0 || timeout > 86_400)
      ) {
        errors.push("script.timeout_sec: число секунд от 1 до 86400");
      }
      const memory = rawScript.memory_mb;
      if (
        memory !== undefined &&
        (typeof memory !== "number" || !Number.isFinite(memory) || memory <= 0 || memory > 1024)
      ) {
        errors.push("script.memory_mb: число мегабайт от 1 до 1024");
      }
      if (language === "js" && source.trim()) {
        script = {
          language: "js",
          source,
          ...(typeof timeout === "number" ? { timeout_sec: timeout } : {}),
          ...(typeof memory === "number" ? { memory_mb: memory } : {}),
        };
      }
    }
  }

  const inputSchema = schemaObject(body.input_schema, "input_schema", errors);
  const outputSchema = schemaObject(body.output_schema, "output_schema", errors);

  const rawNodes = body.nodes === undefined ? [] : body.nodes;
  const nodes: FactoryNodeDef[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(rawNodes)) {
    errors.push("nodes: должен быть массивом узлов");
  } else if (rawNodes.length === 0 && kind !== "script") {
    errors.push("nodes: обязательный непустой массив узлов");
  } else if (rawNodes.length > MAX_NODES) {
    errors.push(`nodes: не больше ${MAX_NODES} узлов`);
  } else {
    rawNodes.forEach((rawNode, i) => {
      if (!isPlainObject(rawNode)) {
        errors.push(`nodes[${i}]: должен быть объектом`);
        return;
      }
      const key = typeof rawNode.key === "string" ? rawNode.key.trim() : "";
      if (!NODE_KEY.test(key)) {
        errors.push(`nodes[${i}].key: латиница/цифры/_.- , до 64 символов`);
      } else if (seen.has(key)) {
        errors.push(`nodes[${i}].key: ключ «${key}» повторяется`);
      } else {
        seen.add(key);
      }
      const kind = rawNode.kind as FactoryNodeKind;
      if (!FACTORY_NODE_KINDS.includes(kind)) {
        errors.push(`nodes[${i}].kind: одно из ${FACTORY_NODE_KINDS.join(" | ")}`);
      }
      const title = typeof rawNode.title === "string" ? rawNode.title.trim() : "";
      if (title.length > 200) errors.push(`nodes[${i}].title: не длиннее 200 символов`);
      const config = isPlainObject(rawNode.config) ? rawNode.config : {};
      if (rawNode.config !== undefined && !isPlainObject(rawNode.config)) {
        errors.push(`nodes[${i}].config: должен быть объектом`);
      }
      if (rawNode.output_contract !== undefined && !isPlainObject(rawNode.output_contract)) {
        errors.push(`nodes[${i}].output_contract: должен быть объектом`);
      }
      if (FACTORY_NODE_KINDS.includes(kind)) {
        validateFactoryNodeConfig(kind, key || `#${i}`, config, errors);
      }
      nodes.push({
        key,
        kind,
        title: title || key,
        config,
        output_contract: isPlainObject(rawNode.output_contract) ? rawNode.output_contract : {},
      });
    });
  }

  const rawEdges = body.edges ?? [];
  const edges: FactoryEdgeDef[] = [];
  const seenEdges = new Set<string>();
  if (!Array.isArray(rawEdges)) {
    errors.push("edges: должен быть массивом");
  } else if (rawEdges.length > MAX_EDGES) {
    errors.push(`edges: не больше ${MAX_EDGES} рёбер`);
  } else {
    rawEdges.forEach((rawEdge, i) => {
      if (!isPlainObject(rawEdge)) {
        errors.push(`edges[${i}]: должен быть объектом`);
        return;
      }
      const from = typeof rawEdge.from === "string" ? rawEdge.from.trim() : "";
      const to = typeof rawEdge.to === "string" ? rawEdge.to.trim() : "";
      if (!from || !seen.has(from)) errors.push(`edges[${i}].from: узел «${from || "?"}» не найден`);
      if (!to || !seen.has(to)) errors.push(`edges[${i}].to: узел «${to || "?"}» не найден`);
      let when: FactoryEdgeWhen = "on_success";
      if (rawEdge.when !== undefined) {
        if (!FACTORY_EDGE_WHEN.includes(rawEdge.when as FactoryEdgeWhen)) {
          errors.push(`edges[${i}].when: одно из ${FACTORY_EDGE_WHEN.join(" | ")}`);
        } else when = rawEdge.when as FactoryEdgeWhen;
      }
      const artifactKey =
        typeof rawEdge.artifact_key === "string" && rawEdge.artifact_key.trim()
          ? rawEdge.artifact_key.trim()
          : null;
      if (when === "on_artifact" && !artifactKey) {
        errors.push(`edges[${i}].artifact_key: обязателен при when="on_artifact"`);
      }
      if (rawEdge.artifact_key !== undefined && rawEdge.artifact_key !== null && typeof rawEdge.artifact_key !== "string") {
        errors.push(`edges[${i}].artifact_key: строка или null`);
      }
      let inputMap: Record<string, string> = {};
      if (rawEdge.input_map !== undefined) {
        if (!isPlainObject(rawEdge.input_map)) errors.push(`edges[${i}].input_map: должен быть объектом`);
        else {
          for (const [field, key] of Object.entries(rawEdge.input_map)) {
            if (typeof key !== "string" || !key.trim()) errors.push(`edges[${i}].input_map.${field}: непустое имя артефакта`);
            else inputMap[field] = key.trim();
          }
        }
      }
      const signature = `${from}→${to}:${when}:${artifactKey ?? ""}`;
      if (seenEdges.has(signature)) errors.push(`edges[${i}]: дубль ребра ${from}→${to}`);
      seenEdges.add(signature);
      edges.push({ from, to, when, artifact_key: artifactKey, input_map: inputMap });
    });
  }

  for (const node of nodes) {
    if (node.kind !== "trigger") continue;
    if (edges.some((edge) => edge.to === node.key)) {
      errors.push(`nodes.${node.key}: триггер должен быть входным узлом без входящих рёбер`);
    }
  }

  if (errors.length === 0 && kind === "script") {
    // Скрипт живёт одним узлом: либо пустой граф (узел синтезируется при
    // старте запуска), либо ровно один корневой узел без рёбер.
    if (nodes.length > 1) errors.push("script-шаблон: nodes пусто или ровно один узел");
    // В factory_nodes CHECK разрешены только script/context/skill/worker;
    // trigger/condition/loop упали бы при старте запуска вставкой в БД.
    if (nodes.length && !["script", "context", "skill", "worker"].includes(nodes[0].kind)) {
      errors.push("script-шаблон: узел должен быть вида script, context, skill или worker");
    }
    if (edges.length) errors.push("script-шаблон: рёбра не нужны (граф из одного узла)");
    if (nodes.length && factoryRootKeys(nodes, edges).length !== 1) {
      errors.push("script-шаблон: нужен ровно один корневой узел");
    }
  }

  if (errors.length === 0 && kind === "dag") {
    // Цикл и форма DAG проверяются только когда ключи и ссылки уже валидны.
    const roots = factoryRootKeys(nodes, edges);
    const terminals = factoryTerminalKeys(nodes, edges);
    if (!roots.length) errors.push("граф: нет входного узла (узла без входящих рёбер)");
    if (!terminals.length) errors.push("граф: нет терминального узла (узла без исходящих рёбер)");
    const topo = factoryTopologicalOrder(nodes, edges);
    if (!topo.ok) errors.push("граф: обнаружен цикл (" + topo.cycle.join(" → ") + ")");
  }

  if (errors.length) throw new FactoryValidationError(errors);
  return {
    slug,
    version,
    name,
    description: typeof body.description === "string" ? body.description : "",
    kind,
    script,
    finish_policy: finishPol,
    input_schema: inputSchema,
    output_schema: outputSchema,
    nodes,
    edges,
  };
}

/** Мягкая проверка без исключения — для тестов и подсказок. */
export function validateFactoryTemplateInput(raw: unknown): { ok: true } | { ok: false; errors: string[] } {
  try {
    parseFactoryTemplateInput(raw);
    return { ok: true };
  } catch (error) {
    if (error instanceof FactoryValidationError) return { ok: false, errors: error.errors };
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
  }
}

function userspaceString(value: unknown, field: string, errors: string[]): void {
  if (value !== undefined && typeof value !== "string") errors.push(`${field}: должен быть строкой`);
  else if (typeof value === "string" && value.length > 2000) errors.push(`${field}: не длиннее 2000 символов`);
}

function schemaObject(value: unknown, field: string, errors: string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) {
    errors.push(`${field}: JSON Schema должен быть объектом`);
    return {};
  }
  return value;
}

export function factoryRootKeys(nodes: FactoryNodeDef[], edges: FactoryEdgeDef[]): string[] {
  const incoming = new Set(edges.map((e) => e.to));
  return nodes.filter((n) => !incoming.has(n.key)).map((n) => n.key);
}

export function factoryTerminalKeys(nodes: FactoryNodeDef[], edges: FactoryEdgeDef[]): string[] {
  const outgoing = new Set(edges.map((e) => e.from));
  return nodes.filter((n) => !outgoing.has(n.key)).map((n) => n.key);
}

/** Топологический порядок (Kahn). При цикле возвращает ok=false и путь цикла. */
export function factoryTopologicalOrder(
  nodes: FactoryNodeDef[],
  edges: FactoryEdgeDef[],
): { ok: true; order: string[] } | { ok: false; cycle: string[] } {
  const keys = nodes.map((n) => n.key);
  const indegree = new Map<string, number>(keys.map((k) => [k, 0]));
  const next = new Map<string, string[]>(keys.map((k) => [k, []]));
  for (const e of edges) {
    if (!indegree.has(e.from) || !indegree.has(e.to)) continue;
    indegree.set(e.to, (indegree.get(e.to) ?? 0) + 1);
    next.get(e.from)!.push(e.to);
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
  if (order.length === keys.length) return { ok: true, order };
  const remaining = new Set(keys.filter((k) => !order.includes(k)));
  // Ищем цикл среди оставшихся узлов (итеративный DFS по цветам).
  const color = new Map<string, 0 | 1 | 2>();
  const stack: Array<{ key: string; i: number }> = [];
  const cycle: string[] = [];
  const dfs = (start: string): boolean => {
    for (const k of remaining) color.set(k, 0);
    stack.push({ key: start, i: 0 });
    color.set(start, 1);
    cycle.length = 0;
    cycle.push(start);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const outs = (next.get(frame.key) ?? []).filter((t) => remaining.has(t));
      if (frame.i >= outs.length) {
        color.set(frame.key, 2);
        stack.pop();
        cycle.pop();
        continue;
      }
      const to = outs[frame.i++];
      if (color.get(to) === 1) {
        const at = cycle.indexOf(to);
        cycle.splice(0, at);
        cycle.push(to);
        return true;
      }
      if (color.get(to) === 0) {
        color.set(to, 1);
        cycle.push(to);
        stack.push({ key: to, i: 0 });
      }
    }
    return false;
  };
  for (const start of remaining) {
    if (dfs(start)) return { ok: false, cycle };
  }
  return { ok: false, cycle: [...remaining] };
}
