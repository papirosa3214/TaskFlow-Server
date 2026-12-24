import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function realLocation(candidate: string): string {
  const resolved = path.resolve(candidate);
  let ancestor = resolved;
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new Error("Cannot resolve backup directory");
    ancestor = parent;
  }
  return path.join(fs.realpathSync(ancestor), path.relative(ancestor, resolved));
}

export function backupDirectory(kind: "owner-commands" | "knowledge"): string {
  const root = process.env.TASKFLOW_BACKUP_ROOT ||
    path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "taskflow-backups");
  return path.join(root, kind);
}

export function ensurePrivateBackupDirectory(candidate: string, repo = repositoryRoot): string {
  const target = realLocation(candidate);
  const relative = path.relative(fs.realpathSync(repo), target);
  if (!relative || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("Backup directory must be outside the Git repository");
  }
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  fs.chmodSync(target, 0o700);
  return target;
}
