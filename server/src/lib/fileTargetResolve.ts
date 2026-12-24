// Разрешение пути из ответа роли в читаемый файл (владелец 01.12.2026:
// «сделаем как положено»).
//
// Роль пишет в ответе путь так, как он у неё перед глазами: `src/lib/a.ts:12`,
// `/Users/taskflow/Projects/X/Sources/b.swift:23`, `server/src/routes/y.ts`. Телефон
// умеет показать файл двумя путями: маршрутом файлов проекта (проект + путь
// внутри него) и текстом с сервера. Поэтому здесь три исхода:
//   project — файл внутри папки проекта (у проекта есть machine_id и root_path);
//   host    — файл под разрешённым корнем машины (`machines.allowed_roots`);
//   server  — файл на самой машине сервера (быстрый путь без хоста).
//
// Границы: абсолютный путь разрешается только внутри разрешённого корня
// какой-нибудь живой машины или папки проекта; относительный — только если
// файл действительно есть. Путь вне корней не разрешается: чужой файл по
// угаданному пути не читается (ARCHITECTURE-v1 §5).
//
// Существование проверяется по-разному: на машине сервера — обычным fs, на
// удалённой машине — операцией хоста `ls` один раз на префикс (файлов это не
// касается: маршрут проекта проверит файл сам при чтении).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type FileTarget =
  /** Файл внутри папки проекта — читается существующим маршрутом проекта. */
  | { kind: "project"; projectId: string; relative: string; root: string }
  /** Файл на машине (в том числе Mac): читает хост операцией `read`. */
  | { kind: "host"; machineId: string; machineName: string; absolute: string; root: string }
  /** Файл на машине самого сервера. */
  | { kind: "server"; absolute: string; root: string };

/** Корень, по которому разрешаются пути: папка проекта, корень машины, роли. */
export type KnownRoot = { root: string; projectId?: string | null; machineId?: string | null; machineName?: string | null };

/** Корни: папки проектов, разрешённые корни машин, репозиторий сервера, роли. */
export function knownRoots(
  projects: Array<{ id: string; root_path?: string | null; machine_id?: string | null }>,
  machines: Array<{ id: string; name: string; allowed_roots: string[] }> = [],
): KnownRoot[] {
  const out: KnownRoot[] = [];
  const byMachine = new Map(machines.map((m) => [m.id, m]));
  for (const p of projects) {
    const root = (p.root_path ?? "").trim().replace(/\/+$/, "");
    if (!root) continue;
    const machine = p.machine_id ? byMachine.get(p.machine_id) : undefined;
    out.push({ root, projectId: p.id, machineId: p.machine_id ?? null, machineName: machine?.name ?? null });
  }
  for (const m of machines) {
    for (const root of m.allowed_roots) {
      const clean = (root ?? "").trim().replace(/\/+$/, "");
      if (clean) out.push({ root: clean, machineId: m.id, machineName: m.name });
    }
  }
  const repo = path.resolve(process.cwd(), "..");
  out.push({ root: repo });
  out.push({ root: path.join(os.homedir(), "Проекты") });
  const roles = path.resolve(process.env.TASKFLOW_ROLES_DIR || path.join(os.homedir(), "taskflow", "roles"));
  out.push({ root: roles });
  // Длинные корни первыми: «…/Проекты/X» точнее, чем «…/Проекты».
  return out.sort((a, b) => b.root.length - a.root.length);
}

function normalizeRelative(p: string): string | null {
  const text = p.trim().replace(/^\.\//, "");
  if (!text || text.includes("\0")) return null;
  const norm = path.posix.normalize(text);
  if (norm === ".." || norm.startsWith("../") || path.posix.isAbsolute(norm)) return null;
  return norm.replace(/\/+$/, "");
}

/** Абсолютный путь внутри корня — относительный от него; вне корня — null. */
export function relativeInside(root: string, absolute: string): string | null {
  const a = absolute.trim().replace(/\/+$/, "");
  const r = root.trim().replace(/\/+$/, "");
  if (!a || !r || a === r) return null;
  if (!a.startsWith(r + "/")) return null;
  return normalizeRelative(a.slice(r.length + 1));
}

const isAbsolute = (p: string) => path.posix.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p);

/** Исход по самой длинной папке проекта, затем по корню машины. */
function targetFor(absolute: string, roots: KnownRoot[]): FileTarget | null {
  const project = roots.find((r) => r.projectId && relativeInside(r.root, absolute));
  if (project) {
    return { kind: "project", projectId: project.projectId!, relative: relativeInside(project.root, absolute)!, root: project.root };
  }
  const machine = roots.find((r) => r.machineId && relativeInside(r.root, absolute));
  if (machine) {
    return {
      kind: "host",
      machineId: machine.machineId!,
      machineName: machine.machineName ?? machine.machineId!,
      absolute,
      root: machine.root,
    };
  }
  const plain = roots.find((r) => relativeInside(r.root, absolute));
  if (plain) return { kind: "server", absolute, root: plain.root };
  return null;
}

/**
 * Написать путь → файл.
 *
 * `hint` — рабочая папка чата: относительный путь сначала примеряется от неё,
 * потому что роль писала его из своего каталога.
 */
export function resolveFileTarget(rawPath: string, roots: KnownRoot[], hint?: string | null): FileTarget | null {
  const raw = (rawPath ?? "").trim();
  if (!raw || raw.includes("\0")) return null;

  if (isAbsolute(raw)) {
    const target = targetFor(raw, roots);
    if (!target) return null;
    // Файл на машине сервера проверяем сразу: ошибочный путь виден без чтения.
    if (target.kind === "server") {
      try {
        if (!fs.statSync(target.absolute).isFile()) return null;
      } catch {
        return null;
      }
    }
    return target;
  }

  const rel = normalizeRelative(raw);
  if (!rel) return null;
  const bases = [hint?.trim(), ...roots.map((r) => r.root)].filter((b): b is string => Boolean(b));
  for (const base of bases) {
    const absolute = path.posix.join(base, rel);
    let ok = false;
    try {
      ok = fs.statSync(absolute).isFile();
    } catch {
      ok = false;
    }
    if (!ok) continue;
    return targetFor(absolute, roots);
  }
  return null;
}
