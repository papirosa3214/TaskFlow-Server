// Инспектор рабочей копии карточки: один снимок «что сейчас в git».
// LOCK-WORKTREE-MANAGER-20261019.
//
// Один вызов — один честный ответ на вопрос «можно ли это сливать».
// Раньше эти факты собирались тремя разными способами (roleCommitCheck,
// merge-marker, ручной git в логах) и расходились; здесь одна чистая
// функция без исключений: отсутствие ветки — это нули, а не падение.
import { dirtyFiles, gitOrNull, liveRepo, refExists, roleBranch, worktreeExists, worktreePath } from "./paths.js";

export interface WorktreeInspection {
  task_id: string;
  branch: string;
  /** Ветка `roles/<taskId>` есть в репозитории. */
  branch_exists: boolean;
  worktree_path: string;
  /** Каталог копии есть на диске. */
  worktree_exists: boolean;
  /** Незакоммиченные изменения: пусто — копия чистая. */
  dirty: string[];
  /** Сколько коммитов поверх `base`. */
  ahead_count: number;
  /** Насколько ветка отстала от `base`. */
  behind_count: number;
  tip: string | null;
  base_tip: string | null;
  /** Ветка уже влита в `base` (содержательно — её коммиты в базе). */
  merged_into_base: boolean;
  last_commit_at: string | null;
}

/**
 * Снимок состояния ветки и копии карточки. Ничего не меняет и не падает:
 * отсутствие репозитория/ветки/копии — это нули в ответе.
 */
export function inspectWorktree(
  taskId: string,
  base: string = "main",
  live: string = liveRepo(),
): WorktreeInspection {
  const branch = roleBranch(taskId);
  const empty: WorktreeInspection = {
    task_id: taskId,
    branch,
    branch_exists: false,
    worktree_path: worktreePath(taskId),
    worktree_exists: false,
    dirty: [],
    ahead_count: 0,
    behind_count: 0,
    tip: null,
    base_tip: null,
    merged_into_base: false,
    last_commit_at: null,
  };
  if (!refExists(live, "HEAD")) return empty;

  const baseExists = refExists(live, `refs/heads/${base}`);
  const baseTip = baseExists ? gitOrNull(live, ["rev-parse", `refs/heads/${base}`]) : null;
  const branchExists = refExists(live, `refs/heads/${branch}`);
  if (!branchExists) return { ...empty, base_tip: baseTip };

  const tip = gitOrNull(live, ["rev-parse", `refs/heads/${branch}`]);
  const ahead = tip && baseTip ? Number(gitOrNull(live, ["rev-list", "--count", `${baseTip}..${tip}`]) ?? 0) : 0;
  const behind = tip && baseTip ? Number(gitOrNull(live, ["rev-list", "--count", `${tip}..${baseTip}`]) ?? 0) : 0;
  // `merge-base --is-ancestor` молчит: код 0 — ветка внутри базы, есть
  // что сливать не нужно (или всё уже слито).
  const merged = tip && baseTip ? gitOrNull(live, ["merge-base", "--is-ancestor", tip, baseTip]) !== null : false;

  const copy = worktreeExists(taskId);
  return {
    task_id: taskId,
    branch,
    branch_exists: true,
    worktree_path: worktreePath(taskId),
    worktree_exists: copy,
    dirty: copy ? dirtyFiles(worktreePath(taskId)) : [],
    ahead_count: Number.isFinite(ahead) ? ahead : 0,
    behind_count: Number.isFinite(behind) ? behind : 0,
    tip,
    base_tip: baseTip,
    merged_into_base: merged,
    last_commit_at: gitOrNull(live, ["log", "-1", "--format=%ci", `refs/heads/${branch}`]),
  };
}

/**
 * Работа ветки уже лежит в базе, хотя `merge-base --is-ancestor` этого не
 * говорит: та же правка пришла в базу другим коммитом (`git cherry` помечает
 * такие знаком «-»).
 *
 * Так выглядит гонка очереди автослияния: слияние собиралось на снимке main,
 * пока шли тесты main ушёл вперёд, а сама правка пришла в него повтором или
 * черри-пиком. Переносить нечего — «конфликт» здесь врёт.
 *
 * Пустая ветка (своих коммитов нет) сюда не входит — это обычный путь очереди.
 */
