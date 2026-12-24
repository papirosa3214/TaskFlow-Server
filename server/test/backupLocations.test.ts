import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensurePrivateBackupDirectory } from "../src/lib/backupLocations.js";

const roots: string[] = [];
function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-backup-location-"));
  roots.push(dir);
  return dir;
}
afterEach(() => { for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
describe("private backup directory", () => {
  it("creates a 0700 directory outside repository", () => {
    const dir = scratch();
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    const target = ensurePrivateBackupDirectory(path.join(dir, "backup", "deploy"), repo);
    expect(fs.statSync(target).mode & 0o777).toBe(0o700);
  });
  it("rejects a directory inside the repository without creating it", () => {
    const repo = scratch();
    const target = path.join(repo, "backups");
    expect(() => ensurePrivateBackupDirectory(target, repo)).toThrow("outside");
    expect(fs.existsSync(target)).toBe(false);
  });
  it("rejects an outside symlink pointing into the repository", () => {
    const dir = scratch();
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    const link = path.join(dir, "link");
    fs.symlinkSync(repo, link);
    expect(() => ensurePrivateBackupDirectory(path.join(link, "backup"), repo)).toThrow("outside");
  });
});
