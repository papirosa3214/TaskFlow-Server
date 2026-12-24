// Build only the committed server tree; never compile the editable working copy.
import { execFileSync } from "node:child_process";
import { mkdtempSync, symlinkSync, rmSync, renameSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

const server = process.cwd();
const git = (...args) => execFileSync("git", args, { cwd: server, encoding: "utf8" }).trim();
const sha = git("rev-parse", "HEAD");
const stage = mkdtempSync(join(tmpdir(), "taskflow-committed-build-"));
const previous = join(server, `.dist-previous-${process.pid}`);
let moved = false;
try {
  const archive = execFileSync("git", ["archive", `${sha}:server`, "src", "tsconfig.json", "package.json"], { cwd: resolve(server, ".."), maxBuffer: 64 * 1024 * 1024 });
  execFileSync("tar", ["-xf", "-", "-C", stage], { input: archive });
  symlinkSync(join(server, "node_modules"), join(stage, "node_modules"), "dir");
  execFileSync(join(server, "node_modules/.bin/tsc"), ["--noEmitOnError"], { cwd: stage, stdio: "inherit" });
  const files = {};
  function walk(dir, prefix = "") {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const name = prefix + item.name;
      if (item.isDirectory()) walk(join(dir, item.name), name + "/");
      else files[name] = createHash("sha256").update(readFileSync(join(dir, item.name))).digest("hex");
    }
  }
  walk(join(stage, "dist"));
  writeFileSync(join(stage, "dist/.taskflow-build.json"), JSON.stringify({ sha, files }, null, 2));
  // Move on the same filesystem, then promote the complete validated output.
  const ready = join(server, `.dist-ready-${process.pid}`);
  execFileSync("cp", ["-R", join(stage, "dist"), ready]);
  try { renameSync(join(server, "dist"), previous); moved = true; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  try { renameSync(ready, join(server, "dist")); }
  catch (error) { if (moved) renameSync(previous, join(server, "dist")); throw error; }
  rmSync(previous, { recursive: true, force: true });
  console.log(`TaskFlow build: ${sha} (committed source only)`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
