// Refuse artifacts without a committed build receipt or changed after compilation.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";

const dataRoot = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "taskflow");
process.env.TASKFLOW_CONFIG_DIR ||= join(dataRoot, "config");
process.env.TASKFLOW_DATA_DIR ||= join(dataRoot, "data");
const envFile = process.env.TASKFLOW_ENV_FILE || join(process.env.TASKFLOW_CONFIG_DIR, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const dist = join(process.cwd(), "dist");
const manifest = JSON.parse(readFileSync(join(dist, ".taskflow-build.json"), "utf8"));
if (!/^[a-f0-9]{40}$/.test(manifest.sha)) throw Error("Invalid committed build receipt");
execFileSync("git", ["cat-file", "-e", `${manifest.sha}^{commit}`]);
const actual = {};
function walk(dir, prefix = "") {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const name = prefix + item.name;
    if (name === ".taskflow-build.json") continue;
    if (item.isDirectory()) walk(join(dir, item.name), name + "/");
    else actual[name] = createHash("sha256").update(readFileSync(join(dir, item.name))).digest("hex");
  }
}
walk(dist);
if (JSON.stringify(actual) !== JSON.stringify(manifest.files)) throw Error("Build changed: run npm run build before starting TaskFlow");
console.log(`Starting committed TaskFlow build ${manifest.sha}`);
const child = spawn(process.execPath, [join(dist, "index.js")], {
  stdio: "inherit", env: { ...process.env, NODE_ENV: "production", TASKFLOW_BUILD_SHA: manifest.sha },
});
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
child.on("error", (error) => { console.error(error); process.exitCode = 1; });
child.on("exit", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
