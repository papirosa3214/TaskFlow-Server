// Правка графа шаблона фабрики операциями (как в n8n): узел с видом и рёбра
// с условиями. База — версия шаблона; результат сохраняется новой версией,
// опубликованные версии не переписываются.

import { FactoryValidationError } from "./factoryTemplateSchema.js";
import type { FactoryEdgeDef, FactoryNodeDef, FactoryTemplate } from "./factoryTypes.js";

export type FactoryGraphOp =
  | { op: "add_node"; node: FactoryNodeDef }
  | { op: "update_node"; key: string; patch: Partial<FactoryNodeDef> }
  | { op: "remove_node"; key: string }
  | { op: "add_edge"; edge: Partial<FactoryEdgeDef> & { from: string; to: string } }
  | { op: "remove_edge"; from: string; to: string };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function applyFactoryGraphOps(
  template: FactoryTemplate,
  rawOps: unknown,
): {
  slug: string;
  name: string;
  description: string;
  kind: FactoryTemplate["kind"];
  script?: FactoryTemplate["script"];
  finish_policy: string;
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown>;
  nodes: FactoryNodeDef[];
  edges: FactoryEdgeDef[];
} {
  if (!Array.isArray(rawOps)) throw new FactoryValidationError(["ops: нужен массив операций"]);
  const nodes: FactoryNodeDef[] = template.nodes.map((n) => ({ ...n, config: { ...(n.config ?? {}) }, output_contract: { ...(n.output_contract ?? {}) } }));
  const edges: FactoryEdgeDef[] = (template.edges ?? []).map((e) => ({ ...e, input_map: { ...(e.input_map ?? {}) } }));
  const errors: string[] = [];
  rawOps.forEach((raw, index) => {
    const where = `ops[${index}]`;
    if (!isObj(raw) || typeof raw.op !== "string") {
      errors.push(`${where}: объект с полем op`);
      return;
    }
    switch (raw.op) {
      case "add_node": {
        const node = raw.node;
        if (!isObj(node) || typeof node.key !== "string" || typeof node.kind !== "string") {
          errors.push(`${where}.node: key, kind, title, config`);
          return;
        }
        if (nodes.some((n) => n.key === node.key)) {
          errors.push(`${where}: узел ${node.key} уже есть`);
          return;
        }
        nodes.push({
          key: node.key,
          kind: node.kind as FactoryNodeDef["kind"],
          title: typeof node.title === "string" && node.title.trim() ? node.title : node.key,
          config: isObj(node.config) ? (node.config as Record<string, unknown>) : {},
          output_contract: isObj(node.output_contract) ? (node.output_contract as Record<string, unknown>) : {},
        });
        return;
      }
      case "update_node": {
        const key = typeof raw.key === "string" ? raw.key : "";
        const at = nodes.findIndex((n) => n.key === key);
        if (at < 0) {
          errors.push(`${where}: узел ${key || "?"} не найден`);
          return;
        }
        const patch = isObj(raw.patch) ? raw.patch : {};
        const current = nodes[at];
        nodes[at] = {
          ...current,
          ...(typeof patch.kind === "string" ? { kind: patch.kind as FactoryNodeDef["kind"] } : {}),
          ...(typeof patch.title === "string" ? { title: patch.title } : {}),
          ...(isObj(patch.config) ? { config: patch.config as Record<string, unknown> } : {}),
          ...(isObj(patch.output_contract) ? { output_contract: patch.output_contract as Record<string, unknown> } : {}),
        };
        return;
      }
      case "remove_node": {
        const key = typeof raw.key === "string" ? raw.key : "";
        if (!nodes.some((n) => n.key === key)) {
          errors.push(`${where}: узел ${key || "?"} не найден`);
          return;
        }
        nodes.splice(nodes.findIndex((n) => n.key === key), 1);
        for (let i = edges.length - 1; i >= 0; i--) {
          if (edges[i].from === key || edges[i].to === key) edges.splice(i, 1);
        }
        return;
      }
      case "add_edge": {
        const edge = isObj(raw.edge) ? raw.edge : null;
        if (!edge || typeof edge.from !== "string" || typeof edge.to !== "string") {
          errors.push(`${where}.edge: from и to`);
          return;
        }
        edges.push({
          from: edge.from,
          to: edge.to,
          when: (typeof edge.when === "string" ? edge.when : "on_success") as FactoryEdgeDef["when"],
          artifact_key: typeof edge.artifact_key === "string" ? edge.artifact_key : null,
          input_map: isObj(edge.input_map) ? (edge.input_map as Record<string, string>) : {},
        });
        return;
      }
      case "remove_edge": {
        const from = typeof raw.from === "string" ? raw.from : "";
        const to = typeof raw.to === "string" ? raw.to : "";
        const before = edges.length;
        for (let i = edges.length - 1; i >= 0; i--) {
          if (edges[i].from === from && edges[i].to === to) edges.splice(i, 1);
        }
        if (edges.length === before) errors.push(`${where}: ребро ${from}→${to} не найдено`);
        return;
      }
      default:
        errors.push(`${where}: неизвестная операция ${String(raw.op)}`);
    }
  });
  if (errors.length) throw new FactoryValidationError(errors);
  return {
    slug: template.slug,
    name: template.name,
    description: template.description ?? "",
    // Вид шаблона и исходник скрипта переживают правку графа операциями.
    kind: template.kind,
    ...(template.script ? { script: template.script } : {}),
    finish_policy: template.finish_policy,
    input_schema: template.input_schema ?? {},
    output_schema: template.output_schema ?? {},
    nodes,
    edges,
  };
}
