import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "committed-build-test-"));
  const server = join(root, "server");
  mkdirSync(join(server, "src"), { recursive: true });
  mkdirSync(join(server, "node_modules/.bin"), { recursive: true });
  mkdirSync(join(server, "scripts"));
  const live = resolve(".");
  const scripts = JSON.parse(readFileSync(join(live, "package.json"), "utf8")).scripts;
  writeFileSync(join(server, "package.json"), JSON.stringify({ type: "module", scripts: { build: scripts.build, start: scripts.start, dev: scripts.dev } }));
  writeFileSync(join(server, "tsconfig.json"), "{}");
  writeFileSync(join(server, "src/value.txt"), "COMMITTED");
  writeFileSync(join(server, "node_modules/.bin/tsc"), `#!/usr/bin/env node
const fs=require("node:fs");const s=fs.readFileSync("src/value.txt","utf8");if(s==="BROKEN")process.exit(1);fs.mkdirSync("dist",{recursive:true});fs.writeFileSync("dist/index.js",s);
`, { mode: 0o755 });
  for (const name of ["committed-build.mjs", "production-start.mjs"]) {
    if (existsSync(join(live, "scripts", name))) cpSync(join(live, "scripts", name), join(server, "scripts", name));
  }
  execFileSync("git", ["init", "-q", root]);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  git("add", "server/src", "server/package.json", "server/tsconfig.json");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  return { root, server, git, build: () => execFileSync("npm", ["run", "build"], { cwd: server, stdio: "pipe" }) };
}

describe("committed server build", () => {
  it("starts a verified build and rejects a changed artifact", () => {
    const f = fixture();
    try {
      writeFileSync(join(f.server, "src/value.txt"), 'console.log("LIVE_FIXTURE")');
      f.git("add", "server/src");
      f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "entry");
      f.build();
      const output = execFileSync("npm", ["run", "start"], { cwd: f.server, encoding: "utf8" });
      expect(output).toContain("LIVE_FIXTURE");
      writeFileSync(join(f.server, "dist/index.js"), 'console.log("TAMPERED")');
      expect(() => execFileSync("npm", ["run", "start"], { cwd: f.server, stdio: "pipe" })).toThrow(/Build changed/);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("refuses an unverified direct compiler output", () => {
    const f = fixture();
    try {
      mkdirSync(join(f.server, "dist"));
      writeFileSync(join(f.server, "dist/index.js"), 'console.log("UNCOMMITTED")');
      expect(() => execFileSync("npm", ["run", "dev"], { cwd: f.server, stdio: "pipe" })).toThrow();
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("builds committed source even when the working source is broken", () => {
    const f = fixture();
    try {
      writeFileSync(join(f.server, "src/value.txt"), "BROKEN");
      f.build();
      expect(readFileSync(join(f.server, "dist/index.js"), "utf8")).toBe("COMMITTED");
      expect(readFileSync(join(f.server, "src/value.txt"), "utf8")).toBe("BROKEN");
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("does not replace the previous build when compilation fails", () => {
    const f = fixture();
    try {
      mkdirSync(join(f.server, "dist"));
      writeFileSync(join(f.server, "dist/index.js"), "LAST_GOOD");
      writeFileSync(join(f.server, "src/value.txt"), "BROKEN");
      f.git("add", "server/src");
      f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "broken");
      expect(() => f.build()).toThrow();
      expect(readFileSync(join(f.server, "dist/index.js"), "utf8")).toBe("LAST_GOOD");
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
});
