import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { parseFactoryTemplateInput } from "../src/lib/factoryTemplateSchema.js";

const SLUGS = [
  "research",
  "delivery",
  "full_cycle",
  "orchestrated",
  "product_feature",
  "bug_regression",
  "ux_concept",
  "api_integration",
  "audit",
  "parallel_sectioning",
  "ensemble_vote",
  "routing",
  "simple_merge",
];
describe("workflow-шаблоны фабрики для меню карточки", () => {
  it("все 13 шаблонов валидны, с контекстом, узлами-исполнителями и связями", () => {
    for (const slug of SLUGS) {
      const file = path.resolve(process.cwd(), "src/factories/templates", `${slug}.v1.json`);
      const parsed = parseFactoryTemplateInput(JSON.parse(fs.readFileSync(file, "utf8")));
      expect(parsed.slug).toBe(slug);
      expect(parsed.nodes[0]?.kind).toBe("context");
      expect(parsed.nodes.filter((n) => n.kind === "worker").length).toBeGreaterThanOrEqual(1);
      expect(parsed.edges.length).toBeGreaterThanOrEqual(parsed.nodes.length - 1);
    }
    expect(fs.existsSync(path.resolve(process.cwd(), "src/factories/templates/single_executor.v1.json"))).toBe(false);
  });

  it("параллельные схемы сходятся через merge, ветвления используют condition и всегда доходят до слияния", () => {
    const load = (slug: string) =>
      parseFactoryTemplateInput(JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "src/factories/templates", `${slug}.v1.json`), "utf8")));

    for (const slug of ["parallel_sectioning", "ensemble_vote"]) {
      const parsed = load(slug);
      expect(parsed.nodes.some((n) => n.kind === "merge")).toBe(true);
      const fanOut = parsed.edges.filter((e) => e.from === "split" || e.from === "frame");
      expect(fanOut.filter((e) => e.when === "on_success")).toHaveLength(3);
    }

    for (const slug of ["routing", "simple_merge"]) {
      const parsed = load(slug);
      expect(parsed.nodes.filter((n) => n.kind === "condition")).toHaveLength(2);
      expect(parsed.edges.filter((e) => e.when === "on_artifact").length).toBeGreaterThanOrEqual(4);
    }

    const merged = load("simple_merge");
    expect(merged.nodes.find((n) => n.key === "merge")?.config).toEqual({ include: ["investigation", "shape", "answer"], mode: "any" });
    expect(merged.edges.filter((e) => e.to === "merge").every((e) => e.when === "always")).toBe(true);
  });
});
