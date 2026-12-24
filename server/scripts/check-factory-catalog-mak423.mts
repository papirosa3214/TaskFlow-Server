import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "taskflow-mak423-test-"));
process.env.DB_PATH = path.join(scratch, "fixture.db");
process.env.TASKFLOW_RUNS_DIR = path.join(scratch, "runs");
process.env.TASKFLOW_FACTORY_TEMPLATES_DIR = path.resolve("src/factories/templates");
const { default: db, migrate } = await import("../src/db.js");
const { runMigrations } = await import("../src/migrations.js");
const store = await import("../src/lib/factoryStore.js");
const { ensureBuiltinFactoryTemplates } = await import("../src/runtime/factorySeeds.js");
const { registerFactoryExecutor } = await import("../src/runtime/factoryExecutors.js");
const { processOneNode } = await import("../src/runtime/nodeRunWorker.js");

migrate();
runMigrations();
const user = "mak423-test-owner";
db.prepare("INSERT INTO users (id,name,email,password_hash,role,type) VALUES (?,?,?,?,?,?)")
  .run(user, "Fixture", "mak423@example.invalid", "!", "owner", "human");
const old = {
  slug: "research", version: 1, name: "Old seed", nodes: [
    { key: "start", kind: "trigger", title: "Start", config: {}, output_contract: {} },
  ], edges: [],
};
store.createFactoryTemplate(old, user);
store.publishFactoryTemplate(old.slug, 1);
store.createFactoryTemplate({ ...old, slug: "my-unrelated-template" }, user);
store.publishFactoryTemplate("my-unrelated-template", 1);
const oldRun = store.startFactoryRun({ slug: old.slug, createdBy: user }).run;
assert.throws(ensureBuiltinFactoryTemplates, /активной фабрикой/);
assert.equal(store.listFactoryTemplates({ status: "published" }).length, 2);
while (await processOneNode()) {}
assert.equal(store.getFactoryRun(oldRun.id)?.status, "succeeded");

assert.equal(ensureBuiltinFactoryTemplates().length, 10);
assert.equal(store.getFactoryTemplate(old.slug, 1)?.status, "archived");
assert.equal(store.getFactoryRun(oldRun.id)?.status, "succeeded");
assert.equal(store.getFactoryTemplate("my-unrelated-template", 1)?.status, "published");
assert.deepEqual(ensureBuiltinFactoryTemplates(), []);
assert.equal(store.listFactoryTemplates({ status: "published" }).length, 11);
const fixtureRepo = path.join(scratch, "fixture-repo");
fs.mkdirSync(fixtureRepo);
execFileSync("git", ["init", "--quiet", fixtureRepo]);
for (const slug of ["catalog_repository_snapshot", "catalog_git_worktree_gate"]) {
  const template = store.getFactoryTemplate(slug, 1)!;
  const nodes = template.nodes.map(node => node.kind === "script"
    ? { ...node, config: { ...node.config, cwd: fixtureRepo } } : node);
  db.prepare("UPDATE factory_templates SET nodes_json=? WHERE id=?").run(JSON.stringify(nodes), template.id);
}
console.log("PASS activation, history, unrelated template, active gate, repeat startup");

for (const kind of ["worker", "skill"] as const) {
  registerFactoryExecutor(kind, (env) => {
    const key = String(env.output_contract.artifact_key);
    const artifactKind = env.output_contract.kind as "result" | "text" | "json";
    return {
      status: "succeeded", summary: "Model replaced by local fixture",
      artifacts: [{ key, kind: artifactKind, summary: "fixture", payload: { ok: true, text: "stub response" } }],
      output: { ok: true },
    };
  });
}
async function run(slug: string, files = false, expected = false) {
  const started = store.startFactoryRun({ slug, createdBy: user, input: { goal: "Проверка каталога" } }).run;
  if (expected) db.prepare("UPDATE tasks SET expected_result=? WHERE id=?").run("Проверяемый результат", started.task_id);
  if (files) db.prepare("INSERT INTO attachments (id,task_id,file_name,mime,size,stored_name,kind) VALUES (?,?,?,?,?,?,?)")
    .run("fixture-file", started.task_id, "fixture.txt", "text/plain", 5, "fixture.txt", "task");
  for (let n = 0; n < 30 && await processOneNode(); n += 1) {}
  const finished = store.getFactoryRun(started.id);
  const runs = store.listNodeRuns(started.id);
  assert.equal(finished?.status, "succeeded", JSON.stringify(runs.map(x=>[x.node_key,x.status,x.error])));
  return { runs, artifacts: store.listArtifacts(started.id) };
}
for (const template of store.listFactoryTemplates({ status: "published" }).filter(x=>x.slug.startsWith("catalog_"))) {
  const result = await run(template.slug);
  if (template.slug === "catalog_attachment_gate") {
    assert(result.runs.some(x=>x.node_key==="files_no" && x.status==="succeeded"));
    assert(result.runs.some(x=>x.node_key==="files_yes" && x.status==="skipped"));
    const withFile = await run(template.slug, true);
    assert(withFile.runs.some(x=>x.node_key==="files_yes" && x.status==="succeeded"));
    assert(withFile.runs.some(x=>x.node_key==="files_no" && x.status==="skipped"));
  }
  if (template.slug === "catalog_git_worktree_gate") {
    assert(result.runs.some(x=>x.node_key==="clean" && x.status==="succeeded"));
    const change = path.join(fixtureRepo, "sample.txt");
    fs.writeFileSync(change, "fixture");
    const dirty = await run(template.slug);
    assert(dirty.runs.some(x=>x.node_key==="dirty" && x.status==="succeeded"));
    assert(dirty.runs.some(x=>x.node_key==="clean" && x.status==="skipped"));
    fs.unlinkSync(change);
  }
  if (template.slug === "catalog_task_readiness") {
    assert(result.runs.some(x=>x.node_key==="missing_text" && x.status==="succeeded"));
    const withExpected = await run(template.slug, false, true);
    assert(withExpected.runs.some(x=>x.node_key==="ready_text" && x.status==="succeeded"));
  }
  console.log("PASS", template.slug, "nodes", result.runs.length);
}
db.close();
