// MAK-423: новый набор фабрик. Одно переключение каталога без удаления прогонов.
import fs from "node:fs";
import path from "node:path";
import db from "../db.js";
import {
  createFactoryTemplate,
  getFactoryTemplate,
  publishFactoryTemplate,
} from "../lib/factoryStore.js";

const CATALOG_MARKER = "factory_catalog_mak423_activated";
const BUILTIN_TEMPLATES = [
  "catalog_task_brief.v1.json",
  "catalog_attachment_gate.v1.json",
  "catalog_handoff_bundle.v1.json",
  "catalog_visibility_after_pause.v1.json",
  "catalog_repository_snapshot.v1.json",
  "catalog_review_handoff.v1.json",
  "catalog_task_readiness.v1.json",
  "catalog_reply_draft.v1.json",
  "catalog_two_checks.v1.json",
  "catalog_git_worktree_gate.v1.json",
] as const;
const RETIRED_SLUGS = [
  "api_integration", "audit", "bug_regression", "delivery", "ensemble_vote", "full_cycle",
  "orchestrated", "parallel_sectioning", "product_feature", "research", "routing", "simple_merge",
  "ux_concept", "workflow-6defdd", "workflow-b3f73a",
] as const;

export function factoryTemplatesDir(): string {
  return process.env.TASKFLOW_FACTORY_TEMPLATES_DIR || path.resolve(process.cwd(), "src", "factories", "templates");
}

export function ensureBuiltinFactoryTemplates(): string[] {
  const active = () => db.prepare("SELECT 1 FROM server_settings WHERE key = ?").get(CATALOG_MARKER);
  if (active()) return [];
  const raws = BUILTIN_TEMPLATES.map((file) => JSON.parse(fs.readFileSync(path.join(factoryTemplatesDir(), file), "utf8")));
  return db.transaction(() => {
    if (active()) return [];
    const marks = RETIRED_SLUGS.map(() => "?").join(",");
    const running = db.prepare(
      `SELECT 1 FROM factory_runs WHERE template_slug IN (${marks})
       AND status NOT IN ('succeeded','failed','cancelled') LIMIT 1`,
    ).get(...RETIRED_SLUGS);
    if (running) throw new Error("Старый каталог занят активной фабрикой; переключение отложено");
    const created: string[] = [];
    for (const raw of raws) {
      // Не перезаписываем коллизию: новый namespace должен быть свободен.
      if (getFactoryTemplate(raw.slug, raw.version)) throw new Error(`Уже существует шаблон ${raw.slug} v${raw.version}`);
      createFactoryTemplate(raw, null);
      publishFactoryTemplate(raw.slug, raw.version);
      created.push(`${raw.slug}@${raw.version}`);
    }
    db.prepare(`UPDATE factory_templates SET status='archived', updated_at=datetime('now')
                WHERE status='published' AND slug IN (${marks})`).run(...RETIRED_SLUGS);
    db.prepare("INSERT INTO server_settings (key,value) VALUES (?,?)").run(CATALOG_MARKER, "true");
    return created;
  }).immediate();
}