export function branchWorkAlreadyInMain(
  taskId: string,
  base: string = "main",
  live: string = liveRepo(),
): boolean {
  const branch = roleBranch(taskId);
  const tip = gitOrNull(live, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (!tip) return false;
  if (!refExists(live, `refs/heads/${base}`)) return false;
  if (gitOrNull(live, ["merge-base", "--is-ancestor", tip, base]) !== null) return true;
  const own = gitOrNull(live, ["rev-list", `${base}..${branch}`]);
  // Своих коммитов нет — переносить нечего, но и «работа уже в базе» сказать
  // нельзя: это пустая ветка, её разбирает обычный путь очереди.
  if (own === null || !own.trim()) return false;
  const cherry = gitOrNull(live, ["cherry", base, branch]);
  if (cherry === null) return false;
  const lines = cherry.split("\n").filter(Boolean);
  if (lines.length === 0 || !lines.every((line) => line.startsWith("-"))) return false;
  // `git cherry` сверяет только patch-id: такую же правку могли принять в
  // базу и потом откатить. Тогда работа ветки НЕ в базе, а `branch -D` в
  // уборке стёр бы её насовсем. Поэтому сверяем ещё и деревья.
  return branchChangesPresentInBase(branch, base, live);
}

/**
 * Изменённые веткой файлы лежат в базе ровно в том же виде, что в ветке:
 * содержимое каждого файла на верхушке базы совпадает с веткой.
 *
 * Нужен потому, что patch-id (`git cherry`) не отличает принятую правку от
 * принятой и позже откаченной. Сравнение содержимого — единственное, что
 * не даёт объявить неслитую работу доставленной и потерять её при уборке.
 * Удалённые веткой файлы и пустой список изменений — не доказательство:
 * такой ветке отвечаем «нет», её разбирает человек.
 */
function branchChangesPresentInBase(branch: string, base: string, live: string): boolean {
  const basePoint = gitOrNull(live, ["merge-base", base, `refs/heads/${branch}`]);
  if (!basePoint) return false;
  const changed = gitOrNull(live, ["diff", "--name-only", `${basePoint}..refs/heads/${branch}`]);
  if (changed === null) return false;
  const files = changed.split("\n").filter(Boolean);
  if (files.length === 0) return false;
  for (const file of files) {
    const inBranch = blobKey(live, `refs/heads/${branch}`, file);
    // Файла в ветке нет (удалён) — доказать нечего, ветку не трогаем.
    if (!inBranch) return false;
    // Файла в базе нет (удалён там) — работа не доставлена.
    if (blobKey(live, base, file) !== inBranch) return false;
  }
  return true;
}

/**
 * Ключ файла в коммите: `режим:блоб`. Считается по объектам git, а не по
 * тексту `git show`: общий `git()` в `paths.ts` обрезает пробелы по краям
 * вывода, и файл, отличающийся от базы только конечным переводом строки
 * (или режимом — исполняемостью), выглядел бы доставленным. Тогда уборка с
 * `branch -D` стирала бы работу роли насовсем.
 */
function blobKey(live: string, ref: string, file: string): string | null {
  const blob = gitOrNull(live, ["rev-parse", "--verify", "--quiet", `${ref}:${file}`]);
  if (!blob) return null;
  const entry = gitOrNull(live, ["ls-tree", ref, "--", file]);
  if (!entry) return null;
  const mode = entry.trim().split(/\s+/)[0];
  return mode ? `${mode}:${blob}` : null;
}

/**
 * Ветку можно считать устроенной в базе и убрать: работа уже в базе
 * (`branchWorkAlreadyInMain`), а незакоммиченного в копии нет — иначе там
 * может лежать живая работа роли, и трогать её нельзя.
 */
export function branchWorkSettledInMain(
  taskId: string,
  base: string = "main",
  live: string = liveRepo(),
): boolean {
  if (!branchWorkAlreadyInMain(taskId, base, live)) return false;
  const copy = inspectWorktree(taskId, base, live);
  return !(copy.worktree_exists && copy.dirty.length > 0);
}
