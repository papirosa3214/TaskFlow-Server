// Отдельная рабочая копия для роли, которая работает в репозитории самого
// сервера (владелец 01.10.2026, карточка T05).
//
// Сервер на .110 запущен как `tsx watch`: любое сохранение его исходника
// перезапускает процесс. Роли работают ВНУТРИ этого процесса — Разработчик
// сохранил server/src/migrations.ts в живой копии и тем самым оборвал свой
// же ход. Поэтому роль, у которой рабочая папка — репозиторий этого же
// сервера, получает git worktree на карточку: правит там, живой сервер не
// трогает. Все роли одной карточки работают в одной копии — QA и Критик
// видят то, что сделал Разработчик. В живой сервер изменения попадают
// обычным путём: коммит/слияние ветки `roles/<карточка>` владельцем.
//
// Правка 3 плана taskflow-mac-host (14.10.2026): роль может быть назначена на
// удалённую машину. Мозг роли остаётся на .110 — уезжает только папка с кодом.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runOperation } from "../host/gateway.js";
import { isMachineOnline, resolveMachine } from "../host/gateway.js";
import db from "../db.js";
import { LOCAL_MACHINE_ID } from "../host/machines.js";

/** Корень репозитория, из которого запущен сам сервер (`server/` — его cwd). */
export function liveServerRepo(): string {
  return path.resolve(process.cwd(), "..");
}

const PROJECTS_CONFIG = path.join(process.env.TASKFLOW_CONFIG_DIR || path.join(process.cwd(), "scripts"), "task-context-projects.json");

/** Репозиторий проекта карточки на этой машине; без настройки — репозиторий сервера. */
export function projectRepo(taskId: string): string {
  const fallback = path.resolve(process.cwd(), "..");
  // В тестах роль никогда не получает рабочей папкой живой репозиторий.
  if (process.env.VITEST) return process.env.TASKFLOW_TEST_PROJECT_DIR || os.tmpdir();
  try {
    const projectId = (db.prepare("SELECT project_id FROM tasks WHERE id = ?").get(taskId) as
      | { project_id?: string | null }
      | undefined)?.project_id;
    const map = JSON.parse(fs.readFileSync(PROJECTS_CONFIG, "utf8")).projects ?? {};
    const repo = projectId ? map[projectId] : undefined;
    return repo && fs.existsSync(repo) ? repo : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Где живёт репозиторий проекта, если не на этой машине (10.11.2026).
 *
 * Нужно уборке ветвей: iOS на .110 — локальный путь; на Mac (QA) — через host,
 * если карточка явно привязана к машине.
 */
export function projectHostRepo(taskId: string): { machineId: string; repo: string } | null {
  try {
    const projectId = (db.prepare("SELECT project_id FROM tasks WHERE id = ?").get(taskId) as
      | { project_id?: string | null }
      | undefined)?.project_id;
    if (!projectId) return null;
    const строка = db.prepare("SELECT machine_id, root_path FROM projects WHERE id = ?").get(projectId) as
      | { machine_id: string | null; root_path: string | null }
      | undefined;
    if (строка?.machine_id && строка.root_path && строка.machine_id !== LOCAL_MACHINE_ID) {
      return { machineId: строка.machine_id, repo: строка.root_path };
    }
    return null;
  } catch {
    return null;
  }
}

function worktreesBase(): string {
  return (
    process.env.TASKFLOW_ROLE_WORKTREES ||
    path.join(os.homedir(), ".local", "state", "taskflow-runs", "worktrees")
  );
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 60_000 }).trim();
}

