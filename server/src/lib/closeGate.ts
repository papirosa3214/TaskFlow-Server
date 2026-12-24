// Закрытие карточки ждёт GitHub (владелец 20.11.2026): «сделано» нельзя поставить,
// пока работа её ветки не стала частью main на GitHub. Закрывает карточку только
// владелец (PATCH status=completed), поэтому проверка стоит там. Слияние не
// прошло — карточка остаётся открытой, а владелец видит понятную причину.
import db from "../db.js";
import { inspectWorktree } from "./worktree/inspect.js";
import { gitOrNull, liveRepo, refExists, roleBranch, worktreesDisabled } from "./worktree/paths.js";

const GITHUB = "github";

export interface CloseGateDeps {
  live: string;
  branchExists: (live: string, branch: string) => boolean;
  /** Сколько коммитов ветки ещё не в main. */
  aheadCount: (taskId: string, live: string) => number;
  /** Коммит уже входит в github/main (после fetch). */
  inGithubMain: (live: string, sha: string) => boolean;
}

export const defaultCloseGateDeps = (): CloseGateDeps => ({
  live: liveRepo(),
  branchExists: (live, branch) => refExists(live, `refs/heads/${branch}`),
  aheadCount: (taskId, live) => inspectWorktree(taskId, "main", live).ahead_count,
  inGithubMain: (live, sha) => {
    gitOrNull(live, ["fetch", "--quiet", GITHUB, "main"], 20_000);
    return gitOrNull(live, ["merge-base", "--is-ancestor", sha, `${GITHUB}/main`], 20_000) !== null;
  },
});

/** Текст отказа для закрытия карточки, либо null — закрывать можно. */
export function mergeClosingBlock(taskId: string, deps: CloseGateDeps = defaultCloseGateDeps()): string | null {
  if (worktreesDisabled()) return null;
  const task = db.prepare("SELECT integration_mode, merged_into_commit FROM tasks WHERE id = ?").get(taskId) as
    | { integration_mode: string | null; merged_into_commit: string | null }
    | undefined;
  if (!task || task.integration_mode === "not_required") return null;

  const branch = roleBranch(taskId);
  if (deps.branchExists(deps.live, branch)) {
    // Ветка жива: если коммитов сверх main нет, переносить нечего.
    if (deps.aheadCount(taskId, deps.live) > 0) {
      const queue = db.prepare("SELECT state, error FROM worktree_merge_queue WHERE task_id = ?").get(taskId) as
        | { state: string; error: string | null }
        | undefined;
      const why = queue ? ` Очередь слияния: ${queue.state}${queue.error ? " — " + queue.error.slice(0, 200) : ""}.` : " Слияние в очередь ещё не поставлено.";
      return `нельзя закрыть: работа ветки ${branch} ещё не в main.${why}`;
    }
  }
  const sha = task.merged_into_commit;
  if (sha) {
    if (!deps.inGithubMain(deps.live, sha)) {
      return `нельзя закрыть: работа влита в main на сервере (${sha.slice(0, 9)}), но на GitHub её ещё нет. Дождись отправки main на GitHub и закрой снова`;
    }
  }
  return null;
}