function sameDir(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

/** Ветка рабочей копии карточки. */
export function roleBranch(taskId: string): string {
  return `roles/${taskId}`;
}

/** Пути репозиториев по машинам: server/scripts/task-context-hosts.json. */
export const HOSTS_CONFIG = path.join(process.env.TASKFLOW_CONFIG_DIR || path.join(process.cwd(), "scripts"), "task-context-hosts.json");

/** Путь репозитория проекта НА МАШИНЕ machineId, или null если не заведён. */
export function hostRepoPath(taskId: string, machineId: string, machineDefault = true): string | null {
  let проект: string;
  try {
    const row = db.prepare("SELECT project_id FROM tasks WHERE id = ?").get(taskId) as
      | { project_id?: string | null }
      | undefined;
    проект = row?.project_id ?? "";
  } catch {
    return null;
  }
  try {
    const строка = db.prepare("SELECT machine_id, root_path FROM projects WHERE id = ?").get(проект) as
      | { machine_id: string | null; root_path: string | null }
      | undefined;
    if (строка?.machine_id === machineId && machineId !== LOCAL_MACHINE_ID && строка.root_path) return строка.root_path;
    // Шагу машина назначена явно, а проект карточки на ней не заведён — берём
    // репозиторий машины по умолчанию (16.10.2026, временно до привязки
    // проектов к машинам из приложения).
    if (!machineDefault) return null;
    const поУмолчанию = (JSON.parse(fs.readFileSync(HOSTS_CONFIG, "utf8")).machineDefaults ?? {})[machineId];
    return typeof поУмолчанию === "string" ? поУмолчанию : null;
  } catch {
    return null;
  }
}

/**
 * Рабочая папка роли на удалённой машине.
 *
 * Ровно одна операция: создать worktree на той машине и вернуть путь К НЕЙ.
 * Проверки пути, лимиты и имя ветки уже умеет операция git_worktree хоста —
 * копировать её в сервер незачем.
 *
 * Ошибки не проглатываются. Машина назначена, но офлайн или отозвана — это
 * внятный отказ, а не тихий возврат на .110: тихий возврат означал бы, что
 * роль отчитается о работе в папке, которую никто не откроет.
 */
export async function remoteRoleWorkspace(
  machineId: string,
  repo: string,
  taskId: string,
): Promise<string> {
  const машина = resolveMachine(machineId);
  if (!машина) throw new Error(`роль назначена на машину, которой нет в реестре: ${machineId}`);
  if (машина.revoked_at) throw new Error(`ключ машины «${машина.name}» отозван`);
  if (!isMachineOnline(машина.id)) {
    throw new Error(`машина «${машина.name}» сейчас офлайн — подключите её и повторите`);
  }

  // Путь репозитория берём из настройки машин; если её нет — падаем словами,
  // а не подставляем серверный путь: путь на .110 для хоста не значит ничего.
  const путьНаМаке = hostRepoPath(taskId, машина.id);
  if (!путьНаМаке) {
    throw new Error(
      `для машины «${машина.name}» не заведён репозиторий проекта (${HOSTS_CONFIG})`,
    );
  }

  // Имя действия — из протокола хоста (host/src/operations/git_worktree.ts):
  // create | remove. С «add» хост отказывал, но до 16.10.2026 это не всплывало:
  // инструменты роли к хосту подключены не были (см. inProcessRun.ts).
  const результат = await runOperation(машина.id, "git_worktree", {
    action: "create",
    repo: путьНаМаке,
    taskId,
    branch: roleBranch(taskId),
  });

  // Путь работы приходит в stdout: отдельного поля data в протоколе нет
  // (проверено по OpResultMessage в protocol.ts) — операция отдаёт результат
  // как JSON-строку.
  // Не-bash операции хоста отдают результат в data (так же читает
  // hostOperations.ts); stdout — запасной путь для старого хоста.
  const отказ = результат as { ok?: boolean; error?: unknown };
  if (отказ.ok === false) {
    throw new Error(`хост «${машина.name}» не создал рабочую копию: ${String(отказ.error ?? "без текста")}`);
  }
  const данные = (результат as { data?: { path?: string } }).data;
  if (данные?.path) return данные.path;
  const сырое = ((результат as { stdout?: string }).stdout ?? "").trim();
  if (!сырое) {
    throw new Error(`хост не вернул путь рабочей копии для машины «${машина.name}»`);
  }
  const путь = (JSON.parse(сырое) as { path?: string }).path;
  if (!путь) {
    throw new Error(
      `хост вернул неожиданный ответ для машины «${машина.name}»: ${сырое.slice(0, 120)}`,
    );
  }
  return путь;
}

/**
 * Рабочая папка роли. Чужой проект — как есть; репозиторий самого сервера —
 * отдельная worktree карточки (создаётся при первом запуске, потом
 * переиспользуется). Не удалось завести копию — ошибка, а не тихий откат в
 * живую папку: иначе роль снова уронит сервер.
 */
/** Read-only lookup: browsing must never create a branch or worktree. */
export function existingRoleWorkspace(taskId:string,repo:string,live:string=liveServerRepo()):string|null {
  if(process.env.TASKFLOW_ROLE_WORKTREES==="off" || !sameDir(repo,live))return repo;
  const base=worktreesBase(),dir=path.join(base,taskId);
  try{
    const relative=path.relative(fs.realpathSync(base),fs.realpathSync(dir));
    if(relative.startsWith("..") || path.isAbsolute(relative) || fs.lstatSync(dir).isSymbolicLink())return null;
    return fs.existsSync(path.join(dir,".git"))?dir:null;
  }catch{return null;}
}

export function roleWorkspace(taskId: string, repo: string, live: string = liveServerRepo()): string {
  // "off" — без отдельных копий (прогон тестов: test/setup.ts).
  if (process.env.TASKFLOW_ROLE_WORKTREES === "off") return repo;
  if (!sameDir(repo, live)) return repo;
  const dir = path.join(worktreesBase(), taskId);
  if (fs.existsSync(path.join(dir, ".git"))) return dir;

  // Остаток от снятой копии: merge/cleanup оставляет каталог без .git, а роли
  // успевают положить туда свои маркеры (.keep, .qa-workdir-keep и т.п.).
  // git worktree add в занятый путь не работает, а роль получает мёртвый cwd и
  // вместо работы по карточке обходит хост. Поэтому остаток не удаляем и не
  // считаем ошибкой — отодвигаем рядом (<dir>.orphan-<время>) и заводим копию
  // заново: ничего не теряется, роль работает.
  if (fs.existsSync(dir)) {
    const orphan = `${dir}.orphan-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    fs.renameSync(dir, orphan);
    console.warn(`role workspace: остаток ${dir} отодвинут в ${orphan}`);
  }

  fs.mkdirSync(worktreesBase(), { recursive: true });
  const branch = roleBranch(taskId);
  let hasBranch = true;
  try {
    git(live, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  } catch {
    hasBranch = false;
  }
  try {
    git(live, ["worktree", "prune"]);
    git(live, hasBranch ? ["worktree", "add", dir, branch] : ["worktree", "add", "-b", branch, dir, "HEAD"]);
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    throw new Error(`не удалось завести отдельную копию репозитория для роли: ${reason}`);
  }
  if (!fs.existsSync(path.join(dir, ".git"))) {
    throw new Error(`git worktree add отчитался успешно, но ${dir} не содержит .git`);
  }

  // Зависимости не ставим заново: ссылки на уже установленные в живой копии,
  // чтобы роль могла гонять тесты и typecheck.
  for (const rel of ["node_modules", path.join("server", "node_modules")]) {
    const source = path.join(live, rel);
    const target = path.join(dir, rel);
    if (fs.existsSync(source) && !fs.existsSync(target)) {
      fs.symlinkSync(source, target, "dir");
    }
  }
  return dir;
}